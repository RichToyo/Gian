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
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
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

// HostSessionOptions reads the stored type and PA bindings together. Do not
// use the wire representation here: it maps unknown types to coding.
func (s *CredentialStore) HostSessionOptions(ctx context.Context, sessionID string) (InternalCredentialOptions, error) {
	id := strings.TrimSpace(sessionID)
	if id == "" || s.db == nil {
		return InternalCredentialOptions{}, fmt.Errorf("%w: session storage and ID required", ErrCredentialInvalid)
	}
	var typ, creator string
	var bound sql.NullString
	var assigned, botParent, deleted bool
	err := s.db.Reader().QueryRowContext(ctx, `
		SELECT s.session_type, coalesce(s.created_by_actor_id, ''),
		       EXISTS(SELECT 1 FROM pa_assignments WHERE session_id = s.id),
		       (SELECT id FROM pa_bots WHERE session_id = s.id AND deleted_at IS NULL LIMIT 1),
		       EXISTS(SELECT 1 FROM pa_bots WHERE session_id = trim(s.created_by_actor_id)),
		       EXISTS(SELECT 1 FROM pa_bots WHERE session_id = s.id AND deleted_at IS NOT NULL)
		FROM sessions s WHERE s.id = ?
	`, id).Scan(&typ, &creator, &assigned, &bound, &botParent, &deleted)
	if errors.Is(err, sql.ErrNoRows) {
		return InternalCredentialOptions{}, fmt.Errorf("%w: session: %w", ErrCredentialInvalid, storage.ErrNotFound)
	}
	if err != nil {
		return InternalCredentialOptions{}, fmt.Errorf("verify session authority: %w", err)
	}

	switch typ {
	case "coding", "manager", "subtask", "pa_bot", "pa_worker":
	default:
		return InternalCredentialOptions{}, fmt.Errorf("%w: unsupported session type %q", ErrCredentialInvalid, typ)
	}

	opts := InternalCredentialOptions{SessionID: id}
	creator = strings.TrimSpace(creator)
	switch {
	case assigned || typ == "pa_worker" || (typ == "subtask" && botParent):
		// Worker attachment can precede insertion of the assignment.
		opts.Role = RolePAWorker
	case bound.Valid:
		// Older primary sessions may have type coding and no creator marker.
		opts.Role, opts.BotID = RolePABot, bound.String
	case strings.HasPrefix(creator, "bot:"):
		// The first attachment can precede creation of the pa_bots row.
		if (typ != "manager" && typ != "pa_bot") || deleted {
			return InternalCredentialOptions{}, fmt.Errorf("%w: invalid bot session", ErrCredentialInvalid)
		}
		opts.Role, opts.BotID = RolePABot, strings.TrimSpace(strings.TrimPrefix(creator, "bot:"))
		if err := s.db.Reader().QueryRowContext(ctx,
			"SELECT EXISTS(SELECT 1 FROM pa_bots WHERE id = ? AND deleted_at IS NOT NULL)", opts.BotID,
		).Scan(&deleted); err != nil || deleted {
			return InternalCredentialOptions{}, fmt.Errorf("%w: cannot verify bot identity", ErrCredentialInvalid)
		}
	case typ == "pa_bot" || deleted:
		return InternalCredentialOptions{}, fmt.Errorf("%w: unbound bot session", ErrCredentialInvalid)
	case typ == "coding" || typ == "manager" || typ == "subtask":
		opts.Role = RoleAdmin
	default:
		return InternalCredentialOptions{}, fmt.Errorf("%w: no session role", ErrCredentialInvalid)
	}
	if opts.Role == RolePABot && strings.TrimSpace(opts.BotID) == "" {
		return InternalCredentialOptions{}, fmt.Errorf("%w: empty bot identity", ErrCredentialInvalid)
	}
	return opts, nil
}

