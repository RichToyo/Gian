package im

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"
)

const defaultAccountRowID = "company-default"

// Entity scope values for partitioning local vs company data (P0-2, P1-10, R2-02).
const (
	ScopeLocal   = "local"
	ScopeCompany = "company"
)

// AccountRecord represents the persisted Company IM enrollment and sync cursor state.
type AccountRecord struct {
	ID                string
	EnrollmentID      string
	CompanyID         string
	ServerURL         string
	DeviceID          string
	DeviceLabel       string
	MemberID          string
	MemberHandle      string
	MemberDisplayName string
	State             AccountState
	ConnectionState   ConnectionState
	Held              bool
	LastEventSeq      uint64
	ClearingMarker    string
	CreatedAt         string
	UpdatedAt         string
}

// OutboxItem represents a durable local-first mutation waiting to sync to Company IM.
type OutboxItem struct {
	ID             string
	EnrollmentID   string
	IdempotencyKey string
	Operation      string
	ConversationID string
	PayloadJSON    string
	Attempts       int
	LastError      string
	Status         string // pending | in_flight | failed
	CreatedAt      string
	UpdatedAt      string
}

// BotSyncRecord stores local->remote bot publication status.
type BotSyncRecord struct {
	LocalBotID     string
	RemoteMemberID string
	Handle         string
	DisplayName    string
	SyncState      BotSyncState
	DMSyncEnabled  bool
	UpdatedAt      string
}

// WakeIntent represents a durable per-bot FIFO wake intent committed atomically
// alongside its triggering message or remote sync receipt (P1-1, P1-12, R2-13, R2-14).
type WakeIntent struct {
	ID             string
	EnrollmentID   string
	ConversationID string
	MessageID      string
	BotMemberID    string
	LocalBotID     string
	IsRemote       bool
	HopCount       int
	Status         string // pending | claimed | done | failed | expired
	Attempts       int
	ExpiresAt      string
	CreatedAt      string
	UpdatedAt      string
}

// ReceiptMeta stores retry provenance metadata for a bot receipt (P1-12).
type ReceiptMeta struct {
	MessageID   string
	BotMemberID string
	IsRemote    bool
	HopCount    int
}

// Store implements durable SQLite persistence for Unified Local + Company IM.
// All writes are strictly serialized via a context-aware semaphore (writeSem) matching M1's
// SQLite WAL concurrency rules without blocking past ctx cancellation/deadline (R7 P1-6),
// and all multi-step reads close sql.Rows before issuing follow-up queries so single-connection
// pools (SetMaxOpenConns(1)) never deadlock (P2-1).
type Store struct {
	writer   *sql.DB
	reader   *sql.DB
	writeSem chan struct{}
	wakeAcks *wakeAckStore
}

// NewStore creates a Store backed by writer (and optional reader; defaults to writer).
// It runs EnsureSchema idempotently so all supplementary IM tables and migrations are ready.
func NewStore(ctx context.Context, writer, reader *sql.DB) (*Store, error) {
	if writer == nil {
		return nil, errors.New("im: writer *sql.DB is required")
	}
	if reader == nil {
		reader = writer
	}
	if err := EnsureSchema(ctx, writer); err != nil {
		return nil, err
	}
	ackDir := discoverSQLiteAckDir(ctx, writer)
	return &Store{
		writer:   writer,
		reader:   reader,
		writeSem: make(chan struct{}, 1),
		wakeAcks: newWakeAckStore(ackDir),
	}, nil
}

// RecordWakeDispatchStart writes a pre-dispatch durable marker (<intentID>.dispatching)
// BEFORE WakeBot executes so failed ledger creation aborts fail-closed before external
// side effects and mid-dispatch crashes mark the intent ambiguous instead of replaying (R8 P1-3).
func (s *Store) RecordWakeDispatchStart(intentID, enrollmentID string, attempt int, leaseOwner string) error {
	return s.RecordWakeDispatchStartCtx(context.Background(), intentID, enrollmentID, attempt, leaseOwner)
}

// RecordWakeDispatchStartCtx writes a pre-dispatch durable marker (<intentID>.dispatching)
// using context-aware flock acquisition so Close()/cancellation unblocks immediately (R12-P1-1).
func (s *Store) RecordWakeDispatchStartCtx(ctx context.Context, intentID, enrollmentID string, attempt int, leaseOwner string) error {
	if s.wakeAcks == nil {
		return nil
	}
	return s.wakeAcks.RecordStartCtx(ctx, intentID, enrollmentID, attempt, leaseOwner)
}

// DeleteWakeDispatchStart removes only the pre-dispatch .dispatching marker.
func (s *Store) DeleteWakeDispatchStart(intentID string) error {
	if s.wakeAcks == nil {
		return nil
	}
	return s.wakeAcks.DeleteStartOnly(intentID)
}

// RecordWakeDispatchAck atomically persists a crash-safe sidecar ack for an already-dispatched
// wake intent before SQLite finalization completes (R7 P1-2, R8 P1-3, R8 P1-6).
func (s *Store) RecordWakeDispatchAck(ack WakeDispatchAck) error {
	if s.wakeAcks == nil {
		return nil
	}
	return s.wakeAcks.Record(ack)
}

// RecordWakeDispatchAckWithDigest persists a crash-safe sidecar ack and returns the exact
// SHA-256 digest of the written file so live and background finalizers delete ONLY the exact
// recorded artifact (R11-P1-3).
func (s *Store) RecordWakeDispatchAckWithDigest(ack WakeDispatchAck) ([32]byte, bool, error) {
	return s.RecordWakeDispatchAckWithDigestCtx(context.Background(), ack)
}

// RecordWakeDispatchAckWithDigestCtx persists a crash-safe sidecar ack with context-aware
// per-intent locking and OS flock so Close()/Unenroll cancellation unblocks immediately (R13-P1-2).
func (s *Store) RecordWakeDispatchAckWithDigestCtx(ctx context.Context, ack WakeDispatchAck) ([32]byte, bool, error) {
	if s.wakeAcks == nil {
		return [32]byte{}, false, nil
	}
	return s.wakeAcks.RecordWithDigestCtx(ctx, ack)
}

// DeleteWakeDispatchAck removes a sidecar wake ack (both .json and .dispatching) once committed to SQLite.
func (s *Store) DeleteWakeDispatchAck(intentID string) error {
	if s.wakeAcks == nil {
		return nil
	}
	return s.wakeAcks.Delete(intentID)
}

// DeleteWakeDispatchAckOnly removes ONLY the <intentID>.json ack file without touching any
// newer <intentID>.dispatching pre-dispatch marker (R9-P1-3).
func (s *Store) DeleteWakeDispatchAckOnly(intentID string) error {
	if s.wakeAcks == nil {
		return nil
	}
	return s.wakeAcks.DeleteAckOnly(intentID)
}

// DeleteWakeDispatchAckWithDigest removes <intentID>.json ONLY when its exact on-disk
// SHA-256 digest and (attempt, leaseOwner) match, plus any superseded .dispatching marker (R11-P1-3).
func (s *Store) DeleteWakeDispatchAckWithDigest(intentID string, attempt int, leaseOwner string, digest [32]byte) error {
	return s.DeleteWakeDispatchAckWithDigestCtx(context.Background(), intentID, attempt, leaseOwner, digest)
}

// DeleteWakeDispatchAckWithDigestCtx is the context-aware variant of DeleteWakeDispatchAckWithDigest (R13-P1-2).
func (s *Store) DeleteWakeDispatchAckWithDigestCtx(ctx context.Context, intentID string, attempt int, leaseOwner string, digest [32]byte) error {
	if s.wakeAcks == nil {
		return nil
	}
	return s.wakeAcks.DeleteMatchingCtx(ctx, intentID, attempt, leaseOwner, &digest)
}

// DeleteWakeDispatchAckOnlyWithDigest removes ONLY <intentID>.json and ONLY when its exact
// on-disk SHA-256 digest and (attempt, leaseOwner) match (R11-P1-3).
func (s *Store) DeleteWakeDispatchAckOnlyWithDigest(intentID string, attempt int, leaseOwner string, digest [32]byte) error {
	return s.DeleteWakeDispatchAckOnlyWithDigestCtx(context.Background(), intentID, attempt, leaseOwner, digest)
}

// DeleteWakeDispatchAckOnlyWithDigestCtx is the context-aware variant of DeleteWakeDispatchAckOnlyWithDigest (R13-P1-2).
func (s *Store) DeleteWakeDispatchAckOnlyWithDigestCtx(ctx context.Context, intentID string, attempt int, leaseOwner string, digest [32]byte) error {
	if s.wakeAcks == nil {
		return nil
	}
	return s.wakeAcks.DeleteAckMatchingCtx(ctx, intentID, attempt, leaseOwner, &digest)
}

// DeleteWakeDispatchStartMatching removes ONLY <intentID>.dispatching when matching the
// exact (attempt, leaseOwner) provenance (R10-P1-1).
func (s *Store) DeleteWakeDispatchStartMatching(intentID string, attempt int, leaseOwner string) error {
	return s.DeleteWakeDispatchStartMatchingCtx(context.Background(), intentID, attempt, leaseOwner)
}

// DeleteWakeDispatchStartMatchingCtx is the context-aware variant of DeleteWakeDispatchStartMatching (R13-P1-2).
func (s *Store) DeleteWakeDispatchStartMatchingCtx(ctx context.Context, intentID string, attempt int, leaseOwner string) error {
	if s.wakeAcks == nil {
		return nil
	}
	return s.wakeAcks.DeleteStartMatchingCtx(ctx, intentID, attempt, leaseOwner)
}

// HasWakeLedgerArtifactCtx checks fail-closed whether any sidecar ledger artifact exists
// for intentID before releasing a deferred undispatched claim back to pending (R14-P1-2).
func (s *Store) HasWakeLedgerArtifactCtx(ctx context.Context, intentID string) (bool, error) {
	if s.wakeAcks == nil {
		return false, nil
	}
	return s.wakeAcks.HasArtifactCtx(ctx, intentID)
}

func (s *Store) acquireWriteLock(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case s.writeSem <- struct{}{}:
		if err := ctx.Err(); err != nil {
			<-s.writeSem
			return err
		}
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Store) releaseWriteLock() {
	<-s.writeSem
}

type companyWriteGuard func() error

type companyWriteGuardKey struct{}

func withCompanyWriteGuard(ctx context.Context, guard companyWriteGuard) context.Context {
	if guard == nil {
		return ctx
	}
	return context.WithValue(ctx, companyWriteGuardKey{}, guard)
}

// errServiceClosing is the dedicated sentinel cause attached to lifecycle-derived contexts
// when Service.Close() initiates shutdown (R11-P2-2).
var errServiceClosing = errors.New("service is closing")

func newClosingBusyError() error {
	return NewHostError(HostErrBusy, errServiceClosing)
}

// checkWriteCancelCause normalizes ONLY context.Canceled errors whose context cause is
// demonstrably the service's own closing cause (errServiceClosing) to 409 IM_BUSY, or
// its own remote-epoch teardown cause (ErrStaleEnrollment) to ErrStaleEnrollment, NEVER
// rewriting caller-first cancellation or unrelated SQLite busy/interrupt errors (R10-P2-1, R11-P2-2).
func checkWriteCancelCause(ctx context.Context, err error) error {
	if err == nil {
		return nil
	}
	var he *HostError
	if errors.As(err, &he) {
		return he
	}
	if errors.Is(err, context.Canceled) {
		if cause := context.Cause(ctx); errors.Is(cause, errServiceClosing) {
			return newClosingBusyError()
		} else if errors.Is(cause, ErrStaleEnrollment) {
			return ErrStaleEnrollment
		}
	}
	return err
}

func (s *Store) withWriteTx(ctx context.Context, fn func(tx *sql.Tx) error) error {
	guard, _ := ctx.Value(companyWriteGuardKey{}).(companyWriteGuard)
	if err := ctx.Err(); err != nil {
		return checkWriteCancelCause(ctx, err)
	}
	if guard != nil {
		if gerr := guard(); gerr != nil {
			return gerr
		}
	}

	if err := s.acquireWriteLock(ctx); err != nil {
		return checkWriteCancelCause(ctx, err)
	}
	defer s.releaseWriteLock()

	tx, err := s.writer.BeginTx(ctx, nil)
	if err != nil {
		return checkWriteCancelCause(ctx, err)
	}
	// R6 P1-1: Re-validate company write admission / teardown fence AFTER acquiring
	// the sole SQLite writer connection and BEFORE executing ANY SQLite mutation!
	if guard != nil {
		if gerr := guard(); gerr != nil {
			_ = tx.Rollback()
			return gerr
		}
	}
	if err := fn(tx); err != nil {
		_ = tx.Rollback()
		return checkWriteCancelCause(ctx, err)
	}
	if guard != nil {
		if gerr := guard(); gerr != nil {
			_ = tx.Rollback()
			return gerr
		}
	}
	if err := tx.Commit(); err != nil {
		return checkWriteCancelCause(ctx, err)
	}
	return nil
}

// assertActiveEnrollmentTx validates inside a SQLite write transaction that the persisted
// enrollment_id still equals expectedEnrollmentID, preventing any stale goroutine from
// polluting a newer enrollment's directory or history (R2-02).
func assertActiveEnrollmentTx(ctx context.Context, tx *sql.Tx, expectedEnrollmentID string) error {
	if expectedEnrollmentID == "" {
		return nil
	}
	var active string
	err := tx.QueryRowContext(ctx, `
		SELECT COALESCE(m.enrollment_id, '')
		FROM im_accounts a
		LEFT JOIN im_account_meta m ON m.account_id = a.id
		WHERE a.id = ? AND a.state = 'enrolled' AND a.clearing_marker IS NULL
	`, defaultAccountRowID).Scan(&active)
	if err != nil || active != expectedEnrollmentID {
		return ErrStaleEnrollment
	}
	return nil
}

// --- Account / Enrollment ---

func (s *Store) GetAccount(ctx context.Context) (*AccountRecord, error) {
	var rec AccountRecord
	var heldInt int
	var clearing, enrID, compID sql.NullString
	var stateStr, connStr string
	err := s.reader.QueryRowContext(ctx, `
		SELECT a.id, COALESCE(m.enrollment_id, ''), COALESCE(m.company_id, ''), a.server_url, a.device_id, a.device_label,
		       a.member_id, a.member_handle, a.member_display_name, a.state, a.connection_state,
		       a.held, a.last_event_seq, a.clearing_marker, a.created_at, a.updated_at
		FROM im_accounts a
		LEFT JOIN im_account_meta m ON m.account_id = a.id
		WHERE a.id = ?
	`, defaultAccountRowID).Scan(
		&rec.ID, &enrID, &compID, &rec.ServerURL, &rec.DeviceID, &rec.DeviceLabel,
		&rec.MemberID, &rec.MemberHandle, &rec.MemberDisplayName,
		&stateStr, &connStr, &heldInt, &rec.LastEventSeq,
		&clearing, &rec.CreatedAt, &rec.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("im store: get account: %w", err)
	}
	if enrID.Valid {
		rec.EnrollmentID = enrID.String
	}
	if compID.Valid {
		rec.CompanyID = compID.String
	}
	rec.State = AccountState(stateStr)
	rec.ConnectionState = ConnectionState(connStr)
	rec.Held = heldInt != 0
	if clearing.Valid {
		rec.ClearingMarker = clearing.String
	}
	return &rec, nil
}

func (s *Store) SaveAccount(ctx context.Context, rec AccountRecord) error {
	now := FormatTimestamp(time.Now())
	if rec.ID == "" {
		rec.ID = defaultAccountRowID
	}
	if rec.CreatedAt == "" {
		rec.CreatedAt = now
	}
	rec.UpdatedAt = now
	heldInt := 0
	if rec.Held {
		heldInt = 1
	}
	var clearing any
	if rec.ClearingMarker != "" {
		clearing = rec.ClearingMarker
	}
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO im_accounts (
				id, server_url, device_id, device_label, member_id, member_handle,
				member_display_name, state, connection_state, held, last_event_seq,
				clearing_marker, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				server_url = excluded.server_url,
				device_id = excluded.device_id,
				device_label = excluded.device_label,
				member_id = excluded.member_id,
				member_handle = excluded.member_handle,
				member_display_name = excluded.member_display_name,
				state = excluded.state,
				connection_state = excluded.connection_state,
				held = excluded.held,
				last_event_seq = excluded.last_event_seq,
				clearing_marker = excluded.clearing_marker,
				updated_at = excluded.updated_at
		`, rec.ID, rec.ServerURL, rec.DeviceID, rec.DeviceLabel, rec.MemberID,
			rec.MemberHandle, rec.MemberDisplayName, string(rec.State),
			string(rec.ConnectionState), heldInt, rec.LastEventSeq, clearing,
			rec.CreatedAt, rec.UpdatedAt)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `
			INSERT INTO im_account_meta (account_id, enrollment_id, company_id) VALUES (?, ?, ?)
			ON CONFLICT(account_id) DO UPDATE SET
				enrollment_id = excluded.enrollment_id,
				company_id = excluded.company_id
		`, rec.ID, rec.EnrollmentID, rec.CompanyID)
		return err
	})
}

func (s *Store) UpdateConnectionState(ctx context.Context, state ConnectionState) error {
	now := FormatTimestamp(time.Now())
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `
			UPDATE im_accounts SET connection_state = ?, updated_at = ? WHERE id = ?
		`, string(state), now, defaultAccountRowID)
		if err != nil {
			return err
		}
		return requireOneRowAffected(res, "update connection state")
	})
}

func (s *Store) SetAccountHeld(ctx context.Context, held bool, state ConnectionState) error {
	now := FormatTimestamp(time.Now())
	heldInt := 0
	if held {
		heldInt = 1
	}
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			UPDATE im_accounts SET held = ?, connection_state = ?, updated_at = ? WHERE id = ?
		`, heldInt, string(state), now, defaultAccountRowID)
		return err
	})
}

func (s *Store) UpdateLastEventSeq(ctx context.Context, expectedEnrollmentID string, seq uint64) error {
	now := FormatTimestamp(time.Now())
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if err := assertActiveEnrollmentTx(ctx, tx, expectedEnrollmentID); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `
			UPDATE im_accounts
			SET last_event_seq = CASE WHEN ? > last_event_seq THEN ? ELSE last_event_seq END,
			    updated_at = ?
			WHERE id = ?
		`, seq, seq, now, defaultAccountRowID)
		return err
	})
}

func (s *Store) SetClearingMarker(ctx context.Context, marker string) error {
	now := FormatTimestamp(time.Now())
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `
			UPDATE im_accounts SET clearing_marker = ?, updated_at = ? WHERE id = ?
		`, marker, now, defaultAccountRowID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return errors.New("im store: no account row to mark for clearing")
		}
		return nil
	})
}

// PurgeCompanyWakeAcks removes ALL company-scoped wake ack ledger artifacts (including
// malformed, unreadable, truncated, temp, and .dispatching files) using confined directory
// operations and returns an error on ANY failure so Unenroll retains its clearing marker (R8 P1-6, P1-7).
func (s *Store) PurgeCompanyWakeAcks(ctx context.Context) error {
	if s.wakeAcks == nil || !s.wakeAcks.enabled() {
		return nil
	}
	companyIDs := make(map[string]bool)
	localIDs := make(map[string]bool)

	rows, err := s.reader.QueryContext(ctx, `
		SELECT w.id,
		       CASE
		         WHEN w.enrollment_id <> '' OR EXISTS (
		           SELECT 1 FROM im_entity_scope es
		           WHERE es.entity_kind = 'conversation' AND es.entity_id = w.conversation_id AND es.scope = 'company'
		         ) THEN 1 ELSE 0
		       END AS is_company
		FROM im_wake_intents w
	`)
	if err != nil {
		return fmt.Errorf("im wake ack purge: query intents: %w", err)
	}
	for rows.Next() {
		var id string
		var isCo int
		if serr := rows.Scan(&id, &isCo); serr != nil {
			_ = rows.Close()
			return serr
		}
		if isCo != 0 {
			companyIDs[id] = true
		} else {
			localIDs[id] = true
		}
	}
	if rerr := rows.Err(); rerr != nil {
		_ = rows.Close()
		return rerr
	}
	_ = rows.Close()

	return s.wakeAcks.PurgeCompany(ctx, companyIDs, localIDs)
}

// PurgeCompanyData atomically removes ALL company-scoped conversations, messages,
// receipts, reactions, pins, threads, later/drafts, home markers, remote/company members,
// outbox entries, sync receipts, wake intents, ID maps, wake ack ledger artifacts, and
// account state while preserving strictly local-scoped conversations and local owner/bot
// identities (P0-2, R2-12, R8 P1-7).
// Company wake ack artifacts are purged FIRST so any ledger cleanup failure aborts BEFORE
// the clearing marker and SQLite account state are removed!
func (s *Store) PurgeCompanyData(ctx context.Context) error {
	guard, _ := ctx.Value(companyWriteGuardKey{}).(companyWriteGuard)
	if err := ctx.Err(); err != nil {
		return checkWriteCancelCause(ctx, err)
	}
	if guard != nil {
		if gerr := guard(); gerr != nil {
			return gerr
		}
	}
	if err := s.PurgeCompanyWakeAcks(ctx); err != nil {
		return checkWriteCancelCause(ctx, err)
	}
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		now := FormatTimestamp(time.Now())
		var selfMemberID string
		_ = tx.QueryRowContext(ctx, `SELECT member_id FROM im_accounts WHERE id = ? LIMIT 1`, defaultAccountRowID).Scan(&selfMemberID)

		if _, err := tx.ExecContext(ctx, `
			DELETE FROM im_home_done
			WHERE item_id IN (
				SELECT 'home-' || m.id
				FROM im_messages m
				JOIN im_entity_scope es ON es.entity_kind = 'conversation' AND es.entity_id = m.conversation_id
				WHERE es.scope = 'company'
				  AND m.conversation_id NOT IN (SELECT conversation_id FROM im_conversation_meta WHERE preserve_on_unenroll = 1)
				UNION
				SELECT 'home-' || m.remote_id
				FROM im_messages m
				JOIN im_entity_scope es ON es.entity_kind = 'conversation' AND es.entity_id = m.conversation_id
				WHERE es.scope = 'company' AND m.remote_id IS NOT NULL AND m.remote_id <> ''
				  AND m.conversation_id NOT IN (SELECT conversation_id FROM im_conversation_meta WHERE preserve_on_unenroll = 1)
			)
		`); err != nil {
			return err
		}

		if _, err := tx.ExecContext(ctx, `
			DELETE FROM im_conversations
			WHERE (
				id IN (
					SELECT entity_id FROM im_entity_scope WHERE entity_kind = 'conversation' AND scope = 'company'
				)
				OR remote_id IS NOT NULL
				OR sync_state IN ('synced', 'pending_sync', 'failed')
			)
			  AND id NOT IN (
				SELECT conversation_id FROM im_conversation_meta WHERE preserve_on_unenroll = 1
			  )
		`); err != nil {
			return err
		}

		type preservedConv struct {
			id   string
			kind string
		}
		prows, err := tx.QueryContext(ctx, `
			SELECT c.id, c.kind
			FROM im_conversations c
			JOIN im_conversation_meta m ON m.conversation_id = c.id
			WHERE m.preserve_on_unenroll = 1
		`)
		if err != nil {
			return err
		}
		var preserved []preservedConv
		for prows.Next() {
			var pc preservedConv
			if serr := prows.Scan(&pc.id, &pc.kind); serr != nil {
				_ = prows.Close()
				return serr
			}
			preserved = append(preserved, pc)
		}
		if rerr := prows.Err(); rerr != nil {
			_ = prows.Close()
			return rerr
		}
		_ = prows.Close()

		if len(preserved) > 0 {
			if _, err := tx.ExecContext(ctx, `
				DELETE FROM im_id_map
				WHERE (entity_kind = 'conversation' AND local_id IN (SELECT conversation_id FROM im_conversation_meta WHERE preserve_on_unenroll = 1))
				   OR (entity_kind = 'message' AND local_id IN (
				       SELECT id FROM im_messages WHERE conversation_id IN (SELECT conversation_id FROM im_conversation_meta WHERE preserve_on_unenroll = 1)
				   ))
			`); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `
				UPDATE im_conversations
				SET remote_id = NULL, sync_state = 'local_only'
				WHERE id IN (SELECT conversation_id FROM im_conversation_meta WHERE preserve_on_unenroll = 1)
			`); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `
				UPDATE im_messages
				SET remote_id = NULL, sync_state = 'local_only'
				WHERE conversation_id IN (SELECT conversation_id FROM im_conversation_meta WHERE preserve_on_unenroll = 1)
			`); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO im_entity_scope (entity_kind, entity_id, scope, enrollment_id)
				SELECT 'conversation', c.id, 'local', ''
				FROM im_conversations c
				JOIN im_conversation_meta m ON m.conversation_id = c.id
				WHERE m.preserve_on_unenroll = 1
				ON CONFLICT(entity_kind, entity_id) DO UPDATE SET scope = 'local', enrollment_id = ''
			`); err != nil {
				return err
			}
		}

		// Clear remote_id on local bots/members so stale company IDs cannot linger.
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_members
			SET remote_id = NULL, sync_state = 'local_only'
			WHERE is_local = 1
		`); err != nil {
			return err
		}

		// Remove ALL company-scoped members (including previous company self-member; R2-12).
		if _, err := tx.ExecContext(ctx, `
			DELETE FROM im_conversation_members
			WHERE member_id IN (
				SELECT entity_id FROM im_entity_scope WHERE entity_kind = 'member' AND scope = 'company'
			)
		`); err != nil {
			return err
		}
		if selfMemberID != "" && selfMemberID != defaultLocalOwnerID {
			if _, err := tx.ExecContext(ctx, `
				DELETE FROM im_conversation_members WHERE member_id = ?
			`, selfMemberID); err != nil {
				return err
			}
		}
		if len(preserved) > 0 || (selfMemberID != "" && selfMemberID != defaultLocalOwnerID) {
			if err := ensureLocalOwnerMemberTx(ctx, tx, now); err != nil {
				return err
			}
		}
		if selfMemberID != "" && selfMemberID != defaultLocalOwnerID {
			// Preserve owner read progress on surviving (local and preserve_on_unenroll = 1)
			// conversations before DELETE FROM im_members cascades selfMemberID's cursor rows.
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO im_read_cursors (conversation_id, member_id, last_read_message_id, last_read_at, updated_at)
				SELECT c.conversation_id, ?, c.last_read_message_id, c.last_read_at, c.updated_at
				FROM im_read_cursors c
				WHERE c.member_id = ?
				  AND c.conversation_id IN (SELECT id FROM im_conversations)
				ON CONFLICT(conversation_id, member_id) DO UPDATE SET
					last_read_message_id = excluded.last_read_message_id,
					last_read_at = excluded.last_read_at,
					updated_at = excluded.updated_at
				WHERE (SELECT created_at, rowid FROM im_messages WHERE id = excluded.last_read_message_id AND conversation_id = im_read_cursors.conversation_id)
				    > (SELECT created_at, rowid FROM im_messages WHERE id = im_read_cursors.last_read_message_id AND conversation_id = im_read_cursors.conversation_id)
				   OR (
					(SELECT id FROM im_messages WHERE id = im_read_cursors.last_read_message_id AND conversation_id = im_read_cursors.conversation_id) IS NULL
					AND (SELECT id FROM im_messages WHERE id = excluded.last_read_message_id AND conversation_id = im_read_cursors.conversation_id) IS NOT NULL
				   )
			`, defaultLocalOwnerID, selfMemberID); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO im_thread_reads (root_id, member_id, last_id)
				SELECT t.root_id, ?, t.last_id
				FROM im_thread_reads t
				WHERE t.member_id = ?
				ON CONFLICT(root_id, member_id) DO UPDATE SET last_id = excluded.last_id
				WHERE im_thread_reads.last_id = excluded.root_id
				   OR (excluded.last_id <> excluded.root_id AND
					(SELECT created_at, rowid FROM im_messages WHERE id = excluded.last_id)
				      > (SELECT created_at, rowid FROM im_messages WHERE id = im_thread_reads.last_id))
			`, defaultLocalOwnerID, selfMemberID); err != nil {
				return err
			}
			// Reassign owner-authored messages in surviving conversations back to
			// mem_local_owner so they are never counted as unread after unenroll.
			if _, err := tx.ExecContext(ctx, `
				UPDATE im_messages
				SET sender_member_id = ?
				WHERE sender_member_id = ?
				  AND NOT EXISTS (
					SELECT 1 FROM im_messages dup
					WHERE dup.conversation_id = im_messages.conversation_id
					  AND dup.sender_member_id = ?
					  AND dup.client_msg_id = im_messages.client_msg_id
				  )
			`, defaultLocalOwnerID, selfMemberID, defaultLocalOwnerID); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `DELETE FROM im_read_cursors WHERE member_id = ?`, selfMemberID); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `DELETE FROM im_thread_reads WHERE member_id = ?`, selfMemberID); err != nil {
				return err
			}
		}
		if len(preserved) > 0 {
			for _, pc := range preserved {
				if _, err := tx.ExecContext(ctx, `
					INSERT OR IGNORE INTO im_conversation_members (conversation_id, member_id, role, joined_at)
					VALUES (?, ?, 'member', ?)
				`, pc.id, defaultLocalOwnerID, now); err != nil {
					return err
				}
				if ConversationKind(pc.kind) == ConversationKindDM {
					var peerID string
					if err := tx.QueryRowContext(ctx, `
						SELECT member_id FROM im_conversation_members
						WHERE conversation_id = ? AND member_id <> ?
						ORDER BY member_id ASC LIMIT 1
					`, pc.id, defaultLocalOwnerID).Scan(&peerID); err == nil && peerID != "" {
						localDMKey := CanonicalDMKey(defaultLocalOwnerID, peerID)
						var conflict int
						_ = tx.QueryRowContext(ctx, `
							SELECT COUNT(1) FROM im_conversations WHERE dm_key = ? AND id <> ?
						`, localDMKey, pc.id).Scan(&conflict)
						if conflict == 0 {
							if _, err := tx.ExecContext(ctx, `
								UPDATE im_conversations SET dm_key = ? WHERE id = ?
							`, localDMKey, pc.id); err != nil {
								return err
							}
						}
					}
				}
			}
		}
		if _, err := tx.ExecContext(ctx, `
			DELETE FROM im_members
			WHERE id IN (
				SELECT entity_id FROM im_entity_scope WHERE entity_kind = 'member' AND scope = 'company'
			)
			  AND id NOT IN (SELECT DISTINCT sender_member_id FROM im_messages)
		`); err != nil {
			return err
		}

		cleanupStmts := []string{
			`UPDATE im_bot_sync SET dm_sync_enabled = 0,
				remote_member_id = CASE WHEN sync_state IN ('unsynced', 'publishing', 'active') THEN '' ELSE remote_member_id END,
				sync_state = CASE WHEN sync_state IN ('unsynced', 'publishing', 'active') THEN 'unpublished' ELSE sync_state END`,
			`DELETE FROM im_entity_scope WHERE scope = 'company'`,
			`DELETE FROM im_wake_intents WHERE enrollment_id <> ''`,
			`DELETE FROM im_sync_receipts`,
			`DELETE FROM im_outbox`,
			`DELETE FROM im_outbox_meta`,
			`DELETE FROM im_id_map`,
			`DELETE FROM im_account_meta`,
			`DELETE FROM im_accounts WHERE id = '` + defaultAccountRowID + `'`,
		}
		for _, stmt := range cleanupStmts {
			if _, err := tx.ExecContext(ctx, stmt); err != nil {
				return err
			}
		}
		return nil
	})
}

