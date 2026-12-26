package mcp

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// ErrLedgerOwnershipLost is returned when a ledger reservation's owner (instance_id, lease_token)
// changed or its lease expired (expires_at <= now) (R14-P1-4, R14-P1-5).
var ErrLedgerOwnershipLost = errors.New("ledger reservation ownership or lease lost")

// Ledger implements MCP write idempotency deduplication backed by M1's canonical
// `tool_requests` SQLite table (02-proxy-mcp-im-contract.md Section 2.3).
// Lock invariant (R14-P0-1): `mu` is strictly a leaf lock protecting ONLY in-memory maps
// (`scopeKey`, `activeTokens`, `inFlight`) and is NEVER held across SQLite I/O or any other lock!
type Ledger struct {
	db           *sqlite.DB
	clock        func() time.Time
	instanceID   string
	scopeKey     string
	activeTokens map[string]string // callerID + "\x00" + idempotencyKey -> minted lease_token (R13-P1-6)
	inFlight     map[string]string // callerID + "\x00" + idempotencyKey -> active executing lease_token (R14-P1-7)
	mu           sync.Mutex
}

type panicMemEntry struct {
	res        ToolResult
	instanceID string
	leaseToken string
}

// Host-level in-process fallback map for dual-failure panic finalization (when BOTH primary
// `tool_requests` UPDATE AND durable `config` fallback INSERT fail/are ignored) so same-key
// replay deterministically returns an explicit uncertain terminal error instead of reporting
// live execution CONFLICT indefinitely (R8-P1-3, R14-P1-4).
// Also tracks active in-process executions across all Ledger/Dispatcher instances sharing a DB
// so a sibling Dispatcher NEVER clobbers another live Dispatcher's active in-flight request
// while its runtime is still executing (R15-P1-2).
var (
	globalPanicLedgerMu       sync.Mutex
	globalPanicLedgerFallback = map[string]panicMemEntry{}

	globalInFlightLedgerMu sync.Mutex
	globalInFlightLedger   = map[string]string{} // scopeKey|instanceID|callerID\x00idemKey -> leaseToken
)

// NewLedger creates an idempotency Ledger backed by sqlite.DB with a unique per-instance
// owner identity so distinct Ledgers/Dispatchers never alias each other's ownership (R15-P1-2).
func NewLedger(db *sqlite.DB, clock func() time.Time) *Ledger {
	return NewLedgerWithInstance(db, "", clock)
}

// NewLedgerWithInstance creates an idempotency Ledger stamped with an explicit
// host instance ID (or a fresh per-instance UUID when instanceID is empty) and derives
// the canonical durable DB coordination UUID so bare Ledgers and Dispatchers across ANY
// handles to the same SQLite DB always share one in-flight scope key (R15-P1-2, R16-P1-1).
func NewLedgerWithInstance(db *sqlite.DB, instanceID string, clock func() time.Time) *Ledger {
	if clock == nil {
		clock = time.Now
	}
	if instanceID == "" {
		instanceID = uuid.NewString()
	}
	var scopeKey string
	if db != nil {
		if k, err := resolveDBCoordinationKey(context.Background(), db); err == nil {
			scopeKey = k
		}
	}
	return &Ledger{
		db:           db,
		clock:        clock,
		instanceID:   instanceID,
		scopeKey:     scopeKey,
		activeTokens: map[string]string{},
		inFlight:     map[string]string{},
	}
}

func ledgerActiveKey(callerID, idempotencyKey string) string {
	return callerID + "\x00" + idempotencyKey
}

func (l *Ledger) inFlightScope() string {
	l.mu.Lock()
	scope := l.scopeKey
	l.mu.Unlock()
	if scope != "" {
		return scope
	}
	// R16-P1-1: If scopeKey was not yet populated (e.g. transient DB init error), read canonical
	// durable DB UUID via Reader() (safe even when a Writer tx is open!) before falling back!
	if l.db != nil && l.db.Reader() != nil {
		var dbUUID string
		if err := l.db.Reader().QueryRowContext(context.Background(), `SELECT value FROM config WHERE key = ?`, dbCoordinationUUIDKey).Scan(&dbUUID); err == nil && isCanonicalRFC4122UUID(dbUUID) {
			l.SetScopeKey(dbUUID)
			return dbUUID
		}
	}
	return fmt.Sprintf("db:%p", l.db)
}

func (l *Ledger) globalInFlightKey(instanceID, callerID, idempotencyKey string) string {
	return l.inFlightScope() + "|" + instanceID + "|" + callerID + "\x00" + idempotencyKey
}

func (l *Ledger) getActiveToken(callerID, idempotencyKey string) string {
	l.mu.Lock()
	tok := l.activeTokens[ledgerActiveKey(callerID, idempotencyKey)]
	l.mu.Unlock()
	return tok
}

func (l *Ledger) setActiveToken(callerID, idempotencyKey, token string) {
	l.mu.Lock()
	l.activeTokens[ledgerActiveKey(callerID, idempotencyKey)] = token
	l.mu.Unlock()
}

func (l *Ledger) clearActiveToken(callerID, idempotencyKey, expectedToken string) {
	k := ledgerActiveKey(callerID, idempotencyKey)
	l.mu.Lock()
	if expectedToken == "" || l.activeTokens[k] == expectedToken {
		delete(l.activeTokens, k)
	}
	l.mu.Unlock()
}

// MarkExecutionStarted records that an in-process goroutine is actively executing the reserved
// tool call for (callerID, idempotencyKey, leaseToken) across all sibling Ledgers sharing this DB
// (R14-P1-7, R15-P1-2).
func (l *Ledger) MarkExecutionStarted(callerID, idempotencyKey, leaseToken string) {
	if l == nil || callerID == "" || idempotencyKey == "" {
		return
	}
	l.mu.Lock()
	l.inFlight[ledgerActiveKey(callerID, idempotencyKey)] = leaseToken
	l.mu.Unlock()
	gk := l.globalInFlightKey(l.instanceID, callerID, idempotencyKey)
	globalInFlightLedgerMu.Lock()
	globalInFlightLedger[gk] = leaseToken
	globalInFlightLedgerMu.Unlock()
}

// MarkExecutionDone clears active in-process execution tracking when dispatch finishes (R14-P1-7, R15-P1-2).
func (l *Ledger) MarkExecutionDone(callerID, idempotencyKey, leaseToken string) {
	if l == nil || callerID == "" || idempotencyKey == "" {
		return
	}
	k := ledgerActiveKey(callerID, idempotencyKey)
	l.mu.Lock()
	if leaseToken == "" || l.inFlight[k] == leaseToken {
		delete(l.inFlight, k)
	}
	l.mu.Unlock()
	gk := l.globalInFlightKey(l.instanceID, callerID, idempotencyKey)
	globalInFlightLedgerMu.Lock()
	if leaseToken == "" || globalInFlightLedger[gk] == leaseToken {
		delete(globalInFlightLedger, gk)
	}
	globalInFlightLedgerMu.Unlock()
}

func (l *Ledger) isProcessInFlight(instanceID, callerID, idempotencyKey, leaseToken string) bool {
	if instanceID == l.instanceID {
		k := ledgerActiveKey(callerID, idempotencyKey)
		l.mu.Lock()
		cur, ok := l.inFlight[k]
		l.mu.Unlock()
		if ok && (leaseToken == "" || cur == leaseToken) {
			return true
		}
	}
	gk := l.globalInFlightKey(instanceID, callerID, idempotencyKey)
	globalInFlightLedgerMu.Lock()
	cur, ok := globalInFlightLedger[gk]
	globalInFlightLedgerMu.Unlock()
	if !ok {
		return false
	}
	return leaseToken == "" || cur == leaseToken
}

type ledgerResMeta struct {
	instanceID     string
	leaseToken     string
	hasLeaseToken  bool
	leaseExpiresAt time.Time
	hasValidExpiry bool
	unexpired      bool
	valid          bool
}

