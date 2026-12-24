package mcp

import (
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
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

const (
	MCPTokenPrefix        = "gian_mcp_v1"
	MaxMCPTokenLen        = 512
	ProvisionalTTL        = 2 * time.Minute
	InternalSessionTTL    = 30 * 24 * time.Hour
	InternalRenewalWindow = 7 * 24 * time.Hour
	MinExternalTTL        = 60 * time.Second
	MaxExternalTTL        = 30 * 24 * time.Hour
	credScopeKeyPrefix    = "mcp.cred_scope."
)

var (
	ErrInvalidCredential = errors.New("mcp: invalid tool credential")
	ErrCredentialInvalid = errors.New("mcp: invalid credential argument")

	reMCPToken = regexp.MustCompile(`^gian_mcp_v1\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$`)
	dummyHash  = sha256Token("gian_mcp_v1.00000000-0000-0000-0000-000000000000.0000000000000000000000000000000000000000000")
)

// CredentialView is the non-secret view returned by credential listing APIs.
type CredentialView struct {
	ID        string   `json:"id"`
	ActorKind string   `json:"actor_kind"`
	ActorID   string   `json:"actor_id"`
	SessionID string   `json:"session_id,omitempty"`
	Role      string   `json:"role"`
	Grants    []string `json:"grants"`
	Renewable bool     `json:"renewable"`
	ExpiresAt string   `json:"expires_at"`
	RevokedAt string   `json:"revoked_at,omitempty"`
	CreatedAt string   `json:"created_at"`
}

// IssuedCredential includes the one-time raw Bearer token on issuance.
type IssuedCredential struct {
	Credential CredentialView `json:"credential"`
	Token      string         `json:"token"`
}

type provisionalRecord struct {
	id                string
	sessionID         string
	botID             string
	role              ActorRole
	tokenHash         string
	grants            []string
	channelEpochReady bool
	searchScope       pa.SearchScope
	expiresAt         time.Time
}

// CredentialStore manages Bearer token issuance, provisional session activation,
// constant-time verification, scope persistence, and 30-day sliding auto-renewal.
type CredentialStore struct {
	db       *sqlite.DB
	paEngine *pa.Engine
	clock    func() time.Time

	mu          sync.Mutex
	provisional map[string]*provisionalRecord // keyed by credential ID
}

// NewCredentialStore constructs a CredentialStore backed by tool_credentials.
func NewCredentialStore(db *sqlite.DB, paEngine *pa.Engine, clock func() time.Time) *CredentialStore {
	if clock == nil {
		clock = time.Now
	}
	return &CredentialStore{
		db:          db,
		paEngine:    paEngine,
		clock:       clock,
		provisional: make(map[string]*provisionalRecord),
	}
}

func sha256Token(tok string) string {
	sum := sha256.Sum256([]byte(tok))
	return hex.EncodeToString(sum[:])
}

func constTimeEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func generateMCPToken(credID string) (string, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	secret := base64.RawURLEncoding.EncodeToString(raw[:])
	return fmt.Sprintf("%s.%s.%s", MCPTokenPrefix, credID, secret), nil
}

// evictExpiredProvisionalsLocked removes expired unused provisional credentials (P2-6).
func (s *CredentialStore) evictExpiredProvisionalsLocked(now time.Time) {
	for id, rec := range s.provisional {
		if !now.Before(rec.expiresAt) {
			delete(s.provisional, id)
		}
	}
}

// ProvisionalCount returns the current number of active in-memory provisional credentials (for testing P2-6).
func (s *CredentialStore) ProvisionalCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.evictExpiredProvisionalsLocked(s.clock().UTC())
	return len(s.provisional)
}

