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
	"path/filepath"
	"regexp"
	"slices"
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

	StdioSecrets     StdioSecrets
	StdioIdleTTL     time.Duration
	StdioCallTimeout time.Duration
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
	probeSlots chan struct{}
	stdio      *stdioPool

	writeMu sync.Mutex

	refusalMu sync.Mutex
	refusals  map[string]*refusalLog
	hintMu    sync.Mutex
	hinted    map[string]bool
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
		probeSlots: make(chan struct{}, 4),
		stdio:      newStdioPool(opts),
		refusals:   map[string]*refusalLog{},
		hinted:     map[string]bool{},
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

// Read the clocks and the bounded history from the same SQLite snapshot.
const bindingSelect = `
	SELECT id, bot_id, name, description, icon, wake, credential_version, revoked_at, created_at, updated_at,
	       last_seen, last_heartbeat_at,
	       (SELECT json_group_array(json_object('time', time, 'kind', kind,
	               'result', CASE WHEN result = 'ok' AND told = 0 THEN 'listed' ELSE result END) ORDER BY seq DESC)
	        FROM pa_connector_recent WHERE connector_id = pa_connectors.id),
	       (SELECT json_group_array(json_object('time', time, 'kind', kind, 'reason', reason, 'count', count) ORDER BY seq DESC)
	        FROM pa_connector_refusals WHERE connector_id = pa_connectors.id)
	FROM pa_connectors`