func parseLedgerReservationMeta(rawErrJSON string, now time.Time) ledgerResMeta {
	if strings.TrimSpace(rawErrJSON) == "" {
		return ledgerResMeta{}
	}
	meta, err := parseStrictJSONObject(rawErrJSON)
	if err != nil {
		return ledgerResMeta{}
	}
	inst, ok := meta["instance_id"].(string)
	if !ok || inst == "" {
		return ledgerResMeta{}
	}
	out := ledgerResMeta{
		instanceID: inst,
		valid:      true,
	}
	if tok, ok := meta["lease_token"].(string); ok && tok != "" {
		out.leaseToken = tok
		out.hasLeaseToken = true
	}
	if expRaw, ok := meta["lease_expires_at"].(string); ok {
		if exp, validExp := parseStrictCanonicalUTC(expRaw); validExp {
			out.leaseExpiresAt = exp
			out.hasValidExpiry = true
			out.unexpired = exp.After(now)
		}
	}
	return out
}

// verifyLedgerOwnerFresh checks that `rawErrJSON` strictly represents an unexpired in-flight
// reservation owned by THIS ledger instance AND matching `expectedToken` with `expires_at > now`
// (R13-P1-6, R14-P1-5).
func (l *Ledger) verifyLedgerOwnerFresh(rawErrJSON, expectedToken string, now time.Time) bool {
	rm := parseLedgerReservationMeta(rawErrJSON, now)
	if !rm.valid || rm.instanceID != l.instanceID {
		return false
	}
	if expectedToken != "" {
		if !rm.hasLeaseToken || rm.leaseToken != expectedToken {
			return false
		}
	} else if rm.hasLeaseToken {
		return false
	}
	// R14-P1-5: Enforce strict lease freshness (`expires_at > now`) on renewal & finalization!
	return rm.hasValidExpiry && rm.unexpired
}

// SetScopeKey binds this Ledger to a durable DB-instance UUID for host-wide dual-failure panic guards.
func (l *Ledger) SetScopeKey(scopeKey string) {
	l.mu.Lock()
	l.scopeKey = scopeKey
	l.mu.Unlock()
}

func (l *Ledger) panicMemKey(callerID, idempotencyKey string) string {
	l.mu.Lock()
	scope := l.scopeKey
	l.mu.Unlock()
	if scope == "" {
		scope = fmt.Sprintf("inst:%s", l.instanceID)
	}
	return scope + "|" + callerID + "\x00" + idempotencyKey
}

// RecordUncertainPanicTerminal records an explicit in-process uncertain terminal outcome when
// both durable ledger completion and durable config fallback persistence failed (R8-P1-3).
func (l *Ledger) RecordUncertainPanicTerminal(callerID, idempotencyKey string, res ToolResult) {
	l.RecordUncertainPanicTerminalWithToken(callerID, idempotencyKey, l.getActiveToken(callerID, idempotencyKey), res)
}

// RecordUncertainPanicTerminalWithToken records an owner-bound in-process uncertain terminal
// outcome scoped to exact (l.instanceID, leaseToken) so it can NEVER poison a replacement owner (R14-P1-4).
func (l *Ledger) RecordUncertainPanicTerminalWithToken(callerID, idempotencyKey, leaseToken string, res ToolResult) {
	key := l.panicMemKey(callerID, idempotencyKey)
	globalPanicLedgerMu.Lock()
	globalPanicLedgerFallback[key] = panicMemEntry{
		res:        res,
		instanceID: l.instanceID,
		leaseToken: leaseToken,
	}
	globalPanicLedgerMu.Unlock()
}