// IssueExternalCredential issues a non-renewable external_controller token.
// Strictly forbids internal-only methods AND rejects admin-only grants for standard role (P2-1).
func (s *CredentialStore) IssueExternalCredential(ctx context.Context, clientID string, role ActorRole, grants []string, ttl time.Duration) (IssuedCredential, error) {
	clientID = strings.TrimSpace(clientID)
	if clientID == "" || len(clientID) > 128 {
		return IssuedCredential{}, fmt.Errorf("%w: client_id must be 1..128 chars", ErrCredentialInvalid)
	}
	if role != RoleAdmin && role != RoleStandard {
		return IssuedCredential{}, fmt.Errorf("%w: external role must be admin or standard", ErrCredentialInvalid)
	}
	if ttl == 0 {
		ttl = 24 * time.Hour
	}
	if ttl < MinExternalTTL || ttl > MaxExternalTTL {
		return IssuedCredential{}, fmt.Errorf("%w: external TTL must be between 60s and 30d", ErrCredentialInvalid)
	}
	if len(grants) == 0 {
		if role == RoleAdmin {
			grants = DefaultExternalAdminGrants()
		} else {
			grants = DefaultExternalStandardGrants()
		}
	}
	for _, g := range grants {
		if InternalOnlyMethod(g) {
			return IssuedCredential{}, fmt.Errorf("%w: external credentials cannot hold internal-only method %q", ErrCredentialInvalid, g)
		}
		if role != RoleAdmin && IsAdminOnlyMethod(g) {
			return IssuedCredential{}, fmt.Errorf("%w: standard credential cannot hold admin-only method %q", ErrCredentialInvalid, g)
		}
		if _, ok := LookupTool(g); !ok {
			return IssuedCredential{}, fmt.Errorf("%w: unknown method %q", ErrCredentialInvalid, g)
		}
	}

	credID := uuid.NewString()
	rawToken, err := generateMCPToken(credID)
	if err != nil {
		return IssuedCredential{}, err
	}
	tokenHash := sha256Token(rawToken)
	grantsJSON, _ := json.Marshal(grants)
	now := s.clock().UTC()
	exp := now.Add(ttl)

	s.mu.Lock()
	_, err = s.db.Writer().ExecContext(ctx, `
		INSERT INTO tool_credentials (
			id, actor_kind, actor_id, session_id, role, token_hash, grants_json,
			renewable, expires_at, created_at, updated_at
		) VALUES (?, ?, ?, NULL, ?, ?, ?, 0, ?, ?, ?)
	`, credID, string(ActorExternalController), clientID, string(role), tokenHash,
		string(grantsJSON), exp.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano))
	s.mu.Unlock()
	if err != nil {
		return IssuedCredential{}, err
	}

	return IssuedCredential{
		Credential: CredentialView{
			ID:        credID,
			ActorKind: string(ActorExternalController),
			ActorID:   clientID,
			Role:      string(role),
			Grants:    append([]string{}, grants...),
			Renewable: false,
			ExpiresAt: exp.Format(time.RFC3339Nano),
			CreatedAt: now.Format(time.RFC3339Nano),
		},
		Token: rawToken,
	}, nil
}

// InternalCredentialOptions tunes issuance for an internal session token.
type InternalCredentialOptions struct {
	SessionID         string
	BotID             string
	Role              ActorRole
	Grants            []string
	ChannelEpochReady bool
	SearchScope       pa.SearchScope
}

// lookupWorkerSessionDB queries pa_assignments directly from SQLite independently of
// optional PA engine wiring, failing closed on DB errors (P0-3).
func (s *CredentialStore) lookupWorkerSessionDB(ctx context.Context, sessionID string) (bool, error) {
	if strings.TrimSpace(sessionID) == "" {
		return false, nil
	}
	var count int
	err := s.db.Reader().QueryRowContext(ctx, `
		SELECT COUNT(1) FROM pa_assignments WHERE session_id = ?
	`, sessionID).Scan(&count)
	if err != nil {
		return false, err
	}
	return count > 0, nil
}