// ListBindings lists all non-revoked connector bindings for a bot.
func (s *Service) ListBindings(ctx context.Context, botID string) ([]Binding, error) {
	if err := s.ExpireBindings(ctx); err != nil {
		return nil, err
	}
	s.flushRefusals(ctx)
	rows, err := s.db.Reader().QueryContext(ctx, bindingSelect+`
		WHERE bot_id = ? AND (revoked_at IS NULL OR EXISTS (SELECT 1 FROM pa_connector_lifecycle l WHERE l.binding_id=pa_connectors.id AND l.revocation_reason<>''))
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
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	for i := range out {
		if err := s.enrichBinding(ctx, &out[i]); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// usage counts what the limits are about: the connectors of all bots, and the
// events of this bot in the last minute.
func (s *Service) usage(ctx context.Context, botID string) (total, lastMinute int, err error) {
	err = s.db.Reader().QueryRowContext(ctx, `SELECT
		(SELECT COUNT(1) FROM pa_connectors WHERE revoked_at IS NULL),
		(SELECT COUNT(1) FROM pa_connector_audit
		 WHERE bot_id = ? AND status IN ('accepted', 'pending', 'ambiguous') AND created_at > ?)
	`, botID, s.nowUTC().Add(-time.Minute).Format(fixedUTCFormat)).Scan(&total, &lastMinute)
	return total, lastMinute, err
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

// validateBindingText trims and checks what the owner or a bot wrote.
func validateBindingText(name, description, icon *string) error {
	*name, *description, *icon = strings.TrimSpace(*name), strings.TrimSpace(*description), strings.TrimSpace(*icon)
	switch {
	case *name == "" || len(*name) > 120:
		return fmt.Errorf("%w: connector name must be 1..120 chars", ErrInvalidArgument)
	case len(*description) > 4096:
		return fmt.Errorf("%w: description exceeds 4096 bytes", ErrInvalidArgument)
	case len(*icon) > 128:
		return fmt.Errorf("%w: icon exceeds 128 bytes", ErrInvalidArgument)
	}
	return nil
}

// UpdateBinding renames a connector or changes its description, icon or whether
// it may wake the bot. Scripts keep working: the token stays.
func (s *Service) UpdateBinding(ctx context.Context, botID, bindingID string, req UpdateBindingRequest) (Binding, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	b, err := s.getBindingLocked(ctx, botID, bindingID)
	if err != nil {
		return Binding{}, err
	}
	if b.RevokedAt != "" {
		return Binding{}, fmt.Errorf("%w: connector %q is revoked", ErrConflict, bindingID)
	}
	before := b.Name
	if req.Name != nil {
		b.Name = *req.Name
	}
	if req.Description != nil {
		b.Description = *req.Description
	}
	if req.Icon != nil {
		b.Icon = *req.Icon
	}
	if req.Wake != nil {
		b.Wake = *req.Wake
	}
	if err := validateBindingText(&b.Name, &b.Description, &b.Icon); err != nil {
		return Binding{}, err
	}
	if !strings.EqualFold(b.Name, before) {
		others, err := s.activeNamesLocked(ctx, botID, bindingID)
		if err != nil {
			return Binding{}, err
		}
		if slices.ContainsFunc(others, func(other string) bool { return strings.EqualFold(other, b.Name) }) {
			return Binding{}, fmt.Errorf("%w: this bot already has a connector named %q", ErrConflict, b.Name)
		}
	}

	b.UpdatedAt = s.nowUTC().Format(time.RFC3339Nano)
	res, err := s.db.Writer().ExecContext(ctx, `
		UPDATE pa_connectors SET name = ?, description = ?, icon = ?, wake = ?, updated_at = ?
		WHERE id = ? AND bot_id = ? AND revoked_at IS NULL
	`, b.Name, b.Description, b.Icon, b.Wake, b.UpdatedAt, bindingID, botID)
	if err != nil {
		return Binding{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Binding{}, ErrNotFound
	}
	s.changed(botID)
	return b, nil
}

func (s *Service) activeNamesLocked(ctx context.Context, botID, exceptID string) ([]string, error) {
	rows, err := s.db.Reader().QueryContext(ctx, `SELECT name FROM pa_connectors WHERE bot_id = ? AND id <> ? AND revoked_at IS NULL`, botID, exceptID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var names []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		names = append(names, name)
	}
	return names, rows.Err()
}

// CreateBinding creates an active connector binding, writes 0600 credential file +
// 0700 send script BEFORE DB commit, defaults wake=false matching TS (P1-9), blocks
// owner-revoked names (P1-9), and enforces global (64) & per-bot (8) limits.
func (s *Service) CreateBinding(ctx context.Context, botID string, req CreateBindingRequest) (ProvisionResult, error) {
	return s.createBinding(ctx, botID, req, false)
}

// CreateBindingByOwner is the same from the app: what the owner unbound keeps
// the bot from binding it again, not the owner.
func (s *Service) CreateBindingByOwner(ctx context.Context, botID string, req CreateBindingRequest) (ProvisionResult, error) {
	return s.createBinding(ctx, botID, req, true)
}

func (s *Service) createBinding(ctx context.Context, botID string, req CreateBindingRequest, byOwner bool) (ProvisionResult, error) {
	expiry, err := s.bindingBounds(req)
	if err != nil {
		return ProvisionResult{}, err
	}
	if err := s.ExpireBindings(ctx); err != nil {
		return ProvisionResult{}, err
	}
	name, description, icon := req.Name, req.Description, req.Icon
	if err := validateBindingText(&name, &description, &icon); err != nil {
		return ProvisionResult{}, err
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
	} else if blocked && !byOwner {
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
	tx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return ProvisionResult{}, err
	}
	defer tx.Rollback()
	_, err = tx.ExecContext(ctx, `
		INSERT INTO pa_connectors (
			id, bot_id, name, description, icon, wake, token_hash, credential_version, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, connectorID, botID, name, description, icon, wakeInt, tokenHash, version, nowStr, nowStr)
	if err == nil {
		_, err = tx.ExecContext(ctx, `INSERT INTO pa_connector_lifecycle(binding_id,expires_at,max_events) VALUES(?,?,?)`, connectorID, expiry, req.MaxEvents)
	}
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		removeCredentialFileConfined(s.dataDir, botID, connectorID, version)
		removeCredentialFileConfined(s.dataDir, botID, connectorID, "send")
		return ProvisionResult{}, err
	}

	binding := Binding{
		ID:                connectorID,
		BotID:             botID,
		Name:              name,
		Description:       description,
		Icon:              icon,
		RecentEvents:      []EventSummary{},
		Wake:              wake,
		CredentialVersion: version,
		CreatedAt:         nowStr,
		UpdatedAt:         nowStr,
	}
	if err := s.enrichBinding(ctx, &binding); err != nil {
		return ProvisionResult{}, err
	}
	return s.provisionResult(binding, rawToken, sendPath), nil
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
	return s.provisionResult(binding, rawToken, sendPath), nil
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
	if err := s.db.EnsurePALifecycleSchema(ctx); err != nil {
		return false, err
	}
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

	tx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `UPDATE pa_connector_lifecycle SET revocation_reason='' WHERE binding_id=?`, bindingID); err != nil {
		return false, err
	}
	nowStr := s.nowUTC().Format(time.RFC3339Nano)
	res, err := tx.ExecContext(ctx, `UPDATE pa_connectors SET revoked_at=COALESCE(revoked_at,?),updated_at=? WHERE id=? AND bot_id=?`, nowStr, nowStr, bindingID, botID)
	if err != nil {
		return false, err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return false, ErrNotFound
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}

	if binding.CredentialVersion != "" {
		removeCredentialFileConfined(s.dataDir, botID, bindingID, binding.CredentialVersion)
	}
	s.changed(botID)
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
	if err := s.ExpireBindings(ctx); err != nil {
		return "", err
	}
	var version string
	err := s.db.Reader().QueryRowContext(ctx, `
		SELECT credential_version FROM pa_connectors WHERE id = ? AND (revoked_at IS NULL OR EXISTS(SELECT 1 FROM pa_connector_lifecycle l WHERE l.binding_id=pa_connectors.id AND l.revocation_reason<>''))
	`, connectorID).Scan(&version)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return version, err
}