// --- Entity Scope Helpers (P0-2, P1-10, R2-02) ---

func setEntityScopeTx(ctx context.Context, tx *sql.Tx, kind, entityID, scope, enrollmentID string) error {
	if scope == "" {
		scope = ScopeLocal
	}
	_, err := tx.ExecContext(ctx, `
		INSERT INTO im_entity_scope (entity_kind, entity_id, scope, enrollment_id)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(entity_kind, entity_id) DO UPDATE SET
			scope = excluded.scope,
			enrollment_id = excluded.enrollment_id
	`, kind, entityID, scope, enrollmentID)
	return err
}

func (s *Store) GetEntityScope(ctx context.Context, entityKind, entityID string) (scope string, enrollmentID string, err error) {
	err = s.reader.QueryRowContext(ctx, `
		SELECT scope, enrollment_id FROM im_entity_scope
		WHERE entity_kind = ? AND entity_id = ?
	`, entityKind, entityID).Scan(&scope, &enrollmentID)
	if errors.Is(err, sql.ErrNoRows) {
		return ScopeLocal, "", nil
	}
	return scope, enrollmentID, err
}

func (s *Store) GetConversationScope(ctx context.Context, conversationID string) (scope string, enrollmentID string, err error) {
	return s.GetEntityScope(ctx, "conversation", conversationID)
}

// --- Members ---

func (s *Store) UpsertMember(ctx context.Context, m Member) error {
	scope := ScopeLocal
	if !m.IsLocal || m.Locality == "remote" {
		scope = ScopeCompany
	}
	return s.UpsertMemberScoped(ctx, m, scope, "")
}

func (s *Store) UpsertMemberScoped(ctx context.Context, m Member, scope, enrollmentID string) error {
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if enrollmentID != "" {
			if err := assertActiveEnrollmentTx(ctx, tx, enrollmentID); err != nil {
				return err
			}
		}
		_, err := upsertMemberTx(ctx, tx, m, scope, enrollmentID)
		return err
	})
}

func upsertMemberTx(ctx context.Context, tx *sql.Tx, m Member, scope, enrollmentID string) (string, error) {
	now := FormatTimestamp(time.Now())
	if m.Locality == "" {
		if m.IsLocal {
			m.Locality = "local"
		} else {
			m.Locality = "remote"
		}
	}
	if m.Status == "" {
		m.Status = MemberStatusActive
	}
	if m.SyncState == "" {
		m.SyncState = SyncStateLocalOnly
	}

	targetID := m.ID
	if m.RemoteID != "" {
		if mapped := resolveLocalIDTx(ctx, tx, "member", m.RemoteID); mapped != m.RemoteID {
			targetID = mapped
		} else {
			var existingID string
			if err := tx.QueryRowContext(ctx, `SELECT id FROM im_members WHERE remote_id = ? LIMIT 1`, m.RemoteID).Scan(&existingID); err == nil && existingID != "" {
				targetID = existingID
			}
		}
	}

	isLocalInt := 0
	if m.IsLocal {
		isLocalInt = 1
	}
	var remoteID any
	if m.RemoteID != "" {
		remoteID = m.RemoteID
	}
	var hostLabel any
	if m.HostLabel != nil {
		hostLabel = *m.HostLabel
	}
	var localBotID any
	if m.LocalBotID != "" {
		var exists int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_bots WHERE id = ?`, m.LocalBotID).Scan(&exists); err == nil && exists > 0 {
			localBotID = m.LocalBotID
		}
	}
	var metadataJSON any
	if trimmedMeta := compactJSON(m.Metadata); len(trimmedMeta) > 0 {
		metadataJSON = string(trimmedMeta)
	}

	_, err := tx.ExecContext(ctx, `
		INSERT INTO im_members (
			id, locality, remote_id, kind, status, handle, display_name,
			host_label, is_local, local_bot_id, sync_state, metadata_json, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			locality = excluded.locality,
			remote_id = COALESCE(excluded.remote_id, im_members.remote_id),
			kind = excluded.kind,
			status = excluded.status,
			handle = excluded.handle,
			display_name = excluded.display_name,
			host_label = excluded.host_label,
			is_local = excluded.is_local,
			local_bot_id = COALESCE(excluded.local_bot_id, im_members.local_bot_id),
			sync_state = excluded.sync_state,
			metadata_json = COALESCE(excluded.metadata_json, im_members.metadata_json),
			updated_at = excluded.updated_at
	`, targetID, m.Locality, remoteID, string(m.Kind), string(m.Status),
		m.Handle, m.DisplayName, hostLabel, isLocalInt, localBotID,
		string(m.SyncState), metadataJSON, now, now)
	if err != nil {
		return "", err
	}
	if m.RemoteID != "" && m.RemoteID != targetID {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO im_id_map (entity_kind, local_id, remote_id) VALUES ('member', ?, ?)
			ON CONFLICT(entity_kind, local_id) DO UPDATE SET remote_id = excluded.remote_id
		`, targetID, m.RemoteID); err != nil {
			return "", err
		}
	}
	if err := setEntityScopeTx(ctx, tx, "member", targetID, scope, enrollmentID); err != nil {
		return "", err
	}
	return targetID, nil
}

// ReconcileBotMemberRemote links a local bot member row (`bot_<localBotID>`) to its
// canonical remote Company IM member ID inside a single enrollment-checked transaction (P1-11, R2-02).
func (s *Store) ReconcileBotMemberRemote(ctx context.Context, expectedEnrollmentID, localBotID, localMemberID, remoteMemberID string) error {
	return s.ReconcileBotMemberRemoteWithHandle(ctx, expectedEnrollmentID, localBotID, localMemberID, remoteMemberID, "")
}

// ReconcileBotMemberRemoteWithHandle links a local bot member row to its canonical remote
// Company IM member ID and, when resolvedHandle is non-empty, updates the persisted handle
// in both im_members and im_bot_sync.
func (s *Store) ReconcileBotMemberRemoteWithHandle(ctx context.Context, expectedEnrollmentID, localBotID, localMemberID, remoteMemberID, resolvedHandle string) error {
	now := FormatTimestamp(time.Now())
	resolvedHandle = strings.TrimSpace(resolvedHandle)
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if err := assertActiveEnrollmentTx(ctx, tx, expectedEnrollmentID); err != nil {
			return err
		}
		if remoteMemberID != "" && remoteMemberID != localMemberID {
			if _, err := tx.ExecContext(ctx, `
				UPDATE im_members SET remote_id = NULL WHERE id = ? AND id <> ?
			`, remoteMemberID, localMemberID); err != nil {
				return err
			}
			_, _ = tx.ExecContext(ctx, `
				DELETE FROM im_members
				WHERE id = ? AND id <> ?
				  AND id NOT IN (SELECT DISTINCT sender_member_id FROM im_messages)
			`, remoteMemberID, localMemberID)
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_members
			SET remote_id = ?, sync_state = 'synced',
			    handle = CASE WHEN ? <> '' THEN ? ELSE handle END,
			    updated_at = ?
			WHERE id = ?
		`, remoteMemberID, resolvedHandle, resolvedHandle, now, localMemberID); err != nil {
			return err
		}
		if remoteMemberID != "" && remoteMemberID != localMemberID {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO im_id_map (entity_kind, local_id, remote_id) VALUES ('member', ?, ?)
				ON CONFLICT(entity_kind, local_id) DO UPDATE SET remote_id = excluded.remote_id
			`, localMemberID, remoteMemberID); err != nil {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_bot_sync
			SET remote_member_id = ?, sync_state = 'active',
			    handle = CASE WHEN ? <> '' THEN ? ELSE handle END,
			    updated_at = ?
			WHERE local_bot_id = ?
		`, remoteMemberID, resolvedHandle, resolvedHandle, now, localBotID); err != nil {
			return err
		}
		return nil
	})
}

// ListTakenRemoteHandles returns all lowercase handles occupied by remote/company members
// (including offboarded rows, matching Gian-IM's global unique handle index).
func (s *Store) ListTakenRemoteHandles(ctx context.Context) (map[string]bool, error) {
	rows, err := s.reader.QueryContext(ctx, `
		SELECT LOWER(handle) FROM im_members
		WHERE is_local = 0 AND handle <> ''
	`)
	if err != nil {
		return nil, fmt.Errorf("im store: list taken remote handles: %w", err)
	}
	defer rows.Close()
	taken := make(map[string]bool)
	for rows.Next() {
		var h string
		if err := rows.Scan(&h); err != nil {
			return nil, fmt.Errorf("im store: scan remote handle: %w", err)
		}
		taken[h] = true
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("im store: iterate remote handles: %w", err)
	}
	return taken, nil
}

func (s *Store) GetMember(ctx context.Context, id string) (*Member, error) {
	row := s.reader.QueryRowContext(ctx, `
		SELECT id, locality, remote_id, kind, status, handle, display_name,
		       host_label, is_local, local_bot_id, sync_state, metadata_json
		FROM im_members
		WHERE id = ? OR remote_id = ?
		LIMIT 1
	`, id, id)
	m, err := scanMember(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("im store: get member: %w", err)
	}
	return &m, nil
}

// GetMemberLite loads a member without reading metadata_json (which can hold
// large base64 avatar blobs) for hot-path lookups that only need identity fields.
func (s *Store) GetMemberLite(ctx context.Context, id string) (*Member, error) {
	row := s.reader.QueryRowContext(ctx, `
		SELECT id, locality, remote_id, kind, status, handle, display_name,
		       host_label, is_local, local_bot_id, sync_state
		FROM im_members
		WHERE id = ? OR remote_id = ?
		LIMIT 1
	`, id, id)
	m, err := scanMemberLite(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("im store: get member lite: %w", err)
	}
	return &m, nil
}

// GetMemberByLocalBotID resolves a bot member by its local PA bot UUID.
// Omits metadata_json to avoid reading large base64 look blobs on hot lookups.
func (s *Store) GetMemberByLocalBotID(ctx context.Context, localBotID string) (*Member, error) {
	row := s.reader.QueryRowContext(ctx, `
		SELECT id, locality, remote_id, kind, status, handle, display_name,
		       host_label, is_local, local_bot_id, sync_state
		FROM im_members
		WHERE local_bot_id = ? AND kind = 'bot'
		LIMIT 1
	`, localBotID)
	m, err := scanMemberLite(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("im store: get member by local_bot_id: %w", err)
	}
	return &m, nil
}

// LookupActiveLocalPABot checks whether an active local PA bot exists in pa_bots
// (returning its display name) so IM policy lookups can lazily sync brand-new bots.
func (s *Store) LookupActiveLocalPABot(ctx context.Context, botID string) (string, bool) {
	var name string
	err := s.reader.QueryRowContext(ctx, `
		SELECT COALESCE(name, '')
		FROM pa_bots
		WHERE id = ? AND deleted_at IS NULL
		LIMIT 1
	`, botID).Scan(&name)
	if err != nil {
		return "", false
	}
	return strings.TrimSpace(name), true
}

// ListMembersScoped returns members strictly within active scopes: local members always,
// plus company members strictly matching activeEnrollmentID (R2-02).
// Omits metadata_json (large base64 avatar blobs) so directory queries and HTTP responses
// stay fast and compact; callers needing metadata.look use GetMember directly.
func (s *Store) ListMembersScoped(ctx context.Context, activeEnrollmentID string) ([]Member, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if activeEnrollmentID != "" {
		rows, err = s.reader.QueryContext(ctx, `
			SELECT m.id, m.locality, m.remote_id, m.kind, m.status, m.handle, m.display_name,
			       m.host_label, m.is_local, m.local_bot_id, m.sync_state
			FROM im_members m
			LEFT JOIN im_entity_scope es ON es.entity_kind = 'member' AND es.entity_id = m.id
			WHERE COALESCE(es.scope, 'local') = 'local'
			   OR (es.scope = 'company' AND es.enrollment_id = ?)
			ORDER BY m.is_local DESC, m.kind ASC, m.display_name ASC, m.id ASC
		`, activeEnrollmentID)
	} else {
		rows, err = s.reader.QueryContext(ctx, `
			SELECT m.id, m.locality, m.remote_id, m.kind, m.status, m.handle, m.display_name,
			       m.host_label, m.is_local, m.local_bot_id, m.sync_state
			FROM im_members m
			LEFT JOIN im_entity_scope es ON es.entity_kind = 'member' AND es.entity_id = m.id
			WHERE COALESCE(es.scope, 'local') = 'local'
			ORDER BY m.is_local DESC, m.kind ASC, m.display_name ASC, m.id ASC
		`)
	}
	if err != nil {
		return nil, fmt.Errorf("im store: list members: %w", err)
	}
	defer rows.Close()

	out := []Member{}
	for rows.Next() {
		m, err := scanMemberLite(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Store) ListMembers(ctx context.Context) ([]Member, error) {
	acc, _ := s.GetAccount(ctx)
	enrID := ""
	if acc != nil && acc.State == AccountStateEnrolled {
		enrID = acc.EnrollmentID
	}
	return s.ListMembersScoped(ctx, enrID)
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanMemberLite(sc rowScanner) (Member, error) {
	var m Member
	var remoteID, hostLabel, localBotID sql.NullString
	var kindStr, statusStr, syncStr string
	var isLocalInt int
	if err := sc.Scan(
		&m.ID, &m.Locality, &remoteID, &kindStr, &statusStr,
		&m.Handle, &m.DisplayName, &hostLabel, &isLocalInt, &localBotID, &syncStr,
	); err != nil {
		return Member{}, err
	}
	m.Kind = MemberKind(kindStr)
	m.Status = MemberStatus(statusStr)
	m.SyncState = SyncState(syncStr)
	m.IsLocal = isLocalInt != 0
	if remoteID.Valid {
		m.RemoteID = remoteID.String
	}
	if hostLabel.Valid {
		v := hostLabel.String
		m.HostLabel = &v
	}
	if localBotID.Valid {
		m.LocalBotID = localBotID.String
	}
	return m, nil
}

func scanMember(sc rowScanner) (Member, error) {
	var m Member
	var remoteID, hostLabel, localBotID, metadataJSON sql.NullString
	var kindStr, statusStr, syncStr string
	var isLocalInt int
	if err := sc.Scan(
		&m.ID, &m.Locality, &remoteID, &kindStr, &statusStr,
		&m.Handle, &m.DisplayName, &hostLabel, &isLocalInt, &localBotID, &syncStr, &metadataJSON,
	); err != nil {
		return Member{}, err
	}
	m.Kind = MemberKind(kindStr)
	m.Status = MemberStatus(statusStr)
	m.SyncState = SyncState(syncStr)
	m.IsLocal = isLocalInt != 0
	if remoteID.Valid {
		m.RemoteID = remoteID.String
	}
	if hostLabel.Valid {
		v := hostLabel.String
		m.HostLabel = &v
	}
	if localBotID.Valid {
		m.LocalBotID = localBotID.String
	}
	if metadataJSON.Valid {
		// upsertMemberTx compacts metadata_json on write; avoid re-running
		// json.Compact over multi-hundred-KB base64 blobs on every read.
		trimmed := bytes.TrimSpace([]byte(metadataJSON.String))
		if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			m.Metadata = json.RawMessage(trimmed)
		}
	}
	return m, nil
}

// --- Bot Sync State (S5) ---

func (s *Store) UpsertBotSync(ctx context.Context, rec BotSyncRecord) error {
	now := FormatTimestamp(time.Now())
	if rec.SyncState == "" {
		rec.SyncState = BotSyncUnpublished
	}
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		return upsertBotSyncTx(ctx, tx, rec, now)
	})
}

func upsertBotSyncTx(ctx context.Context, tx *sql.Tx, rec BotSyncRecord, now string) error {
	_, err := tx.ExecContext(ctx, `
		INSERT INTO im_bot_sync (local_bot_id, remote_member_id, handle, display_name, sync_state, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(local_bot_id) DO UPDATE SET
			remote_member_id = excluded.remote_member_id,
			handle = CASE WHEN excluded.handle <> '' THEN excluded.handle ELSE im_bot_sync.handle END,
			display_name = CASE WHEN excluded.display_name <> '' THEN excluded.display_name ELSE im_bot_sync.display_name END,
			sync_state = excluded.sync_state,
			updated_at = excluded.updated_at
	`, rec.LocalBotID, rec.RemoteMemberID, rec.Handle, rec.DisplayName, string(rec.SyncState), now)
	return err
}

// UpsertLocalBotWithSync atomically registers a local bot member and its S5 bot_sync row in
// ONE guarded SQLite write transaction so Close() can never observe a partial commit (R9-P1-1).
func (s *Store) UpsertLocalBotWithSync(ctx context.Context, m Member, rec BotSyncRecord) error {
	now := FormatTimestamp(time.Now())
	if rec.SyncState == "" {
		rec.SyncState = BotSyncUnpublished
	}
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if _, err := upsertMemberTx(ctx, tx, m, ScopeLocal, ""); err != nil {
			return err
		}
		return upsertBotSyncTx(ctx, tx, rec, now)
	})
}

func (s *Store) GetBotSync(ctx context.Context, localBotID string) (*BotSyncRecord, error) {
	var rec BotSyncRecord
	var stateStr string
	var dmSyncInt int
	err := s.reader.QueryRowContext(ctx, `
		SELECT local_bot_id, remote_member_id, handle, display_name, sync_state, dm_sync_enabled, updated_at
		FROM im_bot_sync WHERE local_bot_id = ?
	`, localBotID).Scan(&rec.LocalBotID, &rec.RemoteMemberID, &rec.Handle, &rec.DisplayName, &stateStr, &dmSyncInt, &rec.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	rec.SyncState = BotSyncState(stateStr)
	rec.DMSyncEnabled = dmSyncInt != 0
	return &rec, nil
}

func (s *Store) ListBotSync(ctx context.Context) ([]BotSyncRecord, error) {
	rows, err := s.reader.QueryContext(ctx, `
		SELECT local_bot_id, remote_member_id, handle, display_name, sync_state, dm_sync_enabled, updated_at
		FROM im_bot_sync
		ORDER BY local_bot_id ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []BotSyncRecord{}
	for rows.Next() {
		var rec BotSyncRecord
		var stateStr string
		var dmSyncInt int
		if err := rows.Scan(&rec.LocalBotID, &rec.RemoteMemberID, &rec.Handle, &rec.DisplayName, &stateStr, &dmSyncInt, &rec.UpdatedAt); err != nil {
			return nil, err
		}
		rec.SyncState = BotSyncState(stateStr)
		rec.DMSyncEnabled = dmSyncInt != 0
		out = append(out, rec)
	}
	return out, rows.Err()
}

// SetBotDMSyncEnabled persists the opt-in DM sync flag for a local bot.
func (s *Store) SetBotDMSyncEnabled(ctx context.Context, localBotID string, enabled bool) error {
	now := FormatTimestamp(time.Now())
	val := 0
	if enabled {
		val = 1
	}
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `
			UPDATE im_bot_sync SET dm_sync_enabled = ?, updated_at = ? WHERE local_bot_id = ?
		`, val, now, localBotID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			return nil
		}
		_, err = tx.ExecContext(ctx, `
			INSERT INTO im_bot_sync (local_bot_id, remote_member_id, handle, display_name, sync_state, dm_sync_enabled, updated_at)
			VALUES (?, '', '', '', 'unpublished', ?, ?)
		`, localBotID, val, now)
		return err
	})
}

// IsBotDMSyncEnabled reports whether opt-in DM sync is enabled for a local bot.
func (s *Store) IsBotDMSyncEnabled(ctx context.Context, localBotID string) (bool, error) {
	var val int
	err := s.reader.QueryRowContext(ctx, `
		SELECT dm_sync_enabled FROM im_bot_sync WHERE local_bot_id = ?
	`, localBotID).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return val != 0, nil
}

// --- Conversations & Membership ---

func (s *Store) UpsertConversation(ctx context.Context, conv Conversation, createdBy string) error {
	scope := ScopeLocal
	if conv.RemoteID != "" || conv.SyncState == SyncStateSynced || conv.SyncState == SyncStatePendingSync {
		scope = ScopeCompany
	}
	return s.UpsertConversationScoped(ctx, conv, createdBy, scope, "")
}

func (s *Store) UpsertConversationScoped(ctx context.Context, conv Conversation, createdBy, scope, enrollmentID string) error {
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if enrollmentID != "" {
			if err := assertActiveEnrollmentTx(ctx, tx, enrollmentID); err != nil {
				return err
			}
		}
		_, err := upsertConversationTx(ctx, tx, conv, createdBy, scope, enrollmentID)
		return err
	})
}

// upsertConversationTx resolves local<->remote member & conversation IDs FIRST,
// recomputes canonical dm_key from resolved local member IDs (R2-07), and merges
// cleanly without UNIQUE constraint collisions (P1-3).
func upsertConversationTx(ctx context.Context, tx *sql.Tx, conv Conversation, createdBy, scope, enrollmentID string) (string, error) {
	now := FormatTimestamp(time.Now())
	if conv.CreatedAt == "" {
		conv.CreatedAt = now
	}
	if conv.Kind == "" {
		conv.Kind = ConversationKindChannel
	}
	if conv.SyncState == "" {
		conv.SyncState = SyncStateLocalOnly
	}

	// Resolve member IDs to canonical local IDs FIRST, then compute canonical dm_key (R2-07).
	resolvedMembers := make([]string, 0, len(conv.MemberIDs))
	for _, mid := range DedupStrings(conv.MemberIDs) {
		resolvedMembers = append(resolvedMembers, resolveLocalIDTx(ctx, tx, "member", mid))
	}
	resolvedMembers = DedupStrings(resolvedMembers)
	if conv.Kind == ConversationKindDM && len(resolvedMembers) == 2 {
		conv.DMKey = CanonicalDMKey(resolvedMembers[0], resolvedMembers[1])
	}

	preserveOnUnenroll := 0
	if conv.Kind == ConversationKindDM && conv.SyncState == SyncStateLocalOnly && conv.RemoteID == "" {
		preserveOnUnenroll = 1
	}

	targetID := conv.ID
	if conv.RemoteID != "" {
		if mapped := resolveLocalIDTx(ctx, tx, "conversation", conv.RemoteID); mapped != conv.RemoteID {
			targetID = mapped
		} else {
			var existingID string
			if err := tx.QueryRowContext(ctx, `SELECT id FROM im_conversations WHERE remote_id = ? LIMIT 1`, conv.RemoteID).Scan(&existingID); err == nil && existingID != "" {
				targetID = existingID
			}
		}
	} else {
		if mapped := resolveLocalIDTx(ctx, tx, "conversation", conv.ID); mapped != conv.ID {
			targetID = mapped
		}
	}
	if conv.DMKey != "" {
		var existingByDM string
		if err := tx.QueryRowContext(ctx, `SELECT id FROM im_conversations WHERE dm_key = ? LIMIT 1`, conv.DMKey).Scan(&existingByDM); err == nil && existingByDM != "" {
			targetID = existingByDM
		}
	}
	if conv.Kind == ConversationKindDM && len(resolvedMembers) == 2 {
		var selfMemberID string
		_ = tx.QueryRowContext(ctx, `SELECT member_id FROM im_accounts WHERE id = ? LIMIT 1`, defaultAccountRowID).Scan(&selfMemberID)
		var peerBotID string
		if selfMemberID != "" && selfMemberID != defaultLocalOwnerID {
			if resolvedMembers[0] == selfMemberID {
				peerBotID = resolvedMembers[1]
			} else if resolvedMembers[1] == selfMemberID {
				peerBotID = resolvedMembers[0]
			}
		}
		if peerBotID != "" && isLocalBotDMSyncEnabledTx(ctx, tx, peerBotID) {
			localDMKey := CanonicalDMKey(defaultLocalOwnerID, peerBotID)
			var localDMID string
			if err := tx.QueryRowContext(ctx, `SELECT id FROM im_conversations WHERE dm_key = ? LIMIT 1`, localDMKey).Scan(&localDMID); err == nil && localDMID != "" {
				preserveOnUnenroll = 1
				if targetID != localDMID {
					var targetExists int
					_ = tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM im_conversations WHERE id = ?`, targetID).Scan(&targetExists)
					if targetExists > 0 {
						if err := mergeCompetingConversationTx(ctx, tx, localDMID, targetID); err != nil {
							return "", err
						}
					}
					targetID = localDMID
				}
			}
		}
	}

	nameStr := ""
	if conv.Name != nil {
		nameStr = *conv.Name
	}
	topicStr := ""
	if conv.Topic != nil {
		topicStr = *conv.Topic
	}
	var remoteID, dmKey any
	if conv.RemoteID != "" {
		remoteID = conv.RemoteID
	}
	if conv.DMKey != "" {
		dmKey = conv.DMKey
	}

	var existedBefore int
	_ = tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM im_conversations WHERE id = ?`, targetID).Scan(&existedBefore)

	_, err := tx.ExecContext(ctx, `
		INSERT INTO im_conversations (id, remote_id, kind, name, topic, dm_key, sync_state, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			remote_id = COALESCE(excluded.remote_id, im_conversations.remote_id),
			kind = excluded.kind,
			name = excluded.name,
			topic = excluded.topic,
			dm_key = COALESCE(excluded.dm_key, im_conversations.dm_key),
			sync_state = excluded.sync_state,
			updated_at = excluded.updated_at
	`, targetID, remoteID, string(conv.Kind), nameStr, topicStr, dmKey, string(conv.SyncState), conv.CreatedAt, now)
	if err != nil {
		return "", err
	}

	var lastMsgAt, archivedAt any
	if conv.LastMessageAt != nil {
		lastMsgAt = *conv.LastMessageAt
	}
	if conv.ArchivedAt != nil {
		archivedAt = *conv.ArchivedAt
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO im_conversation_meta (conversation_id, created_by_member_id, last_message_at, archived_at, preserve_on_unenroll)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(conversation_id) DO UPDATE SET
			last_message_at = COALESCE(excluded.last_message_at, im_conversation_meta.last_message_at),
			archived_at = excluded.archived_at,
			preserve_on_unenroll = MAX(im_conversation_meta.preserve_on_unenroll, excluded.preserve_on_unenroll)
	`, targetID, resolveLocalIDTx(ctx, tx, "member", createdBy), lastMsgAt, archivedAt, preserveOnUnenroll)
	if err != nil {
		return "", err
	}

	joinStamp := now
	if existedBefore == 0 && conv.CreatedAt != "" {
		joinStamp = conv.CreatedAt
	}
	for _, mid := range resolvedMembers {
		if err := ensureMemberStubTx(ctx, tx, mid, scope, enrollmentID); err != nil {
			return "", err
		}
		res, err := tx.ExecContext(ctx, `
			INSERT INTO im_conversation_members (conversation_id, member_id, role, joined_at)
			VALUES (?, ?, 'member', ?)
			ON CONFLICT(conversation_id, member_id) DO NOTHING
		`, targetID, mid, joinStamp)
		if err != nil {
			return "", err
		}
		if n, _ := res.RowsAffected(); n > 0 && conv.Kind == ConversationKindChannel {
			if err := initBotChannelWatermarkTx(ctx, tx, targetID, mid, joinStamp); err != nil {
				return "", err
			}
		}
	}

	if conv.RemoteID != "" && conv.RemoteID != targetID {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO im_id_map (entity_kind, local_id, remote_id) VALUES ('conversation', ?, ?)
			ON CONFLICT(entity_kind, local_id) DO UPDATE SET remote_id = excluded.remote_id
		`, targetID, conv.RemoteID); err != nil {
			return "", err
		}
	}
	if err := setEntityScopeTx(ctx, tx, "conversation", targetID, scope, enrollmentID); err != nil {
		return "", err
	}
	return targetID, nil
}

func ensureMemberStubTx(ctx context.Context, tx *sql.Tx, memberID, scope, enrollmentID string) error {
	var exists int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM im_members WHERE id = ?`, memberID).Scan(&exists); err != nil {
		return err
	}
	if exists > 0 {
		return nil
	}
	now := FormatTimestamp(time.Now())
	handle := strings.ToLower(strings.ReplaceAll(memberID, ":", "_"))
	if len(handle) > 64 {
		handle = handle[:64]
	}
	_, err := tx.ExecContext(ctx, `
		INSERT INTO im_members (id, locality, kind, status, handle, display_name, is_local, sync_state, created_at, updated_at)
		VALUES (?, 'remote', 'human', 'active', ?, ?, 0, 'synced', ?, ?)
	`, memberID, handle, memberID, now, now)
	if err != nil {
		return err
	}
	return setEntityScopeTx(ctx, tx, "member", memberID, scope, enrollmentID)
}

func (s *Store) GetConversation(ctx context.Context, id string) (*Conversation, error) {
	var conv Conversation
	var remoteID, dmKey, lastMsgAt, archivedAt sql.NullString
	var kindStr, nameStr, topicStr, syncStr string
	err := s.reader.QueryRowContext(ctx, `
		SELECT c.id, c.remote_id, c.kind, c.name, c.topic, c.dm_key, c.sync_state, c.created_at,
		       m.last_message_at, m.archived_at
		FROM im_conversations c
		LEFT JOIN im_conversation_meta m ON m.conversation_id = c.id
		WHERE c.id = ? OR c.remote_id = ?
		LIMIT 1
	`, id, id).Scan(
		&conv.ID, &remoteID, &kindStr, &nameStr, &topicStr, &dmKey,
		&syncStr, &conv.CreatedAt, &lastMsgAt, &archivedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("im store: get conversation: %w", err)
	}
	conv.Kind = ConversationKind(kindStr)
	conv.SyncState = SyncState(syncStr)
	if conv.Kind == ConversationKindChannel || nameStr != "" {
		n := nameStr
		conv.Name = &n
	}
	if topicStr != "" {
		t := topicStr
		conv.Topic = &t
	}
	if remoteID.Valid {
		conv.RemoteID = remoteID.String
	}
	if dmKey.Valid {
		conv.DMKey = dmKey.String
	}
	if lastMsgAt.Valid && lastMsgAt.String != "" {
		v := lastMsgAt.String
		conv.LastMessageAt = &v
	}
	if archivedAt.Valid && archivedAt.String != "" {
		v := archivedAt.String
		conv.ArchivedAt = &v
	}
	mids, err := s.listConversationMemberIDs(ctx, conv.ID)
	if err != nil {
		return nil, err
	}
	conv.MemberIDs = mids
	return &conv, nil
}

func (s *Store) GetConversationByDMKey(ctx context.Context, dmKey string) (*Conversation, error) {
	var id string
	err := s.reader.QueryRowContext(ctx, `SELECT id FROM im_conversations WHERE dm_key = ? LIMIT 1`, dmKey).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return s.GetConversation(ctx, id)
}

func (s *Store) listConversationMemberIDs(ctx context.Context, conversationID string) ([]string, error) {
	rows, err := s.reader.QueryContext(ctx, `
		SELECT member_id FROM im_conversation_members WHERE conversation_id = ? ORDER BY joined_at ASC, member_id ASC
	`, conversationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// ListConversationMembers returns members of a conversation without metadata_json
// so hot-path sends, history loads, and conversation reads avoid reading large blobs.
func (s *Store) ListConversationMembers(ctx context.Context, conversationID string) ([]Member, error) {
	rows, err := s.reader.QueryContext(ctx, `
		SELECT m.id, m.locality, m.remote_id, m.kind, m.status, m.handle, m.display_name,
		       m.host_label, m.is_local, m.local_bot_id, m.sync_state
		FROM im_conversation_members cm
		JOIN im_members m ON m.id = cm.member_id
		WHERE cm.conversation_id = ?
		ORDER BY cm.joined_at ASC, m.display_name ASC
	`, conversationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Member{}
	for rows.Next() {
		m, err := scanMemberLite(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Store) IsConversationMember(ctx context.Context, conversationID, memberID string) (bool, error) {
	var count int
	err := s.reader.QueryRowContext(ctx, `
		SELECT COUNT(1) FROM im_conversation_members WHERE conversation_id = ? AND member_id = ?
	`, conversationID, memberID).Scan(&count)
	return count > 0, err
}

func (s *Store) IsAnyMemberInConversation(ctx context.Context, conversationID string, memberIDs []string) (bool, error) {
	ids := DedupStrings(memberIDs)
	if len(ids) == 0 {
		return false, nil
	}
	ph := make([]string, len(ids))
	args := make([]any, 0, len(ids)+1)
	args = append(args, conversationID)
	for i, id := range ids {
		ph[i] = "?"
		args = append(args, id)
	}
	var count int
	err := s.reader.QueryRowContext(ctx, `
		SELECT COUNT(1) FROM im_conversation_members
		WHERE conversation_id = ? AND member_id IN (`+strings.Join(ph, ",")+`)
	`, args...).Scan(&count)
	return count > 0, err
}

// Atomic entity + outbox write methods (P1-2).

func (s *Store) CreateChannelWithOutbox(ctx context.Context, conv Conversation, createdBy, scope, enrollmentID string, outbox *OutboxItem) (Conversation, error) {
	targetID := conv.ID
	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if scope == ScopeCompany && enrollmentID != "" {
			if err := assertActiveEnrollmentTx(ctx, tx, enrollmentID); err != nil {
				return err
			}
		}
		var uerr error
		targetID, uerr = upsertConversationTx(ctx, tx, conv, createdBy, scope, enrollmentID)
		if uerr != nil {
			return uerr
		}
		if outbox != nil {
			outbox.ConversationID = targetID
			if err := enqueueOutboxTx(ctx, tx, *outbox); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return Conversation{}, err
	}
	stored, gerr := s.GetConversation(ctx, targetID)
	if gerr != nil || stored == nil {
		conv.ID = targetID
		return conv, gerr
	}
	return *stored, nil
}

func (s *Store) OpenDMWithOutbox(ctx context.Context, conv Conversation, createdBy, scope, enrollmentID string, outbox *OutboxItem) (Conversation, error) {
	return s.CreateChannelWithOutbox(ctx, conv, createdBy, scope, enrollmentID, outbox)
}

func ensureLocalOwnerMemberTx(ctx context.Context, tx *sql.Tx, now string) error {
	var exists int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM im_members WHERE id = ?`, defaultLocalOwnerID).Scan(&exists); err != nil {
		return err
	}
	if exists > 0 {
		return nil
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO im_members (id, locality, kind, status, handle, display_name, is_local, sync_state, created_at, updated_at)
		VALUES (?, 'local', 'human', 'active', 'owner', 'Owner', 1, 'local_only', ?, ?)
	`, defaultLocalOwnerID, now, now); err != nil {
		return err
	}
	return setEntityScopeTx(ctx, tx, "member", defaultLocalOwnerID, ScopeLocal, "")
}

func isLocalBotDMSyncEnabledTx(ctx context.Context, tx *sql.Tx, botMemberID string) bool {
	var isLocal int
	var kind string
	var localBotID sql.NullString
	if err := tx.QueryRowContext(ctx, `
		SELECT is_local, kind, local_bot_id FROM im_members WHERE id = ?
	`, botMemberID).Scan(&isLocal, &kind, &localBotID); err != nil || isLocal == 0 || kind != string(MemberKindBot) {
		return false
	}
	lbid := strings.TrimSpace(localBotID.String)
	if lbid == "" && strings.HasPrefix(botMemberID, "bot_") {
		lbid = strings.TrimPrefix(botMemberID, "bot_")
	}
	if lbid == "" {
		return false
	}
	var enabled int
	if err := tx.QueryRowContext(ctx, `
		SELECT dm_sync_enabled FROM im_bot_sync WHERE local_bot_id = ?
	`, lbid).Scan(&enabled); err != nil {
		return false
	}
	return enabled != 0
}

// SetConversationPreserveOnUnenroll sets the preserve_on_unenroll flag on a conversation.
func (s *Store) SetConversationPreserveOnUnenroll(ctx context.Context, conversationID string, preserve bool) error {
	val := 0
	if preserve {
		val = 1
	}
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO im_conversation_meta (conversation_id, preserve_on_unenroll)
			VALUES (?, ?)
			ON CONFLICT(conversation_id) DO UPDATE SET preserve_on_unenroll = excluded.preserve_on_unenroll
		`, conversationID, val)
		return err
	})
}

