package pamemory

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/writeguard"
)

const fixedUTCFormat = "2006-01-02T15:04:05.000000000Z"

// Option configures a Store instance.
type Option func(*Store)

// WithClock overrides the Store clock (primarily for deterministic tests).
func WithClock(clock func() time.Time) Option {
	return func(s *Store) {
		if clock != nil {
			s.clock = clock
		}
	}
}

// WithLogger sets the structured logger used for redacted audit logs.
func WithLogger(logger *slog.Logger) Option {
	return func(s *Store) {
		if logger != nil {
			s.logger = logger
		}
	}
}

// WithBus tells the app on "pa:changed" when a bot's claims changed.
func WithBus(b *bus.Bus) Option {
	return func(s *Store) { s.bus = b }
}

func (s *Store) publishChanged(botID string) {
	if s.bus == nil {
		return
	}
	s.bus.Publish(bus.Event{
		Topic:     "pa:changed",
		Payload:   map[string]any{"type": "pa:changed", "bot_id": botID},
		Timestamp: s.nowUTC(),
	})
}

// Store implements structured PA memory claims persistence, active-only FTS5
// search, transactional supersession, and full-chain active forgetting.
type Store struct {
	db      *sqlite.DB
	clock   func() time.Time
	logger  *slog.Logger
	bus     *bus.Bus
	writeMu sync.Mutex

	schemaOnce sync.Once
	schemaErr  error
}

// NewStore creates a new PA memory claims Store backed by SQLite.
func NewStore(db *sqlite.DB, opts ...Option) *Store {
	s := &Store{
		db:     db,
		clock:  time.Now,
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	return s
}

func (s *Store) ensureSchema(ctx context.Context) error {
	if s == nil || s.db == nil {
		return fmt.Errorf("%w: database unavailable", ErrInvalidArgument)
	}
	s.schemaOnce.Do(func() {
		s.schemaErr = s.db.EnsureMemoryClaimsSchema(ctx)
	})
	return s.schemaErr
}

func (s *Store) nowUTC() time.Time {
	return s.clock().UTC()
}

func parseOrDefaultTimestamp(raw string, fallback time.Time) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return fallback.UTC().Format(fixedUTCFormat), nil
	}
	if parsed, err := time.Parse(time.RFC3339Nano, trimmed); err == nil {
		return parsed.UTC().Format(fixedUTCFormat), nil
	}
	if parsed, err := time.Parse(time.RFC3339, trimmed); err == nil {
		return parsed.UTC().Format(fixedUTCFormat), nil
	}
	return "", fmt.Errorf("%w: timestamp %q must be RFC3339", ErrInvalidArgument, raw)
}

func validateNoNUL(field, value string) error {
	if strings.IndexByte(value, 0) >= 0 {
		return fmt.Errorf("%w: %s must not contain NUL bytes", ErrInvalidArgument, field)
	}
	return nil
}

func validateBoundedField(field, value string, minRunes, maxRunes int) error {
	if err := validateNoNUL(field, value); err != nil {
		return err
	}
	n := utf8.RuneCountInString(value)
	if n < minRunes || n > maxRunes {
		return fmt.Errorf("%w: %s must be %d..%d characters", ErrInvalidArgument, field, minRunes, maxRunes)
	}
	return nil
}

func nullString(s string) sql.NullString {
	if s == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: s, Valid: true}
}

