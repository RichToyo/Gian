package pa

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// The delegation's trusted external-group flag is separate from the owner
// channel scope. Keep the strict origin JSON compatible with older Hosts.
const externalGroupPrefix = "pa.assignment_external_group."

func saveDelegationOriginTx(ctx context.Context, tx *sql.Tx, id string, origin TurnOrigin, externalGroup bool) error {
	if err := saveOriginTx(ctx, tx, paAssignOriginPrefix+id, origin); err != nil || !externalGroup {
		return err
	}
	res, err := tx.ExecContext(ctx, `INSERT INTO config(key,value,updated_at) VALUES(?,'true',datetime('now'))`, externalGroupPrefix+id)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return errors.New("failed to preserve external group origin")
	}
	return nil
}

// ExternalGroupWorker includes follow-ups on an externally delegated Worker.
// Owner channels without the trusted flag retain ordinary tool access.
func ExternalGroupWorker(ctx context.Context, db *sqlite.DB, sessionID string) (bool, error) {
	var external bool
	err := db.Reader().QueryRowContext(ctx, `SELECT EXISTS(
        SELECT 1 FROM pa_assignments a JOIN config c ON c.key = ? || a.id
        WHERE a.session_id=?)`, externalGroupPrefix, sessionID).Scan(&external)
	return external, err
}