// UpgradeLocalDMForSync upgrades or merges an existing local DM for localBotMemberID
// in place into a company-scoped DM with preserve_on_unenroll = 1. Returns nil, nil
// if neither a local nor a company DM exists for the bot yet.
// FindBotDMConversationID returns the local conversation ID of the owner's DM with
// a local bot (preferring the company DM key when selfMemberID is set, then falling
// back to the local owner DM key).
func (s *Store) FindBotDMConversationID(ctx context.Context, localBotMemberID, selfMemberID string) string {
	var id string
	if selfMemberID != "" && selfMemberID != defaultLocalOwnerID {
		companyKey := CanonicalDMKey(selfMemberID, localBotMemberID)
		if err := s.reader.QueryRowContext(ctx, `SELECT id FROM im_conversations WHERE dm_key = ? AND kind = 'dm' LIMIT 1`, companyKey).Scan(&id); err == nil && id != "" {
			return id
		}
	}
	localKey := CanonicalDMKey(defaultLocalOwnerID, localBotMemberID)
	_ = s.reader.QueryRowContext(ctx, `SELECT id FROM im_conversations WHERE dm_key = ? AND kind = 'dm' LIMIT 1`, localKey).Scan(&id)
	return id
}

func (s *Store) UpgradeLocalDMForSync(ctx context.Context, localBotMemberID, selfMemberID, enrollmentID, remoteConvID string, outbox *OutboxItem) (*Conversation, error) {
	now := FormatTimestamp(time.Now())
	var targetID string
	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if enrollmentID != "" {
			if err := assertActiveEnrollmentTx(ctx, tx, enrollmentID); err != nil {
				return err
			}
		}
		localDMKey := CanonicalDMKey(defaultLocalOwnerID, localBotMemberID)
		companyDMKey := CanonicalDMKey(selfMemberID, localBotMemberID)

		var localID string
		_ = tx.QueryRowContext(ctx, `SELECT id FROM im_conversations WHERE dm_key = ? LIMIT 1`, localDMKey).Scan(&localID)

		var companyID string
		if remoteConvID != "" {
			_ = tx.QueryRowContext(ctx, `SELECT id FROM im_conversations WHERE id = ? OR remote_id = ? LIMIT 1`, remoteConvID, remoteConvID).Scan(&companyID)
			if companyID == "" {
				if mapped := resolveLocalIDTx(ctx, tx, "conversation", remoteConvID); mapped != remoteConvID {
					var exists int
					_ = tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM im_conversations WHERE id = ?`, mapped).Scan(&exists)
					if exists > 0 {
						companyID = mapped
					}
				}
			}
		}
		if companyID == "" {
			_ = tx.QueryRowContext(ctx, `SELECT id FROM im_conversations WHERE dm_key = ? LIMIT 1`, companyDMKey).Scan(&companyID)
		}

		if localID == "" && companyID == "" {
			return nil
		}

		if localID != "" {
			targetID = localID
			if companyID != "" && companyID != localID {
				if err := mergeCompetingConversationTx(ctx, tx, localID, companyID); err != nil {
					return err
				}
			}
		} else {
			targetID = companyID
		}

		syncState := string(SyncStatePendingSync)
		var remoteArg any
		if remoteConvID != "" {
			syncState = string(SyncStateSynced)
			remoteArg = remoteConvID
		} else {
			var existingRemote sql.NullString
			_ = tx.QueryRowContext(ctx, `SELECT remote_id FROM im_conversations WHERE id = ?`, targetID).Scan(&existingRemote)
			if existingRemote.Valid && existingRemote.String != "" {
				syncState = string(SyncStateSynced)
				remoteArg = existingRemote.String
			}
		}

		if _, err := tx.ExecContext(ctx, `
			UPDATE im_conversations
			SET dm_key = ?, remote_id = COALESCE(?, remote_id), sync_state = ?, updated_at = ?
			WHERE id = ?
		`, companyDMKey, remoteArg, syncState, now, targetID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO im_conversation_meta (conversation_id, preserve_on_unenroll)
			VALUES (?, 1)
			ON CONFLICT(conversation_id) DO UPDATE SET preserve_on_unenroll = 1
		`, targetID); err != nil {
			return err
		}
		if remoteConvID != "" && remoteConvID != targetID {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO im_id_map (entity_kind, local_id, remote_id) VALUES ('conversation', ?, ?)
				ON CONFLICT(entity_kind, local_id) DO UPDATE SET remote_id = excluded.remote_id
			`, targetID, remoteConvID); err != nil {
				return err
			}
		}
		if selfMemberID != "" {
			if err := ensureMemberStubTx(ctx, tx, selfMemberID, ScopeCompany, enrollmentID); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT OR IGNORE INTO im_conversation_members (conversation_id, member_id, role, joined_at)
				VALUES (?, ?, 'member', ?)
			`, targetID, selfMemberID, now); err != nil {
				return err
			}
		}
		if err := setEntityScopeTx(ctx, tx, "conversation", targetID, ScopeCompany, enrollmentID); err != nil {
			return err
		}
		if outbox != nil && remoteArg == nil {
			outbox.ConversationID = targetID
			if err := enqueueOutboxTx(ctx, tx, *outbox); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if targetID == "" {
		return nil, nil
	}
	return s.GetConversation(ctx, targetID)
}

// BackfillMessageRow holds the minimal im_messages fields required for history backfill.
type BackfillMessageRow struct {
	ID             string
	SenderMemberID string
	RootID         string
	ClientMsgID    string
	Body           string
	MentionsJSON   string
	CreatedAt      string
}

// ListUnsyncedMessagesForBackfill returns all messages in conversationID lacking a
// remote_id, ordered with root messages strictly before replies, then chronologically.
func (s *Store) ListUnsyncedMessagesForBackfill(ctx context.Context, conversationID string) ([]BackfillMessageRow, error) {
	rows, err := s.reader.QueryContext(ctx, `
		SELECT id, sender_member_id, COALESCE(root_id, ''), client_msg_id, body, mentions_json, created_at
		FROM im_messages
		WHERE conversation_id = ? AND (remote_id IS NULL OR remote_id = '')
		ORDER BY (root_id IS NOT NULL AND root_id <> '') ASC, created_at ASC, rowid ASC
	`, conversationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []BackfillMessageRow{}
	for rows.Next() {
		var r BackfillMessageRow
		if err := rows.Scan(&r.ID, &r.SenderMemberID, &r.RootID, &r.ClientMsgID, &r.Body, &r.MentionsJSON, &r.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// ResolveMessageRemoteID looks up the remote_id for a local message via im_messages or im_id_map.
func (s *Store) ResolveMessageRemoteID(ctx context.Context, localMsgID string) string {
	var remoteID sql.NullString
	if err := s.reader.QueryRowContext(ctx, `SELECT remote_id FROM im_messages WHERE id = ? LIMIT 1`, localMsgID).Scan(&remoteID); err == nil && remoteID.Valid && remoteID.String != "" {
		return remoteID.String
	}
	if err := s.reader.QueryRowContext(ctx, `SELECT remote_id FROM im_id_map WHERE entity_kind = 'message' AND local_id = ? LIMIT 1`, localMsgID).Scan(&remoteID); err == nil && remoteID.Valid && remoteID.String != "" {
		return remoteID.String
	}
	return ""
}

// ImportedMessageMapping pairs a local message ID with its server-assigned remote ID.
type ImportedMessageMapping struct {
	LocalID  string
	RemoteID string
}

// ReconcileImportedMessages atomically reconciles a batch of imported messages into
// remote_id, im_id_map, and sync_state = 'synced' without altering created_at.
func (s *Store) ReconcileImportedMessages(ctx context.Context, expectedEnrollmentID string, mappings []ImportedMessageMapping) error {
	if len(mappings) == 0 {
		return nil
	}
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if expectedEnrollmentID != "" {
			if err := assertActiveEnrollmentTx(ctx, tx, expectedEnrollmentID); err != nil {
				return err
			}
		}
		for _, m := range mappings {
			if err := reconcileMessageRemoteTx(ctx, tx, m.LocalID, WireMessage{ID: m.RemoteID}, 0); err != nil {
				return err
			}
		}
		return nil
	})
}

// LatestRemoteMessageID returns the remote_id of the latest synced message in conversationID.
func (s *Store) LatestRemoteMessageID(ctx context.Context, conversationID string) (string, error) {
	var remoteID string
	err := s.reader.QueryRowContext(ctx, `
		SELECT remote_id FROM im_messages
		WHERE conversation_id = ? AND remote_id IS NOT NULL AND remote_id <> ''
		ORDER BY created_at DESC, rowid DESC
		LIMIT 1
	`, conversationID).Scan(&remoteID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return remoteID, nil
}

func (s *Store) UpdateConversationWithOutbox(ctx context.Context, conv Conversation, createdBy, scope, enrollmentID string, outbox *OutboxItem) (Conversation, error) {
	return s.CreateChannelWithOutbox(ctx, conv, createdBy, scope, enrollmentID, outbox)
}

func (s *Store) AddMembersWithOutbox(ctx context.Context, conversationID string, memberIDs []string, scope, enrollmentID string, outbox *OutboxItem) ([]string, error) {
	now := FormatTimestamp(time.Now())
	added := []string{}
	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if scope == ScopeCompany && enrollmentID != "" {
			if err := assertActiveEnrollmentTx(ctx, tx, enrollmentID); err != nil {
				return err
			}
		}
		for _, mid := range DedupStrings(memberIDs) {
			if err := ensureMemberStubTx(ctx, tx, mid, scope, enrollmentID); err != nil {
				return err
			}
			res, err := tx.ExecContext(ctx, `
				INSERT INTO im_conversation_members (conversation_id, member_id, role, joined_at)
				VALUES (?, ?, 'member', ?)
				ON CONFLICT(conversation_id, member_id) DO NOTHING
			`, conversationID, mid, now)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); n > 0 {
				added = append(added, mid)
				if err := initBotChannelWatermarkTx(ctx, tx, conversationID, mid, now); err != nil {
					return err
				}
			}
		}
		if _, err := tx.ExecContext(ctx, `UPDATE im_conversations SET updated_at = ? WHERE id = ?`, now, conversationID); err != nil {
			return err
		}
		if outbox != nil && len(added) > 0 {
			if err := enqueueOutboxTx(ctx, tx, *outbox); err != nil {
				return err
			}
		}
		return nil
	})
	return added, err
}

func (s *Store) RemoveMemberWithOutbox(ctx context.Context, conversationID, memberID string, outbox *OutboxItem) error {
	now := FormatTimestamp(time.Now())
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `
			DELETE FROM im_conversation_members WHERE conversation_id = ? AND member_id = ?
		`, conversationID, memberID); err != nil {
			return err
		}
		if err := deleteBotChannelWatermarkTx(ctx, tx, conversationID, memberID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE im_conversations SET updated_at = ? WHERE id = ?`, now, conversationID); err != nil {
			return err
		}
		if outbox != nil {
			if err := enqueueOutboxTx(ctx, tx, *outbox); err != nil {
				return err
			}
		}
		return nil
	})
}

func (s *Store) MarkReadWithOutbox(ctx context.Context, rc ReadCursor, outbox *OutboxItem) (ReadCursor, error) {
	return s.markReadWithOutbox(ctx, rc, outbox, []string{rc.MemberID}, nil)
}

func (s *Store) markReadWithOutbox(ctx context.Context, rc ReadCursor, outbox *OutboxItem, checkMemberIDs, mirrorMemberIDs []string) (ReadCursor, error) {
	now := FormatTimestamp(time.Now())
	if rc.UpdatedAt == "" {
		rc.UpdatedAt = now
	}
	lastReadAt := now
	if rc.LastReadAt != nil && *rc.LastReadAt != "" {
		lastReadAt = *rc.LastReadAt
	} else {
		rc.LastReadAt = &lastReadAt
	}
	lastMsgID := ""
	if rc.LastReadMessageID != nil {
		lastMsgID = *rc.LastReadMessageID
	}
	checkIDs := DedupStrings(append([]string{rc.MemberID}, checkMemberIDs...))
	mirrorIDs := DedupStrings(mirrorMemberIDs)

	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		// Ignore delayed visibility acknowledgements for older pages, including
		// the outbox write, under the same writer lock as the cursor update.
		var newer string
		args := make([]any, 0, len(checkIDs)+2)
		args = append(args, lastMsgID, rc.ConversationID)
		for _, id := range checkIDs {
			args = append(args, id)
		}
		err := tx.QueryRowContext(ctx, `SELECT old.id FROM im_read_cursors c
 JOIN im_messages old ON old.id=c.last_read_message_id AND old.conversation_id=c.conversation_id
 JOIN im_messages incoming ON incoming.id=? AND incoming.conversation_id=c.conversation_id
 WHERE c.conversation_id=? AND c.member_id IN (`+sqlPlaceholders(len(checkIDs))+`) AND old.root_id IS NULL AND incoming.root_id IS NULL
 AND (old.created_at,old.rowid)>(incoming.created_at,incoming.rowid)
 ORDER BY old.created_at DESC, old.rowid DESC LIMIT 1`, args...).Scan(&newer)
		if err == nil {
			rc.LastReadMessageID = &newer
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err := upsertReadCursorTx(ctx, tx, rc, lastMsgID, lastReadAt); err != nil {
			return err
		}
		for _, mid := range mirrorIDs {
			if mid == "" || mid == rc.MemberID {
				continue
			}
			mirrored := rc
			mirrored.MemberID = mid
			if err := upsertReadCursorTx(ctx, tx, mirrored, lastMsgID, lastReadAt); err != nil {
				return err
			}
		}
		if outbox != nil {
			if err := enqueueOutboxTx(ctx, tx, *outbox); err != nil {
				return err
			}
		}
		return nil
	})
	return rc, err
}

func (s *Store) ListConversationsForMembers(ctx context.Context, ownerMemberIDs []string, primaryMemberID, activeEnrollmentID string, page Page) (ConversationsResponse, error) {
	p, err := NormalizePage(page)
	if err != nil {
		return ConversationsResponse{}, err
	}
	ids := DedupStrings(ownerMemberIDs)
	if len(ids) == 0 {
		return ConversationsResponse{Conversations: []ConversationSummary{}, Capabilities: DefaultCapabilities()}, nil
	}
	ph := make([]string, len(ids))
	args := make([]any, 0, len(ids)+1)
	for i, id := range ids {
		ph[i] = "?"
		args = append(args, id)
	}
	scopeClause := `COALESCE(es.scope, 'local') = 'local'`
	if activeEnrollmentID != "" {
		scopeClause = `(COALESCE(es.scope, 'local') = 'local' OR (es.scope = 'company' AND es.enrollment_id = ?))`
		args = append(args, activeEnrollmentID)
	}

	rows, err := s.reader.QueryContext(ctx, `
		SELECT DISTINCT c.id
		FROM im_conversations c
		JOIN im_conversation_members cm ON cm.conversation_id = c.id
		LEFT JOIN im_conversation_meta m ON m.conversation_id = c.id
		LEFT JOIN im_entity_scope es ON es.entity_kind = 'conversation' AND es.entity_id = c.id
		WHERE cm.member_id IN (`+strings.Join(ph, ",")+`)
		  AND `+scopeClause+`
		ORDER BY COALESCE(m.last_message_at, c.created_at) DESC, c.id ASC
	`, args...)
	if err != nil {
		return ConversationsResponse{}, fmt.Errorf("im store: list conversations: %w", err)
	}
	var allIDs []string
	for rows.Next() {
		var cid string
		if err := rows.Scan(&cid); err != nil {
			_ = rows.Close()
			return ConversationsResponse{}, err
		}
		allIDs = append(allIDs, cid)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return ConversationsResponse{}, err
	}
	if err := rows.Close(); err != nil {
		return ConversationsResponse{}, err
	}

	total := len(allIDs)
	selectedIDs, hasMore, err := sliceByCursor(allIDs, p, false)
	if err != nil {
		return ConversationsResponse{}, err
	}

	summaries := make([]ConversationSummary, 0, len(selectedIDs))
	for _, cid := range selectedIDs {
		conv, err := s.GetConversation(ctx, cid)
		if err != nil || conv == nil {
			continue
		}
		lastMsg, _ := s.GetLastTopLevelMessage(ctx, cid)
		cursor, _ := s.getLatestReadCursor(ctx, cid, append([]string{primaryMemberID}, ids...))
		summaries = append(summaries, ConversationSummary{
			Conversation: *conv,
			LastMessage:  lastMsg,
			ReadCursor:   cursor,
		})
	}
	return ConversationsResponse{
		Conversations: summaries,
		Total:         total,
		HasMore:       hasMore,
		Capabilities:  DefaultCapabilities(),
	}, nil
}

func (s *Store) ListBrowseableChannels(ctx context.Context, ownerMemberIDs []string, activeEnrollmentID string) ([]Conversation, error) {
	ids := DedupStrings(ownerMemberIDs)
	ph := make([]string, len(ids))
	args := make([]any, 0, len(ids)+1)
	for i, id := range ids {
		ph[i] = "?"
		args = append(args, id)
	}

	scopeClause := `COALESCE(es.scope, 'local') = 'local'`
	if activeEnrollmentID != "" {
		scopeClause = `(COALESCE(es.scope, 'local') = 'local' OR (es.scope = 'company' AND es.enrollment_id = ?))`
		args = append(args, activeEnrollmentID)
	}

	rows, err := s.reader.QueryContext(ctx, `
		SELECT c.id
		FROM im_conversations c
		LEFT JOIN im_entity_scope es ON es.entity_kind = 'conversation' AND es.entity_id = c.id
		WHERE c.kind = 'channel'
		  AND NOT EXISTS (
			SELECT 1 FROM im_conversation_members cm
			WHERE cm.conversation_id = c.id AND cm.member_id IN (`+strings.Join(ph, ",")+`)
		  )
		  AND `+scopeClause+`
		ORDER BY c.name ASC, c.id ASC
	`, args...)
	if err != nil {
		return nil, err
	}
	var cids []string
	for rows.Next() {
		var cid string
		if err := rows.Scan(&cid); err != nil {
			_ = rows.Close()
			return nil, err
		}
		cids = append(cids, cid)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}

	out := make([]Conversation, 0, len(cids))
	for _, cid := range cids {
		if conv, err := s.GetConversation(ctx, cid); err == nil && conv != nil {
			out = append(out, *conv)
		}
	}
	return out, nil
}

// --- Atomic Send + Transactional Idempotency + Transactional Hop Cap + Wake Intents (P1-2, R2-08, R2-13) ---

type MessageBatchCommit struct {
	LocalComposer    []byte
	Primary          Message
	Mirror           *Message
	OriginalBody     string
	RequestHash      string
	OutboxItems      []OutboxItem
	EnrollmentID     string
	IsHumanSender    bool
	BotHopCap        int
	EvaluateBotWakes bool
	WakeExpiresAt    time.Time
	WakeMaxLookback  time.Duration
	Now              time.Time
	SenderDeviceID   string
	LocalMachines    map[string]bool
	HopConvID        string
	HopRootID        string
	ClearDraftConv   string
	ClearDraftRoot   *string
}

type MessageBatchResult struct {
	Primary          Message
	Mirror           *Message
	WakeIntents      []WakeIntent
	IdempotentReplay bool
}

// CommitMessageBatch atomically performs in ONE serialized SQLite transaction:
//  1. (conversation_id, sender_member_id, client_msg_id) idempotency lookup + full request hash check (R2-08)
//  2. Primary message (+ optional mirror) insert + im_message_idempotency insert
//  3. Draft cleanup
//  4. Atomic hop counter reset (human) or increment + cap check (bot) (R2-13)
//  5. Membership-verified durable WakeIntent + Receipt + ReceiptMeta creation (P1-12, R2-13)
//  6. Outbox enqueue (P1-2)
func (s *Store) CommitMessageBatch(ctx context.Context, batch MessageBatchCommit) (MessageBatchResult, error) {
	var (
		replayedID       string
		committedIntents []WakeIntent
	)

	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if batch.EnrollmentID != "" && len(batch.OutboxItems) > 0 {
			if err := assertActiveEnrollmentTx(ctx, tx, batch.EnrollmentID); err != nil {
				return err
			}
		}

		// R2-08: Transactional idempotency check inside writeMu.
		if batch.Primary.ClientMsgID != "" {
			var existingMsgID, storedHash string
			err := tx.QueryRowContext(ctx, `
				SELECT message_id, request_hash FROM im_message_idempotency
				WHERE conversation_id = ? AND sender_member_id = ? AND client_msg_id = ?
			`, batch.Primary.ConversationID, batch.Primary.SenderMemberID, batch.Primary.ClientMsgID).Scan(&existingMsgID, &storedHash)
			if err == nil && existingMsgID != "" {
				if batch.RequestHash != "" && storedHash != "" && storedHash != batch.RequestHash {
					return NewHostError(HostErrIdempotencyConflict, errors.New("client_msg_id reused with conflicting payload"))
				}
				replayedID = existingMsgID
				return nil
			}
			// Fallback check directly on im_messages for messages inserted via remote sync.
			var existingDirectID, existingBody string
			var existingRoot sql.NullString
			err2 := tx.QueryRowContext(ctx, `
				SELECT id, body, root_id FROM im_messages
				WHERE conversation_id = ? AND sender_member_id = ? AND client_msg_id = ?
			`, batch.Primary.ConversationID, batch.Primary.SenderMemberID, batch.Primary.ClientMsgID).Scan(&existingDirectID, &existingBody, &existingRoot)
			if err2 == nil && existingDirectID != "" {
				nr := ""
				if batch.Primary.RootID != nil {
					nr = *batch.Primary.RootID
				}
				bodyMatches := existingBody == batch.Primary.Body || (batch.OriginalBody != "" && existingBody == batch.OriginalBody)
				if !bodyMatches || existingRoot.String != nr {
					return NewHostError(HostErrIdempotencyConflict, errors.New("client_msg_id reused with conflicting payload"))
				}
				replayedID = existingDirectID
				return nil
			}
		}

		if err := insertMessageTx(ctx, tx, batch.Primary); err != nil {
			return err
		}
		if len(batch.LocalComposer) > 0 {
			if _, err := tx.ExecContext(ctx, "INSERT INTO im_local_composers(message_id,payload) VALUES(?,?)", batch.Primary.ID, string(batch.LocalComposer)); err != nil {
				return err
			}
		}
		if batch.Primary.ClientMsgID != "" {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO im_message_idempotency (conversation_id, sender_member_id, client_msg_id, message_id, request_hash)
				VALUES (?, ?, ?, ?, ?)
			`, batch.Primary.ConversationID, batch.Primary.SenderMemberID, batch.Primary.ClientMsgID, batch.Primary.ID, batch.RequestHash); err != nil {
				return err
			}
		}
		if batch.Mirror != nil {
			if err := insertMessageTx(ctx, tx, *batch.Mirror); err != nil {
				return err
			}
			if len(batch.LocalComposer) > 0 {
				if _, err := tx.ExecContext(ctx, "INSERT INTO im_local_composers(message_id,payload) VALUES(?,?)", batch.Mirror.ID, string(batch.LocalComposer)); err != nil {
					return err
				}
			}
		}
		if batch.ClearDraftConv != "" {
			rootKey := ""
			if batch.ClearDraftRoot != nil {
				rootKey = strings.TrimSpace(*batch.ClearDraftRoot)
			}
			if _, err := tx.ExecContext(ctx, `
				DELETE FROM im_drafts WHERE conversation_id = ? AND root_id = ?
			`, batch.ClearDraftConv, rootKey); err != nil {
				return err
			}
		}

		// R2-13: Atomic hop accounting + cap evaluation inside the SAME write transaction!
		hopCount := 0
		if batch.HopConvID != "" {
			if batch.IsHumanSender {
				if err := resetThreadBotHopsTx(ctx, tx, batch.HopConvID, batch.HopRootID); err != nil {
					return err
				}
			} else {
				h, herr := incrementThreadBotHopsTx(ctx, tx, batch.HopConvID, batch.HopRootID)
				if herr != nil {
					return herr
				}
				hopCount = h
			}
		}

		if batch.EvaluateBotWakes {
			hopCap := batch.BotHopCap
			if hopCap <= 0 {
				hopCap = DefaultBotHopCap
			}
			if batch.IsHumanSender || hopCount <= hopCap {
				nowRef := batch.Now
				if nowRef.IsZero() {
					nowRef = time.Now().UTC()
				}
				lookback := batch.WakeMaxLookback
				if lookback <= 0 {
					lookback = DefaultWakeMaxLookback
				}
				exp := batch.WakeExpiresAt
				if exp.IsZero() {
					exp = nowRef.Add(lookback)
				}
				var msgRowID int64
				_ = tx.QueryRowContext(ctx, `SELECT rowid FROM im_messages WHERE id = ?`, batch.Primary.ID).Scan(&msgRowID)
				intents, werr := enqueueWakeIntentsTx(ctx, tx, batch.EnrollmentID, batch.Primary.ConversationID, batch.Primary, msgRowID, false, hopCount, exp, nowRef, lookback, batch.SenderDeviceID, batch.LocalMachines, false)
				if werr != nil {
					return werr
				}
				committedIntents = intents
			}
		}

		for _, ob := range batch.OutboxItems {
			if err := enqueueOutboxTx(ctx, tx, ob); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return MessageBatchResult{}, err
	}

	if replayedID != "" {
		existing, gerr := s.GetMessage(ctx, replayedID)
		if gerr != nil || existing == nil {
			return MessageBatchResult{}, gerr
		}
		return MessageBatchResult{
			Primary:          *existing,
			IdempotentReplay: true,
		}, nil
	}

	primary, err := s.GetMessage(ctx, batch.Primary.ID)
	if err != nil || primary == nil {
		return MessageBatchResult{Primary: batch.Primary, Mirror: batch.Mirror, WakeIntents: committedIntents}, err
	}
	var mirror *Message
	if batch.Mirror != nil {
		if m, merr := s.GetMessage(ctx, batch.Mirror.ID); merr == nil && m != nil {
			mirror = m
		}
	}
	return MessageBatchResult{
		Primary:     *primary,
		Mirror:      mirror,
		WakeIntents: committedIntents,
	}, nil
}