// AuthenticateBearer validates an Authorization Bearer token (`pa1_<43-char-b64url>`)
// using SHA-256 lookup and constant-time comparison against active connectors of active bots.
func (s *Service) AuthenticateBearer(ctx context.Context, authHeader string) (Binding, error) {
	if err := s.ExpireBindings(ctx); err != nil {
		return Binding{}, err
	}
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
		WHERE c.token_hash = ? AND (c.revoked_at IS NULL OR EXISTS(SELECT 1 FROM pa_connector_lifecycle l WHERE l.binding_id=c.id AND l.revocation_reason<>''))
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
	ID           string `json:"id"`
	Duplicate    bool   `json:"duplicate"`
	Deduplicated bool   `json:"deduplicated"`
}

// IngestEvent validates the strict connector event envelope, revalidates the active
// credential version & non-revoked status (P1-8), enforces durable DB-backed rate limiting
// (P1-9), and persists the audit row atomically with delivery outcome so a failed waker
// allows clean retry rather than falsely returning duplicate (P1-8).
//
// What it did with the event shows on the connector's page, refusals included.
func (s *Service) IngestEvent(ctx context.Context, binding Binding, rawBody []byte) (IngestEventResponse, error) {
	if err := s.ExpireBindings(ctx); err != nil {
		return IngestEventResponse{}, err
	}
	resp, kind, err := s.ingestEvent(ctx, binding, rawBody)
	resp.Deduplicated = resp.Duplicate
	var refused refusedError
	switch {
	case errors.As(err, &refused):
		s.noteRefusal(ctx, binding, kind, refused.reason)
	case err == nil && resp.Duplicate:
		s.noteRefusal(ctx, binding, kind, repeated)
	case !errors.Is(err, ErrUnauthorized):
		s.changed(binding.BotID)
		if err == nil {
			s.deadlineCancelled(ctx, binding, resp.ID)
		}
	}
	return resp, err
}