// lookupBotBySessionDB queries pa_bots directly from SQLite independently of
// optional PA engine wiring (P0-3). When called during initial PA bot session
// creation before pa_bots.session_id is committed, it falls back to verifying
// the session row's trusted session_type ('manager'/'pa_bot') and bot actor ID.
func (s *CredentialStore) lookupBotBySessionDB(ctx context.Context, sessionID string) (string, bool, error) {
	if strings.TrimSpace(sessionID) == "" {
		return "", false, nil
	}
	var botID string
	err := s.db.Reader().QueryRowContext(ctx, `
		SELECT id FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL LIMIT 1
	`, sessionID).Scan(&botID)
	if err == nil {
		return botID, true, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", false, err
	}
	var sessType string
	var actorID sql.NullString
	sErr := s.db.Reader().QueryRowContext(ctx, `
		SELECT COALESCE(session_type, ''), created_by_actor_id
		FROM sessions
		WHERE id = ? LIMIT 1
	`, sessionID).Scan(&sessType, &actorID)
	if errors.Is(sErr, sql.ErrNoRows) {
		return "", false, nil
	}
	if sErr != nil {
		return "", false, sErr
	}
	if (sessType == "manager" || sessType == "pa_bot") && actorID.Valid && strings.HasPrefix(actorID.String, "bot:") {
		candidate := strings.TrimSpace(strings.TrimPrefix(actorID.String, "bot:"))
		if candidate != "" {
			var deletedAt sql.NullString
			bErr := s.db.Reader().QueryRowContext(ctx, `
				SELECT deleted_at FROM pa_bots WHERE id = ? LIMIT 1
			`, candidate).Scan(&deletedAt)
			if errors.Is(bErr, sql.ErrNoRows) || (bErr == nil && !deletedAt.Valid) {
				return candidate, true, nil
			}
		}
	}
	return "", false, nil
}

// resolveTrustedSessionRoleAndGrants derives the authoritative role & grants directly
// from SQLite pa_assignments/pa_bots independently of optional PA engine wiring,
// failing closed on DB lookup errors so assigned PA Workers ALWAYS receive strictly
// pa.progress + browser.* + cua_* (P0-3, P2-1).
func (s *CredentialStore) resolveTrustedSessionRoleAndGrants(ctx context.Context, opts InternalCredentialOptions) (ActorRole, []string, string, error) {
	sessID := strings.TrimSpace(opts.SessionID)
	role := opts.Role
	if role == "" {
		role = RoleStandard
	}
	botID := strings.TrimSpace(opts.BotID)

	if sessID != "" {
		isWorker, err := s.lookupWorkerSessionDB(ctx, sessID)
		if err != nil {
			return "", nil, "", fmt.Errorf("failed to verify worker assignment: %w", err)
		}
		if isWorker {
			// Workers receive pa.progress + browser.* + cua_* by default and never
			// widen into other PA, session, interaction, IM, or schedule methods (P0-3).
			return RolePAWorker, append(PAWorkerToolGrants(), cuaGrant), "", nil
		}
		dbBotID, isBot, err := s.lookupBotBySessionDB(ctx, sessID)
		if err != nil {
			return "", nil, "", fmt.Errorf("failed to verify bot session binding: %w", err)
		}
		if isBot {
			botID = dbBotID
			role = RolePABot
		}
	}

	grants := opts.Grants
	if role == RolePAWorker {
		return RolePAWorker, append(PAWorkerToolGrants(), cuaGrant), "", nil
	}

	if len(grants) == 0 {
		switch role {
		case RolePABot:
			epochReady := opts.ChannelEpochReady
			if s.paEngine != nil && botID != "" && s.paEngine.IsChannelEpochReady(ctx, botID) {
				epochReady = true
			}
			// Dynamic desktop tools are not canonical methods and must not
			// leak into explicitly narrowed session credentials.
			grants = append(PABotToolGrants(epochReady), cuaGrant)
		default:
			grants = append(DefaultInternalSessionGrants(), cuaGrant)
		}
	} else {
		for _, g := range grants {
			if _, ok := LookupTool(g); !ok {
				return "", nil, "", fmt.Errorf("%w: unknown method %q", ErrCredentialInvalid, g)
			}
			if role != RoleAdmin && IsAdminOnlyMethod(g) {
				return "", nil, "", fmt.Errorf("%w: non-admin credential cannot hold admin-only method %q", ErrCredentialInvalid, g)
			}
		}
	}
	return role, grants, botID, nil
}