func (s *Store) InsertMessage(ctx context.Context, msg Message) (Message, error) {
	res, err := s.CommitMessageBatch(ctx, MessageBatchCommit{Primary: msg})
	return res.Primary, err
}

func insertMessageTx(ctx context.Context, tx *sql.Tx, msg Message) error {
	now := FormatTimestamp(time.Now())
	if msg.CreatedAt == "" {
		msg.CreatedAt = now
	}
	if msg.Mentions == nil {
		msg.Mentions = []string{}
	}
	if msg.SyncState == "" {
		msg.SyncState = SyncStateLocalOnly
	}
	mentionsJSON, err := json.Marshal(DedupStrings(msg.Mentions))
	if err != nil {
		return err
	}
	var forwardJSON any
	if msg.Forward != nil {
		raw, err := json.Marshal(msg.Forward)
		if err != nil {
			return err
		}
		forwardJSON = string(raw)
	}
	var remoteID, rootID, editedAt any
	if msg.RemoteID != "" {
		remoteID = msg.RemoteID
	}
	if msg.RootID != nil && *msg.RootID != "" {
		rootID = *msg.RootID
	}
	if msg.EditedAt != nil && *msg.EditedAt != "" {
		editedAt = *msg.EditedAt
	}

	if err := ensureMemberStubTx(ctx, tx, msg.SenderMemberID, ScopeLocal, ""); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO im_messages (
			id, remote_id, conversation_id, sender_member_id, root_id,
			client_msg_id, body, mentions_json, reactions_json, sync_state,
			edited_at, created_at, broadcast_root_id, broadcast_reply_id
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, NULLIF(?, ''), NULLIF(?, ''))
		ON CONFLICT(id) DO UPDATE SET
			broadcast_root_id = COALESCE(NULLIF(excluded.broadcast_root_id, ''), im_messages.broadcast_root_id),
			broadcast_reply_id = COALESCE(NULLIF(excluded.broadcast_reply_id, ''), im_messages.broadcast_reply_id),
			remote_id = COALESCE(excluded.remote_id, im_messages.remote_id),
			body = excluded.body,
			mentions_json = excluded.mentions_json,
			sync_state = excluded.sync_state,
			edited_at = COALESCE(excluded.edited_at, im_messages.edited_at)
	`, msg.ID, remoteID, msg.ConversationID, msg.SenderMemberID, rootID,
		msg.ClientMsgID, msg.Body, string(mentionsJSON), string(msg.SyncState),
		editedAt, msg.CreatedAt, msg.BroadcastRootID, msg.BroadcastReplyID)
	if err != nil {
		return err
	}

	var lastReplyAt any
	if msg.LastReplyAt != nil {
		lastReplyAt = *msg.LastReplyAt
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO im_message_meta (message_id, reply_count, last_reply_at, forward_json, server_seq)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(message_id) DO UPDATE SET
			reply_count = CASE WHEN excluded.reply_count > im_message_meta.reply_count THEN excluded.reply_count ELSE im_message_meta.reply_count END,
			last_reply_at = COALESCE(excluded.last_reply_at, im_message_meta.last_reply_at),
			forward_json = COALESCE(excluded.forward_json, im_message_meta.forward_json),
			server_seq = CASE WHEN excluded.server_seq > im_message_meta.server_seq THEN excluded.server_seq ELSE im_message_meta.server_seq END
	`, msg.ID, msg.ReplyCount, lastReplyAt, forwardJSON, msg.ServerSeq)
	if err != nil {
		return err
	}

	if msg.RootID != nil && *msg.RootID != "" {
		_, err = tx.ExecContext(ctx, `
			INSERT INTO im_message_meta (message_id, reply_count, last_reply_at)
			VALUES (?, 1, ?)
			ON CONFLICT(message_id) DO UPDATE SET
				reply_count = (SELECT COUNT(1) FROM im_messages WHERE root_id = ?),
				last_reply_at = ?
		`, *msg.RootID, msg.CreatedAt, *msg.RootID, msg.CreatedAt)
		if err != nil {
			return err
		}
	} else {
		_, err = tx.ExecContext(ctx, `
			INSERT INTO im_conversation_meta (conversation_id, last_message_id, last_message_at)
			VALUES (?, ?, ?)
			ON CONFLICT(conversation_id) DO UPDATE SET
				last_message_id = excluded.last_message_id,
				last_message_at = CASE
					WHEN im_conversation_meta.last_message_at IS NULL OR excluded.last_message_at >= im_conversation_meta.last_message_at
					THEN excluded.last_message_at
					ELSE im_conversation_meta.last_message_at
				END
		`, msg.ConversationID, msg.ID, msg.CreatedAt)
		if err != nil {
			return err
		}
	}

	if msg.RemoteID != "" && msg.RemoteID != msg.ID {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO im_id_map (entity_kind, local_id, remote_id) VALUES ('message', ?, ?)
			ON CONFLICT(entity_kind, local_id) DO UPDATE SET remote_id = excluded.remote_id
		`, msg.ID, msg.RemoteID); err != nil {
			return err
		}
	}
	return nil
}

// --- Atomic Remote Event Commit (P1-1, P1-3, P1-12, R2-02, R2-03, R2-05) ---

type CommitRemoteEventParams struct {
	Event            WireEvent
	EnrollmentID     string
	SelfDeviceID     string
	SelfMemberID     string
	EncryptedPayload []byte
	BotHopCap        int
	StaleTTL         time.Duration
	WakeMaxLookback  time.Duration
	Now              time.Time
	LocalMachines    map[string]bool
	FetchedConv      *WireConversationDetailResponse
	FetchedMembers   []WireMember
}

type ReactionUpdate struct {
	ConversationID string
	MessageID      string
	Reactions      []Reaction
}

type CommitRemoteEventOutcome struct {
	Inserted       bool
	Conversation   *Conversation
	Message        *Message
	Deduplicated   bool
	Member         *Member
	MemberReason   string
	ReadCursor     *ReadCursor
	ReactionUpdate *ReactionUpdate
	WakeIntents    []WakeIntent
}

func (s *Store) CommitRemoteEventTx(ctx context.Context, p CommitRemoteEventParams) (CommitRemoteEventOutcome, error) {
	var out CommitRemoteEventOutcome
	now := p.Now
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	nowStr := FormatTimestamp(now)

	// R2-05: Fail closed if event payload was not encrypted before committing!
	if len(p.Event.Payload) > 0 && len(p.EncryptedPayload) == 0 {
		return out, fmt.Errorf("%w: empty encrypted sync receipt payload", ErrVaultUnavailable)
	}

	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		// R2-02: Verify active enrollment inside SQLite transaction!
		if err := assertActiveEnrollmentTx(ctx, tx, p.EnrollmentID); err != nil {
			return err
		}

		var already int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM im_sync_receipts WHERE seq = ?`, p.Event.Seq).Scan(&already); err != nil {
			return err
		}
		if already > 0 {
			return nil
		}

		var convIDForReceipt, msgIDForReceipt, rootIDForReceipt string
		var hopCountForReceipt int

		switch p.Event.Type {
		case WireEventMemberUpdated:
			var payload WireMemberUpdatedPayload
			if err := json.Unmarshal(p.Event.Payload, &payload); err != nil {
				return err
			}
			m := wireMemberToDomain(payload.Member, p.SelfDeviceID, p.SelfMemberID)
			scope := ScopeCompany
			if m.IsLocal && m.Kind == MemberKindBot {
				scope = ScopeLocal
			}
			targetID, err := upsertMemberTx(ctx, tx, m, scope, p.EnrollmentID)
			if err != nil {
				return err
			}
			if policy := parseBotDMPolicyFromMetadata(payload.Member, targetID); policy != nil && !m.IsLocal {
				if err := upsertBotDMPolicyTx(ctx, tx, *policy, nowStr); err != nil {
					return err
				}
			}
			m.ID = targetID
			out.Member = &m
			out.MemberReason = payload.Reason

		case WireEventConversationCreated:
			var payload WireConversationCreatedPayload
			if err := json.Unmarshal(p.Event.Payload, &payload); err != nil {
				return err
			}
			conv := wireConvToDomain(payload.Conversation)
			targetID, err := upsertConversationTx(ctx, tx, conv, payload.Conversation.CreatedByMemberID, ScopeCompany, p.EnrollmentID)
			if err != nil {
				return err
			}
			conv.ID = targetID
			convIDForReceipt = targetID
			out.Conversation = &conv

		case WireEventConversationUpdated:
			var payload WireConversationUpdatedPayload
			if err := json.Unmarshal(p.Event.Payload, &payload); err != nil {
				return err
			}
			conv := wireConvToDomain(payload.Conversation)
			targetID, err := upsertConversationTx(ctx, tx, conv, payload.Conversation.CreatedByMemberID, ScopeCompany, p.EnrollmentID)
			if err != nil {
				return err
			}
			if payload.RemovedMemberID != nil && *payload.RemovedMemberID != "" {
				rmLocal := resolveLocalIDTx(ctx, tx, "member", *payload.RemovedMemberID)
				if _, err := tx.ExecContext(ctx, `
					DELETE FROM im_conversation_members WHERE conversation_id = ? AND member_id = ?
				`, targetID, rmLocal); err != nil {
					return err
				}
				if err := deleteBotChannelWatermarkTx(ctx, tx, targetID, rmLocal); err != nil {
					return err
				}
			}
			conv.ID = targetID
			convIDForReceipt = targetID
			out.Conversation = &conv

		case WireEventReadUpdated:
			var payload WireReadUpdatedPayload
			if err := json.Unmarshal(p.Event.Payload, &payload); err != nil {
				return err
			}
			rc := wireReadCursorToDomain(payload.ReadCursor)
			rc.ConversationID = resolveLocalIDTx(ctx, tx, "conversation", rc.ConversationID)
			rc.MemberID = resolveLocalIDTx(ctx, tx, "member", rc.MemberID)
			if rc.LastReadMessageID != nil && *rc.LastReadMessageID != "" {
				r := resolveLocalIDTx(ctx, tx, "message", *rc.LastReadMessageID)
				rc.LastReadMessageID = &r
			}
			lastMsg := ""
			if rc.LastReadMessageID != nil {
				lastMsg = *rc.LastReadMessageID
			}
			lastAt := nowStr
			if rc.LastReadAt != nil {
				lastAt = *rc.LastReadAt
			}
			if err := upsertReadCursorTx(ctx, tx, rc, lastMsg, lastAt); err != nil {
				return err
			}
			convIDForReceipt = rc.ConversationID
			out.ReadCursor = &rc

		case WireEventReactionUpdated:
			var payload WireReactionUpdatedPayload
			if err := json.Unmarshal(p.Event.Payload, &payload); err != nil {
				return err
			}
			localConvID := ""
			if strings.TrimSpace(payload.ConversationID) != "" {
				localConvID = resolveLocalIDTx(ctx, tx, "conversation", payload.ConversationID)
			}
			localMsgID := ""
			if strings.TrimSpace(payload.MessageID) != "" {
				localMsgID = resolveLocalIDTx(ctx, tx, "message", payload.MessageID)
			}
			if localMsgID != "" || payload.MessageID != "" {
				var dbMsgID, dbConvID, existingRaw string
				lookupID := localMsgID
				if lookupID == "" {
					lookupID = payload.MessageID
				}
				qerr := tx.QueryRowContext(ctx, `
					SELECT id, conversation_id, reactions_json
					FROM im_messages
					WHERE id = ? OR remote_id = ?
					LIMIT 1
				`, lookupID, payload.MessageID).Scan(&dbMsgID, &dbConvID, &existingRaw)
				if qerr == nil && dbMsgID != "" {
					var list []Reaction
					trimmedReactions := bytes.TrimSpace(payload.Reactions)
					if len(trimmedReactions) > 0 && trimmedReactions[0] == '[' {
						var aggs []WireReactionAggregate
						if uerr := json.Unmarshal(trimmedReactions, &aggs); uerr != nil {
							return uerr
						}
						list = make([]Reaction, 0, len(aggs))
						for _, agg := range aggs {
							emoji := strings.TrimSpace(agg.Emoji)
							if emoji == "" {
								continue
							}
							mapped := make([]string, 0, len(agg.MemberIDs))
							seen := map[string]bool{}
							for _, rid := range agg.MemberIDs {
								if strings.TrimSpace(rid) == "" {
									continue
								}
								lid := resolveLocalIDTx(ctx, tx, "member", rid)
								if !seen[lid] {
									seen[lid] = true
									mapped = append(mapped, lid)
								}
							}
							if len(mapped) > 0 {
								list = append(list, Reaction{Emoji: emoji, MemberIDs: mapped})
							}
						}
					} else if strings.TrimSpace(payload.Emoji) != "" && strings.TrimSpace(payload.MemberID) != "" {
						_ = json.Unmarshal([]byte(existingRaw), &list)
						list = applyReactionDelta(list, resolveLocalIDTx(ctx, tx, "member", payload.MemberID), strings.TrimSpace(payload.Emoji), payload.On)
					} else {
						_ = json.Unmarshal([]byte(existingRaw), &list)
					}
					if list == nil {
						list = []Reaction{}
					}
					encoded, merr := json.Marshal(list)
					if merr != nil {
						return merr
					}
					if _, uerr := tx.ExecContext(ctx, `
						UPDATE im_messages SET reactions_json = ? WHERE id = ? AND conversation_id = ?
					`, string(encoded), dbMsgID, dbConvID); uerr != nil {
						return uerr
					}
					convIDForReceipt = dbConvID
					msgIDForReceipt = dbMsgID
					out.ReactionUpdate = &ReactionUpdate{
						ConversationID: dbConvID,
						MessageID:      dbMsgID,
						Reactions:      list,
					}
				} else if qerr != nil && !errors.Is(qerr, sql.ErrNoRows) {
					return qerr
				} else if localConvID != "" {
					convIDForReceipt = localConvID
				}
			}

		case WireEventMessageCreated:
			var payload WireMessageCreatedPayload
			if err := json.Unmarshal(p.Event.Payload, &payload); err != nil {
				return err
			}
			wm := payload.Message

			localConvID := resolveLocalIDTx(ctx, tx, "conversation", wm.ConversationID)
			var convExists int
			if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM im_conversations WHERE id = ?`, localConvID).Scan(&convExists); err != nil {
				return err
			}
			if convExists == 0 {
				// R2-03: NEVER fabricate self-membership or a placeholder conversation when fetch fails!
				if p.FetchedConv == nil || p.FetchedConv.Conversation.ID == "" || p.FetchedConv.Conversation.ID != wm.ConversationID {
					return fmt.Errorf("im sync: missing authoritative conversation metadata for %q", wm.ConversationID)
				}
				for _, dm := range p.FetchedMembers {
					if strings.TrimSpace(dm.ID) == "" {
						continue
					}
					m := wireMemberToDomain(dm, p.SelfDeviceID, p.SelfMemberID)
					scope := ScopeCompany
					if m.IsLocal && m.Kind == MemberKindBot {
						scope = ScopeLocal
					}
					targetID, err := upsertMemberTx(ctx, tx, m, scope, p.EnrollmentID)
					if err != nil {
						return err
					}
					if policy := parseBotDMPolicyFromMetadata(dm, targetID); policy != nil && !m.IsLocal {
						if err := upsertBotDMPolicyTx(ctx, tx, *policy, nowStr); err != nil {
							return err
						}
					}
				}
				c := wireConvToDomain(p.FetchedConv.Conversation)
				joinedByMember := map[string]string{}
				for _, cm := range p.FetchedConv.Members {
					if strings.TrimSpace(cm.MemberID) == "" {
						continue
					}
					c.MemberIDs = append(c.MemberIDs, cm.MemberID)
					if !cm.JoinedAt.IsZero() {
						joinedByMember[cm.MemberID] = FormatTimestamp(cm.JoinedAt.Time)
					}
				}
				c.MemberIDs = DedupStrings(c.MemberIDs)
				cid, err := upsertConversationTx(ctx, tx, c, p.FetchedConv.Conversation.CreatedByMemberID, ScopeCompany, p.EnrollmentID)
				if err != nil {
					return err
				}
				for remoteMID, joinedAt := range joinedByMember {
					localMID := resolveLocalIDTx(ctx, tx, "member", remoteMID)
					_, _ = tx.ExecContext(ctx, `
						UPDATE im_conversation_members SET joined_at = ?
						WHERE conversation_id = ? AND member_id = ?
					`, joinedAt, cid, localMID)
				}
				localConvID = cid
			}

			localSenderID := resolveLocalIDTx(ctx, tx, "member", wm.SenderMemberID)
			if err := ensureMemberStubTx(ctx, tx, localSenderID, ScopeCompany, p.EnrollmentID); err != nil {
				return err
			}

			var rootPtr *string
			if wm.RootID != nil && *wm.RootID != "" {
				r := resolveLocalIDTx(ctx, tx, "message", *wm.RootID)
				rootPtr = &r
				rootIDForReceipt = r
			}
			resolvedMentions := make([]string, 0, len(wm.Mentions))
			for _, mid := range DedupStrings(wm.Mentions) {
				resolvedMentions = append(resolvedMentions, resolveLocalIDTx(ctx, tx, "member", mid))
			}

			var existingLocalMsgID string
			_ = tx.QueryRowContext(ctx, `
				SELECT id FROM im_messages WHERE id = ? OR remote_id = ? LIMIT 1
			`, wm.ID, wm.ID).Scan(&existingLocalMsgID)
			if existingLocalMsgID == "" && wm.ClientMsgID != "" {
				if p.SelfMemberID != "" && localSenderID == p.SelfMemberID {
					_ = tx.QueryRowContext(ctx, `
						SELECT id FROM im_messages
						WHERE conversation_id = ? AND sender_member_id IN (?, ?) AND client_msg_id = ?
						LIMIT 1
					`, localConvID, localSenderID, defaultLocalOwnerID, wm.ClientMsgID).Scan(&existingLocalMsgID)
				} else {
					_ = tx.QueryRowContext(ctx, `
						SELECT id FROM im_messages
						WHERE conversation_id = ? AND sender_member_id = ? AND client_msg_id = ?
						LIMIT 1
					`, localConvID, localSenderID, wm.ClientMsgID).Scan(&existingLocalMsgID)
				}
			}

			var storedMsg Message
			if existingLocalMsgID != "" {
				out.Deduplicated = true
				if err := reconcileMessageRemoteTx(ctx, tx, existingLocalMsgID, wm, p.Event.Seq); err != nil {
					return err
				}
				storedMsg = Message{
					ID:             existingLocalMsgID,
					RemoteID:       wm.ID,
					ConversationID: localConvID,
					SenderMemberID: localSenderID,
					RootID:         rootPtr,
					ClientMsgID:    wm.ClientMsgID,
					Body:           wm.Body,
					Mentions:       resolvedMentions,
					ReplyCount:     int(wm.ReplyCount),
					CreatedAt:      FormatTimestamp(wm.CreatedAt.Time),
					SyncState:      SyncStateSynced,
					ServerSeq:      p.Event.Seq,
				}
				msgIDForReceipt = existingLocalMsgID
			} else {
				var lastReply *string
				if wm.LastReplyAt != nil {
					v := FormatTimestamp(wm.LastReplyAt.Time)
					lastReply = &v
				}
				storedMsg = Message{
					ID:             wm.ID,
					RemoteID:       wm.ID,
					ConversationID: localConvID,
					SenderMemberID: localSenderID,
					RootID:         rootPtr,
					ClientMsgID:    wm.ClientMsgID,
					Body:           wm.Body,
					Mentions:       resolvedMentions,
					ReplyCount:     int(wm.ReplyCount),
					LastReplyAt:    lastReply,
					CreatedAt:      FormatTimestamp(wm.CreatedAt.Time),
					SyncState:      SyncStateSynced,
					ServerSeq:      p.Event.Seq,
				}
				if err := insertMessageTx(ctx, tx, storedMsg); err != nil {
					return err
				}
				msgIDForReceipt = storedMsg.ID
			}
			convIDForReceipt = localConvID
			out.Message = &storedMsg

			if !out.Deduplicated && (p.SelfDeviceID == "" || wm.SenderDeviceID != p.SelfDeviceID) {
				var senderKind string
				_ = tx.QueryRowContext(ctx, `SELECT kind FROM im_members WHERE id = ?`, localSenderID).Scan(&senderKind)
				if senderKind == string(MemberKindBot) {
					h, herr := incrementThreadBotHopsTx(ctx, tx, localConvID, rootIDForReceipt)
					if herr != nil {
						return herr
					}
					hopCountForReceipt = h
				} else {
					if rerr := resetThreadBotHopsTx(ctx, tx, localConvID, rootIDForReceipt); rerr != nil {
						return rerr
					}
				}

				lookback := p.WakeMaxLookback
				if lookback <= 0 {
					lookback = p.StaleTTL
				}
				if lookback <= 0 {
					lookback = DefaultWakeMaxLookback
				}
				hopCap := p.BotHopCap
				if hopCap <= 0 {
					hopCap = DefaultBotHopCap
				}
				msgTime := p.Event.OccurredAt.Time
				if !wm.CreatedAt.Time.IsZero() {
					msgTime = wm.CreatedAt.Time
				}
				var msgRowID int64
				_ = tx.QueryRowContext(ctx, `SELECT rowid FROM im_messages WHERE id = ?`, storedMsg.ID).Scan(&msgRowID)
				if now.Sub(msgTime) <= lookback && hopCountForReceipt <= hopCap {
					isOwnerSelf := p.SelfMemberID != "" && wm.SenderMemberID == p.SelfMemberID
					intents, werr := enqueueWakeIntentsTx(ctx, tx, p.EnrollmentID, localConvID, storedMsg, msgRowID, true, hopCountForReceipt, now.Add(lookback), now, lookback, wm.SenderDeviceID, p.LocalMachines, isOwnerSelf)
					if werr != nil {
						return werr
					}
					out.WakeIntents = intents
				} else if now.Sub(msgTime) > lookback {
					// Advance watermarks past expired messages while keeping history queryable via pa.channel.read.
					brows, berr := tx.QueryContext(ctx, `
						SELECT cm.member_id
						FROM im_conversation_members cm
						JOIN im_members mb ON mb.id = cm.member_id
						WHERE cm.conversation_id = ? AND mb.kind = 'bot'
					`, localConvID)
					if berr == nil {
						var botIDs []string
						for brows.Next() {
							var bid string
							if brows.Scan(&bid) == nil {
								botIDs = append(botIDs, bid)
							}
						}
						_ = brows.Close()
						for _, bid := range botIDs {
							_ = advanceBotChannelWatermarkTx(ctx, tx, localConvID, bid, storedMsg.CreatedAt, p.Event.Seq)
						}
					}
				}
			}
		}

		if _, err := tx.ExecContext(ctx, `
			INSERT INTO im_sync_receipts (
				seq, event_id, event_type, conversation_id, message_id, root_id,
				bot_hop_count, payload_encrypted, processed_at, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, p.Event.Seq, p.Event.EventID, string(p.Event.Type),
			nullIfEmpty(convIDForReceipt), nullIfEmpty(msgIDForReceipt), nullIfEmpty(rootIDForReceipt),
			hopCountForReceipt, p.EncryptedPayload, nowStr, nowStr); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_accounts
			SET last_event_seq = CASE WHEN ? > last_event_seq THEN ? ELSE last_event_seq END,
			    updated_at = ?
			WHERE id = ?
		`, p.Event.Seq, p.Event.Seq, nowStr, defaultAccountRowID); err != nil {
			return err
		}
		out.Inserted = true
		return nil
	})
	return out, err
}

func enqueueWakeIntentsTx(
	ctx context.Context,
	tx *sql.Tx,
	enrollmentID string,
	convID string,
	msg Message,
	msgRowID int64,
	isRemote bool,
	hopCount int,
	expiresAt time.Time,
	now time.Time,
	wakeMaxLookback time.Duration,
	senderDeviceID string,
	localMachines map[string]bool,
	isOwnerSelf bool,
) ([]WakeIntent, error) {
	var convKind string
	if err := tx.QueryRowContext(ctx, `SELECT kind FROM im_conversations WHERE id = ?`, convID).Scan(&convKind); err != nil {
		return nil, err
	}

	mrows, err := tx.QueryContext(ctx, `SELECT member_id FROM im_conversation_members WHERE conversation_id = ?`, convID)
	if err != nil {
		return nil, err
	}
	memberSet := make(map[string]bool)
	for mrows.Next() {
		var mid string
		if err := mrows.Scan(&mid); err != nil {
			_ = mrows.Close()
			return nil, err
		}
		memberSet[mid] = true
	}
	if err := mrows.Err(); err != nil {
		_ = mrows.Close()
		return nil, err
	}
	_ = mrows.Close()

	candidateIDs := make(map[string]bool)
	for _, mid := range msg.Mentions {
		if memberSet[mid] {
			candidateIDs[mid] = true
		}
	}
	if convKind == string(ConversationKindDM) {
		for mid := range memberSet {
			if mid != msg.SenderMemberID {
				candidateIDs[mid] = true
			}
		}
	}

	if now.IsZero() {
		now = time.Now().UTC()
	}
	nowStr := FormatTimestamp(now)
	expStr := FormatTimestamp(expiresAt)
	// Hard lookback time-window cutoff check against message created_at.
	msgOlderThanCutoff := false
	if wakeMaxLookback > 0 && msg.CreatedAt != "" {
		if msgT, perr := ParseTimestamp(msg.CreatedAt); perr == nil && now.Sub(msgT) > wakeMaxLookback {
			msgOlderThanCutoff = true
		}
	}
	intents := []WakeIntent{}
	for mid := range candidateIDs {
		if mid == msg.SenderMemberID {
			continue
		}
		var kindStr, statusStr string
		var isLocalInt int
		var localBotID sql.NullString
		err := tx.QueryRowContext(ctx, `
			SELECT kind, status, is_local, local_bot_id FROM im_members WHERE id = ?
		`, mid).Scan(&kindStr, &statusStr, &isLocalInt, &localBotID)
		if err != nil || kindStr != string(MemberKindBot) || statusStr != string(MemberStatusActive) {
			continue
		}
		// Pillar 2: Private Bot DM machine ACL — deny remote DM wake from unauthorized machine/device.
		if convKind == string(ConversationKindDM) && isRemote && senderDeviceID != "" {
			if !canMachineDMBotTx(ctx, tx, mid, senderDeviceID, isLocalInt != 0, isOwnerSelf, localMachines) {
				continue
			}
		}
		// Pillar 3: Hard lookback cutoff — advance watermark past expired messages without waking.
		if msgOlderThanCutoff {
			if convKind == string(ConversationKindChannel) {
				_ = advanceBotChannelWatermarkTx(ctx, tx, convID, mid, msg.CreatedAt, msg.ServerSeq)
			}
			continue
		}
		// Pillar 3: Join-time watermark — pre-existing historical messages in a newly joined channel NEVER wake!
		if convKind == string(ConversationKindChannel) {
			beforeJoin, berr := isMessageBeforeJoinWatermarkTx(ctx, tx, convID, mid, msgRowID, msg.ServerSeq, msg.CreatedAt)
			if berr == nil && beforeJoin {
				continue
			}
		}
		lbid := ""
		if localBotID.Valid {
			lbid = localBotID.String
		} else if strings.HasPrefix(mid, "bot_") {
			lbid = strings.TrimPrefix(mid, "bot_")
		}
		if isLocalInt != 0 {
			wi := WakeIntent{
				ID:             newPrefixedID("wake"),
				EnrollmentID:   enrollmentID,
				ConversationID: convID,
				MessageID:      msg.ID,
				BotMemberID:    mid,
				LocalBotID:     lbid,
				IsRemote:       isRemote,
				HopCount:       hopCount,
				Status:         "pending",
				ExpiresAt:      expStr,
				CreatedAt:      nowStr,
				UpdatedAt:      nowStr,
			}
			if err := insertWakeIntentTx(ctx, tx, wi); err != nil {
				return nil, err
			}
			phase := PhasePickedUp
			if err := upsertReceiptTx(ctx, tx, Receipt{
				MessageID:   msg.ID,
				BotMemberID: mid,
				Phase:       &phase,
				UpdatedAt:   nowStr,
			}, ""); err != nil {
				return nil, err
			}
			if err := upsertReceiptMetaTx(ctx, tx, ReceiptMeta{
				MessageID:   msg.ID,
				BotMemberID: mid,
				IsRemote:    isRemote,
				HopCount:    hopCount,
			}); err != nil {
				return nil, err
			}
			intents = append(intents, wi)
		} else {
			q := DispatchQueued
			pos := 1
			if err := upsertReceiptTx(ctx, tx, Receipt{
				MessageID:     msg.ID,
				BotMemberID:   mid,
				Dispatch:      &q,
				QueuePosition: &pos,
				UpdatedAt:     nowStr,
			}, ""); err != nil {
				return nil, err
			}
			if err := upsertReceiptMetaTx(ctx, tx, ReceiptMeta{
				MessageID:   msg.ID,
				BotMemberID: mid,
				IsRemote:    isRemote,
				HopCount:    hopCount,
			}); err != nil {
				return nil, err
			}
		}
	}
	return intents, nil
}

func (s *Store) GetMessage(ctx context.Context, id string) (*Message, error) {
	row := s.reader.QueryRowContext(ctx, `
		SELECT m.id, m.remote_id, m.conversation_id, m.sender_member_id, m.root_id,
		       m.client_msg_id, m.body, m.mentions_json, m.sync_state, m.edited_at, m.created_at,
		       COALESCE(meta.reply_count, 0), meta.last_reply_at, meta.forward_json, COALESCE(meta.server_seq, 0),
		       COALESCE(m.broadcast_root_id, ''), COALESCE(m.broadcast_reply_id, '')
		FROM im_messages m
		LEFT JOIN im_message_meta meta ON meta.message_id = m.id
		WHERE m.id = ? OR m.remote_id = ?
		LIMIT 1
	`, id, id)
	msg, err := scanMessage(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("im store: get message: %w", err)
	}
	return &msg, nil
}

// GetLocalComposers batch-fetches stored composer payloads (items, context_items,
// composer_document) for the given message IDs from im_local_composers.
func (s *Store) GetLocalComposers(ctx context.Context, messageIDs []string) (map[string][]byte, error) {
	out := make(map[string][]byte)
	if len(messageIDs) == 0 {
		return out, nil
	}
	seen := make(map[string]struct{}, len(messageIDs))
	unique := make([]string, 0, len(messageIDs))
	for _, id := range messageIDs {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	if len(unique) == 0 {
		return out, nil
	}
	const chunkSize = 500
	for start := 0; start < len(unique); start += chunkSize {
		end := start + chunkSize
		if end > len(unique) {
			end = len(unique)
		}
		chunk := unique[start:end]
		placeholders := make([]string, len(chunk))
		args := make([]any, len(chunk))
		for i, id := range chunk {
			placeholders[i] = "?"
			args[i] = id
		}
		query := "SELECT message_id, payload FROM im_local_composers WHERE message_id IN (" + strings.Join(placeholders, ",") + ")"
		rows, err := s.reader.QueryContext(ctx, query, args...)
		if err != nil {
			return nil, fmt.Errorf("im store: get local composers: %w", err)
		}
		for rows.Next() {
			var mid, payload string
			if err := rows.Scan(&mid, &payload); err != nil {
				_ = rows.Close()
				return nil, fmt.Errorf("im store: scan local composer: %w", err)
			}
			if payload != "" {
				out[mid] = []byte(payload)
			}
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("im store: iterate local composers: %w", err)
		}
		_ = rows.Close()
	}
	return out, nil
}

func (s *Store) FindMessageByClientMsgID(ctx context.Context, conversationID, senderMemberID, clientMsgID string) (*Message, error) {
	row := s.reader.QueryRowContext(ctx, `
		SELECT m.id, m.remote_id, m.conversation_id, m.sender_member_id, m.root_id,
		       m.client_msg_id, m.body, m.mentions_json, m.sync_state, m.edited_at, m.created_at,
		       COALESCE(meta.reply_count, 0), meta.last_reply_at, meta.forward_json, COALESCE(meta.server_seq, 0),
		       COALESCE(m.broadcast_root_id, ''), COALESCE(m.broadcast_reply_id, '')
		FROM im_messages m
		LEFT JOIN im_message_meta meta ON meta.message_id = m.id
		WHERE m.conversation_id = ? AND m.sender_member_id = ? AND m.client_msg_id = ?
		LIMIT 1
	`, conversationID, senderMemberID, clientMsgID)
	msg, err := scanMessage(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &msg, nil
}

func (s *Store) GetLastTopLevelMessage(ctx context.Context, conversationID string) (*Message, error) {
	row := s.reader.QueryRowContext(ctx, `
		SELECT m.id, m.remote_id, m.conversation_id, m.sender_member_id, m.root_id,
		       m.client_msg_id, m.body, m.mentions_json, m.sync_state, m.edited_at, m.created_at,
		       COALESCE(meta.reply_count, 0), meta.last_reply_at, meta.forward_json, COALESCE(meta.server_seq, 0),
		       COALESCE(m.broadcast_root_id, ''), COALESCE(m.broadcast_reply_id, '')
		FROM im_messages m
		LEFT JOIN im_message_meta meta ON meta.message_id = m.id
		WHERE m.conversation_id = ? AND m.root_id IS NULL
		ORDER BY m.created_at DESC, m.rowid DESC
		LIMIT 1
	`, conversationID)
	msg, err := scanMessage(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &msg, nil
}

func scanMessage(sc rowScanner) (Message, error) {
	var msg Message
	var remoteID, rootID, editedAt, lastReplyAt, forwardJSON sql.NullString
	var mentionsJSON, syncStr string
	var serverSeq uint64
	if err := sc.Scan(
		&msg.ID, &remoteID, &msg.ConversationID, &msg.SenderMemberID, &rootID,
		&msg.ClientMsgID, &msg.Body, &mentionsJSON, &syncStr, &editedAt, &msg.CreatedAt,
		&msg.ReplyCount, &lastReplyAt, &forwardJSON, &serverSeq, &msg.BroadcastRootID, &msg.BroadcastReplyID,
	); err != nil {
		return Message{}, err
	}
	hydrateMessageFields(&msg, remoteID, rootID, editedAt, lastReplyAt, forwardJSON, mentionsJSON, syncStr, serverSeq)
	return msg, nil
}

func (s *Store) ListMessages(ctx context.Context, conversationID, rootID string, page Page) (MessagesResponse, error) {
	p, err := NormalizePage(page)
	if err != nil {
		return MessagesResponse{}, err
	}

	var rows *sql.Rows
	if rootID == "" {
		rows, err = s.reader.QueryContext(ctx, `
			SELECT m.id, m.remote_id, m.conversation_id, m.sender_member_id, m.root_id,
			       m.client_msg_id, m.body, m.mentions_json, m.sync_state, m.edited_at, m.created_at,
			       COALESCE(meta.reply_count, 0), meta.last_reply_at, meta.forward_json, COALESCE(meta.server_seq, 0),
			       COALESCE(m.broadcast_root_id, ''), COALESCE(m.broadcast_reply_id, '')
			FROM im_messages m
			LEFT JOIN im_message_meta meta ON meta.message_id = m.id
			WHERE m.conversation_id = ? AND m.root_id IS NULL
			ORDER BY m.created_at ASC, m.rowid ASC
		`, conversationID)
	} else {
		rows, err = s.reader.QueryContext(ctx, `
			SELECT m.id, m.remote_id, m.conversation_id, m.sender_member_id, m.root_id,
			       m.client_msg_id, m.body, m.mentions_json, m.sync_state, m.edited_at, m.created_at,
			       COALESCE(meta.reply_count, 0), meta.last_reply_at, meta.forward_json, COALESCE(meta.server_seq, 0),
			       COALESCE(m.broadcast_root_id, ''), COALESCE(m.broadcast_reply_id, '')
			FROM im_messages m
			LEFT JOIN im_message_meta meta ON meta.message_id = m.id
			WHERE m.conversation_id = ? AND m.root_id = ?
			ORDER BY m.created_at ASC, m.rowid ASC
		`, conversationID, rootID)
	}
	if err != nil {
		return MessagesResponse{}, err
	}
	defer rows.Close()

	all := []Message{}
	allIDs := []string{}
	for rows.Next() {
		msg, err := scanMessage(rows)
		if err != nil {
			return MessagesResponse{}, err
		}
		all = append(all, msg)
		allIDs = append(allIDs, msg.ID)
	}
	if err := rows.Err(); err != nil {
		return MessagesResponse{}, err
	}

	idxSlice, hasMore, err := sliceIndicesByCursor(allIDs, p, true)
	if err != nil {
		return MessagesResponse{}, err
	}
	out := make([]Message, 0, len(idxSlice))
	for _, idx := range idxSlice {
		all[idx].PageSeq = idx + 1
		if rootID != "" {
			all[idx].PageSeq++
		}
		out = append(out, all[idx])
	}
	return MessagesResponse{
		Messages: out,
		HasMore:  hasMore,
	}, nil
}

func (s *Store) UpdateMessageBody(ctx context.Context, conversationID, messageID, body string) (Message, error) {
	now := FormatTimestamp(time.Now())
	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `
			UPDATE im_messages SET body = ?, edited_at = ? WHERE id = ? AND conversation_id = ?
		`, body, now, messageID, conversationID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return NewHostError(HostErrNotFound, errors.New("message not found"))
		}
		return nil
	})
	if err != nil {
		return Message{}, err
	}
	msg, err := s.GetMessage(ctx, messageID)
	if err != nil {
		return Message{}, err
	}
	if msg == nil {
		return Message{}, NewHostError(HostErrNotFound, errors.New("message not found"))
	}
	return *msg, nil
}

func (s *Store) UpdateMessageSyncState(ctx context.Context, messageID string, syncState SyncState) error {
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `UPDATE im_messages SET sync_state = ? WHERE id = ?`, string(syncState), messageID)
		return err
	})
}

// ErrOutboxIntegrity is returned when an outbox or reconciliation SQLite write affects an
// unexpected number of rows (e.g., blocked by RAISE(IGNORE) or missing target row; R16-P2-3).
var ErrOutboxIntegrity = errors.New("im store: outbox persistence affected unexpected row count")

func requireOneRowAffected(res sql.Result, op string) error {
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("%w: %s rows affected: %v", ErrOutboxIntegrity, op, err)
	}
	if n != 1 {
		return fmt.Errorf("%w: %s affected %d rows (want 1)", ErrOutboxIntegrity, op, n)
	}
	return nil
}

func reconcileMessageRemoteTx(ctx context.Context, tx *sql.Tx, localID string, remote WireMessage, serverSeq uint64) error {
	if !ValidateEntityID(remote.ID) {
		return fmt.Errorf("im store: invalid remote message id %q", remote.ID)
	}
	res, err := tx.ExecContext(ctx, `
		UPDATE im_messages
		SET remote_id = ?, sync_state = 'synced'
		WHERE id = ?
	`, remote.ID, localID)
	if err != nil {
		return err
	}
	if err := requireOneRowAffected(res, "reconcile message"); err != nil {
		return err
	}
	if serverSeq > 0 {
		_, err = tx.ExecContext(ctx, `
			INSERT INTO im_message_meta (message_id, server_seq)
			VALUES (?, ?)
			ON CONFLICT(message_id) DO UPDATE SET
				server_seq = CASE WHEN excluded.server_seq > im_message_meta.server_seq THEN excluded.server_seq ELSE im_message_meta.server_seq END
		`, localID, serverSeq)
		if err != nil {
			return err
		}
	}
	if remote.ID != localID {
		_, err = tx.ExecContext(ctx, `
			INSERT INTO im_id_map (entity_kind, local_id, remote_id) VALUES ('message', ?, ?)
			ON CONFLICT(entity_kind, local_id) DO UPDATE SET remote_id = excluded.remote_id
		`, localID, remote.ID)
		if err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) ReconcileMessageRemote(ctx context.Context, expectedEnrollmentID, localID string, remote WireMessage, serverSeq uint64) (Message, error) {
	return s.ReconcileMessageRemoteAndDeleteOutbox(ctx, expectedEnrollmentID, localID, remote, serverSeq, "")
}

// ReconcileMessageRemoteAndDeleteOutbox atomically reconciles a local optimistic message
// with its server acknowledgment AND deletes its outbox row in ONE SQLite transaction so
// message state and outbox state can never diverge, validating canonical remote ID and
// RowsAffected()==1 on both writes (R15-P1-5, R16-P1-5, R16-P2-3).
func (s *Store) ReconcileMessageRemoteAndDeleteOutbox(ctx context.Context, expectedEnrollmentID, localID string, remote WireMessage, serverSeq uint64, outboxID string) (Message, error) {
	if !ValidateEntityID(remote.ID) {
		return Message{}, fmt.Errorf("im store: invalid remote message id %q", remote.ID)
	}
	if err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if err := assertActiveEnrollmentTx(ctx, tx, expectedEnrollmentID); err != nil {
			return err
		}
		if err := reconcileMessageRemoteTx(ctx, tx, localID, remote, serverSeq); err != nil {
			return err
		}
		if outboxID != "" {
			res, err := tx.ExecContext(ctx, `DELETE FROM im_outbox WHERE id = ?`, outboxID)
			if err != nil {
				return err
			}
			if err := requireOneRowAffected(res, "delete outbox after message reconcile"); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return Message{}, err
	}
	msg, err := s.GetMessage(ctx, localID)
	if err != nil || msg == nil {
		return Message{}, err
	}
	return *msg, nil
}

// ReconcileConversationRemote links localID -> remoteID inside an enrollment-validated
// transaction, explicitly merging ALL dependent entities (members, messages, drafts,
// outbox, later items, pins, read cursors, thread hops, wake intents, meta) and rolling
// back the ENTIRE transaction on any unresolved conflict (R2-02, R2-06).
func (s *Store) ReconcileConversationRemote(ctx context.Context, expectedEnrollmentID, localID, remoteID string) error {
	return s.ReconcileConversationRemoteAndDeleteOutbox(ctx, expectedEnrollmentID, localID, remoteID, "")
}

// ReconcileConversationRemoteAndDeleteOutbox atomically reconciles a local conversation
// with its canonical remote ID AND deletes its outbox row in ONE SQLite transaction,
// validating non-empty remoteID and RowsAffected()==1 on both writes (R15-P1-5, R16-P1-5, R16-P2-3).
func (s *Store) ReconcileConversationRemoteAndDeleteOutbox(ctx context.Context, expectedEnrollmentID, localID, remoteID, outboxID string) error {
	if !ValidateEntityID(remoteID) {
		return fmt.Errorf("im store: invalid remote conversation id %q", remoteID)
	}
	now := FormatTimestamp(time.Now())
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if err := assertActiveEnrollmentTx(ctx, tx, expectedEnrollmentID); err != nil {
			return err
		}

		if remoteID != localID {
			var compExists int
			if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM im_conversations WHERE id = ?`, remoteID).Scan(&compExists); err != nil {
				return err
			}
			if compExists > 0 {
				if err := mergeCompetingConversationTx(ctx, tx, localID, remoteID); err != nil {
					return err
				}
			}
		}

		res, err := tx.ExecContext(ctx, `
			UPDATE im_conversations
			SET remote_id = ?, sync_state = 'synced',
			    updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END
			WHERE id = ?
		`, remoteID, now, now, localID)
		if err != nil {
			return err
		}
		if err := requireOneRowAffected(res, "reconcile conversation"); err != nil {
			return err
		}
		if remoteID != localID {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO im_id_map (entity_kind, local_id, remote_id) VALUES ('conversation', ?, ?)
				ON CONFLICT(entity_kind, local_id) DO UPDATE SET remote_id = excluded.remote_id
			`, localID, remoteID); err != nil {
				return err
			}
		}
		if outboxID != "" {
			dres, err := tx.ExecContext(ctx, `DELETE FROM im_outbox WHERE id = ?`, outboxID)
			if err != nil {
				return err
			}
			if err := requireOneRowAffected(dres, "delete outbox after conversation reconcile"); err != nil {
				return err
			}
		}
		return nil
	})
}

// FailOutboxItemAndMessage atomically marks an outbox item as permanently failed AND
// updates the associated local optimistic message sync_state to 'failed' in ONE SQLite
// transaction with RowsAffected()==1 checks so outbox and message state can never diverge
// (R15-P1-5, R16-P2-3).
func (s *Store) FailOutboxItemAndMessage(ctx context.Context, outboxID string, attempts int, lastErr string, localMessageID string) error {
	now := FormatTimestamp(time.Now())
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		ores, err := tx.ExecContext(ctx, `
			UPDATE im_outbox SET status = 'failed', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?
		`, attempts, lastErr, now, outboxID)
		if err != nil {
			return err
		}
		if err := requireOneRowAffected(ores, "fail outbox item"); err != nil {
			return err
		}
		if localMessageID != "" {
			mres, err := tx.ExecContext(ctx, `
				UPDATE im_messages SET sync_state = ? WHERE id = ?
			`, string(SyncStateFailed), localMessageID)
			if err != nil {
				return err
			}
			if err := requireOneRowAffected(mres, "fail local message"); err != nil {
				return err
			}
		}
		return nil
	})
}

// mergeCompetingConversationTx merges EVERY dependent table from compID into targetID
// checking every error and failing/rolling back on any conflicting message or draft (R2-06).
func mergeCompetingConversationTx(ctx context.Context, tx *sql.Tx, targetID, compID string) error {
	// Clear remote_id and dm_key on competing row before moving data so target can claim them.
	if _, err := tx.ExecContext(ctx, `
		UPDATE im_conversations SET remote_id = NULL, dm_key = NULL WHERE id = ?
	`, compID); err != nil {
		return err
	}

	// 1. Conversation members.
	if _, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO im_conversation_members (conversation_id, member_id, role, joined_at)
		SELECT ?, member_id, role, joined_at FROM im_conversation_members WHERE conversation_id = ?
	`, targetID, compID); err != nil {
		return err
	}

	// 2. Messages: inspect every competing message in topological order (top-level roots first,
	// thread replies second) so remapped duplicate roots resolve BEFORE comparing/reconciling
	// dependent replies against surviving messages (R5 P1-4).
	type compMsg struct {
		id          string
		remoteID    sql.NullString
		senderID    string
		clientMsgID string
		body        string
		rootID      sql.NullString
	}
	mrows, err := tx.QueryContext(ctx, `
		SELECT id, remote_id, sender_member_id, client_msg_id, body, root_id
		FROM im_messages
		WHERE conversation_id = ?
		ORDER BY CASE WHEN root_id IS NULL OR root_id = '' THEN 0 ELSE 1 END ASC, created_at ASC, rowid ASC
	`, compID)
	if err != nil {
		return err
	}
	var compMsgs []compMsg
	for mrows.Next() {
		var cm compMsg
		if err := mrows.Scan(&cm.id, &cm.remoteID, &cm.senderID, &cm.clientMsgID, &cm.body, &cm.rootID); err != nil {
			_ = mrows.Close()
			return err
		}
		compMsgs = append(compMsgs, cm)
	}
	if err := mrows.Err(); err != nil {
		_ = mrows.Close()
		return err
	}
	if err := mrows.Close(); err != nil {
		return err
	}

	remappedMsgIDs := make(map[string]string)
	affectedRoots := make(map[string]struct{})

	for _, cm := range compMsgs {
		effectiveRoot := ""
		if cm.rootID.Valid && cm.rootID.String != "" {
			effectiveRoot = cm.rootID.String
			if mapped, ok := remappedMsgIDs[effectiveRoot]; ok {
				effectiveRoot = mapped
			}
		}

		var existingID, existingBody string
		var existingRoot sql.NullString
		err := tx.QueryRowContext(ctx, `
			SELECT id, body, root_id FROM im_messages
			WHERE conversation_id = ? AND sender_member_id = ? AND client_msg_id = ?
		`, targetID, cm.senderID, cm.clientMsgID).Scan(&existingID, &existingBody, &existingRoot)
		if err == nil && existingID != "" {
			if existingBody != cm.body || existingRoot.String != effectiveRoot {
				return fmt.Errorf("im merge conflict: competing message %q collides with %q on (%s,%s,%s)",
					cm.id, existingID, targetID, cm.senderID, cm.clientMsgID)
			}
			// Identical duplicate: merge remote_id and ALL conversation-scoped message-bound
			// metadata (pins, later, receipts, wake intents, read cursors, thread replies,
			// reactions, drafts, thread hops) BEFORE deleting the duplicate row (P1-3, R5 P1-4, R5 P1-5).
			if err := mergeDuplicateMessageDepsTx(ctx, tx, targetID, compID, existingID, cm.id, cm.remoteID); err != nil {
				return err
			}
			remappedMsgIDs[cm.id] = existingID
			if effectiveRoot != "" {
				affectedRoots[effectiveRoot] = struct{}{}
			} else {
				affectedRoots[existingID] = struct{}{}
			}
			if _, err := tx.ExecContext(ctx, `DELETE FROM im_messages WHERE id = ?`, cm.id); err != nil {
				return err
			}
			continue
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_messages SET conversation_id = ?, root_id = ? WHERE id = ?
		`, targetID, nullIfEmpty(effectiveRoot), cm.id); err != nil {
			return err
		}
		if effectiveRoot != "" {
			affectedRoots[effectiveRoot] = struct{}{}
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_message_idempotency SET conversation_id = ? WHERE message_id = ?
		`, targetID, cm.id); err != nil {
			return err
		}
	}

	// Recompute reply_count / last_reply_at authoritatively on every surviving root touched
	// by duplicate/moved replies — clearing stale reply_count and last_reply_at when 0 replies survive (R6 P2-3).
	for rootID := range affectedRoots {
		var replyCount int
		var lastReplyAt sql.NullString
		if err := tx.QueryRowContext(ctx, `
			SELECT COUNT(1), MAX(created_at)
			FROM im_messages
			WHERE conversation_id = ? AND root_id = ?
		`, targetID, rootID).Scan(&replyCount, &lastReplyAt); err != nil {
			return err
		}
		if replyCount > 0 {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO im_message_meta (message_id, reply_count, last_reply_at)
				VALUES (?, ?, ?)
				ON CONFLICT(message_id) DO UPDATE SET
					reply_count = excluded.reply_count,
					last_reply_at = excluded.last_reply_at
			`, rootID, replyCount, lastReplyAt); err != nil {
				return err
			}
		} else {
			if _, err := tx.ExecContext(ctx, `
				UPDATE im_message_meta
				SET reply_count = 0, last_reply_at = NULL
				WHERE message_id = ?
			`, rootID); err != nil {
				return err
			}
		}
	}

	// 3. Drafts: fail & rollback if both rows have conflicting drafts for the same (conversation_id, root_id).
	drows, err := tx.QueryContext(ctx, `SELECT root_id, body, updated_at FROM im_drafts WHERE conversation_id = ?`, compID)
	if err != nil {
		return err
	}
	type compDraft struct {
		rootID    string
		body      string
		updatedAt string
	}
	var compDrafts []compDraft
	for drows.Next() {
		var d compDraft
		if err := drows.Scan(&d.rootID, &d.body, &d.updatedAt); err != nil {
			_ = drows.Close()
			return err
		}
		compDrafts = append(compDrafts, d)
	}
	if err := drows.Err(); err != nil {
		_ = drows.Close()
		return err
	}
	if err := drows.Close(); err != nil {
		return err
	}
	for _, d := range compDrafts {
		targetRoot := d.rootID
		if mapped, ok := remappedMsgIDs[targetRoot]; ok {
			targetRoot = mapped
		}
		var existingBody string
		err := tx.QueryRowContext(ctx, `SELECT body FROM im_drafts WHERE conversation_id = ? AND root_id = ?`, targetID, targetRoot).Scan(&existingBody)
		if err == nil {
			if existingBody != d.body {
				return fmt.Errorf("im merge conflict: competing draft for root %q differs", targetRoot)
			}
			if _, err := tx.ExecContext(ctx, `DELETE FROM im_drafts WHERE conversation_id = ? AND root_id = ?`, compID, d.rootID); err != nil {
				return err
			}
		} else if errors.Is(err, sql.ErrNoRows) {
			if _, err := tx.ExecContext(ctx, `UPDATE im_drafts SET conversation_id = ?, root_id = ? WHERE conversation_id = ? AND root_id = ?`, targetID, targetRoot, compID, d.rootID); err != nil {
				return err
			}
		} else {
			return err
		}
	}

	// 4. Recompute surviving conversation metadata (last_message_id, last_message_at, updated_at,
	// created_by_member_id, archived_at) across both conversations BEFORE deleting compID (R5 P2-3).
	var compUpdatedAt string
	if err := tx.QueryRowContext(ctx, `SELECT updated_at FROM im_conversations WHERE id = ?`, compID).Scan(&compUpdatedAt); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	var compCreatedBy string
	var compLastMsgID, compLastMsgAt, compArchivedAt sql.NullString
	var compPreserve int
	if err := tx.QueryRowContext(ctx, `
		SELECT created_by_member_id, last_message_id, last_message_at, archived_at, preserve_on_unenroll
		FROM im_conversation_meta WHERE conversation_id = ?
	`, compID).Scan(&compCreatedBy, &compLastMsgID, &compLastMsgAt, &compArchivedAt, &compPreserve); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if compLastMsgID.Valid {
		if mapped, ok := remappedMsgIDs[compLastMsgID.String]; ok {
			compLastMsgID.String = mapped
		}
	}

	// Authoritatively recompute last_message_id / last_message_at from the newest surviving
	// top-level message (root_id IS NULL OR root_id = '') so thread replies never override
	// top-level conversation preview metadata, while newer competing top-level messages win.
	var newestTopID, newestTopAt string
	topErr := tx.QueryRowContext(ctx, `
		SELECT id, created_at
		FROM im_messages
		WHERE conversation_id = ? AND (root_id IS NULL OR root_id = '')
		ORDER BY created_at DESC, rowid DESC
		LIMIT 1
	`, targetID).Scan(&newestTopID, &newestTopAt)
	if topErr != nil && !errors.Is(topErr, sql.ErrNoRows) {
		return topErr
	}
	if newestTopID != "" {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO im_conversation_meta (conversation_id, created_by_member_id, last_message_id, last_message_at, archived_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(conversation_id) DO UPDATE SET
				created_by_member_id = CASE WHEN im_conversation_meta.created_by_member_id <> '' THEN im_conversation_meta.created_by_member_id ELSE excluded.created_by_member_id END,
				last_message_id = excluded.last_message_id,
				last_message_at = excluded.last_message_at,
				archived_at = COALESCE(im_conversation_meta.archived_at, excluded.archived_at)
		`, targetID, compCreatedBy, newestTopID, newestTopAt, compArchivedAt); err != nil {
			return err
		}
	} else if compCreatedBy != "" || compLastMsgID.Valid || compLastMsgAt.Valid || compArchivedAt.Valid {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO im_conversation_meta (conversation_id, created_by_member_id, last_message_id, last_message_at, archived_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(conversation_id) DO UPDATE SET
				created_by_member_id = CASE WHEN im_conversation_meta.created_by_member_id <> '' THEN im_conversation_meta.created_by_member_id ELSE excluded.created_by_member_id END,
				last_message_id = CASE
					WHEN excluded.last_message_at IS NOT NULL AND (im_conversation_meta.last_message_at IS NULL OR excluded.last_message_at > im_conversation_meta.last_message_at)
					THEN excluded.last_message_id
					ELSE COALESCE(im_conversation_meta.last_message_id, excluded.last_message_id)
				END,
				last_message_at = CASE
					WHEN excluded.last_message_at IS NOT NULL AND (im_conversation_meta.last_message_at IS NULL OR excluded.last_message_at > im_conversation_meta.last_message_at)
					THEN excluded.last_message_at
					ELSE COALESCE(im_conversation_meta.last_message_at, excluded.last_message_at)
				END,
				archived_at = COALESCE(im_conversation_meta.archived_at, excluded.archived_at)
		`, targetID, compCreatedBy, compLastMsgID, compLastMsgAt, compArchivedAt); err != nil {
			return err
		}
	}

	maxUpdatedAt := compUpdatedAt
	if newestTopAt > maxUpdatedAt {
		maxUpdatedAt = newestTopAt
	}
	if compLastMsgAt.Valid && compLastMsgAt.String > maxUpdatedAt {
		maxUpdatedAt = compLastMsgAt.String
	}
	if maxUpdatedAt != "" {
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_conversations
			SET updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END
			WHERE id = ?
		`, maxUpdatedAt, maxUpdatedAt, targetID); err != nil {
			return err
		}
	}

	if compPreserve != 0 {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO im_conversation_meta (conversation_id, preserve_on_unenroll)
			VALUES (?, 1)
			ON CONFLICT(conversation_id) DO UPDATE SET preserve_on_unenroll = 1
		`, targetID); err != nil {
			return err
		}
	}

	// 5. Outbox, later, pins, read cursors, thread hops, wake intents, scope, and delete compID.
	moveStmts := []struct {
		sql  string
		args []any
	}{
		{`UPDATE im_outbox SET conversation_id = ? WHERE conversation_id = ?`, []any{targetID, compID}},
		{`UPDATE im_later_items SET conversation_id = ? WHERE conversation_id = ?`, []any{targetID, compID}},
		{`INSERT OR IGNORE INTO im_pins (conversation_id, message_id, pinned_by, pinned_at) SELECT ?, message_id, pinned_by, pinned_at FROM im_pins WHERE conversation_id = ?`, []any{targetID, compID}},
		{`DELETE FROM im_pins WHERE conversation_id = ?`, []any{compID}},
		{`INSERT INTO im_read_cursors (conversation_id, member_id, last_read_message_id, last_read_at, updated_at)
		  SELECT ?, member_id, last_read_message_id, last_read_at, updated_at FROM im_read_cursors WHERE conversation_id = ?
		  ON CONFLICT(conversation_id, member_id) DO UPDATE SET
		    last_read_message_id = excluded.last_read_message_id,
		    last_read_at = excluded.last_read_at,
		    updated_at = excluded.updated_at
		  WHERE (SELECT created_at, rowid FROM im_messages WHERE id = excluded.last_read_message_id AND conversation_id = im_read_cursors.conversation_id)
		      > (SELECT created_at, rowid FROM im_messages WHERE id = im_read_cursors.last_read_message_id AND conversation_id = im_read_cursors.conversation_id)`, []any{targetID, compID}},
		{`DELETE FROM im_read_cursors WHERE conversation_id = ?`, []any{compID}},
		{`INSERT INTO im_thread_hops (conversation_id, root_id, bot_hop_count, updated_at)
		  SELECT ?, root_id, bot_hop_count, updated_at FROM im_thread_hops WHERE conversation_id = ?
		  ON CONFLICT(conversation_id, root_id) DO UPDATE SET
		    bot_hop_count = CASE WHEN excluded.bot_hop_count > im_thread_hops.bot_hop_count THEN excluded.bot_hop_count ELSE im_thread_hops.bot_hop_count END,
		    updated_at = CASE WHEN excluded.updated_at > im_thread_hops.updated_at THEN excluded.updated_at ELSE im_thread_hops.updated_at END`, []any{targetID, compID}},
		{`DELETE FROM im_thread_hops WHERE conversation_id = ?`, []any{compID}},
		{`UPDATE im_wake_intents SET conversation_id = ? WHERE conversation_id = ?`, []any{targetID, compID}},
		{`UPDATE im_sync_receipts SET conversation_id = ? WHERE conversation_id = ?`, []any{targetID, compID}},
		{`DELETE FROM im_entity_scope WHERE entity_kind = 'conversation' AND entity_id = ?`, []any{compID}},
		{`DELETE FROM im_conversations WHERE id = ?`, []any{compID}},
	}
	for _, st := range moveStmts {
		if _, err := tx.ExecContext(ctx, st.sql, st.args...); err != nil {
			return err
		}
	}
	return nil
}

// mergeDuplicateMessageDepsTx migrates ALL conversation-scoped dependent rows (pins, later
// items, receipts, wake intents, read cursors, thread replies, message meta, reactions,
// drafts, thread hops, ID map) from a duplicate message dupMsgID in compConvID onto
// surviving message keepMsgID inside targetConvID BEFORE deleting dupMsgID.
// Every conversation-scoped remap is strictly constrained to compConvID (or compConvID/targetConvID)
// so rows belonging to unrelated conversations can NEVER be modified or migrated (R5 P1-5).
func mergeDuplicateMessageDepsTx(ctx context.Context, tx *sql.Tx, targetConvID, compConvID, keepMsgID, dupMsgID string, dupRemoteID sql.NullString) error {
	if dupRemoteID.Valid && dupRemoteID.String != "" {
		if _, err := tx.ExecContext(ctx, `UPDATE im_messages SET remote_id = NULL WHERE id = ?`, dupMsgID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE im_messages SET remote_id = COALESCE(remote_id, ?) WHERE id = ?`, dupRemoteID.String, keepMsgID); err != nil {
			return err
		}
		if dupRemoteID.String != keepMsgID {
			if _, err := tx.ExecContext(ctx, `
				DELETE FROM im_id_map WHERE entity_kind = 'message' AND (local_id = ? OR remote_id = ?)
			`, dupMsgID, dupRemoteID.String); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO im_id_map (entity_kind, local_id, remote_id) VALUES ('message', ?, ?)
				ON CONFLICT(entity_kind, local_id) DO UPDATE SET remote_id = excluded.remote_id
			`, keepMsgID, dupRemoteID.String); err != nil {
				return err
			}
		}
	}

	// Preserve pins scoped to compConvID (P1-3, R5 P1-5).
	if _, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO im_pins (conversation_id, message_id, pinned_by, pinned_at)
		SELECT ?, ?, pinned_by, pinned_at FROM im_pins WHERE conversation_id = ? AND message_id = ?
	`, targetConvID, keepMsgID, compConvID, dupMsgID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM im_pins WHERE conversation_id = ? AND message_id = ?`, compConvID, dupMsgID); err != nil {
		return err
	}

	// Preserve Later items scoped to compConvID (unique on message_id).
	var hasKeepLater int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM im_later_items WHERE message_id = ?`, keepMsgID).Scan(&hasKeepLater); err != nil {
		return err
	}
	if hasKeepLater == 0 {
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_later_items SET id = ?, conversation_id = ?, message_id = ? WHERE conversation_id = ? AND message_id = ?
		`, "later-"+keepMsgID, targetConvID, keepMsgID, compConvID, dupMsgID); err != nil {
			return err
		}
	} else {
		if _, err := tx.ExecContext(ctx, `DELETE FROM im_later_items WHERE conversation_id = ? AND message_id = ?`, compConvID, dupMsgID); err != nil {
			return err
		}
	}

	// Remap thread drafts strictly within compConvID (R4 P1-4, R5 P1-5).
	var draftBody, draftUpdatedAt string
	derr := tx.QueryRowContext(ctx, `
		SELECT body, updated_at FROM im_drafts WHERE conversation_id = ? AND root_id = ?
	`, compConvID, dupMsgID).Scan(&draftBody, &draftUpdatedAt)
	if derr == nil {
		var existingBody string
		qerr := tx.QueryRowContext(ctx, `
			SELECT body FROM im_drafts WHERE conversation_id = ? AND root_id = ?
		`, targetConvID, keepMsgID).Scan(&existingBody)
		if qerr == nil {
			if existingBody != draftBody {
				return fmt.Errorf("im merge conflict: competing thread draft for root %q differs", keepMsgID)
			}
			if _, err := tx.ExecContext(ctx, `
				DELETE FROM im_drafts WHERE conversation_id = ? AND root_id = ?
			`, compConvID, dupMsgID); err != nil {
				return err
			}
		} else if errors.Is(qerr, sql.ErrNoRows) {
			if _, err := tx.ExecContext(ctx, `
				UPDATE im_drafts SET conversation_id = ?, root_id = ?
				WHERE conversation_id = ? AND root_id = ?
			`, targetConvID, keepMsgID, compConvID, dupMsgID); err != nil {
				return err
			}
		} else {
			return qerr
		}
	} else if !errors.Is(derr, sql.ErrNoRows) {
		return derr
	}

	// Preserve thread hop counters strictly within compConvID (R4 P1-4, R5 P1-5).
	var hopCount, hopMax int
	var hopUpdated sql.NullString
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(1), COALESCE(MAX(bot_hop_count), 0), MAX(updated_at)
		FROM im_thread_hops WHERE conversation_id = ? AND root_id = ?
	`, compConvID, dupMsgID).Scan(&hopCount, &hopMax, &hopUpdated); err != nil {
		return err
	}
	if hopCount > 0 {
		upd := hopUpdated.String
		if upd == "" {
			upd = FormatTimestamp(time.Now())
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO im_thread_hops (conversation_id, root_id, bot_hop_count, updated_at)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(conversation_id, root_id) DO UPDATE SET
				bot_hop_count = CASE WHEN excluded.bot_hop_count > im_thread_hops.bot_hop_count THEN excluded.bot_hop_count ELSE im_thread_hops.bot_hop_count END,
				updated_at = CASE WHEN excluded.updated_at > im_thread_hops.updated_at THEN excluded.updated_at ELSE im_thread_hops.updated_at END
		`, targetConvID, keepMsgID, hopMax, upd); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			DELETE FROM im_thread_hops WHERE conversation_id = ? AND root_id = ?
		`, compConvID, dupMsgID); err != nil {
			return err
		}
	}

	// Preserve home_done markers referencing dupMsgID -> keepMsgID.
	if _, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO im_home_done (item_id, done, updated_at)
		SELECT ?, done, updated_at FROM im_home_done WHERE item_id = ?
	`, "home-"+keepMsgID, "home-"+dupMsgID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM im_home_done WHERE item_id = ?`, "home-"+dupMsgID); err != nil {
		return err
	}

	// Preserve receipts, receipt_meta, wake_intents, read cursors, thread replies, sync receipts, conversation_meta, and message_meta.
	stmts := []struct {
		sql  string
		args []any
	}{
		{`INSERT OR IGNORE INTO im_receipts (message_id, bot_member_id, phase, dispatch, queue_position, status_detail, updated_at) SELECT ?, bot_member_id, phase, dispatch, queue_position, status_detail, updated_at FROM im_receipts WHERE message_id = ?`, []any{keepMsgID, dupMsgID}},
		{`DELETE FROM im_receipts WHERE message_id = ?`, []any{dupMsgID}},
		{`INSERT OR IGNORE INTO im_receipt_meta (message_id, bot_member_id, is_remote, hop_count) SELECT ?, bot_member_id, is_remote, hop_count FROM im_receipt_meta WHERE message_id = ?`, []any{keepMsgID, dupMsgID}},
		{`DELETE FROM im_receipt_meta WHERE message_id = ?`, []any{dupMsgID}},
		{`UPDATE OR IGNORE im_wake_intents SET conversation_id = ?, message_id = ? WHERE conversation_id = ? AND message_id = ?`, []any{targetConvID, keepMsgID, compConvID, dupMsgID}},
		{`DELETE FROM im_wake_intents WHERE conversation_id = ? AND message_id = ?`, []any{compConvID, dupMsgID}},
		{`UPDATE im_read_cursors SET last_read_message_id = ? WHERE conversation_id IN (?, ?) AND last_read_message_id = ?`, []any{keepMsgID, compConvID, targetConvID, dupMsgID}},
		{`UPDATE im_conversation_meta SET last_message_id = ? WHERE conversation_id IN (?, ?) AND last_message_id = ?`, []any{keepMsgID, compConvID, targetConvID, dupMsgID}},
		{`UPDATE im_sync_receipts SET message_id = ? WHERE conversation_id IN (?, ?) AND message_id = ?`, []any{keepMsgID, compConvID, targetConvID, dupMsgID}},
		{`UPDATE im_sync_receipts SET root_id = ? WHERE conversation_id IN (?, ?) AND root_id = ?`, []any{keepMsgID, compConvID, targetConvID, dupMsgID}},
		{`UPDATE im_messages SET (broadcast_root_id, broadcast_reply_id) =
		  (SELECT broadcast_root_id, broadcast_reply_id FROM im_messages WHERE id = ?)
		  WHERE id = ? AND broadcast_root_id IS NULL`, []any{dupMsgID, keepMsgID}},
		{`UPDATE im_messages SET broadcast_root_id = ? WHERE broadcast_root_id = ?`, []any{keepMsgID, dupMsgID}},
		{`UPDATE im_messages SET broadcast_reply_id = ? WHERE broadcast_reply_id = ?`, []any{keepMsgID, dupMsgID}},
		{`UPDATE im_messages SET root_id = ? WHERE conversation_id IN (?, ?) AND root_id = ?`, []any{keepMsgID, compConvID, targetConvID, dupMsgID}},
		{`INSERT INTO im_message_meta (message_id, reply_count, last_reply_at, forward_json, server_seq)
		  SELECT ?, reply_count, last_reply_at, forward_json, server_seq FROM im_message_meta WHERE message_id = ?
		  ON CONFLICT(message_id) DO UPDATE SET
		    reply_count = CASE WHEN excluded.reply_count > im_message_meta.reply_count THEN excluded.reply_count ELSE im_message_meta.reply_count END,
		    last_reply_at = COALESCE(im_message_meta.last_reply_at, excluded.last_reply_at),
		    forward_json = COALESCE(im_message_meta.forward_json, excluded.forward_json),
		    server_seq = CASE WHEN excluded.server_seq > im_message_meta.server_seq THEN excluded.server_seq ELSE im_message_meta.server_seq END`, []any{keepMsgID, dupMsgID}},
		{`UPDATE im_messages
		  SET reactions_json = COALESCE((SELECT reactions_json FROM im_messages WHERE id = ? AND reactions_json <> '[]'), reactions_json)
		  WHERE id = ? AND reactions_json = '[]'`, []any{dupMsgID, keepMsgID}},
		{`DELETE FROM im_message_idempotency WHERE message_id = ?`, []any{dupMsgID}},
	}
	for _, st := range stmts {
		if _, err := tx.ExecContext(ctx, st.sql, st.args...); err != nil {
			return err
		}
	}
	return nil
}