// parseStrictJSONValue decodes a single JSON value from dec, rejecting duplicate keys
// in EVERY nested object and preserving exact case-sensitive keys (R10-P1-2, R10-P1-4).
func parseStrictJSONValue(dec *json.Decoder, depth int) (any, error) {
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
				val, vErr := parseStrictJSONValue(dec, depth+1)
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
				val, vErr := parseStrictJSONValue(dec, depth+1)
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

// parseStrictJSONObject decodes a single strict JSON object with UseNumber(), rejecting
// duplicate keys at any depth, non-object roots, and trailing tokens after '}' (R10-P1-2, R10-P1-4).
func parseStrictJSONObject(raw string) (map[string]any, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, errors.New("empty json object")
	}
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.UseNumber()
	val, err := parseStrictJSONValue(dec, 0)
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

func validatePanicResultMap(obj map[string]any) (ToolResult, bool) {
	for k := range obj {
		switch k {
		case "ok", "request_id", "error":
		default:
			return ToolResult{}, false
		}
	}
	rawOK, hasOK := obj["ok"]
	if !hasOK {
		return ToolResult{}, false
	}
	okBool, isBool := rawOK.(bool)
	if !isBool || okBool {
		return ToolResult{}, false
	}
	rawErrObj, hasErr := obj["error"]
	if !hasErr {
		return ToolResult{}, false
	}
	errMap, isErrMap := rawErrObj.(map[string]any)
	if !isErrMap {
		return ToolResult{}, false
	}
	for k := range errMap {
		switch k {
		case "code", "message", "retryable", "details":
		default:
			return ToolResult{}, false
		}
	}
	code, codeOK := errMap["code"].(string)
	msg, msgOK := errMap["message"].(string)
	if !codeOK || !msgOK || strings.TrimSpace(code) == "" || strings.TrimSpace(msg) == "" {
		return ToolResult{}, false
	}
	retryable := false
	if rawRetry, hasRetry := errMap["retryable"]; hasRetry {
		rb, isRB := rawRetry.(bool)
		if !isRB {
			return ToolResult{}, false
		}
		retryable = rb
	}
	var details map[string]any
	if rawDetails, hasDetails := errMap["details"]; hasDetails && rawDetails != nil {
		dm, isDM := rawDetails.(map[string]any)
		if !isDM {
			return ToolResult{}, false
		}
		details = dm
	}
	var reqID string
	if rawReqID, hasReqID := obj["request_id"]; hasReqID {
		s, isStr := rawReqID.(string)
		if !isStr {
			return ToolResult{}, false
		}
		reqID = s
	}
	return ToolResult{
		OK:        false,
		RequestID: reqID,
		Error: &ToolError{
			Code:      code,
			Message:   msg,
			Retryable: retryable,
			Details:   details,
		},
	}, true
}

// parseValidPanicResult strictly validates a persisted failed/panic ToolResult JSON envelope
// (R9-P1-1, R10-P1-2, R11-P1-1). Uses token-level parsing to reject duplicate keys, mixed-case
// or unknown keys, trailing tokens, absent "ok", "ok":null, uppercase "OK", "ok":true, or
// missing/empty error.code & error.message.
func parseValidPanicResult(raw string) (ToolResult, bool) {
	obj, err := parseStrictJSONObject(raw)
	if err != nil {
		return ToolResult{}, false
	}
	return validatePanicResultMap(obj)
}

// Replay the original receipt, not the current state of the job or timer.
// A corrupt receipt is an unknown outcome, never a new reservation.
func parsePAWriteReceipt(method, raw string) (ToolResult, bool) {
	obj, err := parseStrictJSONObject(raw)
	if err != nil || !utf8.ValidString(raw) || obj["ok"] != true {
		return ToolResult{}, false
	}
	var requestID string
	if id, hasID := obj["request_id"]; hasID {
		var ok bool
		requestID, ok = id.(string)
		if !ok {
			return ToolResult{}, false
		}
		delete(obj, "request_id")
	}
	data, ok := obj["data"].(map[string]any)
	if !ok || len(obj) != 2 {
		return ToolResult{}, false
	}
	nonblank := func(key string) bool {
		value, _ := data[key].(string)
		return strings.TrimSpace(value) != ""
	}
	var valid bool
	switch method {
	case "pa.work":
		valid = len(data) == 2 && nonblank("job_id") && data["status"] == "open"
	case "pa.ask":
		valid = len(data) == 2 && nonblank("ask_id") && data["status"] == "pending"
	case "pa.deadline":
		due, _ := data["due_at"].(string)
		at, err := time.Parse(time.RFC3339Nano, due)
		valid = err == nil && at.UTC().Format(time.RFC3339Nano) == due && nonblank("timer_id") &&
			(len(data) == 2 || len(data) == 3 && nonblank("automation_id"))
	}
	return okResult(requestID, data), valid
}

type parsedPanicFallback struct {
	res             ToolResult
	ownerInstanceID string
	ownerLeaseToken string
	hasOwner        bool
	valid           bool
}

// parsePanicFallbackMarker strictly parses either an owner-bound panic fallback envelope
// `{"owner_instance_id":...,"owner_lease_token":...,"result":{...}}` (R14-P1-4) OR a legacy
// unowned raw ToolResult envelope, rejecting duplicate/mixed-case/unknown keys and ok:true.
func parsePanicFallbackMarker(raw string) parsedPanicFallback {
	obj, err := parseStrictJSONObject(raw)
	if err != nil {
		return parsedPanicFallback{}
	}
	if _, hasInst := obj["owner_instance_id"]; hasInst {
		if len(obj) != 3 {
			return parsedPanicFallback{}
		}
		inst, ok1 := obj["owner_instance_id"].(string)
		tok, ok2 := obj["owner_lease_token"].(string)
		resMap, ok3 := obj["result"].(map[string]any)
		if !ok1 || inst == "" || !ok2 || !ok3 {
			return parsedPanicFallback{}
		}
		res, okRes := validatePanicResultMap(resMap)
		if !okRes {
			return parsedPanicFallback{}
		}
		return parsedPanicFallback{
			res:             res,
			ownerInstanceID: inst,
			ownerLeaseToken: tok,
			hasOwner:        true,
			valid:           true,
		}
	}
	res, okRes := validatePanicResultMap(obj)
	if !okRes {
		return parsedPanicFallback{}
	}
	return parsedPanicFallback{res: res, valid: true}
}

// panicMarkerAppliesToReservation enforces reservation ownership on panic fallback recovery (R14-P1-4):
// - An owner-bound panic marker ONLY applies if (owner_instance_id, owner_lease_token) matches the current reservation.
// - An unowned or corrupt marker NEVER overrides a live, unexpired, token-owned replacement reservation!
func panicMarkerAppliesToReservation(pf parsedPanicFallback, rm ledgerResMeta) bool {
	if pf.hasOwner {
		return rm.valid && rm.instanceID == pf.ownerInstanceID && rm.leaseToken == pf.ownerLeaseToken
	}
	if rm.valid && rm.hasLeaseToken && rm.unexpired {
		return false
	}
	return true
}

func panicMemAppliesToReservation(pe panicMemEntry, rm ledgerResMeta) bool {
	if pe.instanceID != "" || pe.leaseToken != "" {
		return rm.valid && rm.instanceID == pe.instanceID && rm.leaseToken == pe.leaseToken
	}
	if rm.valid && rm.hasLeaseToken && rm.unexpired {
		return false
	}
	return true
}

// reconcileAndEvictPanicGuardsForDB attempts to durably reconcile any unresolved in-process
// dual-failure panic guards for dbKey into SQLite before evicting them. Any guard that CANNOT
// be durably reconciled (e.g. fault still active or DB already closed) is RETAINED keyed by
// dbKey so reopening the same DB in the same process never degrades to CONFLICT (R9-P1-2).
func reconcileAndEvictPanicGuardsForDB(ctx context.Context, db *sqlite.DB, dbKey string) {
	if dbKey == "" {
		return
	}
	prefix := dbKey + "|"
	type entry struct {
		memKey   string
		callerID string
		idemKey  string
		pe       panicMemEntry
	}
	var entries []entry
	globalPanicLedgerMu.Lock()
	for k, v := range globalPanicLedgerFallback {
		if !strings.HasPrefix(k, prefix) {
			continue
		}
		rest := k[len(prefix):]
		sep := strings.IndexByte(rest, 0)
		if sep <= 0 || sep >= len(rest)-1 {
			continue
		}
		entries = append(entries, entry{
			memKey:   k,
			callerID: rest[:sep],
			idemKey:  rest[sep+1:],
			pe:       v,
		})
	}
	globalPanicLedgerMu.Unlock()

	if len(entries) == 0 || db == nil || db.Writer() == nil {
		return
	}
	recCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	nowTime := time.Now().UTC()
	nowStr := nowTime.Format(time.RFC3339Nano)
	for _, e := range entries {
		rawMem, mErr := json.Marshal(e.pe.res)
		if mErr != nil {
			continue
		}
		reconciled := false
		var curStatus string
		var curErrJSON sql.NullString
		sErr := db.Writer().QueryRowContext(recCtx, `
			SELECT status, error_json FROM tool_requests WHERE caller_id = ? AND idempotency_key = ?
		`, e.callerID, e.idemKey).Scan(&curStatus, &curErrJSON)
		if errors.Is(sErr, sql.ErrNoRows) || (sErr == nil && curStatus != "in_progress") {
			reconciled = true
		} else if sErr == nil && curStatus == "in_progress" {
			rm := parseLedgerReservationMeta(curErrJSON.String, nowTime)
			if !panicMemAppliesToReservation(e.pe, rm) {
				// Ownership transferred to another live reservation; evict stale guard without touching DB!
				reconciled = true
			} else if hRes, hErr := db.Writer().ExecContext(recCtx, `
				UPDATE tool_requests
				SET status = 'failed', result_json = NULL, error_json = ?, updated_at = ?
				WHERE caller_id = ? AND idempotency_key = ? AND status = 'in_progress' AND COALESCE(error_json, '') = ?
			`, string(rawMem), nowStr, e.callerID, e.idemKey, curErrJSON.String); hErr == nil {
				if n, raErr := hRes.RowsAffected(); raErr == nil && n == 1 {
					reconciled = true
				}
			}
		}
		if reconciled {
			globalPanicLedgerMu.Lock()
			delete(globalPanicLedgerFallback, e.memKey)
			globalPanicLedgerMu.Unlock()
		}
	}
}

// InstanceID returns the unique host/ledger instance identifier.
func (l *Ledger) InstanceID() string { return l.instanceID }

// ToolInputHash computes sha256(method + "\0" + canonicalSortedKeyJSON(params))
// matching TS packages/host/src/tool/ledger.ts byte-for-byte:
// ECMA-262 JSON.stringify escaping (literal &, <, >, U+2028, U+2029) and UTF-16 key order (P2-1, P2-2).
func ToolInputHash(method string, params any) (string, error) {
	canon, err := canonicalJSON(params)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	h.Write([]byte(method))
	h.Write([]byte{0})
	h.Write(canon)
	return hex.EncodeToString(h.Sum(nil)), nil
}

// LookupOrReserve checks for an existing idempotency record for (callerID, key).
// - If present with identical inputHash & completed: returns (storedResult, false, nil).
// - If present with identical inputHash & still in_progress: returns CONFLICT error.
// - If present with different inputHash or method: returns IDEMPOTENCY_CONFLICT error.
// - If absent: inserts an in_progress reservation stamped with this instanceID + unique lease_token and returns (nil, true, nil).
func (l *Ledger) LookupOrReserve(ctx context.Context, callerID, idempotencyKey, method, inputHash string) (*ToolResult, bool, error) {
	replayed, reserved, _, err := l.LookupOrReserveWithToken(ctx, callerID, idempotencyKey, method, inputHash)
	return replayed, reserved, err
}

// LookupOrReserveWithToken performs LookupOrReserve and additionally returns the unique
// per-reservation lease_token minted for ownership verification on renewal and completion (R13-P1-6).
// R14-P0-1: NEVER holds `l.mu` across SQLite I/O; serializes inside a single SQLite write tx!
func (l *Ledger) LookupOrReserveWithToken(ctx context.Context, callerID, idempotencyKey, method, inputHash string) (*ToolResult, bool, string, error) {
	tx, err := l.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return nil, false, "", err
	}
	defer func() { _ = tx.Rollback() }()

	var storedMethod, storedHash, status string
	var resultJSON, errorJSON sql.NullString
	err = tx.QueryRowContext(ctx, `
		SELECT method, input_hash, status, result_json, error_json
		FROM tool_requests
		WHERE caller_id = ? AND idempotency_key = ?
	`, callerID, idempotencyKey).Scan(&storedMethod, &storedHash, &status, &resultJSON, &errorJSON)

	if err == nil {
		if storedMethod != method || storedHash != inputHash {
			return nil, false, "", fmt.Errorf("%s: idempotency_key %q reused with different parameters", ErrCodeIdempotencyConflict, idempotencyKey)
		}
		if status == "in_progress" {
			nowTime := l.clock().UTC()
			nowStr := nowTime.Format(time.RFC3339Nano)
			rm := parseLedgerReservationMeta(errorJSON.String, nowTime)

			// R7-P1-7, R9-P1-1, R14-P1-4 & R15-P1-4: Check durable panic-fallback marker in SQLite `config`.
			// Strictly validate envelope AND reservation ownership, check DELETE err/RowsAffected==1 AND
			// tx.Commit() so neither orphan markers nor stuck expired CONFLICT rows can ever occur!
			pKey := ledgerPanicConfigKey(callerID, idempotencyKey)
			var rawPanic string
			deletedStaleMarker := false
			pErr := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, pKey).Scan(&rawPanic)
			if pErr == nil {
				pf := parsePanicFallbackMarker(rawPanic)
				if panicMarkerAppliesToReservation(pf, rm) {
					panicRes := pf.res
					if !pf.valid {
						panicRes = errResult("", ErrCodeUnknownOutcome, "corrupted or invalid panic ledger marker quarantined")
					}
					// R11-P1-1 & R16-P2-1: ALWAYS re-marshal and persist the validated canonical struct,
					// check RowsAffected()==1 on terminal ledger UPDATE, check DELETE RowsAffected()==1,
					// AND verify zero markers remain after DELETE (catching AFTER DELETE recreation triggers)
					// BEFORE committing! On ANY failure, roll back and surface an explicit recovery error.
					canonBytes, _ := json.Marshal(panicRes)
					persistRaw := string(canonBytes)
					hRes, hErr := tx.ExecContext(ctx, `
						UPDATE tool_requests
						SET status = 'failed', result_json = NULL, error_json = ?, updated_at = ?
						WHERE caller_id = ? AND idempotency_key = ? AND status = 'in_progress' AND COALESCE(error_json, '') = ?
					`, persistRaw, nowStr, callerID, idempotencyKey, errorJSON.String)
					if hErr != nil {
						return nil, false, "", fmt.Errorf("%s: failed to finalize panic ledger row: %v", ErrCodeUnknownOutcome, hErr)
					}
					if un, uraErr := hRes.RowsAffected(); uraErr != nil || un != 1 {
						return nil, false, "", fmt.Errorf("%s: panic ledger recovery update affected %d rows", ErrCodeUnknownOutcome, un)
					}
					dRes, dErr := tx.ExecContext(ctx, `DELETE FROM config WHERE key = ? AND value = ?`, pKey, rawPanic)
					if dErr != nil {
						return nil, false, "", fmt.Errorf("%s: failed to delete reconciled panic marker: %v", ErrCodeUnknownOutcome, dErr)
					}
					if dn, draErr := dRes.RowsAffected(); draErr != nil || dn != 1 {
						return nil, false, "", fmt.Errorf("%s: delete reconciled panic marker affected %d rows", ErrCodeUnknownOutcome, dn)
					}
					var remMarkers int
					if remErr := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = ?`, pKey).Scan(&remMarkers); remErr != nil || remMarkers != 0 {
						return nil, false, "", fmt.Errorf("%s: panic marker remained after delete (remaining=%d, err=%v)", ErrCodeUnknownOutcome, remMarkers, remErr)
					}
					if cErr := tx.Commit(); cErr != nil {
						return nil, false, "", fmt.Errorf("%s: failed to commit reconciled panic marker: %v", ErrCodeUnknownOutcome, cErr)
					}
					return &panicRes, false, "", nil
				}
				// R15-P1-4 & R16-P2-1: Mismatched/stale panic marker for a displaced owner: check DELETE err,
				// RowsAffected==1, AND post-DELETE zero readback; fall through so an already-expired
				// reservation recovers cleanly in the same transaction!
				dRes, dErr := tx.ExecContext(ctx, `DELETE FROM config WHERE key = ? AND value = ?`, pKey, rawPanic)
				if dErr != nil {
					return nil, false, "", fmt.Errorf("%s: failed to delete stale panic marker: %v", ErrCodeUnknownOutcome, dErr)
				}
				if dn, draErr := dRes.RowsAffected(); draErr != nil || dn != 1 {
					return nil, false, "", fmt.Errorf("%s: delete stale panic marker affected %d rows", ErrCodeUnknownOutcome, dn)
				}
				var remStale int
				if remErr := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = ?`, pKey).Scan(&remStale); remErr != nil || remStale != 0 {
					return nil, false, "", fmt.Errorf("%s: stale panic marker remained after delete (remaining=%d, err=%v)", ErrCodeUnknownOutcome, remStale, remErr)
				}
				deletedStaleMarker = true
			} else if !errors.Is(pErr, sql.ErrNoRows) {
				return nil, false, "", fmt.Errorf("%s: failed to read panic fallback record: %v", ErrCodeUnknownOutcome, pErr)
			}

			// R8-P1-3 & R14-P1-4: Check owner-bound in-process uncertain terminal guard!
			memKey := l.panicMemKey(callerID, idempotencyKey)
			globalPanicLedgerMu.Lock()
			memEntry, hasMem := globalPanicLedgerFallback[memKey]
			globalPanicLedgerMu.Unlock()
			if hasMem {
				if panicMemAppliesToReservation(memEntry, rm) {
					if rawMem, mErr := json.Marshal(memEntry.res); mErr == nil {
						if hRes, hErr := tx.ExecContext(ctx, `
							UPDATE tool_requests
							SET status = 'failed', result_json = NULL, error_json = ?, updated_at = ?
							WHERE caller_id = ? AND idempotency_key = ? AND status = 'in_progress' AND COALESCE(error_json, '') = ?
						`, string(rawMem), nowStr, callerID, idempotencyKey, errorJSON.String); hErr == nil {
							if n, raErr := hRes.RowsAffected(); raErr == nil && n == 1 {
								if cErr := tx.Commit(); cErr != nil {
									return nil, false, "", fmt.Errorf("%s: failed to commit in-memory panic recovery: %v", ErrCodeUnknownOutcome, cErr)
								}
								globalPanicLedgerMu.Lock()
								delete(globalPanicLedgerFallback, memKey)
								globalPanicLedgerMu.Unlock()
							}
						}
					}
					cp := memEntry.res
					return &cp, false, "", nil
				}
				// Ownership transferred to a new live reservation; evict stale in-process guard.
				globalPanicLedgerMu.Lock()
				delete(globalPanicLedgerFallback, memKey)
				globalPanicLedgerMu.Unlock()
			}

			// R12-P1-4, R14-P1-7 & R15-P1-2: Post-start lease-expiry recovery path!
			// Recover ANY expired (`expires_at <= now`) or malformed non-REST reservation whose
			// execution is NOT actively running in this process across ANY sibling Ledger/Dispatcher!
			expiredRecoverable := false
			if !errorJSON.Valid || strings.TrimSpace(errorJSON.String) == "" {
				expiredRecoverable = true
			} else if !strings.Contains(errorJSON.String, `"namespace":"http-schedule-rest"`) {
				if !rm.valid {
					expiredRecoverable = true
				} else if !rm.hasValidExpiry || !rm.unexpired {
					if !l.isProcessInFlight(rm.instanceID, callerID, idempotencyKey, rm.leaseToken) {
						expiredRecoverable = true
					}
				}
			}
			if expiredRecoverable {
				unknown := errResult("", ErrCodeUnknownOutcome, "request interrupted before completion (lease expired)")
				rawErr, _ := json.Marshal(unknown)
				uRes, uErr := tx.ExecContext(ctx, `
					UPDATE tool_requests
					SET status = 'failed', result_json = NULL, error_json = ?, updated_at = ?
					WHERE caller_id = ? AND idempotency_key = ? AND status = 'in_progress' AND COALESCE(error_json, '') = ?
				`, string(rawErr), nowStr, callerID, idempotencyKey, errorJSON.String)
				if uErr != nil {
					return nil, false, "", fmt.Errorf("%s: failed to recover expired reservation: %v", ErrCodeUnknownOutcome, uErr)
				}
				if n, raErr := uRes.RowsAffected(); raErr != nil || n != 1 {
					return nil, false, "", fmt.Errorf("%s: expired reservation recovery affected %d rows", ErrCodeUnknownOutcome, n)
				}
				if cErr := tx.Commit(); cErr != nil {
					return nil, false, "", fmt.Errorf("%s: failed to commit expired reservation recovery: %v", ErrCodeUnknownOutcome, cErr)
				}
				l.clearActiveToken(callerID, idempotencyKey, rm.leaseToken)
				return &unknown, false, "", nil
			}
			if deletedStaleMarker {
				if cErr := tx.Commit(); cErr != nil {
					return nil, false, "", fmt.Errorf("%s: failed to commit stale panic marker cleanup: %v", ErrCodeUnknownOutcome, cErr)
				}
			}
			return nil, false, "", fmt.Errorf("%s: idempotent request %q is already in flight", ErrCodeConflict, idempotencyKey)
		}
		if status == "succeeded" && resultJSON.Valid {
			switch method {
			case "pa.work", "pa.ask", "pa.deadline":
				if res, ok := parsePAWriteReceipt(method, resultJSON.String); ok {
					return &res, false, "", nil
				}
			default:
				var res ToolResult
				if uErr := json.Unmarshal([]byte(resultJSON.String), &res); uErr == nil {
					return &res, false, "", nil
				}
			}
		}
		if status == "failed" && errorJSON.Valid {
			// R11-P1-1: Decode failed outcomes strictly (reject mixed-case/extra keys so "OK":true can NEVER decode as OK=true).
			if res, ok := parseValidPanicResult(errorJSON.String); ok {
				return &res, false, "", nil
			}
		}
		return nil, false, "", fmt.Errorf("%s: idempotent request %q has unreadable outcome", ErrCodeUnknownOutcome, idempotencyKey)
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, false, "", err
	}

	nowTime := l.clock().UTC()
	nowStr := nowTime.Format(time.RFC3339Nano)
	leaseExpStr := nowTime.Add(interactionResolveLease).Format(fixedUTCFormat)
	leaseToken := uuid.NewString()
	ownerMeta, _ := json.Marshal(map[string]string{
		"instance_id":      l.instanceID,
		"lease_token":      leaseToken,
		"lease_expires_at": leaseExpStr,
	})
	insRes, err := tx.ExecContext(ctx, `
		INSERT INTO tool_requests (
			caller_id, idempotency_key, method, input_hash, status, error_json, created_at, updated_at
		) VALUES (?, ?, ?, ?, 'in_progress', ?, ?, ?)
	`, callerID, idempotencyKey, method, inputHash, string(ownerMeta), nowStr, nowStr)
	if err != nil {
		return nil, false, "", err
	}
	// R12-P0-2: Assert RowsAffected()==1 on reservation INSERT; an ignored INSERT MUST NEVER allow execution!
	if n, raErr := insRes.RowsAffected(); raErr != nil || n != 1 {
		return nil, false, "", fmt.Errorf("%s: failed to reserve idempotency key %q (affected=%d)", ErrCodeInternalError, idempotencyKey, n)
	}
	if err := tx.Commit(); err != nil {
		return nil, false, "", err
	}
	l.setActiveToken(callerID, idempotencyKey, leaseToken)
	return nil, true, leaseToken, nil
}

