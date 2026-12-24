package connector

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

const (
	ownerBlockedNamesPrefix = "pa.connector_owner_blocked."
	fixedUTCFormat          = "2006-01-02T15:04:05.000000000Z"
)

var (
	reConnectorToken = regexp.MustCompile(`^pa1_[A-Za-z0-9_-]{43}$`)
	reEventID        = regexp.MustCompile(`^[a-zA-Z0-9._:-]{1,128}$`)
	reEventKind      = regexp.MustCompile(`^[a-z][a-z0-9_.-]{0,63}$`)
	reThreadKey      = regexp.MustCompile(`^[a-zA-Z0-9._:/#@+-]{1,128}$`)
	dummyTokenHash   = sha256Hex("pa1_0000000000000000000000000000000000000000000")
)

// ServiceOptions configures the Connector Service.
type ServiceOptions struct {
	DB         *sqlite.DB
	DataDir    string
	SocketPath string // Optional override (defaults to <DataDir>/run/gian-tool-v1.sock)
	Bus        *bus.Bus
	BotWaker   BotWaker
	RPCHandler RPCHandler
	Clock      func() time.Time
}

// Service manages PA inbound connector bindings, secret token files, event ingress
// deduplication/rate-limiting, and PR #24 external connector registry entries.
type Service struct {
	db         *sqlite.DB
	dataDir    string
	socketPath string
	bus        *bus.Bus
	botWaker   BotWaker
	rpcHandler RPCHandler
	clock      func() time.Time

	writeMu sync.Mutex
}

// NewService constructs a Connector Service backed by M1 SQLite storage.
func NewService(opts ServiceOptions) (*Service, error) {
	if opts.DB == nil {
		return nil, fmt.Errorf("%w: sqlite db is required", ErrInvalidArgument)
	}
	if strings.TrimSpace(opts.DataDir) == "" {
		return nil, fmt.Errorf("%w: dataDir is required", ErrInvalidArgument)
	}
	sockPath := strings.TrimSpace(opts.SocketPath)
	if sockPath == "" {
		sockPath = filepath.Join(opts.DataDir, "run", "gian-tool-v1.sock")
	}
	clk := opts.Clock
	if clk == nil {
		clk = time.Now
	}
	return &Service{
		db:         opts.DB,
		dataDir:    opts.DataDir,
		socketPath: sockPath,
		bus:        opts.Bus,
		botWaker:   opts.BotWaker,
		rpcHandler: opts.RPCHandler,
		clock:      clk,
	}, nil
}

// SocketPath returns the configured gian-tool-v1.sock path.
func (s *Service) SocketPath() string {
	return s.socketPath
}

// SetBotWaker sets the BotWaker callback after construction.
func (s *Service) SetBotWaker(w BotWaker) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	s.botWaker = w
}

// SetRPCHandler sets the RPCHandler used by UDS POST /rpc and GET /schema.
func (s *Service) SetRPCHandler(h RPCHandler) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	s.rpcHandler = h
}

func (s *Service) nowUTC() time.Time {
	return s.clock().UTC()
}

func generateRawToken() (string, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return TokenPrefix + base64.RawURLEncoding.EncodeToString(raw[:]), nil
}

func sha256Hex(v string) string {
	sum := sha256.Sum256([]byte(v))
	return hex.EncodeToString(sum[:])
}

func constantTimeHexEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// ListBindings lists all non-revoked connector bindings for a bot.
func (s *Service) ListBindings(ctx context.Context, botID string) ([]Binding, error) {
	rows, err := s.db.Reader().QueryContext(ctx, `
		SELECT id, bot_id, name, description, wake, credential_version, revoked_at, created_at, updated_at
		FROM pa_connectors
		WHERE bot_id = ? AND revoked_at IS NULL
		ORDER BY created_at ASC, id ASC
	`, botID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Binding{}
	for rows.Next() {
		b, err := scanBinding(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

func (s *Service) isOwnerBlockedNameLocked(ctx context.Context, botID, name string) (bool, error) {
	raw, ok, err := s.db.Settings().GetRaw(ctx, ownerBlockedNamesPrefix+botID)
	if err != nil || !ok || strings.TrimSpace(raw) == "" {
		return false, err
	}
	var names []string
	if err := json.Unmarshal([]byte(raw), &names); err != nil {
		return false, nil
	}
	needle := strings.ToLower(strings.TrimSpace(name))
	for _, n := range names {
		if strings.ToLower(strings.TrimSpace(n)) == needle {
			return true, nil
		}
	}
	return false, nil
}

func (s *Service) addOwnerBlockedNameLocked(ctx context.Context, botID, name string) error {
	var names []string
	if raw, ok, err := s.db.Settings().GetRaw(ctx, ownerBlockedNamesPrefix+botID); err == nil && ok && raw != "" {
		_ = json.Unmarshal([]byte(raw), &names)
	}
	needle := strings.ToLower(strings.TrimSpace(name))
	for _, n := range names {
		if strings.ToLower(strings.TrimSpace(n)) == needle {
			return nil
		}
	}
	names = append(names, needle)
	b, _ := json.Marshal(names)
	return s.db.Settings().SetRaw(ctx, ownerBlockedNamesPrefix+botID, string(b))
}

// CreateBinding creates an active connector binding, writes 0600 credential file +
// 0700 send script BEFORE DB commit, defaults wake=false matching TS (P1-9), blocks
// owner-revoked names (P1-9), and enforces global (64) & per-bot (8) limits.
func (s *Service) CreateBinding(ctx context.Context, botID string, req CreateBindingRequest) (ProvisionResult, error) {
	name := strings.TrimSpace(req.Name)
	if name == "" || len(name) > 120 {
		return ProvisionResult{}, fmt.Errorf("%w: connector name must be 1..120 chars", ErrInvalidArgument)
	}
	// Default wake is FALSE matching TS (P1-9).
	wake := false
	if req.Wake != nil {
		wake = *req.Wake
	}

	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	var botExists int
	if err := s.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_bots WHERE id = ? AND deleted_at IS NULL`, botID).Scan(&botExists); err != nil {
		return ProvisionResult{}, err
	}
	if botExists == 0 {
		return ProvisionResult{}, fmt.Errorf("%w: bot %q not found", ErrNotFound, botID)
	}

	// Block recreating a connector name previously revoked by the owner (P1-9).
	if blocked, err := s.isOwnerBlockedNameLocked(ctx, botID, name); err != nil {
		return ProvisionResult{}, err
	} else if blocked {
		return ProvisionResult{}, fmt.Errorf("%w: connector name %q was revoked by owner and cannot be recreated", ErrForbidden, name)
	}

	var totalActive, botActive int
	if err := s.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_connectors WHERE revoked_at IS NULL`).Scan(&totalActive); err != nil {
		return ProvisionResult{}, err
	}
	if totalActive >= MaxActiveConnectorsTotal {
		return ProvisionResult{}, fmt.Errorf("%w: maximum active connectors (%d) reached", ErrLimitExceeded, MaxActiveConnectorsTotal)
	}
	if err := s.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_connectors WHERE bot_id = ? AND revoked_at IS NULL`, botID).Scan(&botActive); err != nil {
		return ProvisionResult{}, err
	}
	if botActive >= MaxActiveConnectorsPerBot {
		return ProvisionResult{}, fmt.Errorf("%w: maximum active connectors per bot (%d) reached", ErrLimitExceeded, MaxActiveConnectorsPerBot)
	}

	connectorID := uuid.NewString()
	version := uuid.NewString()
	rawToken, err := generateRawToken()
	if err != nil {
		return ProvisionResult{}, err
	}
	tokenHash := sha256Hex(rawToken)

	if _, err := writeCredentialFile(s.dataDir, botID, connectorID, version, rawToken); err != nil {
		return ProvisionResult{}, err
	}
	sendPath, err := writeSendScript(s.dataDir, botID, connectorID, version, s.socketPath)
	if err != nil {
		removeCredentialFileConfined(s.dataDir, botID, connectorID, version)
		return ProvisionResult{}, err
	}

	nowStr := s.nowUTC().Format(time.RFC3339Nano)
	wakeInt := 0
	if wake {
		wakeInt = 1
	}
	_, err = s.db.Writer().ExecContext(ctx, `
		INSERT INTO pa_connectors (
			id, bot_id, name, description, wake, token_hash, credential_version, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, connectorID, botID, name, strings.TrimSpace(req.Description), wakeInt, tokenHash, version, nowStr, nowStr)
	if err != nil {
		removeCredentialFileConfined(s.dataDir, botID, connectorID, version)
		removeCredentialFileConfined(s.dataDir, botID, connectorID, "send")
		return ProvisionResult{}, err
	}

	binding := Binding{
		ID:                connectorID,
		BotID:             botID,
		Name:              name,
		Description:       strings.TrimSpace(req.Description),
		Wake:              wake,
		CredentialVersion: version,
		CreatedAt:         nowStr,
		UpdatedAt:         nowStr,
	}
	return buildProvisionResult(binding, rawToken, sendPath), nil
}

// RotateBinding atomically stages a new credential file, updates token_hash +
// credential_version in SQLite, and removes the old credential file.
func (s *Service) RotateBinding(ctx context.Context, botID, bindingID string) (ProvisionResult, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	binding, err := s.getBindingLocked(ctx, botID, bindingID)
	if err != nil {
		return ProvisionResult{}, err
	}
	if binding.RevokedAt != "" {
		return ProvisionResult{}, fmt.Errorf("%w: connector %q is revoked", ErrConflict, bindingID)
	}

	prevVersion := binding.CredentialVersion
	newVersion := uuid.NewString()
	rawToken, err := generateRawToken()
	if err != nil {
		return ProvisionResult{}, err
	}
	newHash := sha256Hex(rawToken)

	if _, err := writeCredentialFile(s.dataDir, botID, bindingID, newVersion, rawToken); err != nil {
		return ProvisionResult{}, err
	}
	sendPath, err := writeSendScript(s.dataDir, botID, bindingID, newVersion, s.socketPath)
	if err != nil {
		removeCredentialFileConfined(s.dataDir, botID, bindingID, newVersion)
		return ProvisionResult{}, err
	}

	nowStr := s.nowUTC().Format(time.RFC3339Nano)
	res, err := s.db.Writer().ExecContext(ctx, `
		UPDATE pa_connectors
		SET token_hash = ?, credential_version = ?, updated_at = ?
		WHERE id = ? AND bot_id = ? AND revoked_at IS NULL
	`, newHash, newVersion, nowStr, bindingID, botID)
	if err != nil {
		removeCredentialFileConfined(s.dataDir, botID, bindingID, newVersion)
		return ProvisionResult{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		removeCredentialFileConfined(s.dataDir, botID, bindingID, newVersion)
		return ProvisionResult{}, ErrNotFound
	}

	if prevVersion != "" && prevVersion != newVersion {
		removeCredentialFileConfined(s.dataDir, botID, bindingID, prevVersion)
	}

	binding.CredentialVersion = newVersion
	binding.UpdatedAt = nowStr
	return buildProvisionResult(binding, rawToken, sendPath), nil
}

// RevokeBinding marks a connector revoked in SQLite and deletes its active credential file.
func (s *Service) RevokeBinding(ctx context.Context, botID, bindingID string) (bool, error) {
	return s.revokeBindingInternal(ctx, botID, bindingID, false)
}

// RevokeBindingByOwner revokes a connector AND persists its name on the owner-blocked
// list so the bot cannot recreate a connector with the same name (P1-9).
func (s *Service) RevokeBindingByOwner(ctx context.Context, botID, bindingID string) (bool, error) {
	return s.revokeBindingInternal(ctx, botID, bindingID, true)
}

func (s *Service) revokeBindingInternal(ctx context.Context, botID, bindingID string, ownerRevoked bool) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	binding, err := s.getBindingLocked(ctx, botID, bindingID)
	if err != nil {
		return false, err
	}
	if ownerRevoked {
		if err := s.addOwnerBlockedNameLocked(ctx, botID, binding.Name); err != nil {
			return false, err
		}
	}
	if binding.RevokedAt != "" {
		return true, nil
	}

	nowStr := s.nowUTC().Format(time.RFC3339Nano)
	res, err := s.db.Writer().ExecContext(ctx, `
		UPDATE pa_connectors SET revoked_at = ?, updated_at = ?
		WHERE id = ? AND bot_id = ? AND revoked_at IS NULL
	`, nowStr, nowStr, bindingID, botID)
	if err != nil {
		return false, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return false, ErrNotFound
	}

	if binding.CredentialVersion != "" {
		removeCredentialFileConfined(s.dataDir, botID, bindingID, binding.CredentialVersion)
	}
	return true, nil
}

// RevokeAllForBot revokes all active connectors and deletes their credential files
// when a bot is deleted (P1-9).
func (s *Service) RevokeAllForBot(ctx context.Context, botID string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	rows, err := s.db.Reader().QueryContext(ctx, `
		SELECT id, credential_version FROM pa_connectors WHERE bot_id = ?
	`, botID)
	if err != nil {
		return err
	}
	type pair struct{ id, ver string }
	var pairs []pair
	for rows.Next() {
		var p pair
		if err := rows.Scan(&p.id, &p.ver); err == nil {
			pairs = append(pairs, p)
		}
	}
	_ = rows.Close()

	nowStr := s.nowUTC().Format(time.RFC3339Nano)
	_, err = s.db.Writer().ExecContext(ctx, `
		UPDATE pa_connectors SET revoked_at = ?, updated_at = ? WHERE bot_id = ? AND revoked_at IS NULL
	`, nowStr, nowStr, botID)
	if err != nil {
		return err
	}
	for _, p := range pairs {
		removeConnectorFilesConfined(s.dataDir, botID, p.id)
	}
	return nil
}

// ActiveCredentialVersion returns the active credential_version UUID for a non-revoked connector.
func (s *Service) ActiveCredentialVersion(ctx context.Context, connectorID string) (string, error) {
	var version string
	err := s.db.Reader().QueryRowContext(ctx, `
		SELECT credential_version FROM pa_connectors WHERE id = ? AND revoked_at IS NULL
	`, connectorID).Scan(&version)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return version, err
}

// AuthenticateBearer validates an Authorization Bearer token (`pa1_<43-char-b64url>`)
// using SHA-256 lookup and constant-time comparison against active connectors of active bots.
func (s *Service) AuthenticateBearer(ctx context.Context, authHeader string) (Binding, error) {
	if !strings.HasPrefix(authHeader, "Bearer ") {
		_ = constantTimeHexEqual(dummyTokenHash, dummyTokenHash)
		return Binding{}, ErrUnauthorized
	}
	rawToken := strings.TrimPrefix(authHeader, "Bearer ")
	if !reConnectorToken.MatchString(rawToken) {
		_ = constantTimeHexEqual(dummyTokenHash, dummyTokenHash)
		return Binding{}, ErrUnauthorized
	}

	gotHash := sha256Hex(rawToken)
	var b Binding
	var storedHash string
	var wake int
	var revoked sql.NullString
	err := s.db.Reader().QueryRowContext(ctx, `
		SELECT c.id, c.bot_id, c.name, c.description, c.wake, c.credential_version, c.revoked_at, c.created_at, c.updated_at, c.token_hash
		FROM pa_connectors c
		JOIN pa_bots b ON b.id = c.bot_id AND b.deleted_at IS NULL
		WHERE c.token_hash = ? AND c.revoked_at IS NULL
	`, gotHash).Scan(
		&b.ID, &b.BotID, &b.Name, &b.Description, &wake, &b.CredentialVersion,
		&revoked, &b.CreatedAt, &b.UpdatedAt, &storedHash,
	)
	if errors.Is(err, sql.ErrNoRows) {
		_ = constantTimeHexEqual(gotHash, dummyTokenHash)
		return Binding{}, ErrUnauthorized
	}
	if err != nil {
		return Binding{}, err
	}
	if !constantTimeHexEqual(gotHash, storedHash) {
		return Binding{}, ErrUnauthorized
	}
	b.Wake = wake != 0
	if revoked.Valid {
		b.RevokedAt = revoked.String
	}
	return b, nil
}

// IngestEventResponse is returned by POST /integrations/pa/events.
type IngestEventResponse struct {
	ID        string `json:"id"`
	Duplicate bool   `json:"duplicate"`
}

// IngestEvent validates the strict connector event envelope, revalidates the active
// credential version & non-revoked status (P1-8), enforces durable DB-backed rate limiting
// (P1-9), and persists the audit row atomically with delivery outcome so a failed waker
// allows clean retry rather than falsely returning duplicate (P1-8).
func (s *Service) IngestEvent(ctx context.Context, binding Binding, rawBody []byte) (IngestEventResponse, error) {
	if len(rawBody) == 0 || len(rawBody) > MaxEventBodyBytes {
		return IngestEventResponse{}, fmt.Errorf("%w: body must be 1..%d bytes", ErrInvalidArgument, MaxEventBodyBytes)
	}

	var rawMap map[string]json.RawMessage
	if err := json.Unmarshal(rawBody, &rawMap); err != nil || rawMap == nil {
		return IngestEventResponse{}, fmt.Errorf("%w: body must be a JSON object", ErrInvalidArgument)
	}
	for k := range rawMap {
		switch k {
		case "id", "kind", "data", "thread_key":
		default:
			return IngestEventResponse{}, fmt.Errorf("%w: unexpected field %q", ErrInvalidArgument, k)
		}
	}

	var id, kind, threadKey string
	if rawID, ok := rawMap["id"]; !ok || json.Unmarshal(rawID, &id) != nil || !reEventID.MatchString(id) {
		return IngestEventResponse{}, fmt.Errorf("%w: invalid id", ErrInvalidArgument)
	}
	if rawKind, ok := rawMap["kind"]; !ok || json.Unmarshal(rawKind, &kind) != nil || !reEventKind.MatchString(kind) {
		return IngestEventResponse{}, fmt.Errorf("%w: invalid kind", ErrInvalidArgument)
	}
	if rawTK, ok := rawMap["thread_key"]; ok && string(bytes.TrimSpace(rawTK)) != "null" {
		if json.Unmarshal(rawTK, &threadKey) != nil || !reThreadKey.MatchString(threadKey) {
			return IngestEventResponse{}, fmt.Errorf("%w: invalid thread_key", ErrInvalidArgument)
		}
	}

	rawData, ok := rawMap["data"]
	if !ok {
		return IngestEventResponse{}, fmt.Errorf("%w: data object is required", ErrInvalidArgument)
	}
	trimmedData := bytes.TrimSpace(rawData)
	if len(trimmedData) == 0 || trimmedData[0] != '{' {
		return IngestEventResponse{}, fmt.Errorf("%w: data must be a JSON object", ErrInvalidArgument)
	}
	var dataObj map[string]any
	if err := json.Unmarshal(trimmedData, &dataObj); err != nil || dataObj == nil {
		return IngestEventResponse{}, fmt.Errorf("%w: data must be a plain JSON object", ErrInvalidArgument)
	}
	canonicalData, err := canonicalJSON(dataObj)
	if err != nil {
		return IngestEventResponse{}, fmt.Errorf("%w: invalid data: %v", ErrInvalidArgument, err)
	}
	if len(canonicalData) > MaxEventDataBytes {
		return IngestEventResponse{}, fmt.Errorf("%w: data exceeds %d UTF-8 bytes", ErrInvalidArgument, MaxEventDataBytes)
	}

	payloadHash := sha256Hex(kind + "\x00" + threadKey + "\x00" + string(canonicalData))

	// Step 1: Under a SINGLE SQLite BEGIN IMMEDIATE write transaction (serializing across multiple
	// Service instances sharing the same SQLite DB), revalidate active credential_version (P1-8),
	// check audit table for duplicate/conflict, enforce sliding-window 12/min/bot quota using
	// fixed-width UTC timestamps (R7-P1-6), and reserve the pending audit row verifying
	// RowsAffected == 1 BEFORE invoking the waker (R7-P1-5)!
	auditID := uuid.NewString()

	var (
		duplicateResp bool
		waker         BotWaker
	)
	reserveErr := func() error {
		s.writeMu.Lock()
		defer s.writeMu.Unlock()

		conn, cErr := s.db.Writer().Conn(ctx)
		if cErr != nil {
			return cErr
		}
		if _, bErr := conn.ExecContext(ctx, `BEGIN IMMEDIATE`); bErr != nil {
			_ = conn.Close()
			return bErr
		}
		committed := false
		defer func() {
			if !committed {
				_, _ = conn.ExecContext(context.Background(), `ROLLBACK`)
			}
			_ = conn.Close()
		}()

		nowTime := s.nowUTC()
		cutoff := nowTime.Add(-time.Minute).Format(fixedUTCFormat)
		nowStr := nowTime.Format(fixedUTCFormat)

		var activeVer string
		err := conn.QueryRowContext(ctx, `
			SELECT c.credential_version
			FROM pa_connectors c
			JOIN pa_bots b ON b.id = c.bot_id AND b.deleted_at IS NULL
			WHERE c.id = ? AND c.revoked_at IS NULL
		`, binding.ID).Scan(&activeVer)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && activeVer != binding.CredentialVersion) {
			return ErrUnauthorized
		}
		if err != nil {
			return err
		}

		var existingHash, existingStatus string
		err = conn.QueryRowContext(ctx, `
			SELECT payload_hash, status FROM pa_connector_audit WHERE connector_id = ? AND event_id = ?
		`, binding.ID, id).Scan(&existingHash, &existingStatus)
		retryingFailed := false
		if err == nil {
			if !constantTimeHexEqual(existingHash, payloadHash) {
				return fmt.Errorf("%w: event id %q reused with different payload", ErrConflict, id)
			}
			if existingStatus == "accepted" {
				duplicateResp = true
				return nil
			}
			if existingStatus == "pending" {
				// NEVER delete a live pending reservation — concurrent identical sends MUST NOT wake twice (P1-6)!
				return fmt.Errorf("%w: event id %q is already in progress", ErrConflict, id)
			}
			if existingStatus == "ambiguous" {
				// P1-4 (R6): Prior wake already committed delivery before post-delivery metadata failure;
				// NEVER allow automatic retry reclamation to create a duplicate delivery!
				return fmt.Errorf("%w: event id %q had an ambiguous post-delivery outcome", ErrConflict, id)
			}
			// Only previously 'failed' (pre-delivery) attempts may be retried via CAS transition.
			retryingFailed = true
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}

		// Atomic quota count INSIDE BEGIN IMMEDIATE with fixed-width UTC timestamps (R7-P1-6).
		var recentCount int
		if err := conn.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM pa_connector_audit
			WHERE bot_id = ? AND status IN ('accepted', 'pending', 'ambiguous') AND created_at > ?
		`, binding.BotID, cutoff).Scan(&recentCount); err != nil {
			return err
		}
		if recentCount >= EventsPerMinutePerBot {
			return ErrRateLimited
		}

		if retryingFailed {
			res, uErr := conn.ExecContext(ctx, `
				UPDATE pa_connector_audit
				SET id = ?, status = 'pending', created_at = ?
				WHERE connector_id = ? AND event_id = ? AND status = 'failed'
			`, auditID, nowStr, binding.ID, id)
			if uErr != nil {
				return uErr
			}
			if n, raErr := res.RowsAffected(); raErr != nil || n != 1 {
				return fmt.Errorf("%w: event id %q is already being processed", ErrConflict, id)
			}
		} else {
			res, insErr := conn.ExecContext(ctx, `
				INSERT INTO pa_connector_audit (id, connector_id, bot_id, event_id, payload_hash, status, created_at)
				VALUES (?, ?, ?, ?, ?, 'pending', ?)
			`, auditID, binding.ID, binding.BotID, id, payloadHash, nowStr)
			if insErr != nil {
				return fmt.Errorf("%w: duplicate or concurrent event id %q", ErrConflict, id)
			}
			// R7-P1-5: Require RowsAffected == 1 on initial audit INSERT BEFORE invoking waker!
			if n, raErr := res.RowsAffected(); raErr != nil || n != 1 {
				return fmt.Errorf("failed to reserve connector audit row (affected=%d)", n)
			}
		}

		if _, cmErr := conn.ExecContext(ctx, `COMMIT`); cmErr != nil {
			return cmErr
		}
		committed = true
		waker = s.botWaker
		return nil
	}()
	if reserveErr != nil {
		return IngestEventResponse{}, reserveErr
	}
	if duplicateResp {
		return IngestEventResponse{ID: id, Duplicate: true}, nil
	}

	var threadRoute string
	if threadKey != "" {
		threadRoute = fmt.Sprintf("connector-thread:%s:%s", binding.ID, threadKey)
	}
	ingested := IngestedEvent{
		ConnectorID: binding.ID,
		BotID:       binding.BotID,
		EventID:     id,
		Kind:        "connector." + kind,
		ThreadKey:   threadKey,
		ThreadRoute: threadRoute,
		Wake:        binding.Wake,
		Data:        dataObj,
	}

	// Step 2: Deliver to BotWaker; distinguish committed-delivery post-delivery failures (transition
	// to non-reclaimable 'ambiguous') from pre-delivery failures (transition to reclaimable 'failed') (P1-4 R6, P1-6, P1-8).
	if waker != nil {
		if err := waker.HandleConnectorEvent(ctx, ingested); err != nil {
			type committedDeliveryError interface {
				DeliveryCommitted() bool
			}
			var cde committedDeliveryError
			nextAuditStatus := "failed"
			if errors.As(err, &cde) && cde.DeliveryCommitted() {
				nextAuditStatus = "ambiguous"
			}
			finCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			s.writeMu.Lock()
			uRes, uErr := s.db.Writer().ExecContext(finCtx, `
				UPDATE pa_connector_audit SET status = ? WHERE id = ? AND status = 'pending'
			`, nextAuditStatus, auditID)
			s.writeMu.Unlock()
			if uErr != nil {
				return IngestEventResponse{}, fmt.Errorf("waker failed (%v) and audit transition to %s failed: %w", err, nextAuditStatus, uErr)
			}
			if n, raErr := uRes.RowsAffected(); raErr != nil || n != 1 {
				return IngestEventResponse{}, fmt.Errorf("waker failed (%v) and audit transition to %s affected %d rows", err, nextAuditStatus, n)
			}
			return IngestEventResponse{}, err
		}
	}

	// Step 3: CAS-finalize audit row 'pending' -> 'accepted' atomically (P1-6, P1-8).
	// Do NOT overwrite an already-accepted wake delivery to 'failed' if the credential
	// was rotated concurrently during wake — preserving accepted evidence prevents duplicate wakes!
	finCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	s.writeMu.Lock()
	res, err := s.db.Writer().ExecContext(finCtx, `
		UPDATE pa_connector_audit SET status = 'accepted' WHERE id = ? AND status = 'pending'
	`, auditID)
	s.writeMu.Unlock()
	if err != nil {
		return IngestEventResponse{}, err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return IngestEventResponse{}, fmt.Errorf("%w: audit reservation finalization conflict", ErrConflict)
	}

	if s.bus != nil {
		s.bus.Publish(bus.Event{
			Topic:     "connector:event",
			Payload:   ingested,
			Timestamp: s.nowUTC(),
		})
	}
	return IngestEventResponse{ID: id, Duplicate: false}, nil
}

// --- External Connector / MCP Server Registry (PR #24, backed by mcp_servers table) ---

func (s *Service) ListExternalConnectors(ctx context.Context) ([]ExternalConnector, error) {
	rows, err := s.db.Reader().QueryContext(ctx, `
		SELECT id, name, transport, command, args_json, url, env_keys_json, enabled, created_at, updated_at
		FROM mcp_servers ORDER BY created_at ASC, id ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []ExternalConnector{}
	for rows.Next() {
		c, err := scanExternalConnector(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Service) GetExternalConnector(ctx context.Context, id string) (ExternalConnector, error) {
	row := s.db.Reader().QueryRowContext(ctx, `
		SELECT id, name, transport, command, args_json, url, env_keys_json, enabled, created_at, updated_at
		FROM mcp_servers WHERE id = ?
	`, id)
	c, err := scanExternalConnector(row)
	if errors.Is(err, sql.ErrNoRows) {
		return ExternalConnector{}, ErrNotFound
	}
	return c, err
}

func (s *Service) CreateExternalConnector(ctx context.Context, c ExternalConnector) (ExternalConnector, error) {
	c.Name = strings.TrimSpace(c.Name)
	c.Transport = strings.TrimSpace(c.Transport)
	if c.Name == "" || len(c.Name) > 120 {
		return ExternalConnector{}, fmt.Errorf("%w: name must be 1..120 chars", ErrInvalidArgument)
	}
	switch c.Transport {
	case "stdio":
		if strings.TrimSpace(c.Command) == "" {
			return ExternalConnector{}, fmt.Errorf("%w: stdio connector requires command", ErrInvalidArgument)
		}
	case "streamable-http", "sse":
		if strings.TrimSpace(c.URL) == "" {
			return ExternalConnector{}, fmt.Errorf("%w: %s connector requires url", ErrInvalidArgument, c.Transport)
		}
	default:
		return ExternalConnector{}, fmt.Errorf("%w: transport must be stdio, streamable-http, or sse", ErrInvalidArgument)
	}
	if c.ID == "" {
		c.ID = uuid.NewString()
	}
	if c.Args == nil {
		c.Args = []string{}
	}
	if c.EnvKeys == nil {
		c.EnvKeys = []string{}
	}
	argsJSON, _ := json.Marshal(c.Args)
	envJSON, _ := json.Marshal(c.EnvKeys)
	nowStr := s.nowUTC().Format(time.RFC3339Nano)
	enabledInt := 0
	if c.Enabled {
		enabledInt = 1
	}

	s.writeMu.Lock()
	_, err := s.db.Writer().ExecContext(ctx, `
		INSERT INTO mcp_servers (id, name, transport, command, args_json, url, env_keys_json, enabled, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, c.ID, c.Name, c.Transport, strings.TrimSpace(c.Command), string(argsJSON), strings.TrimSpace(c.URL), string(envJSON), enabledInt, nowStr, nowStr)
	s.writeMu.Unlock()
	if err != nil {
		return ExternalConnector{}, err
	}
	return s.GetExternalConnector(ctx, c.ID)
}

func (s *Service) UpdateExternalConnector(ctx context.Context, id string, patch map[string]any) (ExternalConnector, error) {
	curr, err := s.GetExternalConnector(ctx, id)
	if err != nil {
		return ExternalConnector{}, err
	}
	if v, ok := patch["name"].(string); ok {
		curr.Name = strings.TrimSpace(v)
	}
	if v, ok := patch["transport"].(string); ok {
		curr.Transport = strings.TrimSpace(v)
	}
	if v, ok := patch["command"].(string); ok {
		curr.Command = strings.TrimSpace(v)
	}
	if v, ok := patch["url"].(string); ok {
		curr.URL = strings.TrimSpace(v)
	}
	if v, ok := patch["enabled"].(bool); ok {
		curr.Enabled = v
	}
	if rawArgs, ok := patch["args"].([]any); ok {
		args := make([]string, 0, len(rawArgs))
		for _, a := range rawArgs {
			if str, ok := a.(string); ok {
				args = append(args, str)
			}
		}
		curr.Args = args
	}
	if rawEnv, ok := patch["env_keys"].([]any); ok {
		keys := make([]string, 0, len(rawEnv))
		for _, k := range rawEnv {
			if str, ok := k.(string); ok {
				keys = append(keys, str)
			}
		}
		curr.EnvKeys = keys
	}
	if curr.Name == "" {
		return ExternalConnector{}, fmt.Errorf("%w: name cannot be empty", ErrInvalidArgument)
	}

	argsJSON, _ := json.Marshal(curr.Args)
	envJSON, _ := json.Marshal(curr.EnvKeys)
	nowStr := s.nowUTC().Format(time.RFC3339Nano)
	enabledInt := 0
	if curr.Enabled {
		enabledInt = 1
	}

	s.writeMu.Lock()
	res, err := s.db.Writer().ExecContext(ctx, `
		UPDATE mcp_servers
		SET name = ?, transport = ?, command = ?, args_json = ?, url = ?, env_keys_json = ?, enabled = ?, updated_at = ?
		WHERE id = ?
	`, curr.Name, curr.Transport, curr.Command, string(argsJSON), curr.URL, string(envJSON), enabledInt, nowStr, id)
	s.writeMu.Unlock()
	if err != nil {
		return ExternalConnector{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ExternalConnector{}, ErrNotFound
	}
	return s.GetExternalConnector(ctx, id)
}

func (s *Service) DeleteExternalConnector(ctx context.Context, id string) error {
	s.writeMu.Lock()
	res, err := s.db.Writer().ExecContext(ctx, `DELETE FROM mcp_servers WHERE id = ?`, id)
	s.writeMu.Unlock()
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// CheckExternalHealth probes actual executable presence (stdio) or MCP HTTP initialize
// reachability (streamable-http/sse) instead of returning healthy from config alone (P1-22).
func (s *Service) CheckExternalHealth(ctx context.Context, id string) (ConnectorHealth, error) {
	c, err := s.GetExternalConnector(ctx, id)
	if err != nil {
		return ConnectorHealth{}, err
	}
	nowStr := s.nowUTC().Format(time.RFC3339Nano)
	if !c.Enabled {
		return ConnectorHealth{ID: c.ID, Status: "disabled", Detail: "connector is disabled", CheckedAt: nowStr}, nil
	}
	switch c.Transport {
	case "stdio":
		if c.Command == "" {
			return ConnectorHealth{ID: c.ID, Status: "misconfigured", Detail: "missing command", CheckedAt: nowStr}, nil
		}
		resolved, err := exec.LookPath(c.Command)
		if err != nil {
			return ConnectorHealth{ID: c.ID, Status: "unhealthy", Detail: fmt.Sprintf("executable %q not found: %v", c.Command, err), CheckedAt: nowStr}, nil
		}
		return ConnectorHealth{ID: c.ID, Status: "healthy", Detail: fmt.Sprintf("executable verified: %s", resolved), CheckedAt: nowStr}, nil

	case "streamable-http", "sse":
		if c.URL == "" {
			return ConnectorHealth{ID: c.ID, Status: "misconfigured", Detail: "missing url", CheckedAt: nowStr}, nil
		}
		probeCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		initBody := `{"jsonrpc":"2.0","id":"health-probe","method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"gian-host-probe","version":"0.8.4"}}}`
		req, err := http.NewRequestWithContext(probeCtx, http.MethodPost, c.URL, strings.NewReader(initBody))
		if err != nil {
			return ConnectorHealth{ID: c.ID, Status: "misconfigured", Detail: err.Error(), CheckedAt: nowStr}, nil
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		client := &http.Client{
			Timeout: 2 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
		resp, err := client.Do(req)
		if err != nil {
			return ConnectorHealth{ID: c.ID, Status: "unhealthy", Detail: fmt.Sprintf("endpoint unreachable: %v", err), CheckedAt: nowStr}, nil
		}
		const maxProbeBytes = 256 * 1024
		rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, maxProbeBytes+1))
		_ = resp.Body.Close()
		if readErr != nil {
			return ConnectorHealth{ID: c.ID, Status: "unhealthy", Detail: fmt.Sprintf("failed to read initialize response: %v", readErr), CheckedAt: nowStr}, nil
		}
		if len(rawBody) > maxProbeBytes {
			return ConnectorHealth{ID: c.ID, Status: "unhealthy", Detail: "MCP initialize response exceeded 256 KiB limit", CheckedAt: nowStr}, nil
		}
		// P1-17: Require HTTP 200 + valid JSON-RPC 2.0 initialize response (empty 204 MUST fail!).
		if resp.StatusCode != http.StatusOK {
			return ConnectorHealth{ID: c.ID, Status: "unhealthy", Detail: fmt.Sprintf("MCP initialize probe returned HTTP %d (expected 200)", resp.StatusCode), CheckedAt: nowStr}, nil
		}
		payloadBytes := extractJSONRPCBody(rawBody, resp.Header.Get("Content-Type"))
		if len(payloadBytes) == 0 {
			return ConnectorHealth{ID: c.ID, Status: "unhealthy", Detail: "MCP initialize response body is empty", CheckedAt: nowStr}, nil
		}
		var rpcResp struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      any             `json:"id"`
			Result  map[string]any  `json:"result"`
			Error   json.RawMessage `json:"error"`
		}
		if err := json.Unmarshal(payloadBytes, &rpcResp); err != nil {
			return ConnectorHealth{ID: c.ID, Status: "unhealthy", Detail: fmt.Sprintf("invalid JSON-RPC initialize response: %v", err), CheckedAt: nowStr}, nil
		}
		if rpcResp.JSONRPC != "2.0" {
			return ConnectorHealth{ID: c.ID, Status: "unhealthy", Detail: fmt.Sprintf("invalid jsonrpc version %q", rpcResp.JSONRPC), CheckedAt: nowStr}, nil
		}
		idStr, ok := rpcResp.ID.(string)
		if !ok || idStr != "health-probe" {
			return ConnectorHealth{ID: c.ID, Status: "unhealthy", Detail: fmt.Sprintf("mismatched JSON-RPC id %v", rpcResp.ID), CheckedAt: nowStr}, nil
		}
		if len(rpcResp.Error) > 0 && string(rpcResp.Error) != "null" {
			return ConnectorHealth{ID: c.ID, Status: "unhealthy", Detail: fmt.Sprintf("MCP initialize returned JSON-RPC error: %s", string(rpcResp.Error)), CheckedAt: nowStr}, nil
		}
		if rpcResp.Result == nil {
			return ConnectorHealth{ID: c.ID, Status: "unhealthy", Detail: "MCP initialize result missing", CheckedAt: nowStr}, nil
		}
		protoVer, _ := rpcResp.Result["protocolVersion"].(string)
		switch strings.TrimSpace(protoVer) {
		case "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25":
		default:
			return ConnectorHealth{ID: c.ID, Status: "unhealthy", Detail: fmt.Sprintf("unsupported MCP protocolVersion %q", protoVer), CheckedAt: nowStr}, nil
		}
		if caps, ok := rpcResp.Result["capabilities"].(map[string]any); !ok || len(caps) == 0 {
			return ConnectorHealth{ID: c.ID, Status: "unhealthy", Detail: "MCP initialize result capabilities object must be non-empty", CheckedAt: nowStr}, nil
		}
		serverInfo, ok := rpcResp.Result["serverInfo"].(map[string]any)
		if !ok || serverInfo == nil {
			return ConnectorHealth{ID: c.ID, Status: "unhealthy", Detail: "MCP initialize result missing serverInfo object", CheckedAt: nowStr}, nil
		}
		if sName, _ := serverInfo["name"].(string); strings.TrimSpace(sName) == "" {
			return ConnectorHealth{ID: c.ID, Status: "unhealthy", Detail: "MCP initialize result serverInfo.name is required", CheckedAt: nowStr}, nil
		}
		return ConnectorHealth{ID: c.ID, Status: "healthy", Detail: fmt.Sprintf("MCP initialize verified (protocolVersion=%s)", protoVer), CheckedAt: nowStr}, nil

	default:
		return ConnectorHealth{ID: c.ID, Status: "misconfigured", Detail: "unsupported transport", CheckedAt: nowStr}, nil
	}
}

func (s *Service) TestExternalConnector(ctx context.Context, id string) (ConnectorTestResult, error) {
	start := time.Now()
	health, err := s.CheckExternalHealth(ctx, id)
	if err != nil {
		return ConnectorTestResult{}, err
	}
	return ConnectorTestResult{
		ID:        id,
		OK:        health.Status == "healthy",
		LatencyMs: time.Since(start).Milliseconds(),
		Message:   health.Detail,
	}, nil
}

func (s *Service) getBindingLocked(ctx context.Context, botID, bindingID string) (Binding, error) {
	row := s.db.Reader().QueryRowContext(ctx, `
		SELECT id, bot_id, name, description, wake, credential_version, revoked_at, created_at, updated_at
		FROM pa_connectors WHERE id = ? AND bot_id = ?
	`, bindingID, botID)
	b, err := scanBinding(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Binding{}, ErrNotFound
	}
	return b, err
}

func buildProvisionResult(b Binding, rawToken, sendPath string) ProvisionResult {
	quoted := ShellSingleQuote(sendPath)
	return ProvisionResult{
		Binding:     b,
		Token:       rawToken,
		SendCommand: quoted, // Shell-quoted matching TS connector-files.ts:40 (P2-3)
		SendPath:    sendPath,
		Example:     fmt.Sprintf(`printf '%%s\n' '{"id":"evt-1","kind":"event","data":{"summary":"ok"}}' | %s`, quoted),
		IngressURL:  "http://localhost/integrations/pa/events",
	}
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanBinding(row rowScanner) (Binding, error) {
	var b Binding
	var wake int
	var revoked sql.NullString
	err := row.Scan(&b.ID, &b.BotID, &b.Name, &b.Description, &wake, &b.CredentialVersion, &revoked, &b.CreatedAt, &b.UpdatedAt)
	if err != nil {
		return Binding{}, err
	}
	b.Wake = wake != 0
	if revoked.Valid {
		b.RevokedAt = revoked.String
	}
	return b, nil
}

func scanExternalConnector(row rowScanner) (ExternalConnector, error) {
	var c ExternalConnector
	var argsJSON, envJSON string
	var enabled int
	err := row.Scan(&c.ID, &c.Name, &c.Transport, &c.Command, &argsJSON, &c.URL, &envJSON, &enabled, &c.CreatedAt, &c.UpdatedAt)
	if err != nil {
		return ExternalConnector{}, err
	}
	c.Enabled = enabled != 0
	c.Args = []string{}
	c.EnvKeys = []string{}
	_ = json.Unmarshal([]byte(argsJSON), &c.Args)
	_ = json.Unmarshal([]byte(envJSON), &c.EnvKeys)
	return c, nil
}

// canonicalJSON produces deterministic UTF-16 key-sorted JSON with HTML escaping
// disabled to match JS JSON.stringify + Object.keys().sort() byte-for-byte (P2-2).
func canonicalJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	if err := writeCanonicalJSON(&buf, v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func writeJSString(buf *bytes.Buffer, s string) {
	buf.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			buf.WriteString(`\"`)
		case '\\':
			buf.WriteString(`\\`)
		case '\b':
			buf.WriteString(`\b`)
		case '\f':
			buf.WriteString(`\f`)
		case '\n':
			buf.WriteString(`\n`)
		case '\r':
			buf.WriteString(`\r`)
		case '\t':
			buf.WriteString(`\t`)
		default:
			if r < 0x20 {
				_, _ = fmt.Fprintf(buf, `\u%04x`, r)
			} else {
				buf.WriteRune(r)
			}
		}
	}
	buf.WriteByte('"')
}

func writeJSONNoEscape(buf *bytes.Buffer, v any) error {
	if s, ok := v.(string); ok {
		writeJSString(buf, s)
		return nil
	}
	var tmp bytes.Buffer
	enc := json.NewEncoder(&tmp)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return err
	}
	b := tmp.Bytes()
	if len(b) > 0 && b[len(b)-1] == '\n' {
		b = b[:len(b)-1]
	}
	buf.Write(b)
	return nil
}

func extractJSONRPCBody(raw []byte, contentType string) []byte {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil
	}
	if strings.Contains(strings.ToLower(contentType), "text/event-stream") || bytes.HasPrefix(trimmed, []byte("event:")) || bytes.HasPrefix(trimmed, []byte("data:")) {
		var dataLines [][]byte
		for _, line := range bytes.Split(trimmed, []byte("\n")) {
			line = bytes.TrimRight(line, "\r")
			if bytes.HasPrefix(line, []byte("data:")) {
				dataLines = append(dataLines, bytes.TrimSpace(bytes.TrimPrefix(line, []byte("data:"))))
			}
		}
		if len(dataLines) > 0 {
			return bytes.Join(dataLines, []byte("\n"))
		}
		return nil
	}
	return trimmed
}

func compareUTF16(a, b string) bool {
	ua := utf16.Encode([]rune(a))
	ub := utf16.Encode([]rune(b))
	n := len(ua)
	if len(ub) < n {
		n = len(ub)
	}
	for i := 0; i < n; i++ {
		if ua[i] != ub[i] {
			return ua[i] < ub[i]
		}
	}
	return len(ua) < len(ub)
}

func writeCanonicalJSON(buf *bytes.Buffer, v any) error {
	switch val := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(val))
		for k := range val {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool { return compareUTF16(keys[i], keys[j]) })
		buf.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := writeJSONNoEscape(buf, k); err != nil {
				return err
			}
			buf.WriteByte(':')
			if err := writeCanonicalJSON(buf, val[k]); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
		return nil
	case []any:
		buf.WriteByte('[')
		for i, item := range val {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := writeCanonicalJSON(buf, item); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
		return nil
	default:
		return writeJSONNoEscape(buf, val)
	}
}