// BindReservedTurnOrigin runs before commit, never on a second database connection.
func BindReservedTurnOrigin(ctx context.Context, tx *sql.Tx, sessionID, turnID string, trusted any) error {
	var botID string
	err := tx.QueryRowContext(ctx, `SELECT id FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL`, sessionID).Scan(&botID)
	if errors.Is(err, sql.ErrNoRows) && trusted == nil {
		return nil // Ordinary session queue.
	}
	maintenance := false
	if errors.Is(err, sql.ErrNoRows) {
		// A bot's maintenance session is no pa_bots.session_id: its bot is the one that names it.
		err = tx.QueryRowContext(ctx, `
			SELECT b.id FROM pa_bots b JOIN config c ON c.key = ? || b.id
			WHERE trim(c.value) = ? AND b.deleted_at IS NULL
		`, maintenanceSessionKeyPrefix, sessionID).Scan(&botID)
		maintenance = err == nil
	}
	if err != nil {
		return err
	}
	raw, err := json.Marshal(map[string]any{"turn_origin": trusted})
	if err != nil {
		return err
	}
	origin, ok, err := ExtractTurnOriginFromConfigStrict(string(raw))
	if err != nil {
		return err
	}
	if !ok || (origin.TurnID != "" && origin.TurnID != turnID) {
		return fmt.Errorf("%w: missing or stale PA dispatch origin", ErrPermissionDenied)
	}
	if maintenance {
		// Read from the turn itself (verifiedMaintenanceTurnOrigin). The bot's active origin is
		// of its own conversation, which may be in a turn right now.
		return nil
	}
	origin.TurnID = turnID
	value, err := json.Marshal(origin)
	if err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
	`, paOriginKeyPrefix+botID, string(value))
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return fmt.Errorf("failed to persist reserved bot origin (affected=%d)", n)
	}
	return nil
}

// parseStrictOriginJSONValue decodes a single JSON value while rejecting duplicate keys AND
// case-folded key collisions at every object depth (R13-P0-1).
func parseStrictOriginJSONValue(dec *json.Decoder, depth int) (any, error) {
	if depth > 64 {
		return nil, errors.New("json nesting depth exceeded")
	}
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	switch tv := tok.(type) {
	case json.Delim:
		switch tv {
		case '{':
			obj := map[string]any{}
			seenFold := map[string]string{}
			for dec.More() {
				keyTok, kErr := dec.Token()
				if kErr != nil {
					return nil, kErr
				}
				key, ok := keyTok.(string)
				if !ok {
					return nil, errors.New("expected string object key")
				}
				if _, dup := obj[key]; dup {
					return nil, fmt.Errorf("duplicate json object key %q", key)
				}
				folded := strings.ToLower(key)
				if prev, dupFold := seenFold[folded]; dupFold {
					return nil, fmt.Errorf("conflicting case-variant json object keys %q and %q", prev, key)
				}
				seenFold[folded] = key
				val, vErr := parseStrictOriginJSONValue(dec, depth+1)
				if vErr != nil {
					return nil, vErr
				}
				obj[key] = val
			}
			endTok, eErr := dec.Token()
			if eErr != nil {
				return nil, eErr
			}
			if d, ok := endTok.(json.Delim); !ok || d != '}' {
				return nil, errors.New("expected closing object delimiter")
			}
			return obj, nil
		case '[':
			arr := []any{}
			for dec.More() {
				val, vErr := parseStrictOriginJSONValue(dec, depth+1)
				if vErr != nil {
					return nil, vErr
				}
				arr = append(arr, val)
			}
			endTok, eErr := dec.Token()
			if eErr != nil {
				return nil, eErr
			}
			if d, ok := endTok.(json.Delim); !ok || d != ']' {
				return nil, errors.New("expected closing array delimiter")
			}
			return arr, nil
		default:
			return nil, fmt.Errorf("unexpected json delimiter %q", tv)
		}
	default:
		return tv, nil
	}
}

func parseStrictOriginObject(raw string) (map[string]any, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, errors.New("empty json object")
	}
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.UseNumber()
	val, err := parseStrictOriginJSONValue(dec, 0)
	if err != nil {
		return nil, err
	}
	obj, ok := val.(map[string]any)
	if !ok {
		return nil, errors.New("root json value is not an object")
	}
	if _, trailingErr := dec.Token(); !errors.Is(trailingErr, io.EOF) {
		return nil, errors.New("unexpected trailing json token")
	}
	return obj, nil
}

func decodeTurnOriginFromMap(obj map[string]any) (TurnOrigin, error) {
	if obj == nil {
		return TurnOrigin{}, errors.New("nil turn origin object")
	}
	for k := range obj {
		switch k {
		case "scope", "channel_id", "epoch", "root_id", "turn_id", "membership_generation":
		default:
			return TurnOrigin{}, fmt.Errorf("unknown or non-canonical turn_origin key %q", k)
		}
	}
	var out TurnOrigin
	rawScope, hasScope := obj["scope"]
	if !hasScope {
		return TurnOrigin{}, errors.New("missing turn_origin scope")
	}
	scopeStr, ok := rawScope.(string)
	if !ok {
		return TurnOrigin{}, errors.New("turn_origin scope must be a string")
	}
	out.Scope = SearchScope(scopeStr)
	if out.Scope != SearchScopeDM && out.Scope != SearchScopeChannel {
		return TurnOrigin{}, fmt.Errorf("invalid turn_origin scope %q", scopeStr)
	}
	readOptStr := func(key string) (string, error) {
		v, exists := obj[key]
		if !exists || v == nil {
			return "", nil
		}
		s, ok := v.(string)
		if !ok {
			return "", fmt.Errorf("turn_origin %q must be a string", key)
		}
		return s, nil
	}
	var err error
	if out.ChannelID, err = readOptStr("channel_id"); err != nil {
		return TurnOrigin{}, err
	}
	if out.Epoch, err = readOptStr("epoch"); err != nil {
		return TurnOrigin{}, err
	}
	if out.RootID, err = readOptStr("root_id"); err != nil {
		return TurnOrigin{}, err
	}
	if out.TurnID, err = readOptStr("turn_id"); err != nil {
		return TurnOrigin{}, err
	}
	if rawGen, exists := obj["membership_generation"]; exists && rawGen != nil {
		num, ok := rawGen.(json.Number)
		if !ok {
			return TurnOrigin{}, fmt.Errorf("%w: turn_origin membership_generation must be an integer", ErrPermissionDenied)
		}
		rawNum := num.String()
		if strings.ContainsAny(rawNum, ".eE") {
			return TurnOrigin{}, fmt.Errorf("%w: turn_origin membership_generation must be an integer", ErrPermissionDenied)
		}
		gen, convErr := strconv.Atoi(rawNum)
		if convErr != nil || gen < 0 {
			return TurnOrigin{}, fmt.Errorf("%w: turn_origin membership_generation must be a non-negative integer", ErrPermissionDenied)
		}
		out.MembershipGeneration = gen
	}
	if err := ValidateTurnOriginInvariants(out); err != nil {
		return TurnOrigin{}, err
	}
	return out, nil
}

// ValidateTurnOriginInvariants enforces strict fail-closed origin invariants for both running
// and idle persisted origins (R13-P0-1, R13-P1-1, R14-P0-2, R14-P2-1):
// - scope must be "dm" or "channel"
// - DM origins must NEVER carry channel_id, epoch, root_id (including whitespace-only strings), or non-zero membership_generation
// - channel origins must carry a non-empty channel_id and non-negative membership_generation
func ValidateTurnOriginInvariants(o TurnOrigin) error {
	switch o.Scope {
	case SearchScopeDM:
		if o.ChannelID != "" || o.Epoch != "" || o.RootID != "" || o.MembershipGeneration != 0 {
			return fmt.Errorf("%w: DM origin cannot carry channel/epoch/root/membership metadata", ErrPermissionDenied)
		}
		return nil
	case SearchScopeChannel:
		if strings.TrimSpace(o.ChannelID) == "" {
			return fmt.Errorf("%w: channel origin missing channel_id", ErrPermissionDenied)
		}
		if o.MembershipGeneration < 0 {
			return fmt.Errorf("%w: channel origin membership_generation cannot be negative", ErrPermissionDenied)
		}
		return nil
	default:
		return fmt.Errorf("%w: invalid origin scope %q", ErrPermissionDenied, o.Scope)
	}
}

// ParseTurnOriginStrict strictly decodes a persisted TurnOrigin JSON object, rejecting duplicate
// keys, case-folded key collisions, unknown keys, trailing tokens, and invariant violations (R13-P0-1, R13-P1-1).
func ParseTurnOriginStrict(raw string) (TurnOrigin, error) {
	obj, err := parseStrictOriginObject(raw)
	if err != nil {
		return TurnOrigin{}, fmt.Errorf("%w: malformed turn origin json: %v", ErrPermissionDenied, err)
	}
	return decodeTurnOriginFromMap(obj)
}

// parseStoredRecordOriginStrict strictly decodes stored job/assignment/event origins (rejecting
// duplicate keys, case-folded collisions, unknown keys, trailing tokens, and invalid scopes;
// permits DM assignments/events to retain an explicit thread RootID for routing).
func parseStoredRecordOriginStrict(raw string) (TurnOrigin, error) {
	obj, err := parseStrictOriginObject(raw)
	if err != nil {
		return TurnOrigin{}, fmt.Errorf("%w: malformed stored origin json: %v", ErrPermissionDenied, err)
	}
	for k := range obj {
		switch k {
		case "scope", "channel_id", "epoch", "root_id", "turn_id", "membership_generation":
		default:
			return TurnOrigin{}, fmt.Errorf("%w: unknown stored origin key %q", ErrPermissionDenied, k)
		}
	}
	scopeStr, ok := obj["scope"].(string)
	if !ok {
		return TurnOrigin{}, fmt.Errorf("%w: missing stored origin scope", ErrPermissionDenied)
	}
	out := TurnOrigin{Scope: SearchScope(scopeStr)}
	if out.Scope != SearchScopeDM && out.Scope != SearchScopeChannel {
		return TurnOrigin{}, fmt.Errorf("%w: invalid stored origin scope %q", ErrPermissionDenied, scopeStr)
	}
	readOptStr := func(key string) (string, error) {
		v, exists := obj[key]
		if !exists || v == nil {
			return "", nil
		}
		s, ok := v.(string)
		if !ok {
			return "", fmt.Errorf("%w: stored origin %q must be a string", ErrPermissionDenied, key)
		}
		return s, nil
	}
	if out.ChannelID, err = readOptStr("channel_id"); err != nil {
		return TurnOrigin{}, err
	}
	if out.Epoch, err = readOptStr("epoch"); err != nil {
		return TurnOrigin{}, err
	}
	if out.RootID, err = readOptStr("root_id"); err != nil {
		return TurnOrigin{}, err
	}
	if out.TurnID, err = readOptStr("turn_id"); err != nil {
		return TurnOrigin{}, err
	}
	if rawGen, exists := obj["membership_generation"]; exists && rawGen != nil {
		num, ok := rawGen.(json.Number)
		if !ok {
			return TurnOrigin{}, fmt.Errorf("%w: stored origin membership_generation must be an integer", ErrPermissionDenied)
		}
		rawNum := num.String()
		if strings.ContainsAny(rawNum, ".eE") {
			return TurnOrigin{}, fmt.Errorf("%w: stored origin membership_generation must be an integer", ErrPermissionDenied)
		}
		gen, convErr := strconv.Atoi(rawNum)
		if convErr != nil || gen < 0 {
			return TurnOrigin{}, fmt.Errorf("%w: stored origin membership_generation must be a non-negative integer", ErrPermissionDenied)
		}
		out.MembershipGeneration = gen
	}
	if out.Scope == SearchScopeDM && (out.ChannelID != "" || out.Epoch != "" || out.MembershipGeneration != 0) {
		return TurnOrigin{}, fmt.Errorf("%w: stored DM origin cannot carry channel_id/epoch/membership_generation", ErrPermissionDenied)
	}
	return out, nil
}

// ExtractTurnOriginFromConfigStrict strictly decodes a turn/delivery config JSON object and
// validates its embedded `turn_origin` field (if present and non-null), rejecting duplicate keys,
// case-folded key collisions at every depth, non-canonical outer `turn_origin` aliases (e.g.
// `TURN_ORIGIN` or `turnOrigin`), unknown origin fields, trailing tokens, and invariant violations
// (R13-P0-1, R13-P1-2, R14-P0-2).
// Returns (origin, hasOrigin, error).
func ExtractTurnOriginFromConfigStrict(raw string) (*TurnOrigin, bool, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, false, nil
	}
	obj, err := parseStrictOriginObject(raw)
	if err != nil {
		return nil, false, fmt.Errorf("%w: malformed turn config json: %v", ErrPermissionDenied, err)
	}
	// R14-P0-2: Reject ANY non-canonical outer alias of `turn_origin` (e.g. `TURN_ORIGIN`,
	// `Turn_Origin`, `turnOrigin`, `TurnOrigin`) rather than treating it as absent!
	for k := range obj {
		if k != "turn_origin" && strings.ReplaceAll(strings.ToLower(k), "_", "") == "turnorigin" {
			return nil, true, fmt.Errorf("%w: non-canonical outer turn_origin key %q", ErrPermissionDenied, k)
		}
	}
	rawOrig, exists := obj["turn_origin"]
	if !exists || rawOrig == nil {
		return nil, false, nil
	}
	origMap, ok := rawOrig.(map[string]any)
	if !ok {
		return nil, true, fmt.Errorf("%w: turn_origin must be a JSON object", ErrPermissionDenied)
	}
	parsed, err := decodeTurnOriginFromMap(origMap)
	if err != nil {
		return nil, true, err
	}
	return &parsed, true, nil
}

// reconcileLiveAndPersistedOrigin cross-checks a running turn's embedded TurnOrigin against the
// bot's persisted active TurnOrigin across ALL identity fields (turn_id, scope, channel_id, epoch,
// root_id, and membership_generation), failing closed on ANY disagreement (R16-P0-2).
func reconcileLiveAndPersistedOrigin(live, stored TurnOrigin, hasStored bool, runTurnID string) (TurnOrigin, error) {
	o := live
	if o.TurnID == "" {
		o.TurnID = runTurnID
	}
	if !hasStored {
		return o, nil
	}
	if stored.TurnID != "" && stored.TurnID != runTurnID {
		return TurnOrigin{}, fmt.Errorf("%w: persisted turn origin turn_id %q mismatches running turn %q", ErrPermissionDenied, stored.TurnID, runTurnID)
	}
	if o.Scope != stored.Scope {
		return TurnOrigin{}, fmt.Errorf("%w: running turn scope %q conflicts with persisted origin scope %q", ErrPermissionDenied, o.Scope, stored.Scope)
	}
	if o.Scope == SearchScopeChannel {
		if o.ChannelID != "" && stored.ChannelID != "" && o.ChannelID != stored.ChannelID {
			return TurnOrigin{}, fmt.Errorf("%w: running turn channel_id %q conflicts with persisted channel_id %q", ErrPermissionDenied, o.ChannelID, stored.ChannelID)
		}
		if o.Epoch != "" && stored.Epoch != "" && o.Epoch != stored.Epoch {
			return TurnOrigin{}, fmt.Errorf("%w: running turn epoch %q conflicts with persisted epoch %q", ErrPermissionDenied, o.Epoch, stored.Epoch)
		}
		if o.RootID != stored.RootID {
			return TurnOrigin{}, fmt.Errorf("%w: running turn root_id %q conflicts with persisted root_id %q", ErrPermissionDenied, o.RootID, stored.RootID)
		}
		if o.MembershipGeneration != stored.MembershipGeneration {
			return TurnOrigin{}, fmt.Errorf("%w: running turn membership_generation %d conflicts with persisted membership_generation %d", ErrPermissionDenied, o.MembershipGeneration, stored.MembershipGeneration)
		}
		if o.ChannelID == "" {
			o.ChannelID = stored.ChannelID
		}
		if o.Epoch == "" {
			o.Epoch = stored.Epoch
		}
	}
	return o, nil
}

type sqlQueryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// VerifyBotActiveTurnOriginDB validates a bot's live running turn AND persisted turn origin
// directly against SQLite in one consistent read-only snapshot transaction — usable both by
// pa.Engine AND by mcp.CredentialStore when no PA engine is wired (R13-P0-1, R13-P1-1).
func VerifyBotActiveTurnOriginDB(ctx context.Context, db *sqlite.DB, botID string) (TurnOrigin, error) {
	if db == nil {
		return TurnOrigin{}, fmt.Errorf("%w: sqlite db is required", ErrPermissionDenied)
	}
	tx, err := db.Reader().BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return TurnOrigin{}, fmt.Errorf("%w: failed to begin origin snapshot: %v", ErrPermissionDenied, err)
	}
	defer func() { _ = tx.Rollback() }()
	return verifyBotActiveTurnOriginQuery(ctx, tx, botID)
}

func verifyBotActiveTurnOriginQuery(ctx context.Context, tx sqlQueryer, botID string) (TurnOrigin, error) {

	var storedOrigin TurnOrigin
	hasStored := false
	var rawStored string
	sErr := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, paOriginKeyPrefix+botID).Scan(&rawStored)
	if sErr == nil && strings.TrimSpace(rawStored) != "" {
		parsed, pErr := ParseTurnOriginStrict(rawStored)
		if pErr != nil {
			return TurnOrigin{}, pErr
		}
		storedOrigin = parsed
		hasStored = true
	} else if sErr != nil && !errors.Is(sErr, sql.ErrNoRows) {
		return TurnOrigin{}, fmt.Errorf("%w: failed to read persisted turn origin: %v", ErrPermissionDenied, sErr)
	}

	var sessionID sql.NullString
	var sessionStatus string
	bErr := tx.QueryRowContext(ctx, `
		SELECT b.session_id, COALESCE(s.status, '')
		FROM pa_bots b
		LEFT JOIN sessions s ON s.id = b.session_id
		WHERE b.id = ? AND b.deleted_at IS NULL
	`, botID).Scan(&sessionID, &sessionStatus)
	if bErr != nil && !errors.Is(bErr, sql.ErrNoRows) {
		return TurnOrigin{}, fmt.Errorf("%w: failed to verify bot session lifecycle: %v", ErrPermissionDenied, bErr)
	}

	if sessionID.Valid && sessionID.String != "" {
		tRows, tErr := tx.QueryContext(ctx, `
			SELECT id, COALESCE(config_json, '')
			FROM turns
			WHERE session_id = ? AND status = 'running'
			ORDER BY turn_number DESC LIMIT 2
		`, sessionID.String)
		if tErr != nil {
			return TurnOrigin{}, fmt.Errorf("%w: failed to inspect active turn lifecycle: %v", ErrPermissionDenied, tErr)
		}
		type liveTurnRow struct{ id, cfg string }
		var running []liveTurnRow
		for tRows.Next() {
			var rt liveTurnRow
			if sErr := tRows.Scan(&rt.id, &rt.cfg); sErr != nil {
				_ = tRows.Close()
				return TurnOrigin{}, fmt.Errorf("%w: failed to scan active turn lifecycle: %v", ErrPermissionDenied, sErr)
			}
			running = append(running, rt)
		}
		if rErr := tRows.Err(); rErr != nil {
			_ = tRows.Close()
			return TurnOrigin{}, fmt.Errorf("%w: active turn lifecycle cursor error: %v", ErrPermissionDenied, rErr)
		}
		_ = tRows.Close()
		if len(running) > 1 {
			return TurnOrigin{}, fmt.Errorf("%w: inconsistent session %q has multiple simultaneously running turns", ErrPermissionDenied, sessionID.String)
		}
		if len(running) == 1 {
			runTurnID, cfgJSON := running[0].id, running[0].cfg
			if sessionStatus != "running" {
				return TurnOrigin{}, fmt.Errorf("%w: session %q status %q disagrees with running turn %q", ErrPermissionDenied, sessionID.String, sessionStatus, runTurnID)
			}
			cfgOrigin, hasCfgOrigin, cErr := ExtractTurnOriginFromConfigStrict(cfgJSON)
			if cErr != nil {
				return TurnOrigin{}, cErr
			}
			if hasCfgOrigin && cfgOrigin != nil {
				if cfgOrigin.TurnID != "" && cfgOrigin.TurnID != runTurnID {
					return TurnOrigin{}, fmt.Errorf("%w: running turn %q embedded origin turn_id %q mismatch", ErrPermissionDenied, runTurnID, cfgOrigin.TurnID)
				}
				return reconcileLiveAndPersistedOrigin(*cfgOrigin, storedOrigin, hasStored, runTurnID)
			}
			if hasStored && storedOrigin.TurnID == runTurnID {
				return storedOrigin, nil
			}
			return TurnOrigin{}, fmt.Errorf("%w: running turn %q lacks trusted origin provenance", ErrPermissionDenied, runTurnID)
		}
	}

	if hasStored {
		return storedOrigin, nil
	}
	return TurnOrigin{Scope: SearchScopeDM}, nil
}