// IssueInternalSessionCredential issues an active, renewable 30-day internal session
// credential and persists its authorization scope atomically in ONE SQLite transaction (P0-1).
func (s *CredentialStore) IssueInternalSessionCredential(ctx context.Context, opts InternalCredentialOptions) (IssuedCredential, error) {
	sessID := strings.TrimSpace(opts.SessionID)
	if sessID == "" {
		return IssuedCredential{}, fmt.Errorf("%w: session_id is required", ErrCredentialInvalid)
	}
	role, grants, _, err := s.resolveTrustedSessionRoleAndGrants(ctx, opts)
	if err != nil {
		return IssuedCredential{}, err
	}

	scope := opts.SearchScope
	if scope == "" {
		scope = pa.SearchScopeDM
	}
	if scope != pa.SearchScopeDM && scope != pa.SearchScopeChannel {
		return IssuedCredential{}, fmt.Errorf("%w: invalid search scope %q", ErrCredentialInvalid, scope)
	}

	credID := uuid.NewString()
	rawToken, err := generateMCPToken(credID)
	if err != nil {
		return IssuedCredential{}, err
	}
	tokenHash := sha256Token(rawToken)
	grantsJSON, _ := json.Marshal(grants)
	now := s.clock().UTC()
	exp := now.Add(InternalSessionTTL)
	nowStr := now.Format(time.RFC3339Nano)
	expStr := exp.Format(time.RFC3339Nano)

	// P0-1: Persist credential row AND scope row atomically in ONE transaction!
	s.mu.Lock()
	tx, txErr := s.db.Writer().BeginTx(ctx, nil)
	if txErr != nil {
		s.mu.Unlock()
		return IssuedCredential{}, txErr
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO tool_credentials (
			id, actor_kind, actor_id, session_id, role, token_hash, grants_json,
			renewable, expires_at, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
	`, credID, string(ActorInternalSession), sessID, sessID, string(role), tokenHash,
		string(grantsJSON), expStr, nowStr, nowStr)
	if err == nil {
		_, err = tx.ExecContext(ctx, `
			INSERT INTO config (key, value, updated_at) VALUES (?, ?, ?)
			ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
		`, credScopeKeyPrefix+credID, string(scope), nowStr)
	}
	if err == nil {
		err = tx.Commit()
	} else {
		_ = tx.Rollback()
	}
	s.mu.Unlock()
	if err != nil {
		return IssuedCredential{}, err
	}

	return IssuedCredential{
		Credential: CredentialView{
			ID:        credID,
			ActorKind: string(ActorInternalSession),
			ActorID:   sessID,
			SessionID: sessID,
			Role:      string(role),
			Grants:    append([]string{}, grants...),
			Renewable: true,
			ExpiresAt: expStr,
			CreatedAt: nowStr,
		},
		Token: rawToken,
	}, nil
}

// IssueProvisionalInternalCredential issues an in-memory-only provisional token (2m TTL).
func (s *CredentialStore) IssueProvisionalInternalCredential(opts InternalCredentialOptions) (IssuedCredential, error) {
	sessID := strings.TrimSpace(opts.SessionID)
	if sessID == "" {
		return IssuedCredential{}, fmt.Errorf("%w: session_id is required", ErrCredentialInvalid)
	}
	role, grants, botID, err := s.resolveTrustedSessionRoleAndGrants(context.Background(), opts)
	if err != nil {
		return IssuedCredential{}, err
	}
	scope := opts.SearchScope
	if scope == "" {
		scope = pa.SearchScopeDM
	}

	credID := uuid.NewString()
	rawToken, err := generateMCPToken(credID)
	if err != nil {
		return IssuedCredential{}, err
	}
	now := s.clock().UTC()
	exp := now.Add(ProvisionalTTL)

	rec := &provisionalRecord{
		id:                credID,
		sessionID:         sessID,
		botID:             botID,
		role:              role,
		tokenHash:         sha256Token(rawToken),
		grants:            append([]string{}, grants...),
		channelEpochReady: opts.ChannelEpochReady,
		searchScope:       scope,
		expiresAt:         exp,
	}

	s.mu.Lock()
	s.evictExpiredProvisionalsLocked(now)
	s.provisional[credID] = rec
	s.mu.Unlock()

	return IssuedCredential{
		Credential: CredentialView{
			ID:        credID,
			ActorKind: string(ActorInternalSession),
			ActorID:   sessID,
			SessionID: sessID,
			Role:      string(role),
			Grants:    append([]string{}, grants...),
			Renewable: true,
			ExpiresAt: exp.Format(time.RFC3339Nano),
			CreatedAt: now.Format(time.RFC3339Nano),
		},
		Token: rawToken,
	}, nil
}

// ActivateProvisionalInternalSession promotes an in-memory provisional credential
// into an active, renewable 30-day persisted row in tool_credentials AND persists
// its scope atomically in ONE SQLite transaction (P0-1).
func (s *CredentialStore) ActivateProvisionalInternalSession(ctx context.Context, credID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.clock().UTC()
	s.evictExpiredProvisionalsLocked(now)
	rec, ok := s.provisional[credID]
	if !ok {
		return ErrInvalidCredential
	}
	scope := rec.searchScope
	if scope != pa.SearchScopeDM && scope != pa.SearchScopeChannel {
		return fmt.Errorf("%w: invalid provisional scope %q", ErrCredentialInvalid, scope)
	}
	grantsJSON, _ := json.Marshal(rec.grants)
	exp := now.Add(InternalSessionTTL)
	nowStr := now.Format(time.RFC3339Nano)
	expStr := exp.Format(time.RFC3339Nano)

	tx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO tool_credentials (
			id, actor_kind, actor_id, session_id, role, token_hash, grants_json,
			renewable, expires_at, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
	`, rec.id, string(ActorInternalSession), rec.sessionID, rec.sessionID, string(rec.role),
		rec.tokenHash, string(grantsJSON), expStr, nowStr, nowStr)
	if err == nil {
		_, err = tx.ExecContext(ctx, `
			INSERT INTO config (key, value, updated_at) VALUES (?, ?, ?)
			ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
		`, credScopeKeyPrefix+credID, string(scope), nowStr)
	}
	if err != nil {
		_ = tx.Rollback()
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	delete(s.provisional, credID)
	return nil
}

// AuthenticateBearer validates an Authorization: Bearer gian_mcp_v1.<uuid>.<secret> header,
// derives trusted role/worker/bot/origin scope from DB records, and enforces strict
// channel-scope non-escalation (P0-1, P0-3).
func (s *CredentialStore) AuthenticateBearer(ctx context.Context, authHeader string) (Actor, error) {
	if !strings.HasPrefix(authHeader, "Bearer ") {
		_ = constTimeEqual(dummyHash, dummyHash)
		return Actor{}, ErrInvalidCredential
	}
	rawToken := strings.TrimPrefix(authHeader, "Bearer ")
	if len(rawToken) > MaxMCPTokenLen {
		_ = constTimeEqual(dummyHash, dummyHash)
		return Actor{}, ErrInvalidCredential
	}
	matches := reMCPToken.FindStringSubmatch(rawToken)
	if len(matches) != 3 {
		_ = constTimeEqual(dummyHash, dummyHash)
		return Actor{}, ErrInvalidCredential
	}
	credID := matches[1]
	gotHash := sha256Token(rawToken)
	now := s.clock().UTC()

	// 1. Check in-memory provisional credentials first (evicting expired entries).
	s.mu.Lock()
	s.evictExpiredProvisionalsLocked(now)
	if prov, ok := s.provisional[credID]; ok {
		if !constTimeEqual(gotHash, prov.tokenHash) {
			s.mu.Unlock()
			return Actor{}, ErrInvalidCredential
		}
		actor := Actor{
			CredentialID:      prov.id,
			CallerID:          "internal-session:" + prov.sessionID,
			Kind:              ActorInternalSession,
			ActorID:           prov.sessionID,
			SessionID:         prov.sessionID,
			BotID:             prov.botID,
			Role:              prov.role,
			Grants:            append([]string{}, prov.grants...),
			Provisional:       true,
			ChannelEpochReady: prov.channelEpochReady,
			SearchScope:       prov.searchScope,
		}
		s.mu.Unlock()
		if actor.Role == RolePAWorker {
			actor.Grants = append(PAWorkerToolGrants(), cuaGrant)
		}
		return actor, nil
	}
	s.mu.Unlock()

	// 2. Lookup persisted credential by ID and verify SHA-256 hash in constant time.
	var actorKind, actorID, roleStr, storedHash, grantsJSON, expiresStr string
	var sessionID, revokedAt sql.NullString
	var renewable int
	err := s.db.Reader().QueryRowContext(ctx, `
		SELECT actor_kind, actor_id, session_id, role, token_hash, grants_json, renewable, expires_at, revoked_at
		FROM tool_credentials
		WHERE id = ?
	`, credID).Scan(&actorKind, &actorID, &sessionID, &roleStr, &storedHash, &grantsJSON, &renewable, &expiresStr, &revokedAt)
	if errors.Is(err, sql.ErrNoRows) {
		_ = constTimeEqual(gotHash, dummyHash)
		return Actor{}, ErrInvalidCredential
	}
	if err != nil {
		return Actor{}, err
	}
	if !constTimeEqual(gotHash, storedHash) {
		return Actor{}, ErrInvalidCredential
	}
	if revokedAt.Valid && revokedAt.String != "" {
		return Actor{}, ErrInvalidCredential
	}
	exp, err := time.Parse(time.RFC3339Nano, expiresStr)
	if err != nil || !now.Before(exp) {
		return Actor{}, ErrInvalidCredential
	}

	if renewable != 0 && exp.Sub(now) <= InternalRenewalWindow {
		newExp := now.Add(InternalSessionTTL).Format(time.RFC3339Nano)
		s.mu.Lock()
		_, _ = s.db.Writer().ExecContext(ctx, `
			UPDATE tool_credentials SET expires_at = ?, updated_at = ? WHERE id = ?
		`, newExp, now.Format(time.RFC3339Nano), credID)
		s.mu.Unlock()
	}

	var grants []string
	_ = json.Unmarshal([]byte(grantsJSON), &grants)

	actor := Actor{
		CredentialID: credID,
		Kind:         ActorKind(actorKind),
		ActorID:      actorID,
		Role:         ActorRole(roleStr),
		Grants:       grants,
		SearchScope:  "", // Fail closed until verified from persisted scope record (P0-1)
	}
	if sessionID.Valid {
		actor.SessionID = sessionID.String
	}

	if actor.Kind == ActorInternalSession {
		actor.CallerID = "internal-session:" + actor.SessionID

		// P0-1: Load persisted credential scope and FAIL CLOSED if unreadable, missing, or malformed!
		rawScope, ok, sErr := s.db.Settings().GetRaw(ctx, credScopeKeyPrefix+credID)
		if sErr != nil {
			return Actor{}, fmt.Errorf("failed to read credential scope: %w", sErr)
		}
		if !ok {
			return Actor{}, fmt.Errorf("%w: missing persisted credential scope", ErrInvalidCredential)
		}
		parsedScope := pa.SearchScope(strings.TrimSpace(rawScope))
		if parsedScope != pa.SearchScopeDM && parsedScope != pa.SearchScopeChannel {
			return Actor{}, fmt.Errorf("%w: malformed persisted credential scope %q", ErrInvalidCredential, rawScope)
		}
		actor.SearchScope = parsedScope

		// P0-3: Re-derive trusted Worker/Bot classification directly from SQLite independently of
		// optional PA engine wiring, failing closed on DB errors!
		if actor.SessionID != "" {
			isWorker, wErr := s.lookupWorkerSessionDB(ctx, actor.SessionID)
			if wErr != nil {
				return Actor{}, fmt.Errorf("failed to verify worker assignment: %w", wErr)
			}
			if isWorker {
				actor.Role = RolePAWorker
				actor.BotID = ""
				actor.Grants = append(PAWorkerToolGrants(), cuaGrant)
			} else {
				dbBotID, isBot, bErr := s.lookupBotBySessionDB(ctx, actor.SessionID)
				if bErr != nil {
					return Actor{}, fmt.Errorf("failed to verify bot session binding: %w", bErr)
				}
				if isBot {
					actor.BotID = dbBotID
					actor.Role = RolePABot
					if s.paEngine != nil {
						origin, oErr := s.paEngine.ActiveTurnOriginChecked(ctx, dbBotID)
						if oErr != nil {
							return Actor{}, fmt.Errorf("%w: unreadable bot active turn origin", ErrInvalidCredential)
						}
						if origin.Scope == pa.SearchScopeChannel {
							actor.SearchScope = pa.SearchScopeChannel
						}
						if s.paEngine.IsChannelEpochReady(ctx, dbBotID) {
							actor.ChannelEpochReady = true
						}
					} else {
						// R13-P0-1 & R13-P1-1: Even without PA engine wired, strictly verify BOTH live
						// running turns AND persisted bot origin fail-closed in one SQLite snapshot!
						origin, oErr := pa.VerifyBotActiveTurnOriginDB(ctx, s.db, dbBotID)
						if oErr != nil {
							return Actor{}, fmt.Errorf("%w: unreadable or inconsistent bot origin: %v", ErrInvalidCredential, oErr)
						}
						if origin.Scope == pa.SearchScopeChannel {
							actor.SearchScope = pa.SearchScopeChannel
						}
					}
				}
			}
		}
	} else {
		actor.CallerID = "external:" + actor.ActorID
		actor.SearchScope = pa.SearchScopeDM
	}
	return actor, nil
}

// ListCredentials returns all non-secret credential metadata rows.
func (s *CredentialStore) ListCredentials(ctx context.Context) ([]CredentialView, error) {
	rows, err := s.db.Reader().QueryContext(ctx, `
		SELECT id, actor_kind, actor_id, session_id, role, grants_json, renewable, expires_at, revoked_at, created_at
		FROM tool_credentials ORDER BY created_at DESC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []CredentialView{}
	for rows.Next() {
		var c CredentialView
		var sessID, revoked sql.NullString
		var grantsJSON string
		var renewable int
		if err := rows.Scan(&c.ID, &c.ActorKind, &c.ActorID, &sessID, &c.Role, &grantsJSON, &renewable, &c.ExpiresAt, &revoked, &c.CreatedAt); err != nil {
			return nil, err
		}
		if sessID.Valid {
			c.SessionID = sessID.String
		}
		if revoked.Valid {
			c.RevokedAt = revoked.String
		}
		c.Renewable = renewable != 0
		c.Grants = []string{}
		_ = json.Unmarshal([]byte(grantsJSON), &c.Grants)
		out = append(out, c)
	}
	return out, rows.Err()
}

// RevokeCredential revokes a persisted or provisional credential.
func (s *CredentialStore) RevokeCredential(ctx context.Context, credID string) error {
	s.mu.Lock()
	if _, ok := s.provisional[credID]; ok {
		delete(s.provisional, credID)
		s.mu.Unlock()
		return nil
	}
	nowStr := s.clock().UTC().Format(time.RFC3339Nano)
	res, err := s.db.Writer().ExecContext(ctx, `
		UPDATE tool_credentials SET revoked_at = ?, updated_at = ? WHERE id = ? AND revoked_at IS NULL
	`, nowStr, nowStr, credID)
	s.mu.Unlock()
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrInvalidCredential
	}
	return nil
}

// RevokeSessionCredentials revokes all provisional and persisted credentials belonging to sessionID.
func (s *CredentialStore) RevokeSessionCredentials(ctx context.Context, sessionID string) (int, error) {
	sessID := strings.TrimSpace(sessionID)
	if sessID == "" {
		return 0, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	revoked := 0
	for id, rec := range s.provisional {
		if rec.sessionID == sessID {
			delete(s.provisional, id)
			revoked++
		}
	}
	nowStr := s.clock().UTC().Format(time.RFC3339Nano)
	res, err := s.db.Writer().ExecContext(ctx, `
		UPDATE tool_credentials
		SET revoked_at = ?, updated_at = ?
		WHERE session_id = ? AND revoked_at IS NULL AND (
			actor_kind = ? OR (actor_kind = ? AND EXISTS (
				SELECT 1 FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL
			))
		)
	`, nowStr, nowStr, sessID, string(ActorInternalSession), string(ActorExternalController), sessID)
	if err != nil {
		return revoked, err
	}
	if n, _ := res.RowsAffected(); n > 0 {
		revoked += int(n)
	}
	return revoked, nil
}

// RevokeAllInternalSessionCredentials revokes all provisional and persisted internal session credentials.
func (s *CredentialStore) RevokeAllInternalSessionCredentials(ctx context.Context) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	revoked := len(s.provisional)
	clear(s.provisional)
	nowStr := s.clock().UTC().Format(time.RFC3339Nano)
	res, err := s.db.Writer().ExecContext(ctx, `
		UPDATE tool_credentials
		SET revoked_at = ?, updated_at = ?
		WHERE actor_kind = ? AND revoked_at IS NULL
	`, nowStr, nowStr, string(ActorInternalSession))
	if err != nil {
		return revoked, err
	}
	if n, _ := res.RowsAffected(); n > 0 {
		revoked += int(n)
	}
	return revoked, nil
}