// ResolveRemoteIDStrict resolves localID -> remoteID, explicitly distinguishing sql.ErrNoRows
// (unmapped -> returns localID, nil) from SQLite/context query errors (fail-closed -> returns
// "", err so outbox NEVER transmits a wrong local ID on DB read failure; R16-P1-4).
func (s *Store) LookupMappedRemoteID(ctx context.Context, kind, localID string) (string, error) {
	var remoteID string
	err := s.reader.QueryRowContext(ctx, `
		SELECT remote_id FROM im_id_map WHERE entity_kind = ? AND local_id = ?
	`, kind, localID).Scan(&remoteID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("im store: lookup mapped remote %s id %q: %w", kind, localID, err)
	}
	return remoteID, nil
}

func (s *Store) ResolveRemoteIDStrict(ctx context.Context, kind, localID string) (string, error) {
	var remoteID string
	err := s.reader.QueryRowContext(ctx, `
		SELECT remote_id FROM im_id_map WHERE entity_kind = ? AND local_id = ?
	`, kind, localID).Scan(&remoteID)
	if err == nil && remoteID != "" {
		return remoteID, nil
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("im store: resolve remote %s id %q (map): %w", kind, localID, err)
	}
	var q string
	switch kind {
	case "member":
		q = `SELECT COALESCE(remote_id, '') FROM im_members WHERE id = ?`
	case "conversation":
		q = `SELECT COALESCE(remote_id, '') FROM im_conversations WHERE id = ?`
	case "message":
		q = `SELECT COALESCE(remote_id, '') FROM im_messages WHERE id = ?`
	default:
		return localID, nil
	}
	err = s.reader.QueryRowContext(ctx, q, localID).Scan(&remoteID)
	if err == nil && remoteID != "" {
		return remoteID, nil
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("im store: resolve remote %s id %q (table): %w", kind, localID, err)
	}
	return localID, nil
}