// RecordClaim atomically inserts a new active claim and, when supersedes_claim_id
// is provided, marks the superseded claim inactive and removes it from FTS5 in
// the same SQLite write transaction.
func (s *Store) RecordClaim(ctx context.Context, in RecordClaimInput) (RecordClaimResult, error) {
	if err := s.ensureSchema(ctx); err != nil {
		return RecordClaimResult{}, err
	}

	botID := normalizeTrimmed(in.BotID)
	if botID == "" {
		return RecordClaimResult{}, fmt.Errorf("%w: bot_id is required", ErrInvalidArgument)
	}
	subject := normalizeTrimmed(in.Subject)
	if err := validateBoundedField("subject", subject, 1, MaxSubjectRunes); err != nil {
		return RecordClaimResult{}, err
	}
	scope := normalizeTrimmed(in.Scope)
	if scope == "" {
		scope = DefaultScope
	}
	if err := validateBoundedField("scope", scope, 1, MaxScopeRunes); err != nil {
		return RecordClaimResult{}, err
	}
	if err := ValidateKind(in.Kind); err != nil {
		return RecordClaimResult{}, err
	}
	content := normalizeTrimmed(in.Content)
	if err := validateBoundedField("content", content, 1, MaxContentRunes); err != nil {
		return RecordClaimResult{}, err
	}

	confidence := 1.0
	if in.Confidence != nil {
		confidence = *in.Confidence
	}
	if math.IsNaN(confidence) || math.IsInf(confidence, 0) || confidence < 0.0 || confidence > 1.0 {
		return RecordClaimResult{}, fmt.Errorf("%w: confidence must be between 0 and 1", ErrInvalidArgument)
	}

	now := s.nowUTC()
	nowStr := now.Format(fixedUTCFormat)
	effectiveAt, err := parseOrDefaultTimestamp(in.EffectiveAt, now)
	if err != nil {
		return RecordClaimResult{}, err
	}
	knownAt, err := parseOrDefaultTimestamp(in.KnownAt, now)
	if err != nil {
		return RecordClaimResult{}, err
	}

	supersedesID := normalizeTrimmed(in.SupersedesClaimID)
	sourceMsgID := normalizeTrimmed(in.SourceMsgID)
	sourceSessionID := normalizeTrimmed(in.SourceSessionID)
	sourcePath := normalizeTrimmed(in.SourcePath)
	for field, val := range map[string]string{
		"supersedes_claim_id": supersedesID,
		"source_msg_id":       sourceMsgID,
		"source_session_id":   sourceSessionID,
		"source_path":         sourcePath,
	} {
		if val != "" {
			if err := validateBoundedField(field, val, 1, MaxMetadataRunes); err != nil {
				return RecordClaimResult{}, err
			}
		}
	}

	claim := Claim{
		ID:                "clm_" + uuid.NewString(),
		BotID:             botID,
		Subject:           subject,
		Scope:             scope,
		Kind:              in.Kind,
		Content:           content,
		Status:            StatusActive,
		EffectiveAt:       effectiveAt,
		KnownAt:           knownAt,
		SupersedesClaimID: supersedesID,
		SourceMsgID:       sourceMsgID,
		SourceSessionID:   sourceSessionID,
		SourcePath:        sourcePath,
		Confidence:        confidence,
		CreatedAt:         nowStr,
		UpdatedAt:         nowStr,
	}

	releaseWrite := writeguard.Lock(&s.writeMu)
	defer releaseWrite()

	tx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return RecordClaimResult{}, err
	}
	defer func() { _ = tx.Rollback() }()

	if supersedesID != "" {
		var targetBotID, targetStatus string
		err := tx.QueryRowContext(ctx, `
			SELECT bot_id, status FROM pa_memory_claims WHERE id = ?
		`, supersedesID).Scan(&targetBotID, &targetStatus)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && targetBotID != botID) {
			return RecordClaimResult{}, fmt.Errorf("%w: superseded claim %q not found", ErrNotFound, supersedesID)
		}
		if err != nil {
			return RecordClaimResult{}, err
		}
		switch ClaimStatus(targetStatus) {
		case StatusForgotten:
			return RecordClaimResult{}, fmt.Errorf("%w: cannot supersede forgotten claim %q", ErrConflict, supersedesID)
		case StatusSuperseded:
			return RecordClaimResult{}, fmt.Errorf("%w: claim %q is already superseded", ErrConflict, supersedesID)
		case StatusActive:
		default:
			return RecordClaimResult{}, fmt.Errorf("%w: claim %q has unexpected status %q", ErrConflict, supersedesID, targetStatus)
		}

		res, err := tx.ExecContext(ctx, `
			UPDATE pa_memory_claims
			SET status = 'superseded', updated_at = ?
			WHERE id = ? AND bot_id = ? AND status = 'active'
		`, nowStr, supersedesID, botID)
		if err != nil {
			return RecordClaimResult{}, err
		}
		if n, _ := res.RowsAffected(); n != 1 {
			return RecordClaimResult{}, fmt.Errorf("%w: claim %q could not be superseded", ErrConflict, supersedesID)
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM pa_memory_claims_fts WHERE claim_id = ?`, supersedesID); err != nil {
			return RecordClaimResult{}, err
		}
	}

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO pa_memory_claims (
			id, bot_id, subject, scope, kind, content, status,
			effective_at, known_at, supersedes_claim_id,
			source_msg_id, source_session_id, source_path,
			confidence, created_at, updated_at, forgotten_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
	`,
		claim.ID, claim.BotID, claim.Subject, claim.Scope, string(claim.Kind), claim.Content, string(claim.Status),
		claim.EffectiveAt, claim.KnownAt, nullString(claim.SupersedesClaimID),
		nullString(claim.SourceMsgID), nullString(claim.SourceSessionID), nullString(claim.SourcePath),
		claim.Confidence, claim.CreatedAt, claim.UpdatedAt,
	); err != nil {
		return RecordClaimResult{}, err
	}

	if err := insertClaimFTSTx(ctx, tx, claim); err != nil {
		return RecordClaimResult{}, err
	}

	if err := tx.Commit(); err != nil {
		return RecordClaimResult{}, err
	}

	s.publishChanged(botID)
	return RecordClaimResult{
		Claim:             claim,
		SupersededClaimID: supersedesID,
	}, nil
}