// RenewLease refreshes the in_progress lease timestamp for an active write request, verifying
// reservation ownership via the active lease token tracked by this Ledger (R13-P1-6).
func (l *Ledger) RenewLease(ctx context.Context, callerID, idempotencyKey string) error {
	if l == nil || callerID == "" || idempotencyKey == "" {
		return fmt.Errorf("%s: ledger lease renewal missing identity", ErrCodeUnknownOutcome)
	}
	tok := l.getActiveToken(callerID, idempotencyKey)
	return l.RenewLeaseWithToken(ctx, callerID, idempotencyKey, tok)
}

// RenewLeaseWithToken refreshes the in_progress lease timestamp ONLY if the row is still
// `in_progress`, owned by exact (l.instanceID, leaseToken), AND unexpired (`expires_at > now`)
// (R13-P1-6, R14-P0-1, R14-P1-5). NEVER holds `l.mu` across SQLite I/O!
func (l *Ledger) RenewLeaseWithToken(ctx context.Context, callerID, idempotencyKey, leaseToken string) error {
	if l == nil || callerID == "" || idempotencyKey == "" {
		return fmt.Errorf("%s: ledger lease renewal missing identity", ErrCodeUnknownOutcome)
	}
	if leaseToken == "" {
		leaseToken = l.getActiveToken(callerID, idempotencyKey)
	}
	tx, err := l.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("%s: ledger lease renewal begin tx failed: %w", ErrCodeUnknownOutcome, err)
	}
	defer func() { _ = tx.Rollback() }()

	var curErrJSON sql.NullString
	err = tx.QueryRowContext(ctx, `
		SELECT error_json FROM tool_requests
		WHERE caller_id = ? AND idempotency_key = ? AND status = 'in_progress'
	`, callerID, idempotencyKey).Scan(&curErrJSON)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("%w: %s: ledger lease renewal reservation missing or closed", ErrLedgerOwnershipLost, ErrCodeUnknownOutcome)
		}
		return fmt.Errorf("%s: ledger lease renewal query failed: %w", ErrCodeUnknownOutcome, err)
	}
	nowTime := l.clock().UTC()
	if !curErrJSON.Valid || !l.verifyLedgerOwnerFresh(curErrJSON.String, leaseToken, nowTime) {
		return fmt.Errorf("%w: %s: ledger reservation ownership lost or lease expired", ErrLedgerOwnershipLost, ErrCodeUnknownOutcome)
	}

	nowStr := nowTime.Format(time.RFC3339Nano)
	leaseExpStr := nowTime.Add(interactionResolveLease).Format(fixedUTCFormat)
	ownerMetaObj := map[string]string{
		"instance_id":      l.instanceID,
		"lease_expires_at": leaseExpStr,
	}
	if leaseToken != "" {
		ownerMetaObj["lease_token"] = leaseToken
	}
	// R16-P1-4: Preserve immutable schedule confirmation binding fields (`confirmation_id`,
	// `proposal_digest`) stored on `tool_requests.error_json` across lease renewals!
	if prevMeta, pmErr := parseStrictJSONObject(curErrJSON.String); pmErr == nil {
		if cid, ok := prevMeta["confirmation_id"].(string); ok && cid != "" {
			ownerMetaObj["confirmation_id"] = cid
		}
		if pd, ok := prevMeta["proposal_digest"].(string); ok && pd != "" {
			ownerMetaObj["proposal_digest"] = pd
		}
	}
	ownerMeta, _ := json.Marshal(ownerMetaObj)
	res, err := tx.ExecContext(ctx, `
		UPDATE tool_requests
		SET error_json = ?, updated_at = ?
		WHERE caller_id = ? AND idempotency_key = ? AND status = 'in_progress' AND error_json = ?
	`, string(ownerMeta), nowStr, callerID, idempotencyKey, curErrJSON.String)
	if err != nil {
		return fmt.Errorf("%s: ledger lease renewal failed: %w", ErrCodeUnknownOutcome, err)
	}
	if n, raErr := res.RowsAffected(); raErr != nil || n != 1 {
		return fmt.Errorf("%s: ledger lease renewal lost reservation (affected=%d)", ErrCodeUnknownOutcome, n)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("%s: ledger lease renewal commit failed: %w", ErrCodeUnknownOutcome, err)
	}
	return nil
}