func (s *Store) ResolveRemoteID(ctx context.Context, kind, localID string) string {
	id, err := s.ResolveRemoteIDStrict(ctx, kind, localID)
	if err != nil {
		return localID
	}
	return id
}

func (s *Store) ResolveLocalID(ctx context.Context, kind, remoteID string) string {
	var localID string
	err := s.reader.QueryRowContext(ctx, `
		SELECT local_id FROM im_id_map WHERE entity_kind = ? AND remote_id = ?
	`, kind, remoteID).Scan(&localID)
	if err == nil && localID != "" {
		return localID
	}
	return remoteID
}

func resolveLocalIDTx(ctx context.Context, tx *sql.Tx, kind, remoteID string) string {
	if remoteID == "" {
		return ""
	}
	var localID string
	if err := tx.QueryRowContext(ctx, `
		SELECT local_id FROM im_id_map WHERE entity_kind = ? AND remote_id = ?
	`, kind, remoteID).Scan(&localID); err == nil && localID != "" {
		return localID
	}
	switch kind {
	case "member":
		if err := tx.QueryRowContext(ctx, `SELECT id FROM im_members WHERE remote_id = ? LIMIT 1`, remoteID).Scan(&localID); err == nil && localID != "" {
			return localID
		}
	case "conversation":
		if err := tx.QueryRowContext(ctx, `SELECT id FROM im_conversations WHERE remote_id = ? LIMIT 1`, remoteID).Scan(&localID); err == nil && localID != "" {
			return localID
		}
	case "message":
		if err := tx.QueryRowContext(ctx, `SELECT id FROM im_messages WHERE remote_id = ? LIMIT 1`, remoteID).Scan(&localID); err == nil && localID != "" {
			return localID
		}
	}
	return remoteID
}

// --- Reactions ---

func (s *Store) GetReactions(ctx context.Context, conversationID, messageID string) ([]Reaction, error) {
	var raw string
	err := s.reader.QueryRowContext(ctx, `
		SELECT reactions_json FROM im_messages WHERE id = ? AND conversation_id = ?
	`, messageID, conversationID).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, NewHostError(HostErrNotFound, errors.New("message not found"))
	}
	if err != nil {
		return nil, err
	}
	var out []Reaction
	if err := json.Unmarshal([]byte(raw), &out); err != nil || out == nil {
		return []Reaction{}, nil
	}
	return out, nil
}

func (s *Store) ToggleReaction(ctx context.Context, conversationID, messageID, memberID, emoji string, on bool) ([]Reaction, error) {
	return s.ToggleReactionWithOutbox(ctx, conversationID, messageID, memberID, emoji, on, nil)
}

func (s *Store) ToggleReactionWithOutbox(ctx context.Context, conversationID, messageID, memberID, emoji string, on bool, outbox *OutboxItem) ([]Reaction, error) {
	if !ValidReactionEmoji(emoji) {
		return nil, NewHostError(HostErrInvalidArgument, nil)
	}
	var updated []Reaction
	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		var raw string
		err := tx.QueryRowContext(ctx, `
			SELECT reactions_json FROM im_messages WHERE id = ? AND conversation_id = ?
		`, messageID, conversationID).Scan(&raw)
		if errors.Is(err, sql.ErrNoRows) {
			return NewHostError(HostErrNotFound, errors.New("message not found"))
		}
		if err != nil {
			return err
		}
		var list []Reaction
		_ = json.Unmarshal([]byte(raw), &list)
		list = applyReactionDelta(list, memberID, emoji, on)
		encoded, err := json.Marshal(list)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_messages SET reactions_json = ? WHERE id = ? AND conversation_id = ?
		`, string(encoded), messageID, conversationID); err != nil {
			return err
		}
		if outbox != nil {
			if err := enqueueOutboxTx(ctx, tx, *outbox); err != nil {
				return err
			}
		}
		updated = list
		return nil
	})
	return updated, err
}

func applyReactionDelta(list []Reaction, memberID, emoji string, on bool) []Reaction {
	idx := -1
	for i, r := range list {
		if r.Emoji == emoji {
			idx = i
			break
		}
	}
	if on {
		if idx < 0 {
			list = append(list, Reaction{Emoji: emoji, MemberIDs: []string{memberID}})
		} else {
			found := false
			for _, m := range list[idx].MemberIDs {
				if m == memberID {
					found = true
					break
				}
			}
			if !found {
				list[idx].MemberIDs = append(list[idx].MemberIDs, memberID)
			}
		}
	} else if idx >= 0 {
		next := make([]string, 0, len(list[idx].MemberIDs))
		for _, m := range list[idx].MemberIDs {
			if m != memberID {
				next = append(next, m)
			}
		}
		if len(next) == 0 {
			list = append(list[:idx], list[idx+1:]...)
		} else {
			list[idx].MemberIDs = next
		}
	}
	if list == nil {
		return []Reaction{}
	}
	return list
}

// --- Pins ---

func (s *Store) PinMessage(ctx context.Context, conversationID, messageID, pinnedBy string) error {
	now := FormatTimestamp(time.Now())
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		var exists int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM im_messages WHERE id = ? AND conversation_id = ?`, messageID, conversationID).Scan(&exists); err != nil {
			return err
		}
		if exists == 0 {
			return NewHostError(HostErrNotFound, errors.New("message not found"))
		}
		_, err := tx.ExecContext(ctx, `
			INSERT INTO im_pins (conversation_id, message_id, pinned_by, pinned_at)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(conversation_id, message_id) DO NOTHING
		`, conversationID, messageID, pinnedBy, now)
		return err
	})
}

func (s *Store) UnpinMessage(ctx context.Context, conversationID, messageID string) error {
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			DELETE FROM im_pins WHERE conversation_id = ? AND message_id = ?
		`, conversationID, messageID)
		return err
	})
}

func (s *Store) ListPinnedMessages(ctx context.Context, conversationID string) ([]PinRecord, error) {
	rows, err := s.reader.QueryContext(ctx, `
		SELECT p.conversation_id, p.message_id, p.pinned_by, p.pinned_at,
		       m.id, m.remote_id, m.conversation_id, m.sender_member_id, m.root_id,
		       m.client_msg_id, m.body, m.mentions_json, m.sync_state, m.edited_at, m.created_at,
		       COALESCE(meta.reply_count, 0), meta.last_reply_at, meta.forward_json, COALESCE(meta.server_seq, 0),
		       COALESCE(m.broadcast_root_id, ''), COALESCE(m.broadcast_reply_id, '')
		FROM im_pins p
		JOIN im_messages m ON m.id = p.message_id
		LEFT JOIN im_message_meta meta ON meta.message_id = m.id
		WHERE p.conversation_id = ?
		ORDER BY p.pinned_at DESC
	`, conversationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []PinRecord{}
	for rows.Next() {
		var p PinRecord
		var msg Message
		var remoteID, rootID, editedAt, lastReplyAt, forwardJSON sql.NullString
		var mentionsJSON, syncStr string
		var serverSeq uint64
		if err := rows.Scan(
			&p.ConversationID, &p.MessageID, &p.PinnedBy, &p.PinnedAt,
			&msg.ID, &remoteID, &msg.ConversationID, &msg.SenderMemberID, &rootID,
			&msg.ClientMsgID, &msg.Body, &mentionsJSON, &syncStr, &editedAt, &msg.CreatedAt,
			&msg.ReplyCount, &lastReplyAt, &forwardJSON, &serverSeq, &msg.BroadcastRootID, &msg.BroadcastReplyID,
		); err != nil {
			return nil, err
		}
		hydrateMessageFields(&msg, remoteID, rootID, editedAt, lastReplyAt, forwardJSON, mentionsJSON, syncStr, serverSeq)
		p.Message = msg
		out = append(out, p)
	}
	return out, rows.Err()
}

func hydrateMessageFields(msg *Message, remoteID, rootID, editedAt, lastReplyAt, forwardJSON sql.NullString, mentionsJSON, syncStr string, serverSeq uint64) {
	if remoteID.Valid {
		msg.RemoteID = remoteID.String
	}
	if rootID.Valid && rootID.String != "" {
		v := rootID.String
		msg.RootID = &v
	}
	if editedAt.Valid && editedAt.String != "" {
		v := editedAt.String
		msg.EditedAt = &v
	}
	if lastReplyAt.Valid && lastReplyAt.String != "" {
		v := lastReplyAt.String
		msg.LastReplyAt = &v
	}
	msg.SyncState = SyncState(syncStr)
	msg.ServerSeq = serverSeq
	if err := json.Unmarshal([]byte(mentionsJSON), &msg.Mentions); err != nil || msg.Mentions == nil {
		msg.Mentions = []string{}
	}
	if forwardJSON.Valid && forwardJSON.String != "" {
		var card ForwardCard
		if json.Unmarshal([]byte(forwardJSON.String), &card) == nil {
			msg.Forward = &card
		}
	}
}

// --- Read Cursors ---

func upsertReadCursorTx(ctx context.Context, tx *sql.Tx, rc ReadCursor, lastMsgID, lastReadAt string) error {
	if err := ensureMemberStubTx(ctx, tx, rc.MemberID, ScopeLocal, ""); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `
		INSERT INTO im_read_cursors (conversation_id, member_id, last_read_message_id, last_read_at, updated_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(conversation_id, member_id) DO UPDATE SET
			last_read_message_id = excluded.last_read_message_id,
			last_read_at = excluded.last_read_at,
			updated_at = excluded.updated_at
	`, rc.ConversationID, rc.MemberID, lastMsgID, lastReadAt, rc.UpdatedAt)
	return err
}

func (s *Store) UpsertReadCursor(ctx context.Context, rc ReadCursor) (ReadCursor, error) {
	return s.MarkReadWithOutbox(ctx, rc, nil)
}

func (s *Store) getLatestReadCursor(ctx context.Context, conversationID string, memberIDs []string) (*ReadCursor, error) {
	ids := DedupStrings(memberIDs)
	if len(ids) == 0 {
		return nil, nil
	}
	args := make([]any, 0, len(ids)+1)
	args = append(args, conversationID)
	for _, id := range ids {
		args = append(args, id)
	}
	var rc ReadCursor
	var msgID, readAt string
	err := s.reader.QueryRowContext(ctx, `
		SELECT rc.conversation_id, rc.member_id, rc.last_read_message_id, rc.last_read_at, rc.updated_at
		FROM im_read_cursors rc
		LEFT JOIN im_messages m ON m.id = rc.last_read_message_id AND m.conversation_id = rc.conversation_id
		WHERE rc.conversation_id = ? AND rc.member_id IN (`+sqlPlaceholders(len(ids))+`)
		ORDER BY (m.id IS NOT NULL) DESC, COALESCE(m.created_at, '') DESC, COALESCE(m.rowid, 0) DESC, rc.updated_at DESC
		LIMIT 1
	`, args...).Scan(&rc.ConversationID, &rc.MemberID, &msgID, &readAt, &rc.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if msgID != "" {
		rc.LastReadMessageID = &msgID
	}
	if readAt != "" {
		rc.LastReadAt = &readAt
	}
	return &rc, nil
}

func (s *Store) GetReadCursor(ctx context.Context, conversationID, memberID string) (*ReadCursor, error) {
	var rc ReadCursor
	var msgID, readAt string
	err := s.reader.QueryRowContext(ctx, `
		SELECT conversation_id, member_id, last_read_message_id, last_read_at, updated_at
		FROM im_read_cursors
		WHERE conversation_id = ? AND member_id = ?
	`, conversationID, memberID).Scan(&rc.ConversationID, &rc.MemberID, &msgID, &readAt, &rc.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if msgID != "" {
		rc.LastReadMessageID = &msgID
	}
	if readAt != "" {
		rc.LastReadAt = &readAt
	}
	return &rc, nil
}

func (s *Store) ListReadCursors(ctx context.Context, conversationID string) ([]ReadCursor, error) {
	rows, err := s.reader.QueryContext(ctx, `
		SELECT conversation_id, member_id, last_read_message_id, last_read_at, updated_at
		FROM im_read_cursors
		WHERE conversation_id = ?
		ORDER BY updated_at DESC
	`, conversationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []ReadCursor{}
	for rows.Next() {
		var rc ReadCursor
		var msgID, readAt string
		if err := rows.Scan(&rc.ConversationID, &rc.MemberID, &msgID, &readAt, &rc.UpdatedAt); err != nil {
			return nil, err
		}
		if msgID != "" {
			v := msgID
			rc.LastReadMessageID = &v
		}
		if readAt != "" {
			v := readAt
			rc.LastReadAt = &v
		}
		out = append(out, rc)
	}
	return out, rows.Err()
}

// --- Receipts, Provenance Metadata & Durable FIFO Wake Intents (P1-12, R2-14) ---

func upsertReceiptTx(ctx context.Context, tx *sql.Tx, r Receipt, statusDetail string) error {
	now := FormatTimestamp(time.Now())
	if r.UpdatedAt == "" {
		r.UpdatedAt = now
	}
	var phase, dispatch, qPos any
	if r.Phase != nil {
		phase = string(*r.Phase)
	}
	if r.Dispatch != nil {
		dispatch = string(*r.Dispatch)
	}
	if r.QueuePosition != nil {
		qPos = *r.QueuePosition
	}
	if err := ensureMemberStubTx(ctx, tx, r.BotMemberID, ScopeLocal, ""); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `
		INSERT INTO im_receipts (message_id, bot_member_id, phase, dispatch, queue_position, status_detail, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(message_id, bot_member_id) DO UPDATE SET
			phase = CASE
				WHEN im_receipts.phase = 'done' AND excluded.phase = 'picked_up' THEN im_receipts.phase
				ELSE excluded.phase
			END,
			dispatch = CASE
				WHEN im_receipts.phase = 'done' AND excluded.phase = 'picked_up' THEN im_receipts.dispatch
				ELSE excluded.dispatch
			END,
			queue_position = CASE
				WHEN im_receipts.phase = 'done' AND excluded.phase = 'picked_up' THEN im_receipts.queue_position
				ELSE excluded.queue_position
			END,
			status_detail = CASE
				WHEN im_receipts.phase = 'done' AND excluded.phase = 'picked_up' THEN im_receipts.status_detail
				ELSE excluded.status_detail
			END,
			updated_at = excluded.updated_at
	`, r.MessageID, r.BotMemberID, phase, dispatch, qPos, statusDetail, r.UpdatedAt)
	return err
}

func upsertReceiptMetaTx(ctx context.Context, tx *sql.Tx, rm ReceiptMeta) error {
	isRem := 0
	if rm.IsRemote {
		isRem = 1
	}
	_, err := tx.ExecContext(ctx, `
		INSERT INTO im_receipt_meta (message_id, bot_member_id, is_remote, hop_count)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(message_id, bot_member_id) DO UPDATE SET
			is_remote = excluded.is_remote,
			hop_count = excluded.hop_count
	`, rm.MessageID, rm.BotMemberID, isRem, rm.HopCount)
	return err
}

func (s *Store) UpsertReceipt(ctx context.Context, r Receipt, statusDetail string) (Receipt, error) {
	if r.UpdatedAt == "" {
		r.UpdatedAt = FormatTimestamp(time.Now())
	}
	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		return upsertReceiptTx(ctx, tx, r, statusDetail)
	})
	return r, err
}

func (s *Store) UpsertReceiptWithMeta(ctx context.Context, r Receipt, statusDetail string, meta ReceiptMeta) (Receipt, error) {
	if r.UpdatedAt == "" {
		r.UpdatedAt = FormatTimestamp(time.Now())
	}
	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if err := upsertReceiptTx(ctx, tx, r, statusDetail); err != nil {
			return err
		}
		return upsertReceiptMetaTx(ctx, tx, meta)
	})
	return r, err
}

func (s *Store) GetReceiptMeta(ctx context.Context, messageID, botMemberID string) (ReceiptMeta, error) {
	var rm ReceiptMeta
	var isRem int
	err := s.reader.QueryRowContext(ctx, `
		SELECT message_id, bot_member_id, is_remote, hop_count
		FROM im_receipt_meta
		WHERE message_id = ? AND bot_member_id = ?
	`, messageID, botMemberID).Scan(&rm.MessageID, &rm.BotMemberID, &isRem, &rm.HopCount)
	if errors.Is(err, sql.ErrNoRows) {
		return ReceiptMeta{MessageID: messageID, BotMemberID: botMemberID}, nil
	}
	rm.IsRemote = isRem != 0
	return rm, err
}

func (s *Store) GetReceipt(ctx context.Context, messageID, botMemberID string) (*Receipt, error) {
	var r Receipt
	var phase, dispatch sql.NullString
	var qPos sql.NullInt64
	err := s.reader.QueryRowContext(ctx, `
		SELECT message_id, bot_member_id, phase, dispatch, queue_position, CASE WHEN dispatch = 'failed' THEN status_detail ELSE '' END, updated_at
		FROM im_receipts
		WHERE message_id = ? AND bot_member_id = ?
	`, messageID, botMemberID).Scan(&r.MessageID, &r.BotMemberID, &phase, &dispatch, &qPos, &r.StatusDetail, &r.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if phase.Valid && phase.String != "" {
		p := ReceiptPhase(phase.String)
		r.Phase = &p
	}
	if dispatch.Valid && dispatch.String != "" {
		d := DispatchState(dispatch.String)
		r.Dispatch = &d
	}
	if qPos.Valid {
		v := int(qPos.Int64)
		r.QueuePosition = &v
	}
	return &r, nil
}

func (s *Store) ListReceiptsForConversation(ctx context.Context, conversationID string) ([]Receipt, error) {
	return s.ListPageReceipts(ctx, conversationID, nil)
}

func (s *Store) ListPageReceipts(ctx context.Context, conversationID string, ids []string) ([]Receipt, error) {
	query := `
		SELECT r.message_id, r.bot_member_id, r.phase, r.dispatch, r.queue_position, CASE WHEN r.dispatch = 'failed' THEN r.status_detail ELSE '' END, r.updated_at
		FROM im_receipts r
		JOIN im_messages m ON m.id = r.message_id
		WHERE m.conversation_id = ?`
	args := []any{conversationID}
	if ids != nil {
		if len(ids) == 0 {
			return []Receipt{}, nil
		}
		query += " AND m.id IN (?" + strings.Repeat(",?", len(ids)-1) + ")"
		for _, id := range ids {
			args = append(args, id)
		}
	}
	rows, err := s.reader.QueryContext(ctx, query+" ORDER BY r.updated_at ASC,r.bot_member_id", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Receipt{}
	for rows.Next() {
		var r Receipt
		var phase, dispatch sql.NullString
		var qPos sql.NullInt64
		if err := rows.Scan(&r.MessageID, &r.BotMemberID, &phase, &dispatch, &qPos, &r.StatusDetail, &r.UpdatedAt); err != nil {
			return nil, err
		}
		if phase.Valid && phase.String != "" {
			p := ReceiptPhase(phase.String)
			r.Phase = &p
		}
		if dispatch.Valid && dispatch.String != "" {
			d := DispatchState(dispatch.String)
			r.Dispatch = &d
		}
		if qPos.Valid {
			v := int(qPos.Int64)
			r.QueuePosition = &v
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// ListWorkingBar returns active bot work-item chips strictly scoped to conversations
// visible to ownerMemberIDs in the active enrollment/local scope (P0-1).
func (s *Store) ListWorkingBar(ctx context.Context, ownerMemberIDs []string, activeEnrollmentID, conversationID string) ([]WorkingBarItem, error) {
	ids := DedupStrings(ownerMemberIDs)
	if len(ids) == 0 {
		return []WorkingBarItem{}, nil
	}
	ph := make([]string, len(ids))
	args := make([]any, 0, len(ids)+2)
	for i, id := range ids {
		ph[i] = "?"
		args = append(args, id)
	}
	scopeClause := `COALESCE(es.scope, 'local') = 'local'`
	if activeEnrollmentID != "" {
		scopeClause = `(COALESCE(es.scope, 'local') = 'local' OR (es.scope = 'company' AND es.enrollment_id = ?))`
		args = append(args, activeEnrollmentID)
	}

	query := `
		SELECT m.conversation_id, r.message_id, r.bot_member_id, mb.display_name, mb.is_local,
		       r.phase, r.dispatch, r.queue_position, r.status_detail, r.updated_at
		FROM im_receipts r
		JOIN im_messages m ON m.id = r.message_id
		JOIN im_members mb ON mb.id = r.bot_member_id
		LEFT JOIN im_entity_scope es ON es.entity_kind = 'conversation' AND es.entity_id = m.conversation_id
		WHERE (r.phase IN ('picked_up', 'thinking', 'working', 'delegating', 'needs_you')
		       OR r.dispatch IN ('queued', 'offline'))
		  AND EXISTS (
			SELECT 1 FROM im_conversation_members cm
			WHERE cm.conversation_id = m.conversation_id AND cm.member_id IN (` + strings.Join(ph, ",") + `)
		  )
		  AND ` + scopeClause
	if conversationID != "" {
		query += ` AND m.conversation_id = ?`
		args = append(args, conversationID)
	}
	query += ` ORDER BY r.updated_at DESC`

	rows, err := s.reader.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []WorkingBarItem{}
	for rows.Next() {
		var item WorkingBarItem
		var isLocalInt int
		var phase, dispatch sql.NullString
		var qPos sql.NullInt64
		if err := rows.Scan(
			&item.ConversationID, &item.MessageID, &item.BotMemberID,
			&item.BotDisplayName, &isLocalInt, &phase, &dispatch,
			&qPos, &item.StatusDetail, &item.UpdatedAt,
		); err != nil {
			return nil, err
		}
		item.IsLocal = isLocalInt != 0
		if phase.Valid && phase.String != "" {
			p := ReceiptPhase(phase.String)
			item.Phase = &p
		}
		if dispatch.Valid && dispatch.String != "" {
			d := DispatchState(dispatch.String)
			item.Dispatch = &d
		}
		if qPos.Valid {
			v := int(qPos.Int64)
			item.QueuePosition = &v
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

// Durable Per-Bot FIFO Wake Intents (R2-14).

func insertWakeIntentTx(ctx context.Context, tx *sql.Tx, wi WakeIntent) error {
	now := FormatTimestamp(time.Now())
	if wi.CreatedAt == "" {
		wi.CreatedAt = now
	}
	if wi.UpdatedAt == "" {
		wi.UpdatedAt = now
	}
	if wi.Status == "" {
		wi.Status = "pending"
	}
	isRem := 0
	if wi.IsRemote {
		isRem = 1
	}
	_, err := tx.ExecContext(ctx, `
		INSERT INTO im_wake_intents (
			id, enrollment_id, conversation_id, message_id, bot_member_id,
			local_bot_id, is_remote, hop_count, status, expires_at, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(message_id, bot_member_id) DO NOTHING
	`, wi.ID, wi.EnrollmentID, wi.ConversationID, wi.MessageID, wi.BotMemberID,
		wi.LocalBotID, isRem, wi.HopCount, wi.Status, wi.ExpiresAt, wi.CreatedAt, wi.UpdatedAt)
	return err
}

// ClaimNextWakeIntent claims the next pending wake intent for botMemberID without a process lease owner.
func (s *Store) ClaimNextWakeIntent(ctx context.Context, botMemberID string, now time.Time) (*WakeIntent, error) {
	return s.ClaimNextWakeIntentForLease(ctx, botMemberID, "", now)
}

// ClaimNextWakeIntentForLease atomically expires stale intents, selects the oldest pending
// wake intent for botMemberID, transitions it to `claimed`, binds lease_owner, clears
// dispatched_at, and increments attempts in ONE SQLite transaction (R2-14, P1-6).
func (s *Store) ClaimNextWakeIntentForLease(ctx context.Context, botMemberID, leaseOwner string, now time.Time) (*WakeIntent, error) {
	return s.ClaimNextWakeIntentFiltered(ctx, botMemberID, leaseOwner, false, now)
}

// HasPendingWakeIntent checks via s.reader whether any eligible pending wake intent
// exists for botMemberID so drainBotFIFO avoids acquiring SQLite's sole writer connection
// when no further pending intents remain.
func (s *Store) HasPendingWakeIntent(ctx context.Context, botMemberID string, skipCompany bool) (bool, error) {
	query := `
		SELECT 1 FROM im_wake_intents w
		WHERE w.bot_member_id = ? AND w.status = 'pending'
	`
	if skipCompany {
		query += `
		  AND w.enrollment_id = ''
		  AND NOT EXISTS (
			SELECT 1 FROM im_entity_scope es
			WHERE es.entity_kind = 'conversation' AND es.entity_id = w.conversation_id AND es.scope = 'company'
		  )
		`
	}
	query += ` LIMIT 1`
	var one int
	err := s.reader.QueryRowContext(ctx, query, botMemberID).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

// ClaimNextWakeIntentFiltered claims the next eligible pending wake intent for botMemberID.
// When skipCompany is true (e.g., during company unenroll teardown), company-scoped intents
// are excluded from claiming so shared per-bot FIFOs never strand company intents (R7 P1-5).
func (s *Store) ClaimNextWakeIntentFiltered(ctx context.Context, botMemberID, leaseOwner string, skipCompany bool, now time.Time) (*WakeIntent, error) {
	nowStr := FormatTimestamp(now)
	var claimed *WakeIntent
	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		// Expire any pending intents past expires_at.
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_wake_intents
			SET status = 'expired', updated_at = ?
			WHERE bot_member_id = ? AND status = 'pending' AND expires_at <= ?
		`, nowStr, botMemberID, nowStr); err != nil {
			return err
		}

		selectSQL := `
			SELECT w.id, w.enrollment_id, w.conversation_id, w.message_id, w.bot_member_id,
			       w.local_bot_id, w.is_remote, w.hop_count, w.status, w.expires_at, w.created_at, w.updated_at
			FROM im_wake_intents w
			WHERE w.bot_member_id = ? AND w.status = 'pending'
		`
		if skipCompany {
			selectSQL += `
			  AND w.enrollment_id = ''
			  AND NOT EXISTS (
				SELECT 1 FROM im_entity_scope es
				WHERE es.entity_kind = 'conversation' AND es.entity_id = w.conversation_id AND es.scope = 'company'
			  )
			`
		}
		selectSQL += ` ORDER BY w.created_at ASC, w.rowid ASC LIMIT 1`

		var wi WakeIntent
		var isRem int
		err := tx.QueryRowContext(ctx, selectSQL, botMemberID).Scan(
			&wi.ID, &wi.EnrollmentID, &wi.ConversationID, &wi.MessageID,
			&wi.BotMemberID, &wi.LocalBotID, &isRem, &wi.HopCount,
			&wi.Status, &wi.ExpiresAt, &wi.CreatedAt, &wi.UpdatedAt,
		)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		wi.IsRemote = isRem != 0
		wi.Status = "claimed"

		if _, err := tx.ExecContext(ctx, `
			UPDATE im_wake_intents SET status = 'claimed', updated_at = ? WHERE id = ?
		`, nowStr, wi.ID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO im_wake_intent_state (intent_id, attempts, lease_owner, claimed_at, dispatched_at)
			VALUES (?, 1, ?, ?, NULL)
			ON CONFLICT(intent_id) DO UPDATE SET
				attempts = im_wake_intent_state.attempts + 1,
				lease_owner = excluded.lease_owner,
				claimed_at = excluded.claimed_at,
				dispatched_at = NULL
		`, wi.ID, leaseOwner, nowStr); err != nil {
			return err
		}
		if err := tx.QueryRowContext(ctx, `SELECT attempts FROM im_wake_intent_state WHERE intent_id = ?`, wi.ID).Scan(&wi.Attempts); err != nil {
			return err
		}
		claimed = &wi
		return nil
	})
	return claimed, err
}

func leaseBelongsToInstance(leaseOwner, instanceID string) bool {
	if instanceID == "" || leaseOwner == "" {
		return false
	}
	return leaseOwner == instanceID || strings.HasPrefix(leaseOwner, instanceID+":")
}

func releaseClaimedWakeIntentTx(ctx context.Context, tx *sql.Tx, id string, expectedAttempt int, expectedLeaseOwner string) error {
	if strings.TrimSpace(expectedLeaseOwner) == "" {
		return errors.New("im wake release: non-empty expected lease owner is required")
	}
	nowStr := FormatTimestamp(time.Now())
	var status, leaseOwner string
	var attempts int
	var dispatchedAt sql.NullString
	err := tx.QueryRowContext(ctx, `
		SELECT w.status, COALESCE(st.attempts, 0), COALESCE(st.lease_owner, ''), st.dispatched_at
		FROM im_wake_intents w
		LEFT JOIN im_wake_intent_state st ON st.intent_id = w.id
		WHERE w.id = ?
	`, id).Scan(&status, &attempts, &leaseOwner, &dispatchedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if status != "claimed" || dispatchedAt.Valid {
		return nil
	}
	if expectedAttempt > 0 && attempts != expectedAttempt {
		return nil
	}
	// R15-P1-2 & R16-P2-1: Strict non-empty exact lease_owner CAS so an older deferred
	// release (or empty lease) can NEVER undo another active claim!
	if leaseOwner != expectedLeaseOwner {
		return nil
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE im_wake_intents SET status = 'pending', updated_at = ? WHERE id = ?
	`, nowStr, id); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE im_wake_intent_state
		SET attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
		    lease_owner = '',
		    claimed_at = NULL
		WHERE intent_id = ?
	`, id); err != nil {
		return err
	}
	return cascadeCoalescedReleaseTx(ctx, tx, id, expectedLeaseOwner, nowStr)
}

// ReleaseClaimedWakeIntentToPending atomically returns a pre-dispatch claimed intent back
// to 'pending' (restoring attempt_count and clearing lease_owner) if a pre-driver guard
// deferred execution before WakeBot was ever invoked (R7 P1-5, R15-P1-2, R16-P2-1).
func (s *Store) ReleaseClaimedWakeIntentToPending(ctx context.Context, id string, expectedAttempt int, expectedLeaseOwner string) error {
	if strings.TrimSpace(expectedLeaseOwner) == "" {
		return errors.New("im wake release: non-empty expected lease owner is required")
	}
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		return releaseClaimedWakeIntentTx(ctx, tx, id, expectedAttempt, expectedLeaseOwner)
	})
}

// ReleaseClaimedWakeIntentIfNoArtifactCtx atomically serializes full unified ledger
// inspection (filename + body + .tmp + .dispatching + unreadable/ambiguous) under the
// wake ledger per-intent lock and OS flock WITH the SQLite release transaction (and
// re-checks inside the SQLite write tx after acquiring SQLite's writer connection),
// rejecting empty expectedLeaseOwner unconditionally (R15-P1-2..P1-4, R16-P2-1).
func (s *Store) ReleaseClaimedWakeIntentIfNoArtifactCtx(ctx context.Context, id string, expectedAttempt int, expectedLeaseOwner string) (bool, error) {
	if strings.TrimSpace(expectedLeaseOwner) == "" {
		return false, errors.New("im wake release: non-empty expected lease owner is required")
	}
	if s.wakeAcks == nil {
		return false, s.ReleaseClaimedWakeIntentToPending(ctx, id, expectedAttempt, expectedLeaseOwner)
	}
	return s.wakeAcks.WithNoArtifactGuardCtx(ctx, id, func(recheck func() (bool, error)) error {
		return s.withWriteTx(ctx, func(tx *sql.Tx) error {
			hasArt, rerr := recheck()
			if rerr != nil {
				return rerr
			}
			if hasArt {
				return nil
			}
			return releaseClaimedWakeIntentTx(ctx, tx, id, expectedAttempt, expectedLeaseOwner)
		})
	})
}

// CompleteClaimedWakeIntentForLease atomically transitions an undispatched claimed intent
// to a terminal status (e.g., "failed" for inactive bot / missing entity / non-member)
// strictly bound to its exact (expectedAttempt, expectedLeaseOwner) claim identity so
// deferred early-terminal retries can never overwrite a newer claim (R16-P1-2, R16-P2-1).
func (s *Store) CompleteClaimedWakeIntentForLease(ctx context.Context, id string, expectedAttempt int, expectedLeaseOwner string, status string) error {
	if strings.TrimSpace(expectedLeaseOwner) == "" {
		return errors.New("im wake complete: non-empty expected lease owner is required")
	}
	nowStr := FormatTimestamp(time.Now())
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		var curStatus, curLease string
		var curAttempts int
		var dispatchedAt sql.NullString
		err := tx.QueryRowContext(ctx, `
			SELECT w.status, COALESCE(st.attempts, 0), COALESCE(st.lease_owner, ''), st.dispatched_at
			FROM im_wake_intents w
			LEFT JOIN im_wake_intent_state st ON st.intent_id = w.id
			WHERE w.id = ?
		`, id).Scan(&curStatus, &curAttempts, &curLease, &dispatchedAt)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if curStatus != "claimed" || dispatchedAt.Valid {
			return nil
		}
		if expectedAttempt > 0 && curAttempts != expectedAttempt {
			return nil
		}
		if curLease != expectedLeaseOwner {
			return nil
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_wake_intents SET status = ?, updated_at = ? WHERE id = ? AND status = 'claimed'
		`, status, nowStr, id); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_wake_intent_state SET completed_at = ? WHERE intent_id = ?
		`, nowStr, id); err != nil {
			return err
		}
		return cascadeCoalescedCompleteTx(ctx, tx, id, expectedLeaseOwner, status, nowStr)
	})
}

// MarkWakeIntentAmbiguous transitions a claimed intent into 'ambiguous' so recovery
// fails closed (never replaying attempt 2 blindly) when its sidecar ack is corrupted,
// truncated, unreadable, incomplete, or temp-only (R8 P1-3, P1-4).
func (s *Store) MarkWakeIntentAmbiguous(ctx context.Context, id string) error {
	return s.MarkWakeIntentAmbiguousExcludingLease(ctx, id, "")
}

// MarkWakeIntentAmbiguousExcludingLease transitions a claimed or contradictory pending intent
// into 'ambiguous' UNLESS it is actively claimed by excludeLeaseOwner (protecting a running
// service's own live WakeBot claim from being downgraded by concurrent/startup recovery;
// R9-P1-6, R12-P1-2, R12-P1-5).
func (s *Store) MarkWakeIntentAmbiguousExcludingLease(ctx context.Context, id, excludeLeaseOwner string) error {
	if !ValidateEntityID(id) {
		return nil
	}
	nowStr := FormatTimestamp(time.Now())
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			UPDATE im_wake_intents SET status = 'ambiguous', updated_at = ?
			WHERE id = ? AND status IN ('claimed', 'pending')
			  AND NOT (
				status = 'claimed' AND EXISTS (
					SELECT 1 FROM im_wake_intent_state st
					WHERE st.intent_id = im_wake_intents.id
					  AND ? <> ''
					  AND (st.lease_owner = ? OR SUBSTR(st.lease_owner, 1, LENGTH(?) + 1) = (? || ':'))
				)
			  )
		`, nowStr, id, excludeLeaseOwner, excludeLeaseOwner, excludeLeaseOwner, excludeLeaseOwner)
		return err
	})
}