func (s *Service) ingestEvent(ctx context.Context, binding Binding, rawBody []byte) (_ IngestEventResponse, kind string, _ error) {
	if len(rawBody) > MaxEventBodyBytes {
		return IngestEventResponse{}, "", refuse("too_large", ErrInvalidArgument, "body must be 1..%d bytes", MaxEventBodyBytes)
	}

	var rawMap map[string]json.RawMessage
	if err := json.Unmarshal(rawBody, &rawMap); err != nil || rawMap == nil {
		return IngestEventResponse{}, "", refuse("bad_json", ErrInvalidArgument, "body must be a JSON object")
	}
	rawKind, hasKind := rawMap["kind"]
	validKind := hasKind && json.Unmarshal(rawKind, &kind) == nil && reEventKind.MatchString(kind)
	if !validKind {
		kind = ""
	}
	for k := range rawMap {
		switch k {
		case "id", "kind", "data", "thread_key":
		default:
			return IngestEventResponse{}, kind, refuse("bad_field", ErrInvalidArgument, "unexpected field %q", k)
		}
	}

	var id, threadKey string
	if rawID, ok := rawMap["id"]; !ok || json.Unmarshal(rawID, &id) != nil || !reEventID.MatchString(id) {
		return IngestEventResponse{}, kind, refuse("bad_id", ErrInvalidArgument, "invalid id")
	}
	if !validKind {
		return IngestEventResponse{}, "", refuse("bad_kind", ErrInvalidArgument, "invalid kind")
	}
	if rawTK, ok := rawMap["thread_key"]; ok && string(bytes.TrimSpace(rawTK)) != "null" {
		if json.Unmarshal(rawTK, &threadKey) != nil || !reThreadKey.MatchString(threadKey) {
			return IngestEventResponse{}, kind, refuse("bad_thread_key", ErrInvalidArgument, "invalid thread_key")
		}
	}

	heartbeat := kind == "heartbeat"
	rawData, ok := rawMap["data"]
	if !ok && heartbeat {
		rawData, ok = json.RawMessage("{}"), true
	}
	if !ok {
		return IngestEventResponse{}, kind, refuse("bad_data", ErrInvalidArgument, "data object is required")
	}
	trimmedData := bytes.TrimSpace(rawData)
	if len(trimmedData) == 0 || trimmedData[0] != '{' {
		return IngestEventResponse{}, kind, refuse("bad_data", ErrInvalidArgument, "data must be a JSON object")
	}
	var dataObj map[string]any
	if err := json.Unmarshal(trimmedData, &dataObj); err != nil || dataObj == nil {
		return IngestEventResponse{}, kind, refuse("bad_data", ErrInvalidArgument, "data must be a plain JSON object")
	}
	canonicalData, err := canonicalJSON(dataObj)
	if err != nil {
		return IngestEventResponse{}, kind, refuse("bad_data", ErrInvalidArgument, "invalid data: %v", err)
	}
	if len(canonicalData) > MaxEventDataBytes {
		return IngestEventResponse{}, kind, refuse("data_too_large", ErrInvalidArgument, "data exceeds %d UTF-8 bytes", MaxEventDataBytes)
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

		var activeVer, revoked, reason, expires string
		err := conn.QueryRowContext(ctx, `
			SELECT c.credential_version, COALESCE(c.revoked_at,''), COALESCE(l.revocation_reason,''), COALESCE(l.expires_at,'')
			FROM pa_connectors c LEFT JOIN pa_connector_lifecycle l ON l.binding_id=c.id
			JOIN pa_bots b ON b.id = c.bot_id AND b.deleted_at IS NULL
			WHERE c.id = ? AND c.bot_id = ?
		`, binding.ID, binding.BotID).Scan(&activeVer, &revoked, &reason, &expires)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && activeVer != binding.CredentialVersion) {
			return ErrUnauthorized
		}
		if err != nil {
			return err
		}

		if revoked != "" && reason == "" {
			return ErrUnauthorized
		}
		var receiptHash, receiptOutcome string
		receiptErr := conn.QueryRowContext(ctx, `SELECT payload_hash,outcome FROM pa_connector_event_receipts WHERE binding_id=? AND event_id=? AND accepted_at IS NOT NULL`, binding.ID, id).Scan(&receiptHash, &receiptOutcome)
		if receiptErr != nil && !errors.Is(receiptErr, sql.ErrNoRows) {
			return receiptErr
		}
		if receiptErr == nil && (receiptOutcome == "accepted" || receiptOutcome == "heartbeat") {
			if !constantTimeHexEqual(receiptHash, payloadHash) {
				return refuse("id_reused", ErrConflict, "event id %q reused with different payload", id)
			}
			duplicateResp = true
			return nil
		}
		var existingHash, existingStatus string
		err = conn.QueryRowContext(ctx, `
			SELECT payload_hash, status FROM pa_connector_audit WHERE connector_id = ? AND event_id = ?
		`, binding.ID, id).Scan(&existingHash, &existingStatus)
		retryingFailed := false
		if err == nil {
			if !constantTimeHexEqual(existingHash, payloadHash) {
				return refuse("id_reused", ErrConflict, "event id %q reused with different payload", id)
			}
			if existingStatus == "accepted" || existingStatus == "heartbeat" {
				duplicateResp = true
				return nil
			}
			if existingStatus == "pending" {
				// NEVER delete a live pending reservation — concurrent identical sends MUST NOT wake twice (P1-6)!
				duplicateResp = true
				return nil
			}
			if existingStatus == "ambiguous" {
				// P1-4 (R6): Prior wake already committed delivery before post-delivery metadata failure;
				// NEVER allow automatic retry reclamation to create a duplicate delivery!
				return refuse("unclear", ErrConflict, "event id %q had an ambiguous post-delivery outcome", id)
			}
			// Only previously 'failed' (pre-delivery) attempts may be retried via CAS transition.
			retryingFailed = true
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}

		if revoked == "" && expires != "" && expires <= nowStr {
			if _, err := conn.ExecContext(ctx, `UPDATE pa_connector_lifecycle SET revocation_reason='ttl_expired' WHERE binding_id=?`, binding.ID); err != nil {
				return err
			}
			if _, err := conn.ExecContext(ctx, `UPDATE pa_connectors SET revoked_at=?,updated_at=? WHERE id=? AND revoked_at IS NULL`, nowStr, nowStr, binding.ID); err != nil {
				return err
			}
			if _, err := conn.ExecContext(ctx, `COMMIT`); err != nil {
				return err
			}
			committed = true
			return fmt.Errorf("%w: ttl_expired", ErrExpired)
		}
		if revoked != "" {
			return fmt.Errorf("%w: %s", ErrExpired, reason)
		}
		var slotsFull bool
		if err := conn.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM pa_connector_lifecycle l WHERE binding_id=? AND max_events IS NOT NULL AND accepted_events + (SELECT COUNT(*) FROM pa_connector_audit a WHERE a.connector_id=l.binding_id AND a.status='pending') >= max_events)`, binding.ID).Scan(&slotsFull); err != nil {
			return err
		}
		if slotsFull {
			return fmt.Errorf("%w: bounded connector event is pending", ErrConflict)
		}
		if _, err := conn.ExecContext(ctx, `INSERT INTO pa_connector_event_receipts(binding_id,event_id,kind,received_at,payload_hash) VALUES(?,?,?,?,?) ON CONFLICT(binding_id,event_id) DO NOTHING`, binding.ID, id, kind, nowStr, payloadHash); err != nil {
			return err
		}
		if _, err := conn.ExecContext(ctx, `INSERT INTO pa_connector_lifecycle(binding_id) VALUES(?) ON CONFLICT(binding_id) DO NOTHING`, binding.ID); err != nil {
			return err
		}

		// A heartbeat is terminal at receipt. It neither consumes nor checks wake quota.
		status, result := "pending", "pending"
		if heartbeat {
			status, result = "heartbeat", "ok"
		} else {
			var recentCount int
			if err := conn.QueryRowContext(ctx, `
				SELECT COUNT(1) FROM pa_connector_audit
				WHERE bot_id = ? AND status IN ('accepted', 'pending', 'ambiguous') AND created_at > ?
			`, binding.BotID, cutoff).Scan(&recentCount); err != nil {
				return err
			}
			if recentCount >= EventsPerMinutePerBot {
				return refusedError{error: ErrRateLimited, reason: "rate_limited"}
			}
		}

		if retryingFailed {
			res, uErr := conn.ExecContext(ctx, `
				UPDATE pa_connector_audit
				SET id = ?, status = ?, created_at = ?
				WHERE connector_id = ? AND event_id = ? AND status = 'failed'
			`, auditID, status, nowStr, binding.ID, id)
			if uErr != nil {
				return uErr
			}
			if n, raErr := res.RowsAffected(); raErr != nil || n != 1 {
				return fmt.Errorf("%w: event id %q is already being processed", ErrConflict, id)
			}
		} else {
			res, insErr := conn.ExecContext(ctx, `
				INSERT INTO pa_connector_audit (id, connector_id, bot_id, event_id, payload_hash, status, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?)
			`, auditID, binding.ID, binding.BotID, id, payloadHash, status, nowStr)
			if insErr != nil {
				return fmt.Errorf("%w: duplicate or concurrent event id %q", ErrConflict, id)
			}
			// R7-P1-5: Require RowsAffected == 1 on initial audit INSERT BEFORE invoking waker!
			if n, raErr := res.RowsAffected(); raErr != nil || n != 1 {
				return fmt.Errorf("failed to reserve connector audit row (affected=%d)", n)
			}
		}

		if _, err := conn.ExecContext(ctx, `
			UPDATE pa_connectors SET last_seen = ?,
				last_heartbeat_at = CASE WHEN ? THEN ? ELSE last_heartbeat_at END
			WHERE id = ?`, nowStr, heartbeat, nowStr, binding.ID); err != nil {
			return err
		}
		if _, err := conn.ExecContext(ctx, `
			INSERT INTO pa_connector_recent (connector_id, audit_id, time, kind, result, told)
			VALUES (?, ?, ?, ?, ?, CASE WHEN ? THEN NULL ELSE ? END)`, binding.ID, auditID, nowStr, kind, result, heartbeat, binding.Wake); err != nil {
			return err
		}
		if _, err := conn.ExecContext(ctx, `
			DELETE FROM pa_connector_recent WHERE seq IN (
				SELECT seq FROM pa_connector_recent WHERE connector_id = ? AND (kind = 'heartbeat') = ? ORDER BY seq DESC LIMIT -1 OFFSET ?
			)`, binding.ID, heartbeat, eventsKept); err != nil {
			return err
		}
		if _, cmErr := conn.ExecContext(ctx, `COMMIT`); cmErr != nil {
			return cmErr
		}
		committed = true
		waker = s.botWaker
		return nil
	}()
	if reserveErr != nil {
		return IngestEventResponse{}, kind, reserveErr
	}
	if duplicateResp || heartbeat {
		return IngestEventResponse{ID: id, Duplicate: duplicateResp}, kind, nil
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
			uRes, uErr := s.finalizeAttempt(finCtx, auditID, nextAuditStatus)
			if uErr != nil {
				return IngestEventResponse{}, kind, fmt.Errorf("waker failed (%v) and audit transition to %s failed: %w", err, nextAuditStatus, uErr)
			}
			if n, raErr := uRes.RowsAffected(); raErr != nil || n != 1 {
				return IngestEventResponse{}, kind, fmt.Errorf("waker failed (%v) and audit transition to %s affected %d rows", err, nextAuditStatus, n)
			}
			return IngestEventResponse{}, kind, err
		}
	}

	// Step 3: CAS-finalize audit row 'pending' -> 'accepted' atomically (P1-6, P1-8).
	// Do NOT overwrite an already-accepted wake delivery to 'failed' if the credential
	// was rotated concurrently during wake — preserving accepted evidence prevents duplicate wakes!
	finCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	res, err := s.finalizeAttempt(finCtx, auditID, "accepted")
	if err != nil {
		return IngestEventResponse{}, kind, err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return IngestEventResponse{}, kind, fmt.Errorf("%w: audit reservation finalization conflict", ErrConflict)
	}

	if s.bus != nil {
		s.bus.Publish(bus.Event{
			Topic:     "connector:event",
			Payload:   ingested,
			Timestamp: s.nowUTC(),
		})
	}
	return IngestEventResponse{ID: id, Duplicate: false}, kind, nil
}

// --- External Connector / MCP Server Registry (PR #24, backed by mcp_servers table) ---

func (s *Service) ListExternalConnectors(ctx context.Context) ([]ExternalConnector, error) {
	rows, err := s.db.Reader().QueryContext(ctx, `
		SELECT id, name, description, icon, transport, command, args_json, url, env_keys_json, enabled, created_at, updated_at, stdio_json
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
		SELECT id, name, description, icon, transport, command, args_json, url, env_keys_json, enabled, created_at, updated_at, stdio_json
		FROM mcp_servers WHERE id = ?
	`, id)
	c, err := scanExternalConnector(row)
	if errors.Is(err, sql.ErrNoRows) {
		return ExternalConnector{}, ErrNotFound
	}
	return c, err
}

var envKey = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func validateExternalMetadata(c ExternalConnector) error {
	if len(c.Description) > 4096 || len(c.Icon) > 128 {
		return fmt.Errorf("%w: description exceeds 4096 bytes or icon exceeds 128 bytes", ErrInvalidArgument)
	}
	if len(c.EnvKeys) > 128 {
		return fmt.Errorf("%w: expected at most 128 environment variable names", ErrInvalidArgument)
	}
	for _, key := range c.EnvKeys {
		if !envKey.MatchString(key) {
			return fmt.Errorf("%w: expected environment variable names only", ErrInvalidArgument)
		}
	}
	return nil
}

func (s *Service) CreateExternalConnector(ctx context.Context, c ExternalConnector) (ExternalConnector, error) {
	return s.CreateExternalConnectorWithSecrets(ctx, ExternalConnectorInput{ExternalConnector: c})
}

func (s *Service) CreateExternalConnectorWithSecrets(ctx context.Context, in ExternalConnectorInput) (ExternalConnector, error) {
	s.stdio.mu.Lock()
	defer s.stdio.mu.Unlock()
	if in.ID == "" {
		in.ID = uuid.NewString()
	}
	in.secretRefs = nil
	in.secretHeaderRefs = nil
	return s.saveExternal(ctx, in, true)
}

func (s *Service) UpdateExternalConnector(ctx context.Context, id string, patch map[string]any) (ExternalConnector, error) {
	s.stdio.mu.Lock()
	defer s.stdio.mu.Unlock()
	curr, err := s.GetExternalConnector(ctx, id)
	if err != nil {
		return ExternalConnector{}, err
	}
	in := ExternalConnectorInput{ExternalConnector: curr}
	// PATCH replaces whole fields, including maps. Never accept an ID or
	// Keychain reference from the request as the target of an update.
	if _, ok := patch["env"]; ok {
		in.Env = nil
	}
	if _, ok := patch["secret_env_keys"]; !ok {
		in.SecretEnvKeys = nil // infer from retained references and new values
	}
	if _, ok := patch["headers"]; ok {
		in.Headers = nil
	}
	if _, ok := patch["secret_header_keys"]; !ok {
		in.SecretHeaderKeys = nil
	}
	raw, err := json.Marshal(patch)
	if err != nil || json.Unmarshal(raw, &in) != nil {
		return ExternalConnector{}, fmt.Errorf("%w: invalid connector fields", ErrInvalidArgument)
	}
	in.ID = id
	_, switched := patch["enabled"]
	in.onlySwitched = switched && len(patch) == 1
	return s.saveExternal(ctx, in, false)
}

func (s *Service) saveExternal(ctx context.Context, in ExternalConnectorInput, create bool) (ExternalConnector, error) {
	c := in.ExternalConnector
	c.Name, c.Description, c.Icon = strings.TrimSpace(c.Name), strings.TrimSpace(c.Description), strings.TrimSpace(c.Icon)
	c.Command, c.Transport, c.URL = strings.TrimSpace(c.Command), strings.TrimSpace(c.Transport), strings.TrimSpace(c.URL)
	if c.Name == "" || len(c.Name) > 120 {
		return ExternalConnector{}, fmt.Errorf("%w: name must be 1..120 chars", ErrInvalidArgument)
	}
	if err := validateExternalMetadata(c); err != nil {
		return ExternalConnector{}, err
	}
	switch c.Transport {
	case "stdio":
		if len(c.Headers)+len(c.SecretHeaderKeys)+len(in.SecretHeaders) != 0 {
			return ExternalConnector{}, fmt.Errorf("%w: HTTP headers require HTTP or SSE transport", ErrInvalidArgument)
		}
		if err := validateStdio(&c, in.SecretEnv); err != nil {
			return ExternalConnector{}, err
		}
	case "http", "streamable-http", "sse":
		if err := validateHTTP(&c, in.SecretHeaders); err != nil {
			return ExternalConnector{}, err
		}
		if c.URL == "" {
			return ExternalConnector{}, fmt.Errorf("%w: %s connector requires url", ErrInvalidArgument, c.Transport)
		}
		if len(in.SecretEnv)+len(c.SecretEnvKeys)+len(c.Env) != 0 || c.Cwd != "" {
			return ExternalConnector{}, fmt.Errorf("%w: stdio fields require stdio transport", ErrInvalidArgument)
		}
	default:
		return ExternalConnector{}, fmt.Errorf("%w: transport must be stdio, streamable-http, or sse", ErrInvalidArgument)
	}
	// A server whose secret is gone can still be switched off.
	if !in.onlySwitched {
		if err := s.validateHeaderSecrecy(ctx, c, in.SecretHeaders); err != nil {
			return ExternalConnector{}, err
		}
	}
	if c.Args == nil {
		c.Args = []string{}
	}
	if c.EnvKeys == nil {
		c.EnvKeys = []string{}
	}
	argsJSON, _ := json.Marshal(c.Args)
	envJSON, _ := json.Marshal(c.EnvKeys)
	now := s.nowUTC().Format(time.RFC3339Nano)
	refs, err := s.stdio.stageSecrets(ctx, c, in.SecretEnv)
	if err != nil {
		return ExternalConnector{}, err
	}
	headerRefs, err := s.stdio.stageSecretValues(ctx, c.SecretHeaderKeys, c.secretHeaderRefs, in.SecretHeaders)
	if err != nil {
		s.stdio.retireSecrets(refs, c.secretRefs)
		return ExternalConnector{}, err
	}
	cfg, _ := json.Marshal(stdioConfig{Cwd: c.Cwd, Env: c.Env, SecretRefs: refs, Headers: c.Headers, SecretHeaderRefs: headerRefs})
	var result sql.Result
	if create {
		result, err = s.db.Writer().ExecContext(ctx, `
			INSERT INTO mcp_servers (id, name, description, icon, transport, command, args_json, url, env_keys_json, enabled, created_at, updated_at, stdio_json)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, c.ID, c.Name, c.Description, c.Icon, c.Transport, c.Command, string(argsJSON), c.URL, string(envJSON), c.Enabled, now, now, string(cfg))
	} else {
		result, err = s.db.Writer().ExecContext(ctx, `
			UPDATE mcp_servers
			SET name = ?, description = ?, icon = ?, transport = ?, command = ?, args_json = ?, url = ?, env_keys_json = ?, enabled = ?, updated_at = ?, stdio_json = ?
			WHERE id = ?
		`, c.Name, c.Description, c.Icon, c.Transport, c.Command, string(argsJSON), c.URL, string(envJSON), c.Enabled, now, string(cfg), c.ID)
	}
	if err == nil {
		if n, _ := result.RowsAffected(); n == 0 {
			err = ErrNotFound
		}
	}
	if err != nil {
		s.stdio.retireSecrets(refs, c.secretRefs)
		s.stdio.retireSecrets(headerRefs, c.secretHeaderRefs)
		return ExternalConnector{}, err
	}
	s.stdio.stopLocked(c.ID)
	if err := s.stdio.retireSecrets(c.secretRefs, refs); err != nil {
		return ExternalConnector{}, err
	}
	if err := s.stdio.retireSecrets(c.secretHeaderRefs, headerRefs); err != nil {
		return ExternalConnector{}, err
	}
	return s.GetExternalConnector(ctx, c.ID)
}