func insertClaimFTSTx(ctx context.Context, tx *sql.Tx, claim Claim) error {
	_, err := tx.ExecContext(ctx, `
		INSERT INTO pa_memory_claims_fts (claim_id, bot_id, subject, scope, kind, content)
		VALUES (?, ?, ?, ?, ?, ?)
	`,
		claim.ID,
		claim.BotID,
		SegmentTextForFTS(claim.Subject),
		SegmentTextForFTS(claim.Scope),
		SegmentTextForFTS(string(claim.Kind)),
		SegmentTextForFTS(claim.Content),
	)
	return err
}

// GetClaim fetches a single claim strictly scoped to botID.
func (s *Store) GetClaim(ctx context.Context, botID, claimID string) (Claim, error) {
	if err := s.ensureSchema(ctx); err != nil {
		return Claim{}, err
	}
	botID = normalizeTrimmed(botID)
	claimID = normalizeTrimmed(claimID)
	if botID == "" || claimID == "" {
		return Claim{}, fmt.Errorf("%w: bot_id and claim_id are required", ErrInvalidArgument)
	}
	row := s.db.Reader().QueryRowContext(ctx, claimSelectSQL+` WHERE id = ? AND bot_id = ?`, claimID, botID)
	c, err := scanClaim(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Claim{}, ErrNotFound
	}
	return c, err
}