// ReconcileDurableWakeAcks replays crash-durable post-dispatch ack files on disk into
// SQLite BEFORE RecoverStrandedWakeIntents runs (R7 P1-2, R8 P1-3..P1-6, R9-P1-3..P1-8, R9-P2-1).
func (s *Store) ReconcileDurableWakeAcks(ctx context.Context) (int, error) {
	return s.ReconcileDurableWakeAcksForLease(ctx, "")
}

// ReconcileDurableWakeAcksForLease reconciles crash-durable post-dispatch ack files on disk
// into SQLite while preserving active live claims belonging to currentLeaseOwner (R9-P1-6):
//   - Directory-level failures (DirSafe=false: symlinked/unreadable ledger dir) return immediately
//     so RecoverStrandedWakeIntents fails closed without replaying any claimed intent.
//   - Leaf symlinks / non-regular entries surface ErrUnsafeAckPath while still isolating the
//     affected intent and reconciling unrelated valid acks (R9-P2-1).
//   - Per-file damaged/incomplete/renamed/temp/dispatching artifacts protect ALL filename- and
//     body-referenced intent IDs (R9-P1-5) without downgrading currentLeaseOwner's live .dispatching.
//   - Valid acks distinguish persisted, superseded (DeleteAckOnly — never deletes a newer
//     .dispatching marker; R9-P1-3), unresolved identity mismatch (marked ambiguous & preserved
//     on disk; R9-P1-4), and transient SQLite DB errors (NOT marked ambiguous, NOT deleted,
//     surfaced so retry succeeds once SQLite recovers; R9-P1-7).
func (s *Store) ReconcileDurableWakeAcksForLease(ctx context.Context, currentLeaseOwner string) (int, error) {
	if s.wakeAcks == nil || !s.wakeAcks.enabled() {
		return 0, nil
	}
	insp, inspectErr := s.wakeAcks.InspectCtx(ctx)
	if inspectErr != nil && !insp.DirSafe {
		return 0, inspectErr
	}

	var unidentifiableErr error
	for _, amb := range insp.Ambiguous {
		// R9-P1-6 & R15-P1-2: Never downgrade the live running service's own active .dispatching claim!
		if currentLeaseOwner != "" && amb.Parsed && leaseBelongsToInstance(amb.LeaseOwner, currentLeaseOwner) && strings.HasSuffix(amb.Filename, ".dispatching") {
			continue
		}
		if len(amb.IntentIDs) > 0 {
			for _, id := range amb.IntentIDs {
				if merr := s.MarkWakeIntentAmbiguousExcludingLease(ctx, id, currentLeaseOwner); merr != nil {
					return 0, merr
				}
			}
		} else if unidentifiableErr == nil {
			unidentifiableErr = fmt.Errorf("im wake ack: unidentifiable damaged ledger entry %q (%s)", amb.Filename, amb.Reason)
		}
	}

	reconciled := 0
	var firstDBErr error
	for _, ack := range insp.Valid {
		dispAt, perr := ParseTimestamp(ack.DispatchedAt)
		if perr != nil {
			if merr := s.MarkWakeIntentAmbiguousExcludingLease(ctx, ack.IntentID, currentLeaseOwner); merr != nil {
				if firstDBErr == nil {
					firstDBErr = merr
				}
			}
			continue
		}
		fres, ferr := s.finalizeWakeIntentInternal(
			ctx,
			ack.IntentID,
			ack.Attempt,
			ack.LeaseOwner,
			ack.EnrollmentID,
			ack.ConversationID,
			currentLeaseOwner,
			true,
			true,
			ack.Status,
			ack.Dispatched,
			dispAt,
			ack.Receipt,
			ack.StatusDetail,
			ack.Meta,
		)
		if ferr != nil {
			// R9-P1-7: Genuine SQLite/DB error during finalization of a validated ack.
			// Do NOT mutate the valid claimed intent to 'ambiguous' and do NOT delete the
			// valid ack artifact so a retry after SQLite recovery cleanly finalizes it!
			if firstDBErr == nil {
				firstDBErr = ferr
			}
			continue
		}
		var digestPtr *[32]byte
		if d, ok := insp.ValidDigests[ack.IntentID]; ok {
			dCopy := d
			digestPtr = &dCopy
		}
		if fres.Persisted {
			reconciled++
			// R10-P1-1: Only unlink files matching exact observed digest + (attempt, lease)!
			_ = s.wakeAcks.DeleteMatchingCtx(ctx, ack.IntentID, ack.Attempt, ack.LeaseOwner, digestPtr)
			continue
		}
		if fres.Superseded {
			// R9-P1-3 & R10-P1-1: Only delete the exact observed superseded .json ack;
			// NEVER delete a newer replacement ack or newer .dispatching marker!
			_ = s.wakeAcks.DeleteAckMatchingCtx(ctx, ack.IntentID, ack.Attempt, ack.LeaseOwner, digestPtr)
			continue
		}
		if fres.Ambiguous || fres.Mismatch {
			// R9-P1-4, R10-P1-4 & R10-P1-5: Unresolved mismatch (already transitioned to
			// 'ambiguous' atomically inside finalizeWakeIntentInternal) or previously marked
			// 'ambiguous' intent — preserve sidecar ack evidence across repeated recovery passes!
			continue
		}
	}
	if firstDBErr != nil {
		return reconciled, firstDBErr
	}
	if inspectErr != nil {
		return reconciled, inspectErr
	}
	if unidentifiableErr != nil {
		return reconciled, unidentifiableErr
	}
	return reconciled, nil
}

// MarkWakeIntentDispatched records durably that BotWakeDriver was invoked for this intent,
// distinguishing post-dispatch completion failures (which must not double-wake; R2-14)
// from pre-dispatch crashes (which must be recovered on restart; P1-6).
func (s *Store) MarkWakeIntentDispatched(ctx context.Context, id string, now time.Time) error {
	nowStr := FormatTimestamp(now)
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO im_wake_intent_state (intent_id, attempts, dispatched_at)
			VALUES (?, 1, ?)
			ON CONFLICT(intent_id) DO UPDATE SET dispatched_at = excluded.dispatched_at
		`, id, nowStr)
		return err
	})
}

// RecoverStrandedWakeIntents first reconciles any crash-durable post-dispatch acks on disk
// (R7 P1-2, R9-P1-6) and then recovers pre-dispatch claimed intents owned by previous/dead process
// instances (status='claimed' AND dispatched_at IS NULL AND lease_owner != currentLeaseOwner)
// back to 'pending' (or 'expired' if past expires_at) so restarts never strand intents (P1-6).
func (s *Store) RecoverStrandedWakeIntents(ctx context.Context, currentLeaseOwner string, now time.Time) (int, error) {
	if _, err := s.ReconcileDurableWakeAcksForLease(ctx, currentLeaseOwner); err != nil {
		return 0, err
	}
	nowStr := FormatTimestamp(now)
	var recovered int
	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		// 1. Expire stranded pre-dispatch claimed intents past expires_at.
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_wake_intents
			SET status = 'expired', updated_at = ?
			WHERE status = 'claimed'
			  AND expires_at <= ?
			  AND id IN (
				SELECT w.id FROM im_wake_intents w
				LEFT JOIN im_wake_intent_state st ON st.intent_id = w.id
				WHERE w.status = 'claimed'
				  AND st.dispatched_at IS NULL
				  AND (COALESCE(st.lease_owner, '') = '' OR (? = '' OR (st.lease_owner <> ? AND SUBSTR(st.lease_owner, 1, LENGTH(?) + 1) <> (? || ':'))))
			  )
		`, nowStr, nowStr, currentLeaseOwner, currentLeaseOwner, currentLeaseOwner, currentLeaseOwner); err != nil {
			return err
		}

		// 2. Re-queue unexpired pre-dispatch claimed intents from dead/prior instances back to pending.
		res, err := tx.ExecContext(ctx, `
			UPDATE im_wake_intents
			SET status = 'pending', updated_at = ?
			WHERE status = 'claimed'
			  AND expires_at > ?
			  AND id IN (
				SELECT w.id FROM im_wake_intents w
				LEFT JOIN im_wake_intent_state st ON st.intent_id = w.id
				WHERE w.status = 'claimed'
				  AND st.dispatched_at IS NULL
				  AND (COALESCE(st.lease_owner, '') = '' OR (? = '' OR (st.lease_owner <> ? AND SUBSTR(st.lease_owner, 1, LENGTH(?) + 1) <> (? || ':'))))
			  )
		`, nowStr, nowStr, currentLeaseOwner, currentLeaseOwner, currentLeaseOwner, currentLeaseOwner)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			recovered = int(n)
		}
		// Clean up any stale coalesce links for intents that are no longer claimed.
		if _, err := tx.ExecContext(ctx, `
			DELETE FROM im_wake_intent_coalesce
			WHERE child_intent_id IN (SELECT id FROM im_wake_intents WHERE status <> 'claimed')
			   OR primary_intent_id IN (SELECT id FROM im_wake_intents WHERE status <> 'claimed')
		`); err != nil {
			return err
		}
		return nil
	})
	return recovered, err
}

// RequeueWakeIntentForRetry durably re-arms an existing failed intent (or creates one if
// missing for legacy receipts) while strictly preserving original expires_at, is_remote,
// and hop_count provenance (R2-14). Rejects retry if original expiry has already elapsed.
func (s *Store) RequeueWakeIntentForRetry(ctx context.Context, messageID, botMemberID, convID, localBotID, enrollmentID string, isRemote bool, hopCount int, now time.Time) (WakeIntent, error) {
	nowStr := FormatTimestamp(now)
	var out WakeIntent
	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		var wi WakeIntent
		var isRem int
		err := tx.QueryRowContext(ctx, `
			SELECT id, enrollment_id, conversation_id, message_id, bot_member_id,
			       local_bot_id, is_remote, hop_count, status, expires_at, created_at, updated_at
			FROM im_wake_intents
			WHERE message_id = ? AND bot_member_id = ?
		`, messageID, botMemberID).Scan(
			&wi.ID, &wi.EnrollmentID, &wi.ConversationID, &wi.MessageID,
			&wi.BotMemberID, &wi.LocalBotID, &isRem, &wi.HopCount,
			&wi.Status, &wi.ExpiresAt, &wi.CreatedAt, &wi.UpdatedAt,
		)
		if errors.Is(err, sql.ErrNoRows) {
			wi = WakeIntent{
				ID:             newPrefixedID("wake"),
				EnrollmentID:   enrollmentID,
				ConversationID: convID,
				MessageID:      messageID,
				BotMemberID:    botMemberID,
				LocalBotID:     localBotID,
				IsRemote:       isRemote,
				HopCount:       hopCount,
				Status:         "pending",
				ExpiresAt:      FormatTimestamp(now.Add(TriggerStaleTTL)),
				CreatedAt:      nowStr,
				UpdatedAt:      nowStr,
			}
			if err := insertWakeIntentTx(ctx, tx, wi); err != nil {
				return err
			}
			out = wi
			return nil
		}
		if err != nil {
			return err
		}
		wi.IsRemote = isRem != 0
		// R7 P1-3 & R8 P1-3: Reject concurrent retry admission while an earlier attempt is
		// still claimed/in-flight, pending, or ambiguous (uncertain delivery state).
		if wi.Status == "claimed" || wi.Status == "pending" || wi.Status == "ambiguous" {
			return NewHostError(HostErrBusy, errors.New("wake intent is already in flight, pending, or ambiguous"))
		}
		if exp, perr := ParseTimestamp(wi.ExpiresAt); perr == nil && !exp.After(now) {
			_, _ = tx.ExecContext(ctx, `UPDATE im_wake_intents SET status = 'expired', updated_at = ? WHERE id = ?`, nowStr, wi.ID)
			return NewHostError(HostErrInvalidArgument, errors.New("wake intent has expired"))
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_wake_intents SET status = 'pending', updated_at = ? WHERE id = ? AND status NOT IN ('claimed', 'pending', 'ambiguous')
		`, nowStr, wi.ID); err != nil {
			return err
		}
		wi.Status = "pending"
		out = wi
		return nil
	})
	return out, err
}

func (s *Store) CompleteWakeIntent(ctx context.Context, id, status string) error {
	now := FormatTimestamp(time.Now())
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_wake_intents SET status = ?, updated_at = ? WHERE id = ?
		`, status, now, id); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `
			INSERT INTO im_wake_intent_state (intent_id, attempts, completed_at)
			VALUES (?, 1, ?)
			ON CONFLICT(intent_id) DO UPDATE SET completed_at = excluded.completed_at
		`, id, now)
		return err
	})
}

// WakeFinalizeResult captures the exact outcome of transactional wake finalization,
// distinguishing persisted commits, legitimately superseded terminal/newer-attempt rows,
// previously ambiguous rows (whose evidence must be preserved; R10-P1-4), and unresolved
// identity mismatches on an active claimed intent (R9-P1-4, R9-P1-8, R10-P1-5).
type WakeFinalizeResult struct {
	Receipt        Receipt
	ResolvedConvID string
	Persisted      bool
	Superseded     bool
	Ambiguous      bool
	Mismatch       bool
}

// FinalizeWakeIntent atomically commits dispatched_at, receipt + receipt_meta, and terminal
// wake intent status + completed_at in ONE SQLite transaction (R6 P1-2).
// Kept for compatibility; callers needing attempt/lease CAS MUST use FinalizeWakeIntentForAttempt
// or FinalizeWakeIntentStrict.
func (s *Store) FinalizeWakeIntent(ctx context.Context, id, status string, dispatched bool, dispatchedAt time.Time, r Receipt, statusDetail string, meta ReceiptMeta) (Receipt, bool, error) {
	res, err := s.finalizeWakeIntentInternal(ctx, id, 0, "", "", "", "", false, false, status, dispatched, dispatchedAt, r, statusDetail, meta)
	return res.Receipt, res.Persisted, err
}

// FinalizeWakeIntentForAttempt atomically finalizes a claimed wake intent using strict
// transactional compare-and-set on (status='claimed', attempts=expectedAttempt > 0,
// lease_owner=expectedLeaseOwner != "", message_id, bot_member_id) so a stale or
// zero-attempt/empty-lease finalizer can NEVER overwrite a newer retry (R7 P1-3, R8 P1-5).
func (s *Store) FinalizeWakeIntentForAttempt(ctx context.Context, id string, expectedAttempt int, expectedLeaseOwner string, status string, dispatched bool, dispatchedAt time.Time, r Receipt, statusDetail string, meta ReceiptMeta) (Receipt, bool, bool, error) {
	res, err := s.finalizeWakeIntentInternal(ctx, id, expectedAttempt, expectedLeaseOwner, "", "", "", true, false, status, dispatched, dispatchedAt, r, statusDetail, meta)
	return res.Receipt, res.Persisted, res.Superseded || res.Mismatch || res.Ambiguous, err
}

// FinalizeWakeIntentStrict enforces full strict CAS including positive attempt, non-empty
// lease_owner, and matching persisted (enrollment_id, conversation_id, message_id,
// bot_member_id) identities — allowing canonical conversation/message merge remaps while
// rejecting unremapped identity mismatches (R8 P1-4, P1-5, R9-P1-4, R9-P1-8, R10-P1-5).
func (s *Store) FinalizeWakeIntentStrict(ctx context.Context, id string, expectedAttempt int, expectedLeaseOwner, expectedEnrollmentID, expectedConversationID, status string, dispatched bool, dispatchedAt time.Time, r Receipt, statusDetail string, meta ReceiptMeta) (Receipt, bool, bool, error) {
	res, err := s.finalizeWakeIntentInternal(ctx, id, expectedAttempt, expectedLeaseOwner, expectedEnrollmentID, expectedConversationID, "", true, true, status, dispatched, dispatchedAt, r, statusDetail, meta)
	return res.Receipt, res.Persisted, res.Superseded || res.Mismatch || res.Ambiguous, err
}

// FinalizeWakeIntentStrictDetailed enforces the same full strict CAS + canonical merge remap
// check as FinalizeWakeIntentStrict while separating Superseded, Ambiguous, and Mismatch
// outcomes, transactionally marking unresolved mismatches 'ambiguous', and returning the
// canonical surviving conversation ID (R9-P1-4, R9-P1-8, R10-P1-4, R10-P1-5).
func (s *Store) FinalizeWakeIntentStrictDetailed(ctx context.Context, id string, expectedAttempt int, expectedLeaseOwner, expectedEnrollmentID, expectedConversationID, status string, dispatched bool, dispatchedAt time.Time, r Receipt, statusDetail string, meta ReceiptMeta) (WakeFinalizeResult, error) {
	return s.finalizeWakeIntentInternal(ctx, id, expectedAttempt, expectedLeaseOwner, expectedEnrollmentID, expectedConversationID, "", true, true, status, dispatched, dispatchedAt, r, statusDetail, meta)
}

func isCanonicalConversationMergeTx(ctx context.Context, tx *sql.Tx, survivingConvID, originalConvID string) (bool, error) {
	if survivingConvID == "" || originalConvID == "" {
		return false, nil
	}
	if survivingConvID == originalConvID {
		return true, nil
	}
	var mapped int
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(1) FROM im_conversations WHERE id = ? AND remote_id = ?
	`, survivingConvID, originalConvID).Scan(&mapped); err != nil {
		return false, err
	}
	if mapped > 0 {
		return true, nil
	}
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(1) FROM im_id_map
		WHERE entity_kind = 'conversation'
		  AND ((local_id = ? AND remote_id = ?) OR (local_id = ? AND remote_id = ?))
	`, survivingConvID, originalConvID, originalConvID, survivingConvID).Scan(&mapped); err != nil {
		return false, err
	}
	return mapped > 0, nil
}

func isCanonicalMessageMergeTx(ctx context.Context, tx *sql.Tx, survivingMsgID, originalMsgID string) (bool, error) {
	if survivingMsgID == "" || originalMsgID == "" {
		return false, nil
	}
	if survivingMsgID == originalMsgID {
		return true, nil
	}
	var mapped int
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(1) FROM im_messages WHERE id = ? AND remote_id = ?
	`, survivingMsgID, originalMsgID).Scan(&mapped); err != nil {
		return false, err
	}
	if mapped > 0 {
		return true, nil
	}
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(1) FROM im_id_map
		WHERE entity_kind = 'message'
		  AND ((local_id = ? AND remote_id = ?) OR (local_id = ? AND remote_id = ?))
	`, survivingMsgID, originalMsgID, originalMsgID, survivingMsgID).Scan(&mapped); err != nil {
		return false, err
	}
	return mapped > 0, nil
}