func (s *CredentialStore) resolveTrustedSessionRoleAndGrants(ctx context.Context, opts InternalCredentialOptions) (ActorRole, []string, string, error) {
	role := opts.Role
	if role == "" {
		role = RoleStandard
	}
	if !validActorRole(ActorInternalSession, role) {
		return "", nil, "", fmt.Errorf("%w: unknown internal role", ErrCredentialInvalid)
	}
	trusted, err := s.HostSessionOptions(ctx, opts.SessionID)
	if err != nil {
		return "", nil, "", err
	}
	botID := trusted.BotID
	if trusted.Role != RoleAdmin {
		role = trusted.Role
	} else if role == RolePABot {
		return "", nil, "", fmt.Errorf("%w: missing bot binding", ErrCredentialInvalid)
	}

	grants := opts.Grants

	if len(grants) == 0 {
		switch role {
		case RolePAWorker:
			return role, append(PAWorkerToolGrants(), cuaGrant, stdioGrant), "", nil
		case RolePABot:
			epochReady := opts.ChannelEpochReady
			if s.paEngine != nil && botID != "" && s.paEngine.IsChannelEpochReady(ctx, botID) {
				epochReady = true
			}
			// Dynamic desktop tools are not canonical methods and must not
			// leak into explicitly narrowed session credentials.
			grants = append(PABotToolGrants(epochReady), cuaGrant, stdioGrant)
		default:
			grants = append(DefaultInternalSessionGrants(), cuaGrant, stdioGrant)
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
	if role == RolePAWorker {
		grants = workerGrants(grants)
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
	defer s.mu.Unlock()
	tx, txErr := s.db.Writer().BeginTx(ctx, nil)
	if txErr != nil {
		return IssuedCredential{}, txErr
	}
	defer tx.Rollback()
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

func (s *CredentialStore) validProvisionalBinding(ctx context.Context, rec *provisionalRecord) bool {
	trusted, err := s.HostSessionOptions(ctx, rec.sessionID)
	if err != nil || trusted.BotID != rec.botID {
		return false
	}
	// Explicitly narrower roles are allowed on ordinary sessions.
	return trusted.Role == RoleAdmin || trusted.Role == rec.role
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
	if !s.validProvisionalBinding(ctx, rec) {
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

	// 1. Check in-memory provisional credentials first (evicting expired entries).
	s.mu.Lock()
	now := s.clock().UTC()
	s.evictExpiredProvisionalsLocked(now)
	if prov, ok := s.provisional[credID]; ok {
		if !constTimeEqual(gotHash, prov.tokenHash) || !s.validProvisionalBinding(ctx, prov) {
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
			actor.Grants = workerGrants(actor.Grants)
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
	if revokedAt.Valid || !validActorRole(ActorKind(actorKind), ActorRole(roleStr)) {
		return Actor{}, ErrInvalidCredential
	}
	exp, err := time.Parse(time.RFC3339Nano, expiresStr)
	if err != nil || !now.Before(exp) {
		return Actor{}, ErrInvalidCredential
	}

	var grants []string
	if err := json.Unmarshal([]byte(grantsJSON), &grants); err != nil || grants == nil {
		return Actor{}, ErrInvalidCredential
	}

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

		trusted, err := s.HostSessionOptions(ctx, actor.SessionID)
		if err != nil || actor.ActorID != actor.SessionID {
			return Actor{}, ErrInvalidCredential
		}
		switch {
		case trusted.Role == RolePAWorker || actor.Role == RolePAWorker:
			actor.Role = RolePAWorker
			actor.Grants = workerGrants(actor.Grants)
		case trusted.Role == RolePABot && actor.Role == RolePABot:
			actor.BotID = trusted.BotID
			var origin pa.TurnOrigin
			if s.paEngine != nil {
				origin, err = s.paEngine.ActiveTurnOriginChecked(ctx, actor.BotID)
				actor.ChannelEpochReady = s.paEngine.IsChannelEpochReady(ctx, actor.BotID)
			} else {
				origin, err = pa.VerifyBotActiveTurnOriginDB(ctx, s.db, actor.BotID)
			}
			if err != nil {
				return Actor{}, fmt.Errorf("%w: unreadable or inconsistent bot origin: %v", ErrInvalidCredential, err)
			}
			if origin.Scope == pa.SearchScopeChannel {
				actor.SearchScope = pa.SearchScopeChannel
			}
		case trusted.Role == RolePABot || actor.Role == RolePABot:
			// Never carry ordinary grants into a new bot binding or vice versa.
			return Actor{}, ErrInvalidCredential
		}
	} else {
		if sessionID.Valid || renewable != 0 {
			return Actor{}, ErrInvalidCredential
		}
		actor.CallerID = "external:" + actor.ActorID
		actor.SearchScope = pa.SearchScopeDM
	}

	if renewable != 0 && exp.Sub(now) <= InternalRenewalWindow {
		newExp := now.Add(InternalSessionTTL).Format(time.RFC3339Nano)
		s.mu.Lock()
		_, _ = s.db.Writer().ExecContext(ctx, `
			UPDATE tool_credentials SET expires_at = ?, updated_at = ? WHERE id = ? AND revoked_at IS NULL AND expires_at = ?
		`, newExp, now.Format(time.RFC3339Nano), credID, expiresStr)
		s.mu.Unlock()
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