func (s *Service) DeleteExternalConnector(ctx context.Context, id string) error {
	s.stdio.mu.Lock()
	defer s.stdio.mu.Unlock()
	c, err := s.GetExternalConnector(ctx, id)
	if err != nil {
		return err
	}
	if _, err := s.db.Writer().ExecContext(ctx, `DELETE FROM mcp_servers WHERE id = ?`, id); err != nil {
		return err
	}
	s.stdio.stopLocked(id)
	return errors.Join(s.stdio.retireSecrets(c.secretRefs, nil), s.stdio.retireSecrets(c.secretHeaderRefs, nil))
}

func (s *Service) getBindingLocked(ctx context.Context, botID, bindingID string) (Binding, error) {
	row := s.db.Reader().QueryRowContext(ctx, bindingSelect+`
		WHERE id = ? AND bot_id = ?
	`, bindingID, botID)
	b, err := scanBinding(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Binding{}, ErrNotFound
	}
	return b, err
}

func (s *Service) provisionResult(b Binding, rawToken, sendPath string) ProvisionResult {
	quoted := ShellSingleQuote(sendPath)
	_, curl := s.commands(b)
	s.changed(b.BotID)
	return ProvisionResult{
		Binding:     b,
		Token:       rawToken,
		SendCommand: quoted, // Shell-quoted matching TS connector-files.ts:40 (P2-3)
		CurlCommand: curl,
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
	var recent, refused string
	err := row.Scan(&b.ID, &b.BotID, &b.Name, &b.Description, &b.Icon, &wake, &b.CredentialVersion, &revoked, &b.CreatedAt, &b.UpdatedAt,
		&b.LastSeenAt, &b.LastHeartbeatAt, &recent, &refused)
	if err != nil {
		return Binding{}, err
	}
	b.LastEventAt = b.LastSeenAt
	if err := json.Unmarshal([]byte(recent), &b.RecentEvents); err != nil {
		return Binding{}, err
	}
	var refusals []EventSummary
	if err := json.Unmarshal([]byte(refused), &refusals); err != nil {
		return Binding{}, err
	}
	for _, ev := range refusals {
		ev.Result = "refused"
		if ev.Reason == repeated {
			ev.Result, ev.Reason = repeated, ""
		}
		b.RecentEvents = append(b.RecentEvents, ev)
	}
	slices.SortStableFunc(b.RecentEvents, func(x, y EventSummary) int { return strings.Compare(y.Time, x.Time) })
	b.Wake = wake != 0
	if revoked.Valid {
		b.RevokedAt = revoked.String
	}
	return b, nil
}

func scanExternalConnector(row rowScanner) (ExternalConnector, error) {
	var c ExternalConnector
	var argsJSON, envJSON, stdioJSON string
	var enabled int
	err := row.Scan(&c.ID, &c.Name, &c.Description, &c.Icon, &c.Transport, &c.Command, &argsJSON, &c.URL, &envJSON, &enabled, &c.CreatedAt, &c.UpdatedAt, &stdioJSON)
	if err != nil {
		return ExternalConnector{}, err
	}
	c.Enabled = enabled != 0
	c.Args = []string{}
	c.EnvKeys = []string{}
	_ = json.Unmarshal([]byte(argsJSON), &c.Args)
	_ = json.Unmarshal([]byte(envJSON), &c.EnvKeys)
	{
		var cfg stdioConfig
		if json.Unmarshal([]byte(stdioJSON), &cfg) != nil {
			return ExternalConnector{}, errors.New("invalid connector configuration")
		}
		c.Cwd, c.Env, c.secretRefs = cfg.Cwd, cfg.Env, cfg.SecretRefs
		c.Headers, c.secretHeaderRefs = cfg.Headers, cfg.SecretHeaderRefs
		for key := range c.secretHeaderRefs {
			c.SecretHeaderKeys = append(c.SecretHeaderKeys, key)
		}
		slices.Sort(c.SecretHeaderKeys)
		for key := range c.secretRefs {
			c.SecretEnvKeys = append(c.SecretEnvKeys, key)
		}
		slices.Sort(c.SecretEnvKeys)
	}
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