// Complete persists the final outcome for a reserved idempotency key, enforcing exact
// reservation ownership via the active lease token tracked by this Ledger (R13-P1-6).
func (l *Ledger) Complete(ctx context.Context, callerID, idempotencyKey string, res ToolResult) error {
	tok := l.getActiveToken(callerID, idempotencyKey)
	return l.CompleteWithToken(ctx, callerID, idempotencyKey, tok, res)
}

// CompleteWithToken persists the final outcome ONLY if the reservation is still owned by
// exact (l.instanceID, leaseToken) AND unexpired (`expires_at > now`) (R13-P1-6, R14-P0-1, R14-P1-5).
// NEVER holds `l.mu` across SQLite I/O!
func (l *Ledger) CompleteWithToken(ctx context.Context, callerID, idempotencyKey, leaseToken string, res ToolResult) error {
	if leaseToken == "" {
		leaseToken = l.getActiveToken(callerID, idempotencyKey)
	}
	persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	tx, err := l.db.Writer().BeginTx(persistCtx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if err := l.completeWithTokenTx(persistCtx, tx, callerID, idempotencyKey, leaseToken, res); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	l.clearActiveToken(callerID, idempotencyKey, leaseToken)
	return nil
}

// CompleteWithTokenTx finalizes a reserved idempotency key inside a caller-managed SQLite
// transaction while strictly enforcing exact (l.instanceID, leaseToken) ownership & freshness
// (R13-P1-6, R13-P1-7, R13-P1-8, R14-P0-1, R14-P1-5). NEVER holds `l.mu` across SQLite I/O!
func (l *Ledger) CompleteWithTokenTx(ctx context.Context, tx *sql.Tx, callerID, idempotencyKey, leaseToken string, res ToolResult) error {
	if leaseToken == "" {
		leaseToken = l.getActiveToken(callerID, idempotencyKey)
	}
	return l.completeWithTokenTx(ctx, tx, callerID, idempotencyKey, leaseToken, res)
}

// ClearActiveToken removes the in-memory lease token after a caller-managed transaction commits.
func (l *Ledger) ClearActiveToken(callerID, idempotencyKey string) {
	l.clearActiveToken(callerID, idempotencyKey, "")
}

// CheckReservationOwnedTx inspects a `tool_requests` row inside a caller transaction to determine
// whether it is still `in_progress`, owned by exact (l.instanceID, leaseToken), AND unexpired
// (`expires_at > now`) (R13-P1-7, R14-P0-1, R14-P1-5). NEVER holds `l.mu` across SQLite I/O!
func (l *Ledger) CheckReservationOwnedTx(ctx context.Context, tx *sql.Tx, callerID, idempotencyKey, leaseToken string) (owned bool, curStatus string, err error) {
	if leaseToken == "" {
		leaseToken = l.getActiveToken(callerID, idempotencyKey)
	}
	var curErrJSON sql.NullString
	qErr := tx.QueryRowContext(ctx, `
		SELECT status, error_json FROM tool_requests
		WHERE caller_id = ? AND idempotency_key = ?
	`, callerID, idempotencyKey).Scan(&curStatus, &curErrJSON)
	if errors.Is(qErr, sql.ErrNoRows) {
		return false, "", nil
	}
	if qErr != nil {
		return false, "", qErr
	}
	if curStatus != "in_progress" {
		return false, curStatus, nil
	}
	return curErrJSON.Valid && l.verifyLedgerOwnerFresh(curErrJSON.String, leaseToken, l.clock().UTC()), curStatus, nil
}

// FailLeaseLostTx transitions an `in_progress` reservation still stamped with THIS owner's exact
// (l.instanceID, leaseToken) — even if its lease already expired — to terminal `failed` inside a
// caller-managed transaction (e.g. atomic `executed:lease_lost` finalization). It NEVER allows
// `res.OK == true` and NEVER touches a reservation transferred to another owner (R13-P1-7, R14-P1-5).
func (l *Ledger) FailLeaseLostTx(ctx context.Context, tx *sql.Tx, callerID, idempotencyKey, leaseToken string, res ToolResult) (bool, error) {
	if res.OK {
		return false, fmt.Errorf("%w: %s: cannot commit OK outcome after lease loss", ErrLedgerOwnershipLost, ErrCodeUnknownOutcome)
	}
	if leaseToken == "" {
		leaseToken = l.getActiveToken(callerID, idempotencyKey)
	}
	var curStatus string
	var curErrJSON sql.NullString
	qErr := tx.QueryRowContext(ctx, `
		SELECT status, error_json FROM tool_requests
		WHERE caller_id = ? AND idempotency_key = ?
	`, callerID, idempotencyKey).Scan(&curStatus, &curErrJSON)
	if errors.Is(qErr, sql.ErrNoRows) {
		return false, nil
	}
	if qErr != nil {
		return false, qErr
	}
	if curStatus != "in_progress" || !curErrJSON.Valid {
		return false, nil
	}
	rm := parseLedgerReservationMeta(curErrJSON.String, l.clock().UTC())
	if !rm.valid || rm.instanceID != l.instanceID {
		return false, nil
	}
	if leaseToken != "" {
		if !rm.hasLeaseToken || rm.leaseToken != leaseToken {
			return false, nil
		}
	} else if rm.hasLeaseToken {
		return false, nil
	}
	raw, err := json.Marshal(res)
	if err != nil {
		return false, err
	}
	nowStr := l.clock().UTC().Format(time.RFC3339Nano)
	r, err := tx.ExecContext(ctx, `
		UPDATE tool_requests
		SET status = 'failed', result_json = NULL, error_json = ?, updated_at = ?
		WHERE caller_id = ? AND idempotency_key = ? AND status = 'in_progress' AND error_json = ?
	`, string(raw), nowStr, callerID, idempotencyKey, curErrJSON.String)
	if err != nil {
		return false, err
	}
	if n, raErr := r.RowsAffected(); raErr != nil || n != 1 {
		return false, fmt.Errorf("%s: lease-loss ledger finalization affected %d rows", ErrCodeUnknownOutcome, n)
	}
	return true, nil
}

func (l *Ledger) completeWithTokenTx(ctx context.Context, tx *sql.Tx, callerID, idempotencyKey, leaseToken string, res ToolResult) error {
	var curErrJSON sql.NullString
	qErr := tx.QueryRowContext(ctx, `
		SELECT error_json FROM tool_requests
		WHERE caller_id = ? AND idempotency_key = ? AND status = 'in_progress'
	`, callerID, idempotencyKey).Scan(&curErrJSON)
	if qErr != nil {
		if errors.Is(qErr, sql.ErrNoRows) {
			return fmt.Errorf("%w: %s: ledger reservation missing or already finalized", ErrLedgerOwnershipLost, ErrCodeUnknownOutcome)
		}
		return fmt.Errorf("%s: ledger reservation lookup failed: %w", ErrCodeUnknownOutcome, qErr)
	}
	nowTime := l.clock().UTC()
	if !curErrJSON.Valid || !l.verifyLedgerOwnerFresh(curErrJSON.String, leaseToken, nowTime) {
		return fmt.Errorf("%w: %s: ledger reservation ownership lost or lease expired before completion", ErrLedgerOwnershipLost, ErrCodeUnknownOutcome)
	}
	raw, err := json.Marshal(res)
	if err != nil {
		return err
	}
	nowStr := nowTime.Format(time.RFC3339Nano)
	status := "succeeded"
	var resCol, errCol sql.NullString
	if res.OK {
		resCol = sql.NullString{String: string(raw), Valid: true}
	} else {
		status = "failed"
		errCol = sql.NullString{String: string(raw), Valid: true}
	}
	r, err := tx.ExecContext(ctx, `
		UPDATE tool_requests
		SET status = ?, result_json = ?, error_json = ?, updated_at = ?
		WHERE caller_id = ? AND idempotency_key = ? AND status = 'in_progress' AND error_json = ?
	`, status, resCol, errCol, nowStr, callerID, idempotencyKey, curErrJSON.String)
	if err != nil {
		return err
	}
	if n, raErr := r.RowsAffected(); raErr != nil || n != 1 {
		return fmt.Errorf("%s: ledger row missing or ignored on completion (affected=%d)", ErrCodeUnknownOutcome, n)
	}
	return nil
}

func ledgerPanicConfigKey(callerID, idempotencyKey string) string {
	sum := sha256.Sum256([]byte(callerID + "\x00" + idempotencyKey))
	return "mcp.ledger_panic." + hex.EncodeToString(sum[:])
}

// CompletePanicFallback finalizes a reserved idempotency key after a recovered panic using
// this Ledger's active lease token (R7-P1-7, R14-P1-4).
func (l *Ledger) CompletePanicFallback(ctx context.Context, callerID, idempotencyKey string, res ToolResult) error {
	tok := l.getActiveToken(callerID, idempotencyKey)
	return l.CompletePanicFallbackWithToken(ctx, callerID, idempotencyKey, tok, res)
}

// CompletePanicFallbackWithToken finalizes a reserved idempotency key after a recovered panic
// while strictly enforcing exact (l.instanceID, leaseToken) ownership & lease freshness (R14-P1-4, R14-P1-5).
// If ownership transferred to another owner or the lease expired, it returns ErrLedgerOwnershipLost
// immediately WITHOUT writing any panic fallback marker!
func (l *Ledger) CompletePanicFallbackWithToken(ctx context.Context, callerID, idempotencyKey, leaseToken string, res ToolResult) error {
	if leaseToken == "" {
		leaseToken = l.getActiveToken(callerID, idempotencyKey)
	}
	err := l.CompleteWithToken(ctx, callerID, idempotencyKey, leaseToken, res)
	if err == nil {
		return nil
	}
	if errors.Is(err, ErrLedgerOwnershipLost) {
		return err
	}

	// Primary UPDATE failed or was ignored by a SQLite fault; verify inside a writer tx that
	// WE still own the unexpired `in_progress` reservation BEFORE persisting an owner-bound panic marker!
	persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	tx, txErr := l.db.Writer().BeginTx(persistCtx, nil)
	if txErr != nil {
		return fmt.Errorf("%s: persist panic ledger fallback begin tx: %w", ErrCodeUnknownOutcome, txErr)
	}
	defer func() { _ = tx.Rollback() }()

	var curStatus string
	var curErrJSON sql.NullString
	qErr := tx.QueryRowContext(persistCtx, `
		SELECT status, error_json FROM tool_requests
		WHERE caller_id = ? AND idempotency_key = ?
	`, callerID, idempotencyKey).Scan(&curStatus, &curErrJSON)
	if qErr != nil {
		if errors.Is(qErr, sql.ErrNoRows) {
			return fmt.Errorf("%w: %s: panic fallback reservation missing", ErrLedgerOwnershipLost, ErrCodeUnknownOutcome)
		}
		return fmt.Errorf("%s: panic fallback ownership check failed: %w", ErrCodeUnknownOutcome, qErr)
	}
	if curStatus != "in_progress" || !curErrJSON.Valid || !l.verifyLedgerOwnerFresh(curErrJSON.String, leaseToken, l.clock().UTC()) {
		return fmt.Errorf("%w: %s: panic fallback refused because reservation ownership or lease was lost", ErrLedgerOwnershipLost, ErrCodeUnknownOutcome)
	}

	wrapped, mErr := json.Marshal(struct {
		OwnerInstanceID string     `json:"owner_instance_id"`
		OwnerLeaseToken string     `json:"owner_lease_token"`
		Result          ToolResult `json:"result"`
	}{
		OwnerInstanceID: l.instanceID,
		OwnerLeaseToken: leaseToken,
		Result:          res,
	})
	if mErr != nil {
		return mErr
	}
	pKey := ledgerPanicConfigKey(callerID, idempotencyKey)
	r, insErr := tx.ExecContext(persistCtx, `
		INSERT OR REPLACE INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
	`, pKey, string(wrapped))
	if insErr != nil {
		return fmt.Errorf("%s: persist panic ledger fallback: %w", ErrCodeUnknownOutcome, insErr)
	}
	if n, raErr := r.RowsAffected(); raErr != nil || n != 1 {
		return fmt.Errorf("%s: persist panic ledger fallback affected %d rows", ErrCodeUnknownOutcome, n)
	}
	if cErr := tx.Commit(); cErr != nil {
		return fmt.Errorf("%s: commit panic ledger fallback: %w", ErrCodeUnknownOutcome, cErr)
	}
	return nil
}

// ReconcileStaleInProgress first reconciles any durable panic fallback markers (`mcp.ledger_panic.*`)
// into `tool_requests` (strictly respecting reservation ownership so a stale panic marker can NEVER
// overwrite a live replacement owner — R14-P1-4) and cleans up stray markers atomically inside one
// transaction. Only AFTER panic fallbacks are reconciled does it convert remaining expired/orphaned
// `in_progress` MCP ledger rows (including expired same-instance rows whose execution has already
// ended — R14-P1-7) into terminal `failed` (UNKNOWN_OUTCOME), while preserving live unexpired leases
// and REST schedule reservations (P1-2, P1-5, P1-6, R11-P1-2, R14-P0-1).
func (l *Ledger) ReconcileStaleInProgress(ctx context.Context) (int, error) {
	tx, err := l.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	nowTime := l.clock().UTC()
	nowStr := nowTime.Format(time.RFC3339Nano)
	reconciled := 0

	// Step 1 (R8-P1-2, R14-P1-4): Reconcile `in_progress` MCP rows that have an owner-matching
	// durable panic fallback marker in `config` BEFORE generic stale-request recovery runs!
	type pendingKey struct {
		callerID string
		idemKey  string
		errJSON  sql.NullString
	}
	var pending []pendingKey
	rows, qErr := tx.QueryContext(ctx, `
		SELECT caller_id, idempotency_key, error_json
		FROM tool_requests
		WHERE status = 'in_progress'
		  AND caller_id <> 'http-schedule-rest'
		  AND (error_json IS NULL OR instr(error_json, '"namespace":"http-schedule-rest"') = 0)
	`)
	if qErr != nil {
		return 0, qErr
	}
	for rows.Next() {
		var pk pendingKey
		if sErr := rows.Scan(&pk.callerID, &pk.idemKey, &pk.errJSON); sErr != nil {
			_ = rows.Close()
			return 0, sErr
		}
		pending = append(pending, pk)
	}
	if rErr := rows.Err(); rErr != nil {
		_ = rows.Close()
		return 0, rErr
	}
	_ = rows.Close()

	var evictedMemKeys []string
	for _, pk := range pending {
		rm := parseLedgerReservationMeta(pk.errJSON.String, nowTime)
		pKey := ledgerPanicConfigKey(pk.callerID, pk.idemKey)
		var rawPanic string
		pErr := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, pKey).Scan(&rawPanic)
		if pErr == nil {
			pf := parsePanicFallbackMarker(rawPanic)
			if !panicMarkerAppliesToReservation(pf, rm) {
				// Stale/mismatched panic marker for a displaced owner: remove marker without mutating live replacement!
				dRes, dErr := tx.ExecContext(ctx, `DELETE FROM config WHERE key = ? AND value = ?`, pKey, rawPanic)
				if dErr != nil {
					return 0, dErr
				}
				if n, raErr := dRes.RowsAffected(); raErr != nil || n != 1 {
					return 0, fmt.Errorf("%s: delete mismatched panic fallback affected %d rows", ErrCodeUnknownOutcome, n)
				}
				var remMis int
				if remErr := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = ?`, pKey).Scan(&remMis); remErr != nil || remMis != 0 {
					return 0, fmt.Errorf("%s: mismatched panic fallback remained after delete (remaining=%d, err=%v)", ErrCodeUnknownOutcome, remMis, remErr)
				}
				continue
			}
			// R9-P1-1 & R11-P1-1: Strictly validate panic marker envelope before reconciliation AND
			// ALWAYS re-marshal the validated canonical struct (NEVER persist rawPanic!).
			panicRes := pf.res
			if !pf.valid {
				panicRes = errResult("", ErrCodeUnknownOutcome, "corrupted or invalid panic ledger marker quarantined")
			}
			canonBytes, _ := json.Marshal(panicRes)
			persistRaw := string(canonBytes)
			uRes, uErr := tx.ExecContext(ctx, `
				UPDATE tool_requests
				SET status = 'failed', result_json = NULL, error_json = ?, updated_at = ?
				WHERE caller_id = ? AND idempotency_key = ? AND status = 'in_progress' AND COALESCE(error_json, '') = ?
			`, persistRaw, nowStr, pk.callerID, pk.idemKey, pk.errJSON.String)
			if uErr != nil {
				return 0, uErr
			}
			if n, raErr := uRes.RowsAffected(); raErr != nil || n != 1 {
				return 0, fmt.Errorf("%s: reconcile panic fallback affected %d rows", ErrCodeUnknownOutcome, n)
			}
			dRes, dErr := tx.ExecContext(ctx, `DELETE FROM config WHERE key = ? AND value = ?`, pKey, rawPanic)
			if dErr != nil {
				return 0, dErr
			}
			if n, raErr := dRes.RowsAffected(); raErr != nil || n != 1 {
				return 0, fmt.Errorf("%s: delete reconciled panic fallback affected %d rows", ErrCodeUnknownOutcome, n)
			}
			var remRec int
			if remErr := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = ?`, pKey).Scan(&remRec); remErr != nil || remRec != 0 {
				return 0, fmt.Errorf("%s: reconciled panic fallback remained after delete (remaining=%d, err=%v)", ErrCodeUnknownOutcome, remRec, remErr)
			}
			reconciled++
			continue
		}
		if !errors.Is(pErr, sql.ErrNoRows) {
			return 0, pErr
		}

		// R9-P1-2 & R14-P1-4: Reconcile owner-matching retained in-process dual-failure guards for this DB!
		memKey := l.panicMemKey(pk.callerID, pk.idemKey)
		globalPanicLedgerMu.Lock()
		memEntry, hasMem := globalPanicLedgerFallback[memKey]
		globalPanicLedgerMu.Unlock()
		if hasMem {
			if !panicMemAppliesToReservation(memEntry, rm) {
				evictedMemKeys = append(evictedMemKeys, memKey)
				continue
			}
			rawMem, mErr := json.Marshal(memEntry.res)
			if mErr != nil {
				return 0, mErr
			}
			uRes, uErr := tx.ExecContext(ctx, `
				UPDATE tool_requests
				SET status = 'failed', result_json = NULL, error_json = ?, updated_at = ?
				WHERE caller_id = ? AND idempotency_key = ? AND status = 'in_progress' AND COALESCE(error_json, '') = ?
			`, string(rawMem), nowStr, pk.callerID, pk.idemKey, pk.errJSON.String)
			if uErr != nil {
				return 0, uErr
			}
			if n, raErr := uRes.RowsAffected(); raErr != nil || n != 1 {
				// Fault may still be active; keep guard in globalPanicLedgerFallback so LookupOrReserve still returns UNKNOWN_OUTCOME!
				continue
			}
			evictedMemKeys = append(evictedMemKeys, memKey)
			reconciled++
		}
	}

	// Step 1c (R9-P1-1 & R10-P1-3): Clean up any stray/orphaned `mcp.ledger_panic.` markers using
	// exact case-sensitive binary prefix range (`>= 'mcp.ledger_panic.' AND < 'mcp.ledger_panic/'`)
	// instead of SQL LIKE (avoiding `_` wildcard and case-insensitivity!), and assert RowsAffected
	// plus zero remaining orphans so ignored DELETEs fail loudly!
	var strayCount int
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(1) FROM config WHERE key >= 'mcp.ledger_panic.' AND key < 'mcp.ledger_panic/'
	`).Scan(&strayCount); err != nil {
		return 0, err
	}
	if strayCount > 0 {
		delRes, delStrayErr := tx.ExecContext(ctx, `
			DELETE FROM config WHERE key >= 'mcp.ledger_panic.' AND key < 'mcp.ledger_panic/'
		`)
		if delStrayErr != nil {
			return 0, delStrayErr
		}
		if n, raErr := delRes.RowsAffected(); raErr != nil || n != int64(strayCount) {
			return 0, fmt.Errorf("%s: delete stray panic markers expected=%d affected=%d", ErrCodeUnknownOutcome, strayCount, n)
		}
		var remaining int
		if err := tx.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM config WHERE key >= 'mcp.ledger_panic.' AND key < 'mcp.ledger_panic/'
		`).Scan(&remaining); err != nil {
			return 0, err
		}
		if remaining != 0 {
			return 0, fmt.Errorf("%s: stray panic markers remain after delete (%d)", ErrCodeUnknownOutcome, remaining)
		}
	}

	// Step 2 (R11-P1-2 & R14-P1-7): Convert remaining expired/orphaned in_progress rows to
	// UNKNOWN_OUTCOME (including expired same-instance reservations whose execution has already ended!),
	// while PRESERVING live unexpired leases (`expires_at > now`) and actively executing same-instance calls!
	unknown := errResult("", ErrCodeUnknownOutcome, "request interrupted before completion (recovered after restart)")
	rawErr, _ := json.Marshal(unknown)

	type inProgRow struct {
		callerID string
		idemKey  string
		errJSON  sql.NullString
	}
	var remainingInProg []inProgRow
	ipRows, ipErr := tx.QueryContext(ctx, `
		SELECT caller_id, idempotency_key, error_json
		FROM tool_requests
		WHERE status = 'in_progress'
		  AND caller_id <> 'http-schedule-rest'
	`)
	if ipErr != nil {
		return 0, ipErr
	}
	for ipRows.Next() {
		var r inProgRow
		if sErr := ipRows.Scan(&r.callerID, &r.idemKey, &r.errJSON); sErr != nil {
			_ = ipRows.Close()
			return 0, sErr
		}
		remainingInProg = append(remainingInProg, r)
	}
	if rErr := ipRows.Err(); rErr != nil {
		_ = ipRows.Close()
		return 0, rErr
	}
	_ = ipRows.Close()

	var clearedTokens []struct{ callerID, idemKey, tok string }
	for _, r := range remainingInProg {
		if r.errJSON.Valid {
			if strings.Contains(r.errJSON.String, `"namespace":"http-schedule-rest"`) {
				continue
			}
			rm := parseLedgerReservationMeta(r.errJSON.String, nowTime)
			if rm.valid {
				if rm.hasValidExpiry && rm.unexpired {
					continue
				}
				if l.isProcessInFlight(rm.instanceID, r.callerID, r.idemKey, rm.leaseToken) {
					continue
				}
			}
		}
		res, uErr := tx.ExecContext(ctx, `
			UPDATE tool_requests
			SET status = 'failed', error_json = ?, updated_at = ?
			WHERE caller_id = ? AND idempotency_key = ? AND status = 'in_progress' AND COALESCE(error_json, '') = ?
		`, string(rawErr), nowStr, r.callerID, r.idemKey, r.errJSON.String)
		if uErr != nil {
			return 0, uErr
		}
		if n, raErr := res.RowsAffected(); raErr != nil || n != 1 {
			return 0, fmt.Errorf("%s: reconcile stale tool_request %q affected %d rows", ErrCodeUnknownOutcome, r.idemKey, n)
		}
		if r.errJSON.Valid {
			rm := parseLedgerReservationMeta(r.errJSON.String, nowTime)
			clearedTokens = append(clearedTokens, struct{ callerID, idemKey, tok string }{r.callerID, r.idemKey, rm.leaseToken})
		}
		reconciled++
	}

	if err := tx.Commit(); err != nil {
		return 0, err
	}
	for _, ct := range clearedTokens {
		l.clearActiveToken(ct.callerID, ct.idemKey, ct.tok)
	}
	if len(evictedMemKeys) > 0 {
		globalPanicLedgerMu.Lock()
		for _, k := range evictedMemKeys {
			delete(globalPanicLedgerFallback, k)
		}
		globalPanicLedgerMu.Unlock()
	}
	return reconciled, nil
}

func canonicalJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	if err := writeCanonical(&buf, v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// writeJSString serializes strings matching ECMA-262 JSON.stringify verbatim:
// literal UTF-8 for &, <, >, U+2028, U+2029, and all non-control runes (P2-1, P2-2).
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

// compareUTF16 orders keys identically to JavaScript's Array.prototype.sort()
// (UTF-16 code units) so non-BMP Unicode keys produce exact TS hashes (P2-2).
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

func writeCanonical(buf *bytes.Buffer, v any) error {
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
			writeJSString(buf, k)
			buf.WriteByte(':')
			if err := writeCanonical(buf, val[k]); err != nil {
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
			if err := writeCanonical(buf, item); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
		return nil
	default:
		return writeJSONNoEscape(buf, val)
	}
}