// SearchClaims searches claims strictly scoped to botID.
// By default (IncludeHistory == false and Status == ""), ONLY active claims are
// matched via pa_memory_claims_fts (0% zombie resurrection).
// When IncludeHistory == true (or explicit Status != active is requested), active
// claims are returned first followed by matching historical claims for audit/UI.
func (s *Store) SearchClaims(ctx context.Context, in SearchClaimsInput) (SearchClaimsResult, error) {
	if err := s.ensureSchema(ctx); err != nil {
		return SearchClaimsResult{}, err
	}

	botID := normalizeTrimmed(in.BotID)
	if botID == "" {
		return SearchClaimsResult{}, fmt.Errorf("%w: bot_id is required", ErrInvalidArgument)
	}
	query := normalizeTrimmed(in.Query)
	if query != "" {
		if err := validateBoundedField("query", query, 1, MaxQueryRunes); err != nil {
			return SearchClaimsResult{}, err
		}
	}
	scope := normalizeTrimmed(in.Scope)
	subject := normalizeTrimmed(in.Subject)
	if in.Kind != "" {
		if err := ValidateKind(in.Kind); err != nil {
			return SearchClaimsResult{}, err
		}
	}
	if in.Status != "" {
		if err := ValidateStatus(in.Status); err != nil {
			return SearchClaimsResult{}, err
		}
	}

	limit := in.Limit
	if limit < 0 {
		return SearchClaimsResult{}, fmt.Errorf("%w: limit must be positive", ErrInvalidArgument)
	}
	if limit == 0 {
		limit = DefaultLimit
	}
	if limit > MaxLimit {
		limit = MaxLimit
	}

	// Determine effective status policy: default active-only.
	// Explicit status=superseded|forgotten automatically queries that historical bucket.
	includeHistory := in.IncludeHistory || (in.Status != "" && in.Status != StatusActive)

	mode := claimCursorModeList
	if query != "" {
		mode = claimCursorModeSearch
	}
	filterHash := claimFilterHash(botID, query, scope, in.Kind, subject, in.Status, includeHistory)
	cursor, err := decodeClaimCursor(in.Cursor, mode, filterHash)
	if err != nil {
		return SearchClaimsResult{}, err
	}

	if query == "" {
		return s.listClaimsDirect(ctx, botID, scope, subject, in.Kind, in.Status, includeHistory, filterHash, cursor, limit)
	}

	matchExpr, queryTokens := BuildFTSMatchQuery(query)
	if matchExpr == "" {
		return SearchClaimsResult{Claims: []Claim{}, Total: 0}, nil
	}

	tx, err := s.db.Reader().BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return SearchClaimsResult{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var (
		activeTotal   int
		activeRows    []rankedClaim
		activeHasMore bool
	)

	// 1. Count and search active claims via FTS5 (unless caller explicitly requested only a non-active status).
	if in.Status == "" || in.Status == StatusActive {
		activeTotal, err = countActiveFTSTx(ctx, tx, botID, matchExpr, scope, subject, in.Kind)
		if err != nil {
			return SearchClaimsResult{}, err
		}
		if cursor == nil || cursor.Bucket == 0 {
			fetched, err := searchActiveFTSTx(ctx, tx, botID, matchExpr, scope, subject, in.Kind, cursor, limit+1)
			if err != nil {
				return SearchClaimsResult{}, err
			}
			if len(fetched) > limit {
				activeHasMore = true
				activeRows = fetched[:limit]
			} else {
				activeRows = fetched
			}
		}
	}

	// 2. If history is requested, count all matching historical claims and collect any rows needed for this page.
	var (
		histTotal int
		histPage  []Claim
	)
	if includeHistory && in.Status != StatusActive {
		need := 0
		if !activeHasMore {
			need = limit - len(activeRows)
		}
		var histCursor *claimCursor
		if cursor != nil && cursor.Bucket == 1 {
			histCursor = cursor
		}
		histPage, histTotal, err = searchHistoricalClaimsTx(ctx, tx, botID, queryTokens, scope, subject, in.Kind, in.Status, histCursor, need)
		if err != nil {
			return SearchClaimsResult{}, err
		}
	}

	results := make([]Claim, 0, limit)
	for _, rc := range activeRows {
		results = append(results, rc.claim)
	}

	var nextCursor string
	switch {
	case activeHasMore:
		last := activeRows[len(activeRows)-1]
		nextCursor, err = encodeClaimCursor(claimCursor{
			Version:     claimCursorVersion,
			Mode:        claimCursorModeSearch,
			FilterHash:  filterHash,
			Bucket:      0,
			RankBits:    math.Float64bits(last.rank),
			HasRank:     true,
			StatusRank:  0,
			EffectiveAt: last.claim.EffectiveAt,
			CreatedAt:   last.claim.CreatedAt,
			ID:          last.claim.ID,
		})
		if err != nil {
			return SearchClaimsResult{}, err
		}
	case len(activeRows) == limit:
		if len(histPage) > 0 {
			last := activeRows[len(activeRows)-1]
			nextCursor, err = encodeClaimCursor(claimCursor{
				Version:     claimCursorVersion,
				Mode:        claimCursorModeSearch,
				FilterHash:  filterHash,
				Bucket:      0,
				RankBits:    math.Float64bits(last.rank),
				HasRank:     true,
				StatusRank:  0,
				EffectiveAt: last.claim.EffectiveAt,
				CreatedAt:   last.claim.CreatedAt,
				ID:          last.claim.ID,
			})
			if err != nil {
				return SearchClaimsResult{}, err
			}
		}
	default:
		need := limit - len(activeRows)
		take := len(histPage)
		hasMoreHist := false
		if take > need {
			take = need
			hasMoreHist = true
		}
		results = append(results, histPage[:take]...)
		if hasMoreHist && take > 0 {
			last := results[len(results)-1]
			nextCursor, err = encodeClaimCursor(claimCursor{
				Version:     claimCursorVersion,
				Mode:        claimCursorModeSearch,
				FilterHash:  filterHash,
				Bucket:      1,
				StatusRank:  claimStatusRank(last.Status),
				EffectiveAt: last.EffectiveAt,
				CreatedAt:   last.CreatedAt,
				ID:          last.ID,
			})
			if err != nil {
				return SearchClaimsResult{}, err
			}
		}
	}

	return SearchClaimsResult{
		Claims:     results,
		Total:      activeTotal + histTotal,
		NextCursor: nextCursor,
	}, nil
}

type rankedClaim struct {
	claim Claim
	rank  float64
}

func (s *Store) listClaimsDirect(ctx context.Context, botID, scope, subject string, kind ClaimKind, status ClaimStatus, includeHistory bool, filterHash string, cursor *claimCursor, limit int) (SearchClaimsResult, error) {
	var baseWhere []string
	var baseArgs []any
	baseWhere = append(baseWhere, "bot_id = ?")
	baseArgs = append(baseArgs, botID)

	if status != "" {
		baseWhere = append(baseWhere, "status = ?")
		baseArgs = append(baseArgs, string(status))
	} else if !includeHistory {
		baseWhere = append(baseWhere, "status = 'active'")
	}
	if scope != "" {
		baseWhere = append(baseWhere, "scope = ?")
		baseArgs = append(baseArgs, scope)
	}
	if subject != "" {
		baseWhere = append(baseWhere, "subject = ?")
		baseArgs = append(baseArgs, subject)
	}
	if kind != "" {
		baseWhere = append(baseWhere, "kind = ?")
		baseArgs = append(baseArgs, string(kind))
	}

	tx, err := s.db.Reader().BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return SearchClaimsResult{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var total int
	countSQL := "SELECT COUNT(*) FROM pa_memory_claims WHERE " + strings.Join(baseWhere, " AND ")
	if err := tx.QueryRowContext(ctx, countSQL, baseArgs...).Scan(&total); err != nil {
		return SearchClaimsResult{}, err
	}

	pageWhere := append([]string{}, baseWhere...)
	pageArgs := append([]any{}, baseArgs...)
	if cursor != nil {
		pageWhere = append(pageWhere, `(
			(CASE status WHEN 'active' THEN 0 WHEN 'superseded' THEN 1 ELSE 2 END) > ?
			OR (
				(CASE status WHEN 'active' THEN 0 WHEN 'superseded' THEN 1 ELSE 2 END) = ?
				AND (effective_at, created_at, id) < (?, ?, ?)
			)
		)`)
		pageArgs = append(pageArgs, cursor.StatusRank, cursor.StatusRank, cursor.EffectiveAt, cursor.CreatedAt, cursor.ID)
	}

	sqlStr := claimSelectSQL + " WHERE " + strings.Join(pageWhere, " AND ") +
		" ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'superseded' THEN 1 ELSE 2 END ASC, effective_at DESC, created_at DESC, id DESC LIMIT ?"
	pageArgs = append(pageArgs, limit+1)

	rows, err := tx.QueryContext(ctx, sqlStr, pageArgs...)
	if err != nil {
		return SearchClaimsResult{}, err
	}
	defer rows.Close()

	claims := make([]Claim, 0, limit+1)
	for rows.Next() {
		c, err := scanClaim(rows)
		if err != nil {
			return SearchClaimsResult{}, err
		}
		claims = append(claims, c)
	}
	if err := rows.Err(); err != nil {
		return SearchClaimsResult{}, err
	}

	var nextCursor string
	if len(claims) > limit {
		claims = claims[:limit]
		last := claims[len(claims)-1]
		nextCursor, err = encodeClaimCursor(claimCursor{
			Version:     claimCursorVersion,
			Mode:        claimCursorModeList,
			FilterHash:  filterHash,
			StatusRank:  claimStatusRank(last.Status),
			EffectiveAt: last.EffectiveAt,
			CreatedAt:   last.CreatedAt,
			ID:          last.ID,
		})
		if err != nil {
			return SearchClaimsResult{}, err
		}
	}

	return SearchClaimsResult{
		Claims:     claims,
		Total:      total,
		NextCursor: nextCursor,
	}, nil
}

func activeFTSFilterClause(botID, matchExpr, scope, subject string, kind ClaimKind) ([]string, []any) {
	where := []string{
		"pa_memory_claims_fts MATCH ?",
		"c.bot_id = ?",
		"c.status = 'active'",
	}
	args := []any{matchExpr, botID}

	if scope != "" {
		where = append(where, "c.scope = ?")
		args = append(args, scope)
	}
	if subject != "" {
		where = append(where, "c.subject = ?")
		args = append(args, subject)
	}
	if kind != "" {
		where = append(where, "c.kind = ?")
		args = append(args, string(kind))
	}
	return where, args
}

func countActiveFTSTx(ctx context.Context, tx *sql.Tx, botID, matchExpr, scope, subject string, kind ClaimKind) (int, error) {
	where, args := activeFTSFilterClause(botID, matchExpr, scope, subject, kind)
	sqlStr := `
		SELECT COUNT(*)
		FROM pa_memory_claims_fts
		JOIN pa_memory_claims c ON c.id = pa_memory_claims_fts.claim_id
		WHERE ` + strings.Join(where, " AND ")
	var total int
	if err := tx.QueryRowContext(ctx, sqlStr, args...).Scan(&total); err != nil {
		return 0, err
	}
	return total, nil
}

func searchActiveFTSTx(ctx context.Context, tx *sql.Tx, botID, matchExpr, scope, subject string, kind ClaimKind, cursor *claimCursor, limit int) ([]rankedClaim, error) {
	where, args := activeFTSFilterClause(botID, matchExpr, scope, subject, kind)
	if cursor != nil {
		rank := math.Float64frombits(cursor.RankBits)
		where = append(where, `(
			bm25(pa_memory_claims_fts) > ?
			OR (
				bm25(pa_memory_claims_fts) = ?
				AND (c.effective_at, c.created_at, c.id) < (?, ?, ?)
			)
		)`)
		args = append(args, rank, rank, cursor.EffectiveAt, cursor.CreatedAt, cursor.ID)
	}

	sqlStr := `
		SELECT c.id, c.bot_id, c.subject, c.scope, c.kind, c.content, c.status,
		       c.effective_at, c.known_at, c.supersedes_claim_id,
		       c.source_msg_id, c.source_session_id, c.source_path,
		       c.confidence, c.created_at, c.updated_at, c.forgotten_at,
		       bm25(pa_memory_claims_fts) AS fts_rank
		FROM pa_memory_claims_fts
		JOIN pa_memory_claims c ON c.id = pa_memory_claims_fts.claim_id
		WHERE ` + strings.Join(where, " AND ") + `
		ORDER BY bm25(pa_memory_claims_fts) ASC, c.effective_at DESC, c.created_at DESC, c.id DESC
		LIMIT ?
	`
	args = append(args, limit)

	rows, err := tx.QueryContext(ctx, sqlStr, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	claims := make([]rankedClaim, 0, limit)
	for rows.Next() {
		c, rank, err := scanRankedClaim(rows)
		if err != nil {
			return nil, err
		}
		claims = append(claims, rankedClaim{claim: c, rank: rank})
	}
	return claims, rows.Err()
}

func searchHistoricalClaimsTx(ctx context.Context, tx *sql.Tx, botID string, queryTokens []string, scope, subject string, kind ClaimKind, status ClaimStatus, cursor *claimCursor, need int) ([]Claim, int, error) {
	var where []string
	var args []any
	where = append(where, "bot_id = ?")
	args = append(args, botID)

	if status == StatusSuperseded || status == StatusForgotten {
		where = append(where, "status = ?")
		args = append(args, string(status))
	} else {
		where = append(where, "status IN ('superseded', 'forgotten')")
	}
	if scope != "" {
		where = append(where, "scope = ?")
		args = append(args, scope)
	}
	if subject != "" {
		where = append(where, "subject = ?")
		args = append(args, subject)
	}
	if kind != "" {
		where = append(where, "kind = ?")
		args = append(args, string(kind))
	}

	sqlStr := claimSelectSQL + " WHERE " + strings.Join(where, " AND ") +
		" ORDER BY CASE status WHEN 'superseded' THEN 0 ELSE 1 END ASC, effective_at DESC, created_at DESC, id DESC"

	rows, err := tx.QueryContext(ctx, sqlStr, args...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	pageCap := need + 1
	if pageCap < 1 {
		pageCap = 1
	}
	out := make([]Claim, 0, pageCap)
	total := 0
	for rows.Next() {
		c, err := scanClaim(rows)
		if err != nil {
			return nil, 0, err
		}
		if c.Status == StatusForgotten {
			continue
		}
		if !matchesSegmentedTokens(c, queryTokens) {
			continue
		}
		total++
		if !isAfterHistoricalCursor(c, cursor) {
			continue
		}
		if len(out) < pageCap {
			out = append(out, c)
		}
	}
	return out, total, rows.Err()
}

// ForgetClaimChain atomically forgets the entire bidirectional supersession
// lineage connected to a claim ID or (subject, scope) target strictly within
// botID. Every claim in the lineage is marked status='forgotten', removed from
// pa_memory_claims_fts, and audited via redacted structured logs (never raw content).
func (s *Store) ForgetClaimChain(ctx context.Context, in ForgetClaimInput) (ForgetClaimResult, error) {
	if err := s.ensureSchema(ctx); err != nil {
		return ForgetClaimResult{}, err
	}

	botID := normalizeTrimmed(in.BotID)
	if botID == "" {
		return ForgetClaimResult{}, fmt.Errorf("%w: bot_id is required", ErrInvalidArgument)
	}
	claimID := normalizeTrimmed(in.ClaimID)
	subject := normalizeTrimmed(in.Subject)
	scope := normalizeTrimmed(in.Scope)

	if claimID == "" {
		if subject == "" || scope == "" {
			return ForgetClaimResult{}, fmt.Errorf("%w: provide claim_id or both subject and scope", ErrInvalidArgument)
		}
	}

	nowStr := s.nowUTC().Format(fixedUTCFormat)

	releaseWrite := writeguard.Lock(&s.writeMu)
	defer releaseWrite()

	tx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return ForgetClaimResult{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var seeds []string
	if claimID != "" {
		var existingID string
		err := tx.QueryRowContext(ctx, `
			SELECT id FROM pa_memory_claims WHERE id = ? AND bot_id = ?
		`, claimID, botID).Scan(&existingID)
		if errors.Is(err, sql.ErrNoRows) {
			return ForgetClaimResult{}, fmt.Errorf("%w: claim %q not found", ErrNotFound, claimID)
		}
		if err != nil {
			return ForgetClaimResult{}, err
		}
		seeds = append(seeds, existingID)
	} else {
		rows, err := tx.QueryContext(ctx, `
			SELECT id FROM pa_memory_claims
			WHERE bot_id = ? AND subject = ? AND scope = ?
			ORDER BY created_at ASC, id ASC
		`, botID, subject, scope)
		if err != nil {
			return ForgetClaimResult{}, err
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				_ = rows.Close()
				return ForgetClaimResult{}, err
			}
			seeds = append(seeds, id)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return ForgetClaimResult{}, err
		}
		_ = rows.Close()
	}

	if len(seeds) == 0 {
		if err := tx.Commit(); err != nil {
			return ForgetClaimResult{}, err
		}
		s.logForgetAudit(botID, claimID, subject, scope, nil, AffectedClaimRefs{
			SourcePaths:      []string{},
			SourceMsgIDs:     []string{},
			SourceSessionIDs: []string{},
		})
		return ForgetClaimResult{
			ForgottenClaimIDs: []string{},
			ForgottenCount:    0,
			AffectedRefs: AffectedClaimRefs{
				SourcePaths:      []string{},
				SourceMsgIDs:     []string{},
				SourceSessionIDs: []string{},
			},
		}, nil
	}

	type lineageNode struct {
		id              string
		createdAt       string
		supersedesID    string
		sourcePath      string
		sourceMsgID     string
		sourceSessionID string
	}

	visited := make(map[string]lineageNode, len(seeds))
	queue := append([]string{}, seeds...)

	for len(queue) > 0 {
		currID := queue[0]
		queue = queue[1:]
		if _, seen := visited[currID]; seen {
			continue
		}

		var node lineageNode
		var supersedes, srcPath, srcMsg, srcSess sql.NullString
		err := tx.QueryRowContext(ctx, `
			SELECT id, created_at, supersedes_claim_id, source_path, source_msg_id, source_session_id
			FROM pa_memory_claims
			WHERE id = ? AND bot_id = ?
		`, currID, botID).Scan(&node.id, &node.createdAt, &supersedes, &srcPath, &srcMsg, &srcSess)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return ForgetClaimResult{}, err
		}
		if supersedes.Valid {
			node.supersedesID = strings.TrimSpace(supersedes.String)
		}
		if srcPath.Valid {
			node.sourcePath = strings.TrimSpace(srcPath.String)
		}
		if srcMsg.Valid {
			node.sourceMsgID = strings.TrimSpace(srcMsg.String)
		}
		if srcSess.Valid {
			node.sourceSessionID = strings.TrimSpace(srcSess.String)
		}
		visited[currID] = node

		// Traverse ancestor (supersedes_claim_id).
		if node.supersedesID != "" {
			if _, seen := visited[node.supersedesID]; !seen {
				queue = append(queue, node.supersedesID)
			}
		}

		// Traverse descendants (claims that supersede currID within the same bot).
		dRows, err := tx.QueryContext(ctx, `
			SELECT id FROM pa_memory_claims
			WHERE bot_id = ? AND supersedes_claim_id = ?
		`, botID, currID)
		if err != nil {
			return ForgetClaimResult{}, err
		}
		var children []string
		for dRows.Next() {
			var childID string
			if err := dRows.Scan(&childID); err != nil {
				_ = dRows.Close()
				return ForgetClaimResult{}, err
			}
			children = append(children, childID)
		}
		if err := dRows.Err(); err != nil {
			_ = dRows.Close()
			return ForgetClaimResult{}, err
		}
		_ = dRows.Close()
		for _, childID := range children {
			if _, seen := visited[childID]; !seen {
				queue = append(queue, childID)
			}
		}
	}

	nodes := make([]lineageNode, 0, len(visited))
	for _, n := range visited {
		nodes = append(nodes, n)
	}
	sort.Slice(nodes, func(i, j int) bool {
		if nodes[i].createdAt != nodes[j].createdAt {
			return nodes[i].createdAt < nodes[j].createdAt
		}
		return nodes[i].id < nodes[j].id
	})

	forgottenIDs := make([]string, 0, len(nodes))
	pathSet := make(map[string]struct{})
	msgSet := make(map[string]struct{})
	sessSet := make(map[string]struct{})

	for _, n := range nodes {
		if _, err := tx.ExecContext(ctx, `
			UPDATE pa_memory_claims
			SET subject = ?,
			    scope = ?,
			    kind = ?,
			    content = ?,
			    status = 'forgotten',
			    source_msg_id = NULL,
			    source_session_id = NULL,
			    source_path = NULL,
			    confidence = 1.0,
			    forgotten_at = COALESCE(forgotten_at, ?),
			    updated_at = ?
			WHERE id = ? AND bot_id = ?
		`, ForgottenSubjectPlaceholder, DefaultScope, string(KindFact), ForgottenContentPlaceholder, nowStr, nowStr, n.id, botID); err != nil {
			return ForgetClaimResult{}, err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM pa_memory_claims_fts WHERE claim_id = ?`, n.id); err != nil {
			return ForgetClaimResult{}, err
		}
		forgottenIDs = append(forgottenIDs, n.id)
		if n.sourcePath != "" {
			pathSet[n.sourcePath] = struct{}{}
		}
		if n.sourceMsgID != "" {
			msgSet[n.sourceMsgID] = struct{}{}
		}
		if n.sourceSessionID != "" {
			sessSet[n.sourceSessionID] = struct{}{}
		}
	}

	if err := tx.Commit(); err != nil {
		return ForgetClaimResult{}, err
	}

	refs := AffectedClaimRefs{
		SourcePaths:      sortedKeys(pathSet),
		SourceMsgIDs:     sortedKeys(msgSet),
		SourceSessionIDs: sortedKeys(sessSet),
	}
	// The words still stand in the write-ahead log. A reader can hold it; then
	// they go with the next checkpoint.
	if err := s.db.Checkpoint(ctx); err != nil {
		s.logger.Debug("forgotten claims leave the write-ahead log later", "error", err)
	}
	s.logForgetAudit(botID, claimID, subject, scope, forgottenIDs, refs)
	s.publishChanged(botID)

	return ForgetClaimResult{
		ForgottenClaimIDs: forgottenIDs,
		ForgottenCount:    len(forgottenIDs),
		AffectedRefs:      refs,
	}, nil
}

// RebuildActiveFTS atomically rebuilds pa_memory_claims_fts strictly from
// status='active' rows in pa_memory_claims.
func (s *Store) RebuildActiveFTS(ctx context.Context) error {
	if err := s.ensureSchema(ctx); err != nil {
		return err
	}
	releaseWrite := writeguard.Lock(&s.writeMu)
	defer releaseWrite()

	tx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `DELETE FROM pa_memory_claims_fts`); err != nil {
		return err
	}
	rows, err := tx.QueryContext(ctx, claimSelectSQL+` WHERE status = 'active'`)
	if err != nil {
		return err
	}
	var active []Claim
	for rows.Next() {
		c, err := scanClaim(rows)
		if err != nil {
			_ = rows.Close()
			return err
		}
		active = append(active, c)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	_ = rows.Close()

	for _, c := range active {
		if err := insertClaimFTSTx(ctx, tx, c); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) logForgetAudit(botID, claimID, subject, scope string, forgottenIDs []string, refs AffectedClaimRefs) {
	if s.logger == nil {
		return
	}
	// Redacted audit log: emit only IDs, scope, and counts — never raw claim content.
	attrs := []any{
		"bot_id", botID,
		"forgotten_count", len(forgottenIDs),
		"forgotten_claim_ids", forgottenIDs,
		"affected_source_path_count", len(refs.SourcePaths),
		"affected_source_msg_count", len(refs.SourceMsgIDs),
		"affected_source_session_count", len(refs.SourceSessionIDs),
	}
	if claimID != "" {
		attrs = append(attrs, "trigger_claim_id", claimID)
	}
	if scope != "" {
		attrs = append(attrs, "has_scope_filter", true)
	}
	if subject != "" {
		attrs = append(attrs, "has_subject_filter", true)
	}
	s.logger.Info("pamemory: active forget chain completed", attrs...)
}

func sortedKeys(set map[string]struct{}) []string {
	if len(set) == 0 {
		return []string{}
	}
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

const claimSelectSQL = `
	SELECT id, bot_id, subject, scope, kind, content, status,
	       effective_at, known_at, supersedes_claim_id,
	       source_msg_id, source_session_id, source_path,
	       confidence, created_at, updated_at, forgotten_at
	FROM pa_memory_claims
`

type rowScanner interface {
	Scan(dest ...any) error
}

func scanClaim(row rowScanner) (Claim, error) {
	var c Claim
	var kindStr, statusStr string
	var supersedes, srcMsg, srcSess, srcPath, forgottenAt sql.NullString
	if err := row.Scan(
		&c.ID, &c.BotID, &c.Subject, &c.Scope, &kindStr, &c.Content, &statusStr,
		&c.EffectiveAt, &c.KnownAt, &supersedes,
		&srcMsg, &srcSess, &srcPath,
		&c.Confidence, &c.CreatedAt, &c.UpdatedAt, &forgottenAt,
	); err != nil {
		return Claim{}, err
	}
	c.Kind = ClaimKind(kindStr)
	c.Status = ClaimStatus(statusStr)
	if supersedes.Valid {
		c.SupersedesClaimID = supersedes.String
	}
	if srcMsg.Valid {
		c.SourceMsgID = srcMsg.String
	}
	if srcSess.Valid {
		c.SourceSessionID = srcSess.String
	}
	if srcPath.Valid {
		c.SourcePath = srcPath.String
	}
	if forgottenAt.Valid {
		c.ForgottenAt = forgottenAt.String
	}
	return c, nil
}

func scanRankedClaim(row rowScanner) (Claim, float64, error) {
	var c Claim
	var kindStr, statusStr string
	var supersedes, srcMsg, srcSess, srcPath, forgottenAt sql.NullString
	var rank float64
	if err := row.Scan(
		&c.ID, &c.BotID, &c.Subject, &c.Scope, &kindStr, &c.Content, &statusStr,
		&c.EffectiveAt, &c.KnownAt, &supersedes,
		&srcMsg, &srcSess, &srcPath,
		&c.Confidence, &c.CreatedAt, &c.UpdatedAt, &forgottenAt,
		&rank,
	); err != nil {
		return Claim{}, 0, err
	}
	c.Kind = ClaimKind(kindStr)
	c.Status = ClaimStatus(statusStr)
	if supersedes.Valid {
		c.SupersedesClaimID = supersedes.String
	}
	if srcMsg.Valid {
		c.SourceMsgID = srcMsg.String
	}
	if srcSess.Valid {
		c.SourceSessionID = srcSess.String
	}
	if srcPath.Valid {
		c.SourcePath = srcPath.String
	}
	if forgottenAt.Valid {
		c.ForgottenAt = forgottenAt.String
	}
	return c, rank, nil
}