func (s *Store) finalizeWakeIntentInternal(ctx context.Context, id string, expectedAttempt int, expectedLeaseOwner, expectedEnrollmentID, expectedConversationID, excludeLeaseOwner string, requireStrictCAS, checkConvAndEnr bool, status string, dispatched bool, dispatchedAt time.Time, r Receipt, statusDetail string, meta ReceiptMeta) (WakeFinalizeResult, error) {
	out := WakeFinalizeResult{Receipt: r}
	if requireStrictCAS && (expectedAttempt <= 0 || strings.TrimSpace(expectedLeaseOwner) == "") {
		return out, errors.New("im wake finalize: positive attempt and non-empty lease_owner are required")
	}
	if !ValidateEntityID(r.MessageID) || !ValidateEntityID(r.BotMemberID) {
		return out, errors.New("im wake finalize: valid message_id and bot_member_id are required")
	}
	now := FormatTimestamp(time.Now())
	if r.UpdatedAt == "" {
		r.UpdatedAt = now
	}
	dispStr := FormatTimestamp(dispatchedAt)
	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		var curStatus, curEnr, curConv, curMsg, curBot, curLease string
		var curAttempts, curIsRemoteInt, curHopCount int
		err := tx.QueryRowContext(ctx, `
			SELECT w.status, w.enrollment_id, w.conversation_id, w.message_id, w.bot_member_id,
			       w.is_remote, w.hop_count,
			       COALESCE(st.attempts, 0), COALESCE(st.lease_owner, '')
			FROM im_wake_intents w
			LEFT JOIN im_wake_intent_state st ON st.intent_id = w.id
			WHERE w.id = ?
		`, id).Scan(&curStatus, &curEnr, &curConv, &curMsg, &curBot, &curIsRemoteInt, &curHopCount, &curAttempts, &curLease)
		if errors.Is(err, sql.ErrNoRows) {
			out.Superseded = true
			return nil
		}
		if err != nil {
			return err
		}
		// R10-P1-4: Never classify an unresolved 'ambiguous' intent as superseded so its
		// sidecar acknowledgment evidence is preserved across repeated recovery passes!
		if curStatus == "ambiguous" {
			out.Ambiguous = true
			return nil
		}
		// R12-P1-2: A 'pending' SQLite row coexisting with a valid on-disk acknowledgment
		// (or a terminal row with attempts < expectedAttempt) is contradictory, NEVER superseded!
		// Quarantine the row to 'ambiguous' and preserve the ack so startup FIFO never replays it!
		if curStatus == "pending" || (requireStrictCAS && curStatus != "claimed" && curAttempts < expectedAttempt) {
			out.Mismatch = true
			if _, uerr := tx.ExecContext(ctx, `
				UPDATE im_wake_intents SET status = 'ambiguous', updated_at = ?
				WHERE id = ? AND status = ?
			`, now, id, curStatus); uerr != nil {
				return uerr
			}
			return nil
		}
		if curStatus != "claimed" {
			out.Superseded = true
			return nil
		}
		if requireStrictCAS && curAttempts > expectedAttempt {
			out.Superseded = true
			return nil
		}

		markMismatchTx := func() error {
			out.Mismatch = true
			// R10-P1-5: Unified mismatch handling across live, background retry, and sidecar
			// recovery — atomically transition the active claimed intent to 'ambiguous' while
			// preserving its sidecar ack evidence (unless owned by excludeLeaseOwner; R9-P1-6).
			if excludeLeaseOwner == "" || !leaseBelongsToInstance(curLease, excludeLeaseOwner) {
				if _, uerr := tx.ExecContext(ctx, `
					UPDATE im_wake_intents SET status = 'ambiguous', updated_at = ?
					WHERE id = ? AND status = 'claimed'
				`, now, id); uerr != nil {
					return uerr
				}
			}
			return nil
		}

		// Verify message_id (allowing canonical duplicate-message merge remap) and bot_member_id.
		msgMatches, merr := isCanonicalMessageMergeTx(ctx, tx, curMsg, r.MessageID)
		if merr != nil {
			return merr
		}
		if !msgMatches || curBot != r.BotMemberID {
			return markMismatchTx()
		}

		// Verify enrollment_id and conversation_id (allowing canonical competing-conversation
		// merge remap so live, background, and crash-recovery finalizers agree; R9-P1-8).
		if checkConvAndEnr {
			if curEnr != expectedEnrollmentID {
				return markMismatchTx()
			}
			convMatches, cerr := isCanonicalConversationMergeTx(ctx, tx, curConv, expectedConversationID)
			if cerr != nil {
				return cerr
			}
			if !convMatches {
				return markMismatchTx()
			}
		}

		if requireStrictCAS {
			if curAttempts != expectedAttempt || curLease == "" || curLease != expectedLeaseOwner {
				return markMismatchTx()
			}
			// R14-P2-1: Verify durable ReceiptMeta provenance (IsRemote, HopCount) matches
			// the persisted wake intent before finalizing or deleting any acknowledgment!
			curIsRemote := curIsRemoteInt != 0
			if meta.IsRemote != curIsRemote || meta.HopCount != curHopCount {
				return markMismatchTx()
			}
		}

		// Verify canonical message actually belongs to curConv before attaching receipt.
		var msgConv string
		if qerr := tx.QueryRowContext(ctx, `SELECT conversation_id FROM im_messages WHERE id = ?`, curMsg).Scan(&msgConv); qerr != nil {
			if errors.Is(qerr, sql.ErrNoRows) {
				return markMismatchTx()
			}
			return qerr
		}
		if msgConv != curConv {
			return markMismatchTx()
		}

		r.MessageID = curMsg
		meta.MessageID = curMsg
		out.Receipt = r
		out.ResolvedConvID = curConv

		// Turn activity and completion may commit before dispatch returns.
		// Preserve the newer receipt in both storage and the event payload.
		var current Receipt
		err = tx.QueryRowContext(ctx, `SELECT phase,dispatch,queue_position,updated_at FROM im_receipts WHERE message_id=? AND bot_member_id=?`, r.MessageID, r.BotMemberID).Scan(&current.Phase, &current.Dispatch, &current.QueuePosition, &current.UpdatedAt)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if current.Phase != nil && *current.Phase != PhasePickedUp && r.Phase != nil && *current.Phase != *r.Phase && (*r.Phase == PhasePickedUp || *r.Phase == PhaseWorking) {
			current.MessageID, current.BotMemberID = r.MessageID, r.BotMemberID
			out.Receipt = current
		} else if err := upsertReceiptTx(ctx, tx, r, statusDetail); err != nil {
			return err
		}

		isRem := 0
		if meta.IsRemote {
			isRem = 1
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO im_receipt_meta (message_id, bot_member_id, is_remote, hop_count)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(message_id, bot_member_id) DO UPDATE SET
				is_remote = excluded.is_remote,
				hop_count = excluded.hop_count
		`, r.MessageID, r.BotMemberID, isRem, meta.HopCount); err != nil {
			return err
		}

		res, err := tx.ExecContext(ctx, `
			UPDATE im_wake_intents SET status = ?, updated_at = ? WHERE id = ? AND status = 'claimed'
		`, status, now, id)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			out.Superseded = true
			return nil
		}

		if dispatched {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO im_wake_intent_state (intent_id, attempts, dispatched_at, completed_at)
				VALUES (?, 1, ?, ?)
				ON CONFLICT(intent_id) DO UPDATE SET
					dispatched_at = COALESCE(im_wake_intent_state.dispatched_at, excluded.dispatched_at),
					completed_at = excluded.completed_at
			`, id, dispStr, now); err != nil {
				return err
			}
		} else {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO im_wake_intent_state (intent_id, attempts, completed_at)
				VALUES (?, 1, ?)
				ON CONFLICT(intent_id) DO UPDATE SET completed_at = excluded.completed_at
			`, id, now); err != nil {
				return err
			}
		}

		if err := cascadeCoalescedFinalizeTx(ctx, tx, id, status, dispatched, dispStr, now, r, statusDetail, meta); err != nil {
			return err
		}
		_ = advanceBotChannelWatermarkTx(ctx, tx, curConv, curBot, now, 0)
		out.Persisted = true
		return nil
	})
	return out, err
}

func (s *Store) ListPendingWakeBots(ctx context.Context) ([]string, error) {
	rows, err := s.reader.QueryContext(ctx, `
		SELECT DISTINCT bot_member_id FROM im_wake_intents WHERE status = 'pending'
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

func (s *Store) ListPendingWakeIntents(ctx context.Context, botMemberID string) ([]WakeIntent, error) {
	query := `
		SELECT id, enrollment_id, conversation_id, message_id, bot_member_id,
		       local_bot_id, is_remote, hop_count, status, expires_at, created_at, updated_at
		FROM im_wake_intents
		WHERE status = 'pending'
	`
	var args []any
	if botMemberID != "" {
		query += ` AND bot_member_id = ?`
		args = append(args, botMemberID)
	}
	query += ` ORDER BY created_at ASC, rowid ASC`

	rows, err := s.reader.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []WakeIntent{}
	for rows.Next() {
		var wi WakeIntent
		var isRem int
		if err := rows.Scan(
			&wi.ID, &wi.EnrollmentID, &wi.ConversationID, &wi.MessageID,
			&wi.BotMemberID, &wi.LocalBotID, &isRem, &wi.HopCount,
			&wi.Status, &wi.ExpiresAt, &wi.CreatedAt, &wi.UpdatedAt,
		); err != nil {
			return nil, err
		}
		wi.IsRemote = isRem != 0
		out = append(out, wi)
	}
	return out, rows.Err()
}

// --- Home ---

func (s *Store) ListHomeItems(ctx context.Context, ownerMemberIDs []string) ([]HomeItem, error) {
	ownerSet := map[string]bool{}
	ids := DedupStrings(ownerMemberIDs)
	for _, id := range ids {
		ownerSet[id] = true
	}
	if len(ids) == 0 {
		return []HomeItem{}, nil
	}

	doneMap := map[string]bool{}
	drows, err := s.reader.QueryContext(ctx, `SELECT item_id, done FROM im_home_done`)
	if err != nil {
		return nil, err
	}
	for drows.Next() {
		var id string
		var done int
		if err := drows.Scan(&id, &done); err == nil {
			doneMap[id] = done != 0
		}
	}
	_ = drows.Close()

	ph := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		ph[i] = "?"
		args[i] = id
	}
	visRows, err := s.reader.QueryContext(ctx, `
		SELECT DISTINCT conversation_id FROM im_conversation_members WHERE member_id IN (`+strings.Join(ph, ",")+`)
	`, args...)
	if err != nil {
		return nil, err
	}
	vis := map[string]bool{}
	for visRows.Next() {
		var cid string
		if err := visRows.Scan(&cid); err == nil {
			vis[cid] = true
		}
	}
	_ = visRows.Close()

	needsYouMsg := map[string]bool{}
	nyRows, err := s.reader.QueryContext(ctx, `SELECT message_id FROM im_receipts WHERE phase = 'needs_you'`)
	if err == nil {
		for nyRows.Next() {
			var mid string
			if err := nyRows.Scan(&mid); err == nil {
				needsYouMsg[mid] = true
			}
		}
		_ = nyRows.Close()
	}

	rows, err := s.reader.QueryContext(ctx, `
		SELECT m.id, m.remote_id, m.conversation_id, m.sender_member_id, m.root_id,
		       m.client_msg_id, m.body, m.mentions_json, m.sync_state, m.edited_at, m.created_at,
		       COALESCE(meta.reply_count, 0), meta.last_reply_at, meta.forward_json, COALESCE(meta.server_seq, 0),
		       COALESCE(m.broadcast_root_id, ''), COALESCE(m.broadcast_reply_id, '')
		FROM im_messages m
		LEFT JOIN im_message_meta meta ON meta.message_id = m.id
		ORDER BY m.created_at DESC
	`)
	if err != nil {
		return nil, err
	}
	msgs := []Message{}
	byID := map[string]Message{}
	for rows.Next() {
		msg, err := scanMessage(rows)
		if err != nil {
			_ = rows.Close()
			return nil, err
		}
		msgs = append(msgs, msg)
		byID[msg.ID] = msg
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	_ = rows.Close()

	ownerThreads := map[string]bool{}
	for _, m := range msgs {
		if m.RootID != nil && ownerSet[m.SenderMemberID] {
			ownerThreads[*m.RootID] = true
		}
	}
	items := []HomeItem{}
	for _, m := range msgs {
		if !vis[m.ConversationID] {
			continue
		}
		var kind HomeKind
		if needsYouMsg[m.ID] {
			kind = HomeKindNeedsYou
		} else if !ownerSet[m.SenderMemberID] {
			mentioned := false
			for _, mid := range m.Mentions {
				if ownerSet[mid] {
					mentioned = true
					break
				}
			}
			if mentioned {
				kind = HomeKindMention
			} else if m.RootID != nil {
				if root, ok := byID[*m.RootID]; ok && (ownerSet[root.SenderMemberID] || ownerThreads[*m.RootID]) {
					kind = HomeKindThreadReply
				}
			}
		}
		if kind == "" {
			continue
		}
		itemID := "home-" + m.ID
		items = append(items, HomeItem{
			ID:             itemID,
			Kind:           kind,
			ConversationID: m.ConversationID,
			Message:        m,
			Done:           doneMap[itemID],
		})
	}
	sort.SliceStable(items, func(i, j int) bool {
		return items[i].Message.CreatedAt > items[j].Message.CreatedAt
	})
	return items, nil
}

// ResolveHomeItem resolves a Home item ID (including post-merge remote_id aliases such as
// "home-<remote_id>") to its canonical ("home-<local_id>", conversation_id) pair (R6 P2-4).
func (s *Store) ResolveHomeItem(ctx context.Context, itemID string) (canonicalItemID, convID string, err error) {
	if !strings.HasPrefix(itemID, "home-") {
		return "", "", nil
	}
	msgID := strings.TrimPrefix(itemID, "home-")
	if msgID == "" {
		return "", "", nil
	}
	var canonicalMsgID string
	err = s.reader.QueryRowContext(ctx, `
		SELECT id, conversation_id FROM im_messages WHERE id = ? OR remote_id = ?
	`, msgID, msgID).Scan(&canonicalMsgID, &convID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", nil
	}
	if err != nil {
		return "", "", err
	}
	return "home-" + canonicalMsgID, convID, nil
}

func (s *Store) SetHomeDone(ctx context.Context, itemID string, done bool) error {
	now := FormatTimestamp(time.Now())
	doneInt := 0
	if done {
		doneInt = 1
	}
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		canonicalID := itemID
		if strings.HasPrefix(itemID, "home-") {
			msgID := strings.TrimPrefix(itemID, "home-")
			var resolvedMsgID string
			err := tx.QueryRowContext(ctx, `
				SELECT id FROM im_messages WHERE id = ? OR remote_id = ?
			`, msgID, msgID).Scan(&resolvedMsgID)
			if errors.Is(err, sql.ErrNoRows) {
				return NewHostError(HostErrNotFound, errors.New("home item not found"))
			}
			if err != nil {
				return err
			}
			canonicalID = "home-" + resolvedMsgID
		}
		_, err := tx.ExecContext(ctx, `
			INSERT INTO im_home_done (item_id, done, updated_at) VALUES (?, ?, ?)
			ON CONFLICT(item_id) DO UPDATE SET done = excluded.done, updated_at = excluded.updated_at
		`, canonicalID, doneInt, now)
		return err
	})
}

// --- Later ---

func (s *Store) ListLaterItems(ctx context.Context, ownerMemberIDs []string) ([]LaterItem, error) {
	ids := DedupStrings(ownerMemberIDs)
	if len(ids) == 0 {
		return []LaterItem{}, nil
	}
	ph := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		ph[i] = "?"
		args[i] = id
	}
	rows, err := s.reader.QueryContext(ctx, `
		SELECT DISTINCT l.id, l.conversation_id, l.saved_at, l.done,
		       m.id, m.remote_id, m.conversation_id, m.sender_member_id, m.root_id,
		       m.client_msg_id, m.body, m.mentions_json, m.sync_state, m.edited_at, m.created_at,
		       COALESCE(meta.reply_count, 0), meta.last_reply_at, meta.forward_json, COALESCE(meta.server_seq, 0),
		       COALESCE(m.broadcast_root_id, ''), COALESCE(m.broadcast_reply_id, '')
		FROM im_later_items l
		JOIN im_conversation_members cm ON cm.conversation_id = l.conversation_id AND cm.member_id IN (`+strings.Join(ph, ",")+`)
		JOIN im_messages m ON m.id = l.message_id
		LEFT JOIN im_message_meta meta ON meta.message_id = m.id
		ORDER BY l.saved_at DESC
	`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []LaterItem{}
	for rows.Next() {
		var item LaterItem
		var doneInt int
		var msg Message
		var remoteID, rootID, editedAt, lastReplyAt, forwardJSON sql.NullString
		var mentionsJSON, syncStr string
		var serverSeq uint64
		if err := rows.Scan(
			&item.ID, &item.ConversationID, &item.SavedAt, &doneInt,
			&msg.ID, &remoteID, &msg.ConversationID, &msg.SenderMemberID, &rootID,
			&msg.ClientMsgID, &msg.Body, &mentionsJSON, &syncStr, &editedAt, &msg.CreatedAt,
			&msg.ReplyCount, &lastReplyAt, &forwardJSON, &serverSeq, &msg.BroadcastRootID, &msg.BroadcastReplyID,
		); err != nil {
			return nil, err
		}
		item.Done = doneInt != 0
		hydrateMessageFields(&msg, remoteID, rootID, editedAt, lastReplyAt, forwardJSON, mentionsJSON, syncStr, serverSeq)
		item.Message = msg
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Store) SetLater(ctx context.Context, conversationID, messageID string, saved bool) error {
	now := FormatTimestamp(time.Now())
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		var exists int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM im_messages WHERE id = ? AND conversation_id = ?`, messageID, conversationID).Scan(&exists); err != nil {
			return err
		}
		if exists == 0 {
			return NewHostError(HostErrNotFound, errors.New("message not found"))
		}
		if saved {
			itemID := "later-" + messageID
			_, err := tx.ExecContext(ctx, `
				INSERT INTO im_later_items (id, conversation_id, message_id, saved_at, done, updated_at)
				VALUES (?, ?, ?, ?, 0, ?)
				ON CONFLICT(message_id) DO NOTHING
			`, itemID, conversationID, messageID, now, now)
			return err
		}
		_, err := tx.ExecContext(ctx, `DELETE FROM im_later_items WHERE message_id = ?`, messageID)
		return err
	})
}

// ResolveLaterItem resolves a Later item ID (including post-merge remote_id aliases such as
// "later-<remote_id>") to its canonical (later_item_id, conversation_id) pair (R6 P2-4).
func (s *Store) ResolveLaterItem(ctx context.Context, itemID string) (canonicalItemID, convID string, err error) {
	err = s.reader.QueryRowContext(ctx, `
		SELECT id, conversation_id FROM im_later_items WHERE id = ?
	`, itemID).Scan(&canonicalItemID, &convID)
	if err == nil {
		return canonicalItemID, convID, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", "", err
	}
	if !strings.HasPrefix(itemID, "later-") {
		return "", "", nil
	}
	msgID := strings.TrimPrefix(itemID, "later-")
	if msgID == "" {
		return "", "", nil
	}
	err = s.reader.QueryRowContext(ctx, `
		SELECT l.id, l.conversation_id
		FROM im_later_items l
		JOIN im_messages m ON m.id = l.message_id
		WHERE m.id = ? OR m.remote_id = ?
	`, msgID, msgID).Scan(&canonicalItemID, &convID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", nil
	}
	return canonicalItemID, convID, err
}

func (s *Store) SetLaterDone(ctx context.Context, itemID string, done bool) error {
	now := FormatTimestamp(time.Now())
	doneInt := 0
	if done {
		doneInt = 1
	}
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		canonicalID := itemID
		var exists int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM im_later_items WHERE id = ?`, itemID).Scan(&exists); err != nil {
			return err
		}
		if exists == 0 && strings.HasPrefix(itemID, "later-") {
			msgID := strings.TrimPrefix(itemID, "later-")
			var resolved string
			err := tx.QueryRowContext(ctx, `
				SELECT l.id FROM im_later_items l
				JOIN im_messages m ON m.id = l.message_id
				WHERE m.id = ? OR m.remote_id = ?
			`, msgID, msgID).Scan(&resolved)
			if errors.Is(err, sql.ErrNoRows) {
				return NewHostError(HostErrNotFound, errors.New("later item not found"))
			}
			if err != nil {
				return err
			}
			canonicalID = resolved
		}
		res, err := tx.ExecContext(ctx, `
			UPDATE im_later_items SET done = ?, updated_at = ? WHERE id = ?
		`, doneInt, now, canonicalID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return NewHostError(HostErrNotFound, errors.New("later item not found"))
		}
		return nil
	})
}

// --- Drafts ---

func (s *Store) ListDrafts(ctx context.Context, ownerMemberIDs []string) ([]Draft, error) {
	ids := DedupStrings(ownerMemberIDs)
	if len(ids) == 0 {
		return []Draft{}, nil
	}
	ph := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		ph[i] = "?"
		args[i] = id
	}
	rows, err := s.reader.QueryContext(ctx, `
		SELECT DISTINCT d.conversation_id, d.root_id, d.body, d.updated_at, COALESCE(v.revision,1)
		FROM im_drafts d
		LEFT JOIN im_draft_revisions v USING(conversation_id,root_id)
		JOIN im_conversation_members cm ON cm.conversation_id = d.conversation_id AND cm.member_id IN (`+strings.Join(ph, ",")+`)
		ORDER BY d.updated_at DESC
	`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Draft{}
	for rows.Next() {
		var d Draft
		var rootID string
		if err := rows.Scan(&d.ConversationID, &rootID, &d.Body, &d.UpdatedAt, &d.Revision); err != nil {
			return nil, err
		}
		if rootID != "" {
			v := rootID
			d.RootID = &v
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *Store) SaveDraft(ctx context.Context, conversationID string, rootID *string, body string) error {
	var revision int64
	return s.saveDraft(ctx, conversationID, rootID, body, DraftCondition{}, &revision)
}

func (s *Store) saveDraft(ctx context.Context, conversationID string, rootID *string, body string, condition DraftCondition, revision *int64) error {
	now := FormatTimestamp(time.Now())
	rootKey := ""
	if rootID != nil {
		rootKey = strings.TrimSpace(*rootID)
	}
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if rootKey != "" {
			var resolvedID string
			var parentRoot sql.NullString
			err := tx.QueryRowContext(ctx, `
				SELECT id, root_id FROM im_messages
				WHERE (id = ? OR remote_id = ?) AND conversation_id = ?
			`, rootKey, rootKey, conversationID).Scan(&resolvedID, &parentRoot)
			if errors.Is(err, sql.ErrNoRows) {
				return NewHostError(HostErrNotFound, errors.New("thread root not found in conversation"))
			}
			if err != nil {
				return err
			}
			if parentRoot.Valid && parentRoot.String != "" {
				return NewHostError(HostErrInvalidArgument, errors.New("draft root_id must reference a top-level message"))
			}
			rootKey = resolvedID
		}
		var current *Draft
		d := Draft{ConversationID: conversationID}
		if rootKey != "" {
			d.RootID = &rootKey
		}
		err := tx.QueryRowContext(ctx, `SELECT body,updated_at,COALESCE(v.revision,1) FROM im_drafts d
		 LEFT JOIN im_draft_revisions v USING(conversation_id,root_id)
		 WHERE d.conversation_id=? AND d.root_id=?`, conversationID, rootKey).Scan(&d.Body, &d.UpdatedAt, &d.Revision)
		if err == nil {
			current = &d
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err := CheckDraft(condition, current); err != nil {
			return err
		}
		if err := tx.QueryRowContext(ctx, `INSERT INTO im_draft_revisions (conversation_id,root_id,revision) VALUES (?,?,?)
		  ON CONFLICT(conversation_id,root_id) DO UPDATE SET revision=revision+1 RETURNING revision`,
			conversationID, rootKey, d.Revision+1).Scan(revision); err != nil {
			return err
		}
		if strings.TrimSpace(body) == "" {
			_, err := tx.ExecContext(ctx, `
				DELETE FROM im_drafts WHERE conversation_id = ? AND root_id = ?
			`, conversationID, rootKey)
			return err
		}
		_, err = tx.ExecContext(ctx, `
			INSERT INTO im_drafts (conversation_id, root_id, body, updated_at)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(conversation_id, root_id) DO UPDATE SET
				body = excluded.body,
				updated_at = excluded.updated_at
		`, conversationID, rootKey, body, now)
		return err
	})
}

// --- Outbox ---

func enqueueOutboxTx(ctx context.Context, tx *sql.Tx, item OutboxItem) error {
	now := FormatTimestamp(time.Now())
	if item.Status == "" {
		item.Status = "pending"
	}
	var convID any
	if item.ConversationID != "" {
		convID = item.ConversationID
	}
	_, err := tx.ExecContext(ctx, `
		INSERT INTO im_outbox (
			id, idempotency_key, operation, conversation_id, payload_json,
			attempts, last_error, status, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, item.ID, item.IdempotencyKey, item.Operation, convID, item.PayloadJSON,
		item.Attempts, item.LastError, item.Status, now, now)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO im_outbox_meta (outbox_id, enrollment_id) VALUES (?, ?)
		ON CONFLICT(outbox_id) DO UPDATE SET enrollment_id = excluded.enrollment_id
	`, item.ID, item.EnrollmentID)
	return err
}

func (s *Store) EnqueueOutbox(ctx context.Context, item OutboxItem) error {
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		return enqueueOutboxTx(ctx, tx, item)
	})
}

func (s *Store) ListOutbox(ctx context.Context, statuses ...string) ([]OutboxItem, error) {
	query := `
		SELECT o.id, COALESCE(m.enrollment_id, ''), o.idempotency_key, o.operation, o.conversation_id,
		       o.payload_json, o.attempts, o.last_error, o.status, o.created_at, o.updated_at
		FROM im_outbox o
		LEFT JOIN im_outbox_meta m ON m.outbox_id = o.id
	`
	var args []any
	if len(statuses) > 0 {
		placeholders := make([]string, len(statuses))
		for i, st := range statuses {
			placeholders[i] = "?"
			args = append(args, st)
		}
		query += ` WHERE o.status IN (` + strings.Join(placeholders, ",") + `)`
	}
	query += ` ORDER BY o.created_at ASC, o.rowid ASC`

	rows, err := s.reader.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []OutboxItem{}
	for rows.Next() {
		var item OutboxItem
		var convID, lastErr sql.NullString
		if err := rows.Scan(
			&item.ID, &item.EnrollmentID, &item.IdempotencyKey, &item.Operation, &convID,
			&item.PayloadJSON, &item.Attempts, &lastErr, &item.Status,
			&item.CreatedAt, &item.UpdatedAt,
		); err != nil {
			return nil, err
		}
		if convID.Valid {
			item.ConversationID = convID.String
		}
		if lastErr.Valid {
			item.LastError = lastErr.String
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Store) UpdateOutboxItem(ctx context.Context, id, status string, attempts int, lastErr string) error {
	now := FormatTimestamp(time.Now())
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `
			UPDATE im_outbox SET status = ?, attempts = ?, last_error = ?, updated_at = ? WHERE id = ?
		`, status, attempts, lastErr, now, id)
		if err != nil {
			return err
		}
		return requireOneRowAffected(res, "update outbox item")
	})
}

func (s *Store) DeleteOutboxItem(ctx context.Context, id string) error {
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `DELETE FROM im_outbox WHERE id = ?`, id)
		if err != nil {
			return err
		}
		return requireOneRowAffected(res, "delete outbox item")
	})
}

// --- Thread Bot Hop Guard ---

func incrementThreadBotHopsTx(ctx context.Context, tx *sql.Tx, conversationID, rootID string) (int, error) {
	now := FormatTimestamp(time.Now())
	_, err := tx.ExecContext(ctx, `
		INSERT INTO im_thread_hops (conversation_id, root_id, bot_hop_count, updated_at)
		VALUES (?, ?, 1, ?)
		ON CONFLICT(conversation_id, root_id) DO UPDATE SET
			bot_hop_count = im_thread_hops.bot_hop_count + 1,
			updated_at = excluded.updated_at
	`, conversationID, rootID, now)
	if err != nil {
		return 0, err
	}
	var next int
	err = tx.QueryRowContext(ctx, `
		SELECT bot_hop_count FROM im_thread_hops WHERE conversation_id = ? AND root_id = ?
	`, conversationID, rootID).Scan(&next)
	return next, err
}

func resetThreadBotHopsTx(ctx context.Context, tx *sql.Tx, conversationID, rootID string) error {
	now := FormatTimestamp(time.Now())
	_, err := tx.ExecContext(ctx, `
		INSERT INTO im_thread_hops (conversation_id, root_id, bot_hop_count, updated_at)
		VALUES (?, ?, 0, ?)
		ON CONFLICT(conversation_id, root_id) DO UPDATE SET
			bot_hop_count = 0,
			updated_at = excluded.updated_at
	`, conversationID, rootID, now)
	return err
}

func (s *Store) GetThreadBotHops(ctx context.Context, conversationID, rootID string) (int, error) {
	var hops int
	err := s.reader.QueryRowContext(ctx, `
		SELECT bot_hop_count FROM im_thread_hops WHERE conversation_id = ? AND root_id = ?
	`, conversationID, rootID).Scan(&hops)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return hops, err
}

// --- Cursor Pagination Helpers ---

func sliceByCursor(ids []string, p Page, defaultTail bool) ([]string, bool, error) {
	idxs, hasMore, err := sliceIndicesByCursor(ids, p, defaultTail)
	if err != nil {
		return nil, false, err
	}
	out := make([]string, len(idxs))
	for i, idx := range idxs {
		out[i] = ids[idx]
	}
	return out, hasMore, nil
}

func sliceIndicesByCursor(ids []string, p Page, defaultTail bool) ([]int, bool, error) {
	n := len(ids)
	if p.BeforeID == "" && p.AfterID == "" {
		if n <= p.Limit {
			return rangeIndices(0, n), false, nil
		}
		if defaultTail {
			return rangeIndices(n-p.Limit, n), true, nil
		}
		return rangeIndices(0, p.Limit), true, nil
	}
	cursor := p.BeforeID
	if cursor == "" {
		cursor = p.AfterID
	}
	anchor := -1
	for i, id := range ids {
		if id == cursor {
			anchor = i
			break
		}
	}
	if anchor < 0 {
		return nil, false, NewHostError(HostErrNotFound, errors.New("pagination cursor not found"))
	}
	if p.BeforeID != "" {
		start := anchor - p.Limit
		if start < 0 {
			start = 0
		}
		return rangeIndices(start, anchor), start > 0, nil
	}
	end := anchor + 1 + p.Limit
	if end > n {
		end = n
	}
	return rangeIndices(anchor+1, end), end < n, nil
}

func rangeIndices(start, end int) []int {
	if end <= start {
		return []int{}
	}
	out := make([]int, end-start)
	for i := range out {
		out[i] = start + i
	}
	return out
}

func nullIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}
