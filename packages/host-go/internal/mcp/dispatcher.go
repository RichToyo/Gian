package mcp

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

const (
	MaxConcurrentWaits          = 8
	MaxBrowserEvalRespSize      = 256 * 1024
	interactionResolveLease     = 30 * time.Second
	defaultLeaseRenewalInterval = 1 * time.Second
	fixedUTCFormat              = "2006-01-02T15:04:05.000000000Z"
)

// DispatcherOptions configures the unified Gian Tool MCP/RPC Dispatcher.
type DispatcherOptions struct {
	HydrateAgent         func(context.Context, storage.Agent) storage.UserAgentStatusWire
	DB                   *sqlite.DB
	Bus                  *bus.Bus
	PA                   *pa.Engine
	Schedule             *schedule.Engine
	Connector            *connector.Service
	Credentials          *CredentialStore
	Browser              BrowserRuntime
	BrowserClient        *desktop.BrowserBrokerClient
	Computer             ComputerRuntime
	ComputerClient       *desktop.ComputerBrokerClient
	Channel              ChannelRuntime
	IM                   IMRuntime
	InteractionRuntime   InteractionRuntime
	SessionFork          SessionForkRuntime
	Logger               *slog.Logger
	ToolAuditHook        func(ToolAccessAuditEvent)
	Clock                func() time.Time
	HostInstanceID       string
	LeaseRenewalInterval time.Duration
	BlockOnSchedCard     bool
}

// Dispatcher validates, authorizes, deduplicates, and executes all canonical
// Gian Tool methods plus the `gian_call` unified compatibility dispatcher.
type Dispatcher struct {
	hydrateAgent         func(context.Context, storage.Agent) storage.UserAgentStatusWire
	db                   *sqlite.DB
	bus                  *bus.Bus
	pa                   *pa.Engine
	sched                *schedule.Engine
	conn                 *connector.Service
	creds                *CredentialStore
	ledger               *Ledger
	slack                slackBinding
	browser              BrowserRuntime
	cua                  cuaBridge
	computer             ComputerRuntime
	channel              ChannelRuntime
	im                   IMRuntime
	interactionRt        InteractionRuntime
	sessionFork          SessionForkRuntime
	logger               *slog.Logger
	toolAuditHook        func(ToolAccessAuditEvent)
	clock                func() time.Time
	leaseRenewalInterval time.Duration

	dbKey      string
	sidecarDir string
	waitSem    chan struct{}
	writeMu    sync.Mutex
	closeOnce  sync.Once
}

// Host-level shared interaction coordination registry keyed by durable DB-internal UUID
// persisted in SQLite `config` (`mcp.db_instance_uuid`) so handles sharing ANY database
// (file, symlink, OR shared named in-memory SQLite) share the exact same coordinator identity,
// and replaced DB files at the same path get a distinct UUID with zero stale collisions (P1-1, P1-2 R6).
var (
	globalInteractionMu        sync.Mutex
	globalInFlightFences       = map[string]string{}
	globalExecutedInteractions = map[string]bool{}
	globalPanickedInteractions = map[string]string{} // execKey -> uncRaw JSON for unresolved panic-terminal recovery (R9-P1-3)
	globalExecutedProvenance   = map[string]string{} // execKey -> execRaw JSON when both primary & secondary config writes fail/are ignored (R15-P1-3)
	globalDBRefCounts          = map[string]int{}
)

const dbCoordinationUUIDKey = "mcp.db_instance_uuid"

// isCanonicalRFC4122UUID strictly validates an exact 36-character lowercase RFC 4122 UUID
// with zero whitespace trimming or normalization (R8-P2-1, R7-P2-1).
func isCanonicalRFC4122UUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	parsed, err := uuid.Parse(s)
	if err != nil {
		return false
	}
	return s == strings.ToLower(parsed.String()) && parsed.Variant() == uuid.RFC4122
}

// parseStrictCanonicalUTC parses an exact fixed-width UTC timestamp (`2006-01-02T15:04:05.000000000Z`)
// with zero whitespace tolerance (R8-P0-2).
func parseStrictCanonicalUTC(s string) (time.Time, bool) {
	if len(s) != len(fixedUTCFormat) {
		return time.Time{}, false
	}
	t, err := time.Parse(fixedUTCFormat, s)
	if err != nil {
		return time.Time{}, false
	}
	if s != t.UTC().Format(fixedUTCFormat) {
		return time.Time{}, false
	}
	return t.UTC(), true
}

// isValidHostInstanceID enforces strict non-empty instance IDs with no delimiter `:` or whitespace (R9-P2-1).
func isValidHostInstanceID(id string) bool {
	if len(id) < 1 || len(id) > 128 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.') {
			return false
		}
	}
	return true
}

// isValidExecutionFence validates the exact unambiguous 3-component fence grammar:
// `inflight:<valid-instance-id>:<canonical-rfc4122-uuidv4>` with ZERO extra `:` delimiters (R9-P2-1, R8-P0-2).
func isValidExecutionFence(fence string) bool {
	parts := strings.Split(fence, ":")
	if len(parts) != 3 || parts[0] != "inflight" {
		return false
	}
	if !isValidHostInstanceID(parts[1]) {
		return false
	}
	if !isCanonicalRFC4122UUID(parts[2]) {
		return false
	}
	parsed, err := uuid.Parse(parts[2])
	return err == nil && parsed.Version() == 4
}

func resolveDBCoordinationKey(ctx context.Context, db *sqlite.DB) (string, error) {
	if db == nil || db.Writer() == nil {
		return "", errors.New("mcp: sqlite writer handle is required")
	}
	candidate := uuid.NewString()
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT OR IGNORE INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
	`, dbCoordinationUUIDKey, candidate); err != nil {
		return "", fmt.Errorf("mcp: persist db coordination identity: %w", err)
	}
	var dbUUID string
	if err := db.Writer().QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, dbCoordinationUUIDKey).Scan(&dbUUID); err != nil {
		return "", fmt.Errorf("mcp: read db coordination identity: %w", err)
	}
	// R8-P2-1: Validate exact raw persisted UUID WITHOUT strings.TrimSpace or any normalization!
	if !isCanonicalRFC4122UUID(dbUUID) {
		return "", fmt.Errorf("mcp: malformed persisted db coordination identity %q", dbUUID)
	}
	return dbUUID, nil
}

func evictDBExecCacheIfIdleLocked(dbKey string) {
	if globalDBRefCounts[dbKey] > 0 {
		return
	}
	prefix := dbKey + "|"
	for fk := range globalInFlightFences {
		if strings.HasPrefix(fk, prefix) {
			return
		}
	}
	for ek := range globalExecutedInteractions {
		if strings.HasPrefix(ek, prefix) {
			delete(globalExecutedInteractions, ek)
		}
	}
	// R9-P1-2: Do NOT blindly wipe globalPanicLedgerFallback or globalPanickedInteractions here!
	// Unresolved dual-persistence guards MUST be retained keyed by dbKey until durably reconciled in SQLite.
}

// PreDispatchError wraps an error that positively proves the provider runtime rejected or failed
// an interaction BEFORE dispatching it to the provider (safe to revert/reclaim) (R7-P0-3, R9-P0-1).
type PreDispatchError struct {
	Err error
}

func (e *PreDispatchError) Error() string {
	if e == nil || e.Err == nil {
		return "pre-dispatch failure"
	}
	return e.Err.Error()
}

func (e *PreDispatchError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Err
}

// ProviderNotExecuted explicitly attests that the provider runtime did NOT execute the action.
// R9-P0-1: Typed-nil (*PreDispatchError)(nil) or empty Err MUST NEVER pass attestation!
func (e *PreDispatchError) ProviderNotExecuted() bool { return e != nil && e.Err != nil }

// isProvablePreDispatchFailure recursively inspects the ENTIRE error graph (cycle-safe, handling
// BOTH Unwrap() []error and Unwrap() error through arbitrary nesting including inside PreDispatchError.Err)
// and rejects nil, typed-nil pointers, transport timeouts, cancellations, network errors, and any
// error containing ANY non-pre-dispatch branch at ANY nesting depth (R9-P0-1, R8-P0-3, R7-P0-3).
func isProvablePreDispatchFailure(err error) bool {
	if err == nil {
		return false
	}
	return evalPreDispatchTree(err, false, map[uintptr]bool{}, 0)
}

func isNilErrorValue(err error) bool {
	if err == nil {
		return true
	}
	rv := reflect.ValueOf(err)
	switch rv.Kind() {
	case reflect.Pointer, reflect.Interface, reflect.Map, reflect.Slice, reflect.Func, reflect.Chan:
		return rv.IsNil()
	default:
		return false
	}
}

func evalPreDispatchTree(err error, insideAttested bool, seen map[uintptr]bool, depth int) bool {
	if err == nil || isNilErrorValue(err) || depth > 64 {
		return false
	}
	// Cycle detection on pointer-backed error nodes.
	rv := reflect.ValueOf(err)
	var ptrKey uintptr
	if rv.Kind() == reflect.Pointer {
		ptrKey = rv.Pointer()
		if seen[ptrKey] {
			return false
		}
		seen[ptrKey] = true
		defer delete(seen, ptrKey)
	}
	// Known uncertain transport/context errors NEVER prove non-execution at ANY depth!
	if err == context.DeadlineExceeded || err == context.Canceled {
		return false
	}
	if _, isNet := err.(net.Error); isNet {
		return false
	}
	// R10-P0-2: Evaluate explicit node attestation FIRST (BEFORE inspecting children!).
	// If a node implements ProviderNotExecuted() bool and returns false, immediately fail closed
	// and DO NOT accept child proofs!
	type nonExecAttestor interface {
		ProviderNotExecuted() bool
	}
	nodeAttested := insideAttested
	if att, ok := err.(nonExecAttestor); ok {
		if !att.ProviderNotExecuted() {
			return false
		}
		nodeAttested = true
	}
	// Multi-unwrap (e.g. errors.Join): EVEN inside an outer PreDispatchError/fmt.Errorf,
	// EVERY branch MUST independently attest pre-dispatch non-execution!
	// R10-P0-2: NEVER skip typed-nil children (child != nil && isNilErrorValue(child) -> fail closed immediately)!
	if multi, ok := err.(interface{ Unwrap() []error }); ok {
		children := multi.Unwrap()
		if len(children) == 0 {
			return false
		}
		nonNil := 0
		for _, child := range children {
			if child == nil {
				continue
			}
			if isNilErrorValue(child) {
				return false
			}
			nonNil++
			if !evalPreDispatchTree(child, false, seen, depth+1) {
				return false
			}
		}
		return nonNil > 0
	}
	if single, hasSingle := err.(interface{ Unwrap() error }); hasSingle {
		inner := single.Unwrap()
		if inner == nil || isNilErrorValue(inner) {
			return false
		}
		return evalPreDispatchTree(inner, nodeAttested, seen, depth+1)
	}
	return nodeAttested
}

func interactionFenceKey(dbKey, sessID, interID string) string {
	return dbKey + "|" + sessID + "|" + interID
}

func interactionExecutedKey(dbKey, sessID, interID string, rev int) string {
	return fmt.Sprintf("%s|%s|%s|%d", dbKey, sessID, interID, rev)
}

func interactionDispatchConfigKey(interID string, rev int) string {
	return fmt.Sprintf("mcp.interaction_dispatch.%s.%d", interID, rev)
}

func interactionPanicFallbackKey(interID string, rev int) string {
	return fmt.Sprintf("mcp.interaction_panic.%s.%d", interID, rev)
}

func interactionExecutedFallbackKey(interID string, rev int) string {
	return fmt.Sprintf("mcp.interaction_executed.%s.%d", interID, rev)
}

// resolveDBSidecarDir inspects SQLite's `pragma_database_list` to locate the on-disk DB path for
// durable triple-fault provenance sidecars (returns "" for :memory: DBs) (R16-P1-2).
func resolveDBSidecarDir(ctx context.Context, db *sqlite.DB) string {
	if db == nil || db.Reader() == nil {
		return ""
	}
	var seq int
	var name, file string
	if err := db.Reader().QueryRowContext(ctx, `SELECT seq, name, file FROM pragma_database_list WHERE name = 'main'`).Scan(&seq, &name, &file); err != nil {
		return ""
	}
	file = strings.TrimSpace(file)
	if file == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(file), "."+filepath.Base(file)+".mcp-exec-prov")
}

func sidecarExecProvenanceFileName(dbKey, interID string, rev int) string {
	sum := sha256.Sum256([]byte(dbKey + "\x00" + interID + "\x00" + strconv.Itoa(rev)))
	return hex.EncodeToString(sum[:]) + ".json"
}

func openSidecarRoot(sidecarDir string, create bool) (*os.Root, error) {
	if create {
		if err := os.MkdirAll(sidecarDir, 0o700); err != nil {
			return nil, err
		}
	}
	fi, err := os.Lstat(sidecarDir)
	if err != nil {
		return nil, err
	}
	if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
		return nil, errors.New("sidecar directory is not a regular directory")
	}
	return os.OpenRoot(sidecarDir)
}

func syncDirBestEffort(dir string) {
	if dfd, err := os.Open(dir); err == nil {
		_ = dfd.Sync()
		_ = dfd.Close()
	}
}

// writeSidecarExecProvenance atomically persists confirmed execution provenance to a durable
// on-disk sidecar file (descriptor-rooted temp + fsync + rename + parent dir fsync) scoped to
// dbKey so even a triple-SQLite-fault survives a genuine OS process restart (R16-P1-2).
func writeSidecarExecProvenance(sidecarDir, dbKey, interID string, rev int, rawExec string) error {
	if sidecarDir == "" || dbKey == "" {
		return errors.New("in-memory sqlite db has no durable filesystem sidecar path")
	}
	root, err := openSidecarRoot(sidecarDir, true)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	payload, err := json.Marshal(struct {
		DBKey      string `json:"db_key"`
		RecordJSON string `json:"record_json"`
	}{
		DBKey:      dbKey,
		RecordJSON: rawExec,
	})
	if err != nil {
		return err
	}
	tmpName := ".tmp-" + uuid.NewString()
	tmp, err := root.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = root.Remove(tmpName)
		}
	}()
	if _, err := tmp.Write(payload); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	finalName := sidecarExecProvenanceFileName(dbKey, interID, rev)
	if err := root.Rename(tmpName, finalName); err != nil {
		return err
	}
	cleanupTmp = false
	syncDirBestEffort(sidecarDir)
	return nil
}

// readSidecarExecProvenance reads and strictly validates a durable on-disk sidecar execution
// record scoped to exact (dbKey, interID, rev) (R16-P1-2).
func readSidecarExecProvenance(sidecarDir, dbKey, interID string, rev int) (durableDispatchRecord, bool) {
	if sidecarDir == "" || dbKey == "" {
		return durableDispatchRecord{}, false
	}
	root, err := openSidecarRoot(sidecarDir, false)
	if err != nil {
		return durableDispatchRecord{}, false
	}
	defer func() { _ = root.Close() }()
	f, err := root.Open(sidecarExecProvenanceFileName(dbKey, interID, rev))
	if err != nil {
		return durableDispatchRecord{}, false
	}
	defer func() { _ = f.Close() }()
	b, err := io.ReadAll(io.LimitReader(f, 64*1024))
	if err != nil {
		return durableDispatchRecord{}, false
	}
	obj, err := parseStrictJSONObject(string(b))
	if err != nil || len(obj) != 2 {
		return durableDispatchRecord{}, false
	}
	gotKey, ok1 := obj["db_key"].(string)
	rawRec, ok2 := obj["record_json"].(string)
	if !ok1 || !ok2 || gotKey != dbKey {
		return durableDispatchRecord{}, false
	}
	rec, ok := parseDurableDispatchRecordStrict(rawRec)
	if !ok || rec.State != "executed" || rec.InteractionID != interID || rec.Revision != rev {
		return durableDispatchRecord{}, false
	}
	return rec, true
}

func removeSidecarExecProvenance(sidecarDir, dbKey, interID string, rev int) {
	if sidecarDir == "" || dbKey == "" {
		return
	}
	// M5-B (M4 P0-3): Strictly verify sidecarDir via os.Lstat before opening or removing
	// so a pre-existing regular file or symlink at sidecarDir can NEVER be deleted.
	fi, err := os.Lstat(sidecarDir)
	if err != nil || fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
		return
	}
	root, err := openSidecarRoot(sidecarDir, false)
	if err != nil {
		return
	}
	rmErr := root.Remove(sidecarExecProvenanceFileName(dbKey, interID, rev))
	_ = root.Close()
	if rmErr != nil {
		return
	}
	syncDirBestEffort(sidecarDir)
	if fi2, err := os.Lstat(sidecarDir); err == nil && fi2.Mode()&os.ModeSymlink == 0 && fi2.IsDir() {
		_ = os.Remove(sidecarDir) // succeeds only if empty sidecar directory
	}
}

type ctxKeyIdempotencyKey struct{}
type ctxKeyLeaseGuard struct{}
type ctxKeyLedgerExec struct{}

type ledgerExecState struct {
	callerID             string
	idempotencyKey       string
	leaseToken           string
	committed            bool
	skipSeparateComplete bool
}

type leaseLossGuard struct {
	mu     sync.Mutex
	err    error
	cancel context.CancelCauseFunc
}

func (g *leaseLossGuard) Fail(err error) {
	if g == nil || err == nil {
		return
	}
	g.mu.Lock()
	if g.err == nil {
		g.err = err
	}
	cancel := g.cancel
	g.mu.Unlock()
	if cancel != nil {
		cancel(err)
	}
}

func (g *leaseLossGuard) Err() error {
	if g == nil {
		return nil
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.err
}

type durableDispatchRecord struct {
	State         string `json:"state"`          // "dispatched" | "executed" | "failed_revert" | "failed_uncertain" | "panicked_uncertain"
	Fence         string `json:"fence"`          // exact inflight fence bound to proxy_interactions.resolved_by
	SessionID     string `json:"session_id"`     // exact session_id
	InteractionID string `json:"interaction_id"` // exact interaction_id
	Revision      int    `json:"revision"`       // exact revision
	At            string `json:"at"`             // valid fixed-width UTC timestamp
}

func isTerminalDispatchState(state string) bool {
	return state == "executed" || state == "failed_uncertain" || state == "panicked_uncertain"
}

// parseDurableDispatchRecordStrict decodes an authoritative `mcp.interaction_dispatch.*` record
// using strict token-level JSON parsing (rejecting duplicate keys, case-variant keys, trailing
// tokens, non-integer revisions, invalid states, malformed fences, or invalid timestamps) (R11-P0-2).
func parseDurableDispatchRecordStrict(raw string) (durableDispatchRecord, bool) {
	obj, err := parseStrictJSONObject(raw)
	if err != nil || len(obj) != 6 {
		return durableDispatchRecord{}, false
	}
	stateStr, ok1 := obj["state"].(string)
	fenceStr, ok2 := obj["fence"].(string)
	recSess, ok3 := obj["session_id"].(string)
	recInter, ok4 := obj["interaction_id"].(string)
	atStr, ok5 := obj["at"].(string)
	revNum, ok6 := obj["revision"].(json.Number)
	if !ok1 || !ok2 || !ok3 || !ok4 || !ok5 || !ok6 {
		return durableDispatchRecord{}, false
	}
	switch stateStr {
	case "dispatched", "executed", "failed_revert", "failed_uncertain", "panicked_uncertain":
	default:
		return durableDispatchRecord{}, false
	}
	if strings.TrimSpace(recSess) == "" || strings.TrimSpace(recInter) == "" {
		return durableDispatchRecord{}, false
	}
	revRaw := revNum.String()
	if strings.ContainsAny(revRaw, ".eE") {
		return durableDispatchRecord{}, false
	}
	parsedRev, rErr := strconv.Atoi(revRaw)
	if rErr != nil || parsedRev < 1 {
		return durableDispatchRecord{}, false
	}
	// R12-P1-6: Sentinel "uncertain:stranded_dispatch" is ONLY valid for `failed_uncertain` — NEVER for
	// `executed`, `dispatched`, `failed_revert`, or `panicked_uncertain`!
	if stateStr == "failed_uncertain" {
		if !isValidExecutionFence(fenceStr) && fenceStr != "uncertain:stranded_dispatch" {
			return durableDispatchRecord{}, false
		}
	} else {
		if !isValidExecutionFence(fenceStr) {
			return durableDispatchRecord{}, false
		}
	}
	if _, ok := parseStrictCanonicalUTC(atStr); !ok {
		return durableDispatchRecord{}, false
	}
	return durableDispatchRecord{
		State:         stateStr,
		Fence:         fenceStr,
		SessionID:     recSess,
		InteractionID: recInter,
		Revision:      parsedRev,
		At:            atStr,
	}, true
}

// isValidReclaimableFailedRevert strictly verifies that a durable dispatch record proves a
// pre-dispatch failure bound to THIS exact canonical execution fence, session, interaction,
// revision, and canonical timestamp (R8-P0-2, R7-P0-2).
// Any bare `{"state":"failed_revert"}`, bare `"inflight:"` fence, missing/malformed field,
// or mismatched fence/revision FAILS CLOSED!
func isValidReclaimableFailedRevert(rec durableDispatchRecord, sessID, interID string, rev int, resolvedBy string, requireFenceMatch bool) bool {
	if rec.State != "failed_revert" {
		return false
	}
	if !isValidExecutionFence(rec.Fence) {
		return false
	}
	if requireFenceMatch && (resolvedBy == "" || rec.Fence != resolvedBy) {
		return false
	}
	if rec.SessionID != sessID || rec.InteractionID != interID || rec.Revision != rev {
		return false
	}
	if _, ok := parseStrictCanonicalUTC(rec.At); !ok {
		return false
	}
	return true
}

// parseValidPanickedFallbackRecord strictly validates an `mcp.interaction_panic.*` fallback record
// using strict token-level JSON parsing (no duplicate keys, exact case-sensitive keys), exact
// matching session_id, interaction_id, revision, state=="panicked_uncertain", valid 3-component
// v4 execution fence, and valid canonical UTC timestamp (R10-P1-4).
func parseValidPanickedFallbackRecord(raw, sessID, interID string, rev int) (durableDispatchRecord, bool) {
	obj, err := parseStrictJSONObject(raw)
	if err != nil {
		return durableDispatchRecord{}, false
	}
	if len(obj) != 6 {
		return durableDispatchRecord{}, false
	}
	stateStr, ok1 := obj["state"].(string)
	fenceStr, ok2 := obj["fence"].(string)
	recSess, ok3 := obj["session_id"].(string)
	recInter, ok4 := obj["interaction_id"].(string)
	atStr, ok5 := obj["at"].(string)
	revNum, ok6 := obj["revision"].(json.Number)
	if !ok1 || !ok2 || !ok3 || !ok4 || !ok5 || !ok6 {
		return durableDispatchRecord{}, false
	}
	revRaw := revNum.String()
	if strings.ContainsAny(revRaw, ".eE") {
		return durableDispatchRecord{}, false
	}
	parsedRev, rErr := strconv.Atoi(revRaw)
	if rErr != nil || parsedRev != rev {
		return durableDispatchRecord{}, false
	}
	if stateStr != "panicked_uncertain" {
		return durableDispatchRecord{}, false
	}
	if recSess != sessID || recInter != interID {
		return durableDispatchRecord{}, false
	}
	if !isValidExecutionFence(fenceStr) {
		return durableDispatchRecord{}, false
	}
	if _, ok := parseStrictCanonicalUTC(atStr); !ok {
		return durableDispatchRecord{}, false
	}
	return durableDispatchRecord{
		State:         stateStr,
		Fence:         fenceStr,
		SessionID:     recSess,
		InteractionID: recInter,
		Revision:      parsedRev,
		At:            atStr,
	}, true
}

// reconcileStrandedUncertainInteractions durably recovers any `proxy_interactions` row stranded in
// `status='resolving'` from a dead prior host instance or expired non-reclaimable dispatch (e.g.
// after dual write failures on panic/crash where `resolving` + `dispatched` were left behind without
// a fallback row), transitioning them deterministically to terminal `status='failed'` +
// `state='failed_uncertain'` while NEVER touching live in-flight executions or valid reclaimable
// `failed_revert` rows (R10-P1-5).
func (d *Dispatcher) reconcileStrandedUncertainInteractions(ctx context.Context) error {
	return d.reconcileStrandedInteractions(ctx, "", "")
}

func (d *Dispatcher) reconcileStrandedInteractions(ctx context.Context, filterSessID, filterInterID string) error {
	globalInteractionMu.Lock()
	defer globalInteractionMu.Unlock()
	d.writeMu.Lock()
	defer d.writeMu.Unlock()

	tx, err := d.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	type resolvingRow struct {
		id         string
		sessionID  string
		rev        int
		resolvedBy sql.NullString
		resolvedAt sql.NullString
	}
	var resolving []resolvingRow
	var rows *sql.Rows
	if filterSessID != "" && filterInterID != "" {
		rows, err = tx.QueryContext(ctx, `
			SELECT id, session_id, revision, resolved_by, resolved_at
			FROM proxy_interactions
			WHERE status = 'resolving' AND session_id = ? AND id = ?
		`, filterSessID, filterInterID)
	} else if filterSessID != "" {
		rows, err = tx.QueryContext(ctx, `
			SELECT id, session_id, revision, resolved_by, resolved_at
			FROM proxy_interactions
			WHERE status = 'resolving' AND session_id = ?
		`, filterSessID)
	} else {
		rows, err = tx.QueryContext(ctx, `
			SELECT id, session_id, revision, resolved_by, resolved_at
			FROM proxy_interactions
			WHERE status = 'resolving'
		`)
	}
	if err != nil {
		return err
	}
	for rows.Next() {
		var r resolvingRow
		if sErr := rows.Scan(&r.id, &r.sessionID, &r.rev, &r.resolvedBy, &r.resolvedAt); sErr != nil {
			_ = rows.Close()
			return sErr
		}
		resolving = append(resolving, r)
	}
	if rErr := rows.Err(); rErr != nil {
		_ = rows.Close()
		return rErr
	}
	_ = rows.Close()

	nowTime := d.clock().UTC()
	nowFixed := nowTime.Format(fixedUTCFormat)
	var evictPanickedKeys []string
	var evictExecProvKeys []string
	type sidecarRef struct {
		interID string
		rev     int
	}
	var removeSidecars []sidecarRef

	for _, r := range resolving {
		fenceKey := interactionFenceKey(d.dbKey, r.sessionID, r.id)
		if _, live := globalInFlightFences[fenceKey]; live {
			continue
		}
		// R11-P1-2 & R15-P2-1: Preserve ANY live unexpired resolving lease (`expires_at > now`) across
		// processes/instances; treat exact equality `now >= expires_at` as expired consistently with Ledger!
		unexpiredLease := false
		if r.resolvedBy.Valid && isValidExecutionFence(r.resolvedBy.String) && r.resolvedAt.Valid {
			if leaseExp, ok := parseStrictCanonicalUTC(r.resolvedAt.String); ok && leaseExp.After(nowTime) {
				unexpiredLease = true
			}
		}
		if unexpiredLease {
			continue
		}

		execKey := interactionExecutedKey(d.dbKey, r.sessionID, r.id, r.rev)
		dispatchKey := interactionDispatchConfigKey(r.id, r.rev)
		panicFallbackKey := interactionPanicFallbackKey(r.id, r.rev)
		execFallbackKey := interactionExecutedFallbackKey(r.id, r.rev)
		var rawDisp string
		dErr := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, dispatchKey).Scan(&rawDisp)
		if dErr != nil && !errors.Is(dErr, sql.ErrNoRows) {
			return dErr
		}
		var rawExecFB string
		efErr := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, execFallbackKey).Scan(&rawExecFB)
		if efErr != nil && !errors.Is(efErr, sql.ErrNoRows) {
			return efErr
		}
		hasExecFB := efErr == nil
		var existingDisp durableDispatchRecord
		hasValidDisp := false
		if dErr == nil && strings.TrimSpace(rawDisp) != "" {
			// R11-P0-2: Strictly validate durable dispatch record (reject duplicate/case-variant keys!).
			if rec, ok := parseDurableDispatchRecordStrict(rawDisp); ok {
				existingDisp = rec
				hasValidDisp = true
			}
		}

		// R11-P1-4, R11-P2-1, R12-P1-6, R14-P1-6, R15-P1-3 & R15-P2-2: Evaluate confirmed execution
		// evidence (primary `executed`, secondary `mcp.interaction_executed.*`, OR un-reconciled
		// host-wide `globalExecutedProvenance`) BEFORE preserving a `failed_revert` primary marker!
		// Confirmed `executed:reconciled` strictly requires a matching, valid, non-sentinel execution
		// fence matching `proxy_interactions.resolved_by`.
		nextResolvedBy := "uncertain:stranded_dispatch"
		preserveDispatchMarker := false
		upgradeDispatchToExec := ""
		if hasValidDisp && existingDisp.SessionID == r.sessionID && existingDisp.InteractionID == r.id && existingDisp.Revision == r.rev {
			if existingDisp.State == "executed" {
				if r.resolvedBy.Valid && isValidExecutionFence(r.resolvedBy.String) &&
					isValidExecutionFence(existingDisp.Fence) && existingDisp.Fence == r.resolvedBy.String {
					nextResolvedBy = "executed:reconciled"
					preserveDispatchMarker = true
				}
			} else if existingDisp.State == "failed_uncertain" || existingDisp.State == "panicked_uncertain" {
				if !r.resolvedBy.Valid || !isValidExecutionFence(r.resolvedBy.String) || existingDisp.Fence == r.resolvedBy.String {
					preserveDispatchMarker = true
				}
			}
		}
		if nextResolvedBy != "executed:reconciled" && hasExecFB && strings.TrimSpace(rawExecFB) != "" {
			if efRec, ok := parseDurableDispatchRecordStrict(rawExecFB); ok &&
				efRec.State == "executed" &&
				efRec.SessionID == r.sessionID && efRec.InteractionID == r.id && efRec.Revision == r.rev &&
				r.resolvedBy.Valid && isValidExecutionFence(r.resolvedBy.String) &&
				isValidExecutionFence(efRec.Fence) && efRec.Fence == r.resolvedBy.String {
				nextResolvedBy = "executed:reconciled"
				canonExecBytes, _ := json.Marshal(efRec)
				upgradeDispatchToExec = string(canonExecBytes)
			}
		}
		if nextResolvedBy != "executed:reconciled" {
			if scRec, hasSC := readSidecarExecProvenance(d.sidecarDir, d.dbKey, r.id, r.rev); hasSC &&
				scRec.SessionID == r.sessionID &&
				r.resolvedBy.Valid && isValidExecutionFence(r.resolvedBy.String) &&
				isValidExecutionFence(scRec.Fence) && scRec.Fence == r.resolvedBy.String {
				nextResolvedBy = "executed:reconciled"
				canonExecBytes, _ := json.Marshal(scRec)
				upgradeDispatchToExec = string(canonExecBytes)
				removeSidecars = append(removeSidecars, sidecarRef{interID: r.id, rev: r.rev})
			}
		}
		if nextResolvedBy != "executed:reconciled" {
			if memExecRaw, hasMemExec := globalExecutedProvenance[execKey]; hasMemExec && strings.TrimSpace(memExecRaw) != "" {
				if mRec, ok := parseDurableDispatchRecordStrict(memExecRaw); ok &&
					mRec.State == "executed" &&
					mRec.SessionID == r.sessionID && mRec.InteractionID == r.id && mRec.Revision == r.rev &&
					r.resolvedBy.Valid && isValidExecutionFence(r.resolvedBy.String) &&
					isValidExecutionFence(mRec.Fence) && mRec.Fence == r.resolvedBy.String {
					nextResolvedBy = "executed:reconciled"
					canonExecBytes, _ := json.Marshal(mRec)
					upgradeDispatchToExec = string(canonExecBytes)
					evictExecProvKeys = append(evictExecProvKeys, execKey)
					removeSidecars = append(removeSidecars, sidecarRef{interID: r.id, rev: r.rev})
				}
			}
		}

		// R15-P2-2: Only preserve a valid reclaimable `failed_revert` primary marker when NO matching
		// confirmed execution evidence exists!
		if nextResolvedBy != "executed:reconciled" && hasValidDisp && r.resolvedBy.Valid &&
			isValidReclaimableFailedRevert(existingDisp, r.sessionID, r.id, r.rev, r.resolvedBy.String, true) {
			continue
		}

		uRes, uErr := tx.ExecContext(ctx, `
			UPDATE proxy_interactions
			SET status = 'failed', resolved_by = ?, resolved_at = ?
			WHERE id = ? AND session_id = ? AND status = 'resolving' AND revision = ?
		`, nextResolvedBy, nowFixed, r.id, r.sessionID, r.rev)
		if uErr != nil {
			return uErr
		}
		if n, raErr := uRes.RowsAffected(); raErr != nil || n != 1 {
			return fmt.Errorf("reconcile stranded interaction %q affected %d rows", r.id, n)
		}

		if upgradeDispatchToExec != "" {
			cRes, cErr := tx.ExecContext(ctx, `
				INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
				ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
			`, dispatchKey, upgradeDispatchToExec)
			if cErr != nil {
				return cErr
			}
			if n, raErr := cRes.RowsAffected(); raErr != nil || n != 1 {
				return fmt.Errorf("reconcile executed dispatch marker %q affected %d rows", dispatchKey, n)
			}
		} else if !preserveDispatchMarker {
			fenceVal := r.resolvedBy.String
			if !isValidExecutionFence(fenceVal) {
				fenceVal = "uncertain:stranded_dispatch"
			}
			uncBytes, _ := json.Marshal(durableDispatchRecord{
				State:         "failed_uncertain",
				Fence:         fenceVal,
				SessionID:     r.sessionID,
				InteractionID: r.id,
				Revision:      r.rev,
				At:            nowFixed,
			})
			cRes, cErr := tx.ExecContext(ctx, `
				INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
				ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
			`, dispatchKey, string(uncBytes))
			if cErr != nil {
				return cErr
			}
			if n, raErr := cRes.RowsAffected(); raErr != nil || n != 1 {
				return fmt.Errorf("reconcile stranded dispatch marker %q affected %d rows", dispatchKey, n)
			}
		}
		if hasExecFB {
			efDelRes, efDelErr := tx.ExecContext(ctx, `DELETE FROM config WHERE key = ? AND value = ?`, execFallbackKey, rawExecFB)
			if efDelErr != nil {
				return efDelErr
			}
			if n, raErr := efDelRes.RowsAffected(); raErr != nil || n != 1 {
				return fmt.Errorf("reconcile delete executed fallback %q affected %d rows", execFallbackKey, n)
			}
		}

		// R11-P2-1: Check both err and RowsAffected on startup panic-fallback DELETE (fail/rollback on ignored delete)
		// and defer in-memory guard eviction until AFTER tx.Commit() succeeds!
		var fbCount int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = ?`, panicFallbackKey).Scan(&fbCount); err != nil {
			return err
		}
		if fbCount > 0 {
			fbRes, fbErr := tx.ExecContext(ctx, `DELETE FROM config WHERE key = ?`, panicFallbackKey)
			if fbErr != nil {
				return fbErr
			}
			if n, raErr := fbRes.RowsAffected(); raErr != nil || n != int64(fbCount) {
				return fmt.Errorf("reconcile delete panic fallback %q expected=%d affected=%d", panicFallbackKey, fbCount, n)
			}
		}
		evictPanickedKeys = append(evictPanickedKeys, interactionExecutedKey(d.dbKey, r.sessionID, r.id, r.rev))
	}

	if err := tx.Commit(); err != nil {
		return err
	}
	for _, ek := range evictPanickedKeys {
		delete(globalPanickedInteractions, ek)
	}
	for _, ek := range evictExecProvKeys {
		delete(globalExecutedProvenance, ek)
	}
	for _, sc := range removeSidecars {
		removeSidecarExecProvenance(d.sidecarDir, d.dbKey, sc.interID, sc.rev)
	}
	return nil
}

// reconcileExpiredOnDemand runs post-start lease-expiry recovery for expired prior-instance
// `tool_requests` and `proxy_interactions` rows using the injected clock, sharing the exact same
// atomic fence-verified reconciliation logic as startup without requiring another restart (R12-P1-4, R13-P1-10).
// - filterSessID != "" && filterInterID != "": reconciles ONLY that specific interaction row + expired ledger rows.
// - filterSessID != "" && filterInterID == "": reconciles ONLY interactions belonging to filterSessID (NEVER mutates unrelated sessions!).
// - both empty: reconciles all expired interactions + expired ledger rows.
func (d *Dispatcher) reconcileExpiredOnDemand(ctx context.Context, filterSessID, filterInterID string) {
	if d == nil || d.db == nil {
		return
	}
	recCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	if filterSessID != "" && filterInterID != "" {
		_ = d.reconcileStrandedInteractions(recCtx, filterSessID, filterInterID)
	} else if filterSessID != "" {
		var resolvingCnt int
		if err := d.db.Reader().QueryRowContext(recCtx, `SELECT COUNT(1) FROM proxy_interactions WHERE status = 'resolving' AND session_id = ?`, filterSessID).Scan(&resolvingCnt); err == nil && resolvingCnt > 0 {
			_ = d.reconcileStrandedInteractions(recCtx, filterSessID, "")
		}
		return
	} else {
		var resolvingCnt int
		if err := d.db.Reader().QueryRowContext(recCtx, `SELECT COUNT(1) FROM proxy_interactions WHERE status = 'resolving'`).Scan(&resolvingCnt); err == nil && resolvingCnt > 0 {
			_ = d.reconcileStrandedUncertainInteractions(recCtx)
		}
	}
	var inProgCnt int
	if err := d.db.Reader().QueryRowContext(recCtx, `SELECT COUNT(1) FROM tool_requests WHERE status = 'in_progress' AND caller_id <> 'http-schedule-rest'`).Scan(&inProgCnt); err == nil && inProgCnt > 0 {
		_, _ = d.ledger.ReconcileStaleInProgress(recCtx)
	}
}

var _ connector.RPCHandler = (*Dispatcher)(nil)

type desktopBrowserAdapter struct {
	client *desktop.BrowserBrokerClient
}

func (a desktopBrowserAdapter) CallBrowser(ctx context.Context, method string, params map[string]any, callerID, sessionID string) (json.RawMessage, error) {
	if a.client == nil || !a.client.Available() {
		return nil, desktop.ErrBrokerUnavailable
	}
	return a.client.Call(ctx, method, params, desktop.BrowserActor{
		CallerID:  callerID,
		SessionID: sessionID,
	})
}

type desktopComputerAdapter struct {
	client *desktop.ComputerBrokerClient
}

func (a desktopComputerAdapter) CallComputer(ctx context.Context, method string, params map[string]any, callerID, sessionID string) (json.RawMessage, error) {
	if a.client == nil || !a.client.Available() {
		return nil, desktop.ErrBrokerUnavailable
	}
	return a.client.Call(ctx, method, params, desktop.ComputerActor{CallerID: callerID, SessionID: sessionID})
}

// NewDispatcher constructs a Dispatcher binding all canonical methods.
func NewDispatcher(opts DispatcherOptions) (*Dispatcher, error) {
	if opts.DB == nil {
		return nil, errors.New("mcp: sqlite db is required")
	}
	// R9-P2-1: Validate explicit HostInstanceID at construction time (strict 3-component fence grammar).
	if opts.HostInstanceID != "" && !isValidHostInstanceID(opts.HostInstanceID) {
		return nil, fmt.Errorf("mcp: invalid host instance id %q (must be 1..128 chars of [A-Za-z0-9._-])", opts.HostInstanceID)
	}
	clk := opts.Clock
	if clk == nil {
		clk = time.Now
	}
	creds := opts.Credentials
	if creds == nil {
		creds = NewCredentialStore(opts.DB, opts.PA, clk)
	}
	browser := opts.Browser
	if browser == nil && opts.BrowserClient != nil {
		browser = desktopBrowserAdapter{client: opts.BrowserClient}
	}
	computer := opts.Computer
	if computer == nil && opts.ComputerClient != nil {
		computer = desktopComputerAdapter{client: opts.ComputerClient}
	}
	dbKey, err := resolveDBCoordinationKey(context.Background(), opts.DB)
	if err != nil {
		return nil, err
	}
	ledger := NewLedgerWithInstance(opts.DB, opts.HostInstanceID, clk)
	ledger.SetScopeKey(dbKey)
	// P1-5 & R8-P1-2: Reconcile durable panic fallbacks FIRST, then prior-instance orphaned
	// in_progress ledger reservations automatically on startup, propagating reconciliation errors!
	if _, err := ledger.ReconcileStaleInProgress(context.Background()); err != nil {
		return nil, fmt.Errorf("mcp: reconcile stale ledger reservations: %w", err)
	}
	globalInteractionMu.Lock()
	globalDBRefCounts[dbKey]++
	globalInteractionMu.Unlock()

	renewInt := opts.LeaseRenewalInterval
	if renewInt <= 0 {
		renewInt = defaultLeaseRenewalInterval
	}
	disp := &Dispatcher{
		db:                   opts.DB,
		bus:                  opts.Bus,
		pa:                   opts.PA,
		sched:                opts.Schedule,
		conn:                 opts.Connector,
		creds:                creds,
		ledger:               ledger,
		browser:              browser,
		computer:             computer,
		channel:              opts.Channel,
		im:                   opts.IM,
		interactionRt:        opts.InteractionRuntime,
		sessionFork:          opts.SessionFork,
		hydrateAgent:         opts.HydrateAgent,
		logger:               opts.Logger,
		toolAuditHook:        opts.ToolAuditHook,
		clock:                clk,
		leaseRenewalInterval: renewInt,
		dbKey:                dbKey,
		sidecarDir:           resolveDBSidecarDir(context.Background(), opts.DB),
		waitSem:              make(chan struct{}, MaxConcurrentWaits),
	}
	// R10-P1-5: Durably reconcile any stranded uncertain resolving+dispatched interactions from dead instances!
	if err := disp.reconcileStrandedUncertainInteractions(context.Background()); err != nil {
		disp.Close()
		return nil, fmt.Errorf("mcp: reconcile stranded interactions: %w", err)
	}
	// Safely and idempotently remove any legacy pa.assignment_grants.* rows from pre-release builds.
	if _, err := cleanupLegacyAssignmentGrants(context.Background(), opts.DB); err != nil {
		disp.Close()
		return nil, fmt.Errorf("mcp: clean up legacy assignment grants: %w", err)
	}
	return disp, nil
}

// Close releases dispatcher coordination references and evicts cached execution entries for
// this database instance once the last dispatcher sharing it closes with no active fences (P1-2 R6).
func (d *Dispatcher) Close() {
	if d == nil {
		return
	}
	d.closeOnce.Do(func() {
		shouldReconcile := false
		globalInteractionMu.Lock()
		if globalDBRefCounts[d.dbKey] > 1 {
			globalDBRefCounts[d.dbKey]--
		} else {
			delete(globalDBRefCounts, d.dbKey)
			evictDBExecCacheIfIdleLocked(d.dbKey)
			shouldReconcile = true
		}
		globalInteractionMu.Unlock()
		// R9-P1-2: Attempt durable reconciliation of unresolved dual-persistence panic guards
		// BEFORE eviction, retaining any guard that cannot yet be durably reconciled in SQLite!
		if shouldReconcile {
			reconcileAndEvictPanicGuardsForDB(context.Background(), d.db, d.dbKey)
		}
	})
}

// Credentials returns the underlying CredentialStore.
func (d *Dispatcher) Credentials() *CredentialStore { return d.creds }

// Ledger returns the underlying idempotency Ledger.
func (d *Dispatcher) Ledger() *Ledger { return d.ledger }

// Schema implements connector.RPCHandler for UDS GET /schema.
func (d *Dispatcher) Schema() connector.SchemaDocument {
	return connector.SchemaDocument{
		Protocol:  "gian.tool",
		Version:   1,
		Methods:   AllMethodNames(),
		Mutations: AllMutationMethodNames(),
		Errors:    AllErrorCodes(),
	}
}

// HandleRPC implements connector.RPCHandler for UDS POST /rpc.
// SECURITY (P0-3): NEVER infer internal session or PA bot identity from an untrusted
// UDS caller_id string! Local UDS callers operate strictly as external_controller
// actors (never granted pa.*, browser.*, or schedule.*).
func (d *Dispatcher) HandleRPC(ctx context.Context, req connector.RPCRequest) (any, error) {
	startedAt := d.nowUTC()
	reqID := strings.TrimSpace(req.RequestID)
	if reqID == "" {
		reqID = uuid.NewString()
	}
	callerID := strings.TrimSpace(req.CallerID)
	if callerID == "" {
		res := errResult(reqID, ErrCodeInvalidArgument, "caller_id is required")
		d.recordMCPTrace(ctx, Actor{Kind: ActorExternalController}, req.Method, nil, res, startedAt, "", "")
		return res, nil
	}
	var params map[string]any
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &params); err != nil {
			res := errResult(reqID, ErrCodeInvalidArgument, "params must be a JSON object")
			d.recordMCPTrace(ctx, Actor{CallerID: "uds:" + callerID, Kind: ActorExternalController, ActorID: callerID}, req.Method, nil, res, startedAt, "", "")
			return res, nil
		}
	}
	if params == nil {
		params = map[string]any{}
	}

	actor := Actor{
		CallerID:    "uds:" + callerID,
		Kind:        ActorExternalController,
		ActorID:     callerID,
		Role:        RoleAdmin,
		Grants:      DefaultExternalAdminGrants(),
		SearchScope: pa.SearchScopeChannel, // Never DM-privileged
	}

	// Enforce concurrent wait cap returning ErrWaitCapExceeded -> HTTP 503 on UDS (P1-5).
	if req.Method == "session.wait" {
		select {
		case d.waitSem <- struct{}{}:
			defer func() { <-d.waitSem }()
		default:
			d.recordMCPTrace(ctx, actor, req.Method, params, errResult(reqID, ErrCodeConflict, connector.ErrWaitCapExceeded.Error()), startedAt, "", "")
			return nil, connector.ErrWaitCapExceeded
		}
		return d.dispatchInternal(ctx, actor, reqID, req.Method, params, req.IdempotencyKey, true), nil
	}

	return d.Dispatch(ctx, actor, reqID, req.Method, params, req.IdempotencyKey), nil
}

// DispatchGianCall executes the `gian_call` unified compatibility dispatcher.
func (d *Dispatcher) DispatchGianCall(ctx context.Context, actor Actor, reqID string, args map[string]any) ToolResult {
	startedAt := d.nowUTC()
	recordPreErr := func(method string, paramObj map[string]any, res ToolResult) ToolResult {
		if strings.TrimSpace(method) == "" {
			method = "gian_call"
		}
		_, preTurnID, preBotID := d.resolveTraceIDs(ctx, actor)
		d.recordMCPTrace(ctx, actor, method, paramObj, res, startedAt, preTurnID, preBotID)
		return res
	}
	if args == nil {
		return recordPreErr("gian_call", nil, errResult(reqID, ErrCodeInvalidArgument, "gian_call requires method and params"))
	}
	rawMethod, _ := args["method"].(string)
	if err := validateGianCallEnvelopeFields(args); err != nil {
		return recordPreErr(rawMethod, args, errResult(reqID, ErrCodeInvalidArgument, err.Error()))
	}
	method, ok := args["method"].(string)
	if !ok || strings.TrimSpace(method) == "" {
		return recordPreErr("gian_call", args, errResult(reqID, ErrCodeInvalidArgument, "gian_call.method must be a non-empty string"))
	}
	if method == "gian_call" {
		return recordPreErr("gian_call", args, errResult(reqID, ErrCodeInvalidArgument, "gian_call cannot recursively invoke gian_call"))
	}
	params, ok := args["params"].(map[string]any)
	if !ok || params == nil {
		return recordPreErr(method, args, errResult(reqID, ErrCodeInvalidArgument, "gian_call.params must be an object"))
	}
	var idemKey string
	if rawKey, exists := args["idempotency_key"]; exists && rawKey != nil {
		k, ok := rawKey.(string)
		if !ok {
			return recordPreErr(method, params, errResult(reqID, ErrCodeInvalidArgument, "gian_call.idempotency_key must be a string"))
		}
		idemKey = k
	}
	return d.Dispatch(ctx, actor, reqID, method, params, idemKey)
}

// Dispatch validates, authorizes, deduplicates, and executes a canonical Gian Tool method.
func (d *Dispatcher) Dispatch(ctx context.Context, actor Actor, reqID, method string, rawParams map[string]any, idempotencyKey string) ToolResult {
	return d.dispatchInternal(ctx, actor, reqID, method, rawParams, idempotencyKey, false)
}

func (d *Dispatcher) dispatchInternal(ctx context.Context, actor Actor, reqID, method string, rawParams map[string]any, idempotencyKey string, waitSemHeld bool) (res ToolResult) {
	startedAt := d.nowUTC()
	_, preTurnID, preBotID := d.resolveTraceIDs(ctx, actor)
	defer func() {
		d.recordMCPTrace(ctx, actor, method, rawParams, res, startedAt, preTurnID, preBotID)
	}()
	if reqID == "" {
		reqID = uuid.NewString()
	}

	if actor.Provisional {
		if isAuditedTool(method) {
			d.logToolAccessAudit(ctx, actor, method, "denied", "provisional_credential")
		}
		return errResult(reqID, ErrCodePermissionDenied, "provisional credential cannot invoke tools until session activation completes")
	}

	def, exists := LookupTool(method)
	if !exists {
		return errResult(reqID, ErrCodeInvalidArgument, fmt.Sprintf("unknown method %q", method))
	}

	params := make(map[string]any, len(rawParams))
	for k, v := range rawParams {
		if k == "idempotency_key" {
			if idempotencyKey == "" {
				if s, ok := v.(string); ok {
					idempotencyKey = s
				}
			}
			continue
		}
		params[k] = v
	}

	// 1. Capability / RBAC grant check.
	if !validActorRole(actor.Kind, actor.Role) || (actor.Kind == ActorInternalSession && actor.SessionID == "") {
		return errResult(reqID, ErrCodePermissionDenied, "invalid actor kind or role")
	}
	if actor.Kind == ActorExternalController && InternalOnlyMethod(method) {
		if isAuditedTool(method) {
			d.logToolAccessAudit(ctx, actor, method, "denied", "external_controller_denied")
		}
		return errResult(reqID, ErrCodePermissionDenied, fmt.Sprintf("external controller cannot invoke internal method %q", method))
	}
	// P0-3: Re-check Worker session guard directly against SQLite independently of optional PA engine wiring!
	// Fail CLOSED on DB lookup error so workers can NEVER escalate beyond pa.progress + browser.* (+ cua_*).
	if actor.Kind == ActorInternalSession {
		var workerCnt int
		wErr := d.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_assignments WHERE session_id = ?`, actor.SessionID).Scan(&workerCnt)
		if wErr != nil {
			if isAuditedTool(method) {
				d.logToolAccessAudit(ctx, actor, method, "denied", "worker_authority_check_failed")
			}
			return errResult(reqID, ErrCodePermissionDenied, "failed to verify worker assignment authority")
		}
		if (actor.Role == RolePAWorker || workerCnt > 0) && method != "pa.progress" && !strings.HasPrefix(method, "browser.") {
			if isAuditedTool(method) {
				d.logToolAccessAudit(ctx, actor, method, "denied", "worker_denied")
			}
			return errResult(reqID, ErrCodePermissionDenied, "supervised PA Worker sessions may only call pa.progress, browser.*, and cua_*")
		}
	}
	if !actor.HasGrant(method) {
		if isAuditedTool(method) {
			d.logToolAccessAudit(ctx, actor, method, "denied", "missing_grant")
		}
		return errResult(reqID, ErrCodePermissionDenied, fmt.Sprintf("caller is not granted method %q", method))
	}

	if strings.HasPrefix(method, "slack.") {
		if denied := d.checkSlackAccess(ctx, actor, reqID, idempotencyKey); denied != nil {
			return *denied
		}
	}

	// PA Bot hard guards (Section 2.3 & P0-1).
	if actor.Role == RolePABot {
		if method == "session.create" {
			return errResult(reqID, ErrCodePermissionDenied, "Use pa.delegate instead of direct session.create")
		}
		if method == "pa.memory.read" {
			if !validPAScope(actor.SearchScope) {
				return errResult(reqID, ErrCodePermissionDenied, "pa.memory.read requires a valid PA dispatch scope")
			}
			if d.pa != nil && actor.BotID != "" {
				// Require a positively verified active turn origin (DM or channel);
				// fail closed when idle with zero running turns or corrupt origin.
				orig, verified, oErr := d.pa.VerifiedActiveOrigin(ctx, actor.BotID)
				if oErr != nil || !verified || !validPAScope(orig.Scope) {
					return errResult(reqID, ErrCodePermissionDenied, "pa.memory.read requires a verified active PA turn")
				}
			}
		}
	}

	// Normalize omitted/empty optional epoch on pa.channel.read so live LLMs that
	// pass epoch="" or nil safely default to the active channel turn's epoch.
	if method == "pa.channel.read" && params != nil {
		if rawEp, exists := params["epoch"]; exists {
			if rawEp == nil || (func() bool { s, ok := rawEp.(string); return ok && strings.TrimSpace(s) == "" }()) {
				cloned := make(map[string]any, len(params))
				for k, v := range params {
					if k == "epoch" {
						continue
					}
					cloned[k] = v
				}
				params = cloned
			}
		}
	}

	// 2. Recursive parameter schema validation (P1-20).
	if err := ValidateToolParams(def, params); err != nil {
		if isAuditedTool(method) {
			d.logToolAccessAudit(ctx, actor, method, "denied", "invalid_argument")
		}
		return errResult(reqID, ErrCodeInvalidArgument, err.Error())
	}

	// 3. Idempotency enforcement for all 50 KindWrite methods (P1-6, P2-3 Unicode rune count).
	if def.Kind == KindWrite {
		if keyRunes := utf8.RuneCountInString(idempotencyKey); keyRunes < 1 || keyRunes > 256 {
			return errResult(reqID, ErrCodeInvalidArgument, fmt.Sprintf("write method %q requires idempotency_key (1..256 chars)", method))
		}
		inputHash, err := ToolInputHash(method, params)
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		replayed, reserved, leaseToken, err := d.ledger.LookupOrReserveWithToken(ctx, actor.CallerID, idempotencyKey, method, inputHash)
		if err != nil {
			code := ErrCodeInternalError
			if strings.HasPrefix(err.Error(), ErrCodeIdempotencyConflict) {
				code = ErrCodeIdempotencyConflict
			} else if strings.HasPrefix(err.Error(), ErrCodeConflict) {
				code = ErrCodeConflict
			} else if strings.HasPrefix(err.Error(), ErrCodeUnknownOutcome) {
				code = ErrCodeUnknownOutcome
			}
			return errResult(reqID, code, err.Error())
		}
		if replayed != nil {
			// R12-P1-4: If LookupOrReserve recovered an expired prior-instance reservation (UNKNOWN_OUTCOME),
			// also reconcile any expired stranded resolving interaction immediately without requiring another restart!
			if !replayed.OK && replayed.Error != nil && replayed.Error.Code == ErrCodeUnknownOutcome {
				if method == "interaction.respond" {
					d.reconcileExpiredOnDemand(ctx, strParam(params, "session_id"), strParam(params, "interaction_id"))
				} else {
					d.reconcileExpiredOnDemand(ctx, "", "")
				}
			}
			cp := *replayed
			cp.RequestID = reqID
			return cp
		}
		if reserved {
			// R14-P1-7: Track active in-process execution so expired same-instance reservations
			// cleanly recover once execution ends, while live executions remain protected!
			d.ledger.MarkExecutionStarted(actor.CallerID, idempotencyKey, leaseToken)
			defer d.ledger.MarkExecutionDone(actor.CallerID, idempotencyKey, leaseToken)

			// P1-7 (R6), R7-P1-7, R8-P1-3 & R14-P1-4: Make ledger completion panic-safe with ownership-verified
			// durable fallback AND owner-bound in-process uncertain terminal recovery when BOTH primary UPDATE
			// and fallback INSERT fail — NEVER overwrite a replacement owner after ownership transfer!
			execFinished := false
			defer func() {
				if !execFinished {
					panicRes := errResult(reqID, ErrCodeInternalError, "tool execution panicked")
					if fbErr := d.ledger.CompletePanicFallbackWithToken(context.Background(), actor.CallerID, idempotencyKey, leaseToken, panicRes); fbErr != nil {
						if !errors.Is(fbErr, ErrLedgerOwnershipLost) {
							d.ledger.RecordUncertainPanicTerminalWithToken(actor.CallerID, idempotencyKey, leaseToken,
								errResult(reqID, ErrCodeUnknownOutcome, "tool execution panicked and durable ledger finalization failed: "+fbErr.Error()))
						}
					}
				}
			}()

			// R12-P1-2, R12-P1-3 & R13-P1-6: Uniform ownership-verified ledger lease renewal heartbeat
			// for ALL in-flight reserved write tools (including schedule.create, interaction.respond, etc.)!
			execCtx, cancelExec := context.WithCancelCause(ctx)
			defer cancelExec(nil)
			lg := &leaseLossGuard{cancel: cancelExec}
			ledState := &ledgerExecState{
				callerID:       actor.CallerID,
				idempotencyKey: idempotencyKey,
				leaseToken:     leaseToken,
			}

			ledgerHBStop := make(chan struct{})
			ledgerHBDone := make(chan struct{})
			var ledgerHBOnce sync.Once
			stopLedgerHB := func() {
				ledgerHBOnce.Do(func() {
					close(ledgerHBStop)
					<-ledgerHBDone
				})
			}
			go func() {
				defer close(ledgerHBDone)
				tk := time.NewTicker(d.leaseRenewalInterval)
				defer tk.Stop()
				for {
					select {
					case <-ledgerHBStop:
						return
					case <-tk.C:
						hbCtx, hbCancel := context.WithTimeout(context.Background(), 2*time.Second)
						rErr := d.ledger.RenewLeaseWithToken(hbCtx, actor.CallerID, idempotencyKey, leaseToken)
						hbCancel()
						if rErr != nil {
							lg.Fail(rErr)
							return
						}
					}
				}
			}()
			defer stopLedgerHB()

			execCtx = context.WithValue(execCtx, ctxKeyIdempotencyKey{}, idempotencyKey)
			execCtx = context.WithValue(execCtx, ctxKeyLeaseGuard{}, lg)
			execCtx = context.WithValue(execCtx, ctxKeyLedgerExec{}, ledState)
			res := d.execute(execCtx, actor, reqID, method, params, waitSemHeld)
			stopLedgerHB()
			execFinished = true
			if ledState.committed || ledState.skipSeparateComplete {
				return res
			}
			if cErr := d.ledger.CompleteWithToken(ctx, actor.CallerID, idempotencyKey, leaseToken, res); cErr != nil {
				// Never return false success when ledger completion fails or ownership was lost (P1-6, R13-P1-6).
				return errResult(reqID, ErrCodeUnknownOutcome, "failed to finalize idempotency ledger: "+cErr.Error())
			}
			return res
		}
	}

	return d.execute(ctx, actor, reqID, method, params, waitSemHeld)
}

func (d *Dispatcher) execute(ctx context.Context, actor Actor, reqID, method string, params map[string]any, waitSemHeld bool) ToolResult {
	switch {
	case method == "catalog.get_create_options":
		return d.execCatalogGetCreateOptions(ctx, reqID)
	case strings.HasPrefix(method, "task."):
		return d.execTask(ctx, actor, reqID, method, params)
	case strings.HasPrefix(method, "session."):
		return d.execSession(ctx, actor, reqID, method, params, waitSemHeld)
	case strings.HasPrefix(method, "queue."):
		return d.execQueue(ctx, actor, reqID, method, params)
	case strings.HasPrefix(method, "browser."):
		return d.execBrowser(ctx, actor, reqID, method, params)
	case strings.HasPrefix(method, "slack."):
		return d.execSlack(ctx, actor, reqID, method, params)
	case strings.HasPrefix(method, "interaction."):
		return d.execInteraction(ctx, actor, reqID, method, params)
	case strings.HasPrefix(method, "im."):
		return d.execIM(ctx, actor, reqID, method, params)
	case strings.HasPrefix(method, "pa."):
		return d.execPA(ctx, actor, reqID, method, params)
	case method == "workspace.list":
		return d.execWorkspaceList(ctx, reqID)
	case strings.HasPrefix(method, "schedule."):
		return d.execSchedule(ctx, actor, reqID, method, params)
	default:
		return errResult(reqID, ErrCodeInvalidArgument, fmt.Sprintf("unhandled method %q", method))
	}
}

// --- 1. Catalog (P1-3 wire DTOs) ---

func (d *Dispatcher) execCatalogGetCreateOptions(ctx context.Context, reqID string) ToolResult {
	workspaces, err := d.db.Workspaces().List(ctx)
	if err != nil {
		return errResult(reqID, ErrCodeInternalError, err.Error())
	}
	rawAgents, err := d.db.Agents().List(ctx)
	if err != nil {
		return errResult(reqID, ErrCodeInternalError, err.Error())
	}
	wireAgents := make([]storage.UserAgentStatusWire, 0, len(rawAgents))
	for _, ag := range rawAgents {
		wireAgents = append(wireAgents, ag.ToUserAgentStatus())
	}
	return okResult(reqID, map[string]any{
		"workspaces": workspaces,
		"agents":     wireAgents,
	})
}

// --- 2. Tasks ---

func (d *Dispatcher) execTask(ctx context.Context, actor Actor, reqID, method string, params map[string]any) ToolResult {
	switch method {
	case "task.list":
		statuses := strSliceParam(params, "statuses")
		includeSessions := boolParam(params, "include_sessions")
		q := `SELECT id, name, description, status, pinned, sort_order, created_at, updated_at FROM tasks`
		args := []any{}
		if len(statuses) > 0 {
			ph := make([]string, len(statuses))
			for i, st := range statuses {
				ph[i] = "?"
				args = append(args, st)
			}
			q += ` WHERE status IN (` + strings.Join(ph, ",") + `)`
		}
		q += ` ORDER BY sort_order ASC, created_at DESC`
		rows, err := d.db.Reader().QueryContext(ctx, q, args...)
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		defer rows.Close()
		tasks := []map[string]any{}
		for rows.Next() {
			t, err := scanTaskRow(rows)
			if err != nil {
				return errResult(reqID, ErrCodeInternalError, err.Error())
			}
			if includeSessions {
				t["sessions"] = d.listTaskSessionsWire(ctx, t["id"].(string))
			}
			tasks = append(tasks, t)
		}
		return okResult(reqID, map[string]any{"tasks": tasks})

	case "task.get":
		taskID := strParam(params, "task_id")
		t, err := d.getTaskRow(ctx, taskID)
		if errors.Is(err, sql.ErrNoRows) {
			return errResult(reqID, ErrCodeNotFound, "task not found")
		}
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		return okResult(reqID, map[string]any{
			"task":     t,
			"sessions": d.listTaskSessionsWire(ctx, taskID),
		})

	case "task.create":
		if actor.Kind != ActorExternalController || actor.Role != RoleAdmin {
			return errResult(reqID, ErrCodePermissionDenied, "task.create requires admin role")
		}
		id := uuid.NewString()
		name := strings.TrimSpace(strParam(params, "name"))
		desc := nullableStrParam(params, "description")
		now := d.clock().UTC().Format(time.RFC3339Nano)
		d.writeMu.Lock()
		insRes, err := d.db.Writer().ExecContext(ctx, `
			INSERT INTO tasks (id, name, description, status, pinned, sort_order, created_at, updated_at)
			VALUES (?, ?, ?, 'open', 0, 0, ?, ?)
		`, id, name, desc, now, now)
		d.writeMu.Unlock()
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		if n, raErr := insRes.RowsAffected(); raErr != nil || n != 1 {
			return errResult(reqID, ErrCodeInternalError, fmt.Sprintf("task.create affected %d rows", n))
		}
		t, _ := d.getTaskRow(ctx, id)
		return okResult(reqID, map[string]any{"task": t})

	case "task.update":
		if actor.Kind != ActorExternalController || actor.Role != RoleAdmin {
			return errResult(reqID, ErrCodePermissionDenied, "task.update requires admin role")
		}
		taskID := strParam(params, "task_id")
		t, err := d.getTaskRow(ctx, taskID)
		if errors.Is(err, sql.ErrNoRows) {
			return errResult(reqID, ErrCodeNotFound, "task not found")
		}
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		name := t["name"].(string)
		if v, ok := params["name"].(string); ok {
			name = strings.TrimSpace(v)
		}
		var desc sql.NullString
		if curDesc, ok := t["description"].(string); ok && curDesc != "" {
			desc = sql.NullString{String: curDesc, Valid: true}
		}
		if _, hasDesc := params["description"]; hasDesc {
			desc = nullableStrParam(params, "description")
		}
		status := t["status"].(string)
		if v, ok := params["status"].(string); ok {
			status = v
		}
		pinned := 0
		if t["pinned"].(bool) {
			pinned = 1
		}
		if v, ok := params["pinned"].(bool); ok {
			if v {
				pinned = 1
			} else {
				pinned = 0
			}
		}
		now := d.clock().UTC().Format(time.RFC3339Nano)
		d.writeMu.Lock()
		updRes, err := d.db.Writer().ExecContext(ctx, `
			UPDATE tasks SET name = ?, description = ?, status = ?, pinned = ?, updated_at = ?
			WHERE id = ?
		`, name, desc, status, pinned, now, taskID)
		d.writeMu.Unlock()
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		if n, raErr := updRes.RowsAffected(); raErr != nil || n != 1 {
			return errResult(reqID, ErrCodeInternalError, fmt.Sprintf("task.update affected %d rows", n))
		}
		updated, _ := d.getTaskRow(ctx, taskID)
		return okResult(reqID, map[string]any{
			"task":     updated,
			"sessions": d.listTaskSessionsWire(ctx, taskID),
		})
	}
	return errResult(reqID, ErrCodeInvalidArgument, "unsupported task method")
}

// --- 3. Sessions (P1-2, P1-3, P1-4, P1-5) ---

func (d *Dispatcher) execSession(ctx context.Context, actor Actor, reqID, method string, params map[string]any, waitSemHeld bool) ToolResult {
	switch method {
	case "session.list":
		archivedMode := strParam(params, "archived")
		filter := storage.SessionArchiveActive
		switch archivedMode {
		case "archived":
			filter = storage.SessionArchiveArchivedOnly
		case "all":
			filter = storage.SessionArchiveAll
		}
		list, err := d.db.Sessions().List(ctx, filter)
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		wsFilter := strParam(params, "workspace_id")
		taskFilter := strParam(params, "task_id")
		agentFilter := strParam(params, "agent_id")
		proxyFilter := strParam(params, "proxy")
		statusFilter := strSliceParam(params, "status")
		limit := intParam(params, "limit", 200)

		filtered := make([]storage.SessionWire, 0, len(list))
		for _, s := range list {
			if !CanReadSession(ctx, actor, s, d.pa) {
				continue
			}
			if wsFilter != "" && derefStr(s.WorkspaceID) != wsFilter {
				continue
			}
			if taskFilter != "" && derefStr(s.TaskID) != taskFilter {
				continue
			}
			if agentFilter != "" && derefStr(s.AgentID) != agentFilter {
				continue
			}
			if proxyFilter != "" && s.Executor != proxyFilter {
				continue
			}
			if len(statusFilter) > 0 && !containsStr(statusFilter, s.Status) {
				continue
			}
			filtered = append(filtered, s.ToWire())
			if len(filtered) >= limit {
				break
			}
		}
		return okResult(reqID, map[string]any{"sessions": filtered})

	case "session.get":
		sessID := strParam(params, "session_id")
		sess, err := d.db.Sessions().Get(ctx, sessID)
		if errors.Is(err, storage.ErrNotFound) {
			return errResult(reqID, ErrCodeNotFound, "session not found")
		}
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		if !CanReadSession(ctx, actor, sess, d.pa) {
			return errResult(reqID, ErrCodePermissionDenied, "caller is not authorized to inspect target session")
		}
		var agentWire any
		if sess.AgentID != nil {
			if ag, err := d.db.Agents().Get(ctx, *sess.AgentID); err == nil {
				if d.hydrateAgent != nil {
					agentWire = d.hydrateAgent(ctx, ag)
				} else {
					agentWire = ag.ToUserAgentStatus()
				}
			}
		}
		queue := d.listQueueEntries(ctx, sessID)
		interactions := []map[string]any{}
		if CanManageSession(ctx, actor, sess, d.pa) {
			interactions = d.listPendingInteractions(ctx, sessID)
		}
		sessionWire := sess.ToWire()
		var sessionConfigJSON, turnConfigJSON sql.NullString
		if cfgErr := d.db.Reader().QueryRowContext(ctx, `SELECT session_config_json, turn_config_json FROM sessions WHERE id = ?`, sessID).Scan(&sessionConfigJSON, &turnConfigJSON); cfgErr != nil {
			return errResult(reqID, ErrCodeInternalError, cfgErr.Error())
		}
		values := storage.NormalizeExecutorConfigValues(sessionConfigJSON.String)
		var turnValues map[string]any
		if turnConfigJSON.Valid {
			_ = json.Unmarshal([]byte(turnConfigJSON.String), &turnValues)
		}
		for key, value := range turnValues {
			values[key] = value
		}
		sessionWire.ExecutorConfig.Values = values
		return okResult(reqID, map[string]any{
			"session":          sessionWire,
			"session_revision": strconv.Itoa(sess.Revision),
			"queue_revision":   d.computeQueueRevision(ctx, sessID),
			"agent":            agentWire,
			"resolved_config":  map[string]any{"model": derefStr(sess.Model), "thinking_effort": derefStr(sess.ThinkingEffort)},
			"queue":            queue,
			"interactions":     interactions,
		})

	case "session.read":
		sessID := strParam(params, "session_id")
		sess, err := d.db.Sessions().Get(ctx, sessID)
		if errors.Is(err, storage.ErrNotFound) {
			return errResult(reqID, ErrCodeNotFound, "session not found")
		}
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		// P0-5 (R5): Enforce origin-aware authorization BEFORE returning worker specs, turns, or transcript events!
		if !CanReadSession(ctx, actor, sess, d.pa) {
			return errResult(reqID, ErrCodePermissionDenied, "caller is not authorized to read target session")
		}
		turnsLimit := intParam(params, "turns", 5)
		view := strParam(params, "view")
		if view == "" {
			view = "messages"
		}
		beforeTurn, hasBefore := optIntParam(params, "before_turn")

		// Real before_turn filtering (P1-5).
		var rows *sql.Rows
		if hasBefore {
			rows, err = d.db.Reader().QueryContext(ctx, `
				SELECT id, turn_number, status, input_json, started_at, completed_at
				FROM turns WHERE session_id = ? AND turn_number < ? ORDER BY turn_number DESC LIMIT ?
			`, sess.ID, beforeTurn, turnsLimit+1)
		} else {
			rows, err = d.db.Reader().QueryContext(ctx, `
				SELECT id, turn_number, status, input_json, started_at, completed_at
				FROM turns WHERE session_id = ? ORDER BY turn_number DESC LIMIT ?
			`, sess.ID, turnsLimit+1)
		}
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		defer rows.Close()
		turns := []map[string]any{}
		turnIDs := []string{}
		for rows.Next() {
			var id, status, inputJSON, started string
			var turnNum int
			var completed sql.NullString
			if err := rows.Scan(&id, &turnNum, &status, &inputJSON, &started, &completed); err != nil {
				return errResult(reqID, ErrCodeInternalError, err.Error())
			}
			turns = append(turns, map[string]any{
				"id":           id,
				"turn_number":  turnNum,
				"status":       status,
				"input":        json.RawMessage(inputJSON),
				"started_at":   started,
				"completed_at": completed.String,
			})
			turnIDs = append(turnIDs, id)
		}
		hasMore := len(turns) > turnsLimit
		if hasMore {
			turns = turns[:turnsLimit]
			turnIDs = turnIDs[:turnsLimit]
		}

		// Real view=="events" projection from Event Storage v3 `events` table (P1-5).
		if view == "events" {
			evList := d.listEventsForTurns(ctx, sess.ID, turnIDs)
			return okResult(reqID, map[string]any{
				"session_id": sess.ID,
				"view":       "events",
				"events":     evList,
				"has_more":   hasMore,
			})
		}
		return okResult(reqID, map[string]any{
			"session_id": sess.ID,
			"view":       "messages",
			"turns":      turns,
			"has_more":   hasMore,
		})

	case "session.fork":
		return d.execSessionFork(ctx, actor, reqID, params)

	case "session.create":
		wsID := strParam(params, "workspace_id")
		agentID := strParam(params, "agent_id")
		if _, err := d.db.Workspaces().Get(ctx, wsID); err != nil {
			return errResult(reqID, ErrCodeNotFound, "workspace not found")
		}
		ag, err := d.db.Agents().Get(ctx, agentID)
		if err != nil {
			return errResult(reqID, ErrCodeNotFound, "agent not found")
		}
		if !ag.Enabled {
			return errResult(reqID, ErrCodeAgentNotReady, "agent is disabled")
		}
		// P1-1: Derive caller Task binding from DB and enforce exact TS scopeCreate rules!
		var taskPtr *string
		reqTaskID := strParam(params, "task_id")
		if actor.Role == RoleAdmin {
			if reqTaskID != "" {
				taskPtr = &reqTaskID
			}
		} else {
			var callerTaskID string
			if actor.Kind == ActorInternalSession && actor.SessionID != "" {
				var tNull sql.NullString
				if tErr := d.db.Reader().QueryRowContext(ctx, `SELECT task_id FROM sessions WHERE id = ?`, actor.SessionID).Scan(&tNull); tErr != nil && !errors.Is(tErr, sql.ErrNoRows) {
					return errResult(reqID, ErrCodePermissionDenied, "failed to verify caller task binding")
				}
				if tNull.Valid {
					callerTaskID = tNull.String
				}
			}
			if callerTaskID != "" {
				if reqTaskID != "" && reqTaskID != callerTaskID {
					return errResult(reqID, ErrCodePermissionDenied, "Task-bound Sessions can create children only in their own Task")
				}
				taskPtr = &callerTaskID
			} else if reqTaskID != "" {
				return errResult(reqID, ErrCodePermissionDenied, "Unassigned standard actors cannot create Sessions in a Task")
			}
		}
		var model, effort, approvalMode string
		approvalMode = "ask"
		if cfg, ok := params["config"].(map[string]any); ok {
			if m, ok := cfg["model"].(string); ok {
				model = m
			}
			if e, ok := cfg["thinking_effort"].(string); ok {
				effort = e
			}
			if am, ok := cfg["approval_mode"].(string); ok {
				approvalMode = am
			}
		}
		actorKindStr := string(actor.Kind)
		actorIDStr := actor.ActorID
		sess, err := d.db.Sessions().Create(ctx, storage.Session{
			ID:                 uuid.NewString(),
			WorkspaceID:        strPtr(wsID),
			TaskID:             taskPtr,
			AgentID:            strPtr(ag.ID),
			Executor:           ag.Executor,
			Name:               strPtr(strParam(params, "name")),
			Status:             "new",
			SessionType:        "coding",
			ApprovalMode:       strPtr(approvalMode),
			Model:              strPtr(model),
			ThinkingEffort:     strPtr(effort),
			ActiveChannel:      strPtr("web"),
			CreatedByActorKind: strPtr(actorKindStr),
			CreatedByActorID:   strPtr(actorIDStr),
		})
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		return okResult(reqID, map[string]any{
			"session":          sess.ToWire(),
			"session_revision": strconv.Itoa(sess.Revision),
			"agent":            ag.ToUserAgentStatus(),
			"resolved_config":  map[string]any{"model": derefStr(sess.Model), "thinking_effort": derefStr(sess.ThinkingEffort)},
		})

	case "session.update":
		sessID := strParam(params, "session_id")
		sess, err := d.db.Sessions().Get(ctx, sessID)
		if errors.Is(err, storage.ErrNotFound) {
			return errResult(reqID, ErrCodeNotFound, "session not found")
		}
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		if !CanUpdateSession(ctx, actor, sess, d.pa) {
			if actor.Role == RolePABot {
				return errResult(reqID, ErrCodePermissionDenied, "PA bots can only update their own sessions and delegated Worker sessions")
			}
			return errResult(reqID, ErrCodePermissionDenied, "caller cannot manage target session")
		}
		if expRevStr := strParam(params, "expected_session_revision"); expRevStr != "" {
			if expRevStr != strconv.Itoa(sess.Revision) {
				return errResult(reqID, ErrCodeConflict, fmt.Sprintf("expected session revision %s, actual %d", expRevStr, sess.Revision))
			}
		}
		if name, ok := params["name"].(string); ok {
			sess.Name = strPtr(name)
		}
		var sessionPatch, turnPatch map[string]any
		if cfg, ok := params["config"].(map[string]any); ok {
			if v, exists := cfg["model"]; exists {
				if v == nil {
					sess.Model = nil
				} else if m, ok := v.(string); ok {
					sess.Model = strPtr(m)
				}
			}
			if v, exists := cfg["thinking_effort"]; exists {
				if v == nil {
					sess.ThinkingEffort = nil
				} else if e, ok := v.(string); ok {
					sess.ThinkingEffort = strPtr(e)
				}
			}
			if v, exists := cfg["approval_mode"]; exists {
				if v == nil {
					sess.ApprovalMode = nil
				} else if am, ok := v.(string); ok {
					sess.ApprovalMode = strPtr(am)
				}
			}
			if v, exists := cfg["service_tier"]; exists {
				if v == nil {
					sess.ServiceTier = nil
				} else if st, ok := v.(string); ok {
					sess.ServiceTier = strPtr(st)
				}
			}
			if v, ok := cfg["session"].(map[string]any); ok {
				sessionPatch = v
			}
			if v, ok := cfg["turn"].(map[string]any); ok {
				turnPatch = v
			}
		}
		updated, err := d.db.Sessions().Update(ctx, sess)
		if errors.Is(err, storage.ErrConflict) {
			return errResult(reqID, ErrCodeConflict, "concurrent session modification")
		}
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		if sessionPatch != nil || turnPatch != nil {
			if err := d.mergeSessionConfigJSON(ctx, sessID, sessionPatch, turnPatch); err != nil {
				return errResult(reqID, ErrCodeInternalError, err.Error())
			}
		}
		sessionWire := updated.ToWire()
		var sessionConfigJSON, turnConfigJSON sql.NullString
		if cfgErr := d.db.Reader().QueryRowContext(ctx, `SELECT session_config_json, turn_config_json FROM sessions WHERE id = ?`, sessID).Scan(&sessionConfigJSON, &turnConfigJSON); cfgErr == nil {
			values := storage.NormalizeExecutorConfigValues(sessionConfigJSON.String)
			var turnValues map[string]any
			if turnConfigJSON.Valid {
				_ = json.Unmarshal([]byte(turnConfigJSON.String), &turnValues)
			}
			for key, value := range turnValues {
				values[key] = value
			}
			if len(values) > 0 {
				sessionWire.ExecutorConfig.Values = values
			}
		}
		d.publishSessionUpdated(sessID)
		return okResult(reqID, map[string]any{
			"session":          sessionWire,
			"session_revision": strconv.Itoa(updated.Revision),
			"resolved_config":  map[string]any{"model": derefStr(updated.Model), "thinking_effort": derefStr(updated.ThinkingEffort)},
		})

	case "session.assign_task":
		sessID := strParam(params, "session_id")
		taskID := strParam(params, "task_id")
		if actor.Role != RoleAdmin {
			var callerTaskID string
			if actor.Kind == ActorInternalSession && actor.SessionID != "" {
				var tNull sql.NullString
				if tErr := d.db.Reader().QueryRowContext(ctx, `SELECT task_id FROM sessions WHERE id = ?`, actor.SessionID).Scan(&tNull); tErr != nil && !errors.Is(tErr, sql.ErrNoRows) {
					return errResult(reqID, ErrCodePermissionDenied, "failed to verify caller task binding")
				}
				if tNull.Valid {
					callerTaskID = tNull.String
				}
			}
			if callerTaskID == "" {
				return errResult(reqID, ErrCodePermissionDenied, "Unassigned standard actors cannot assign Sessions to a Task")
			}
			if taskID != callerTaskID {
				return errResult(reqID, ErrCodePermissionDenied, "Task-bound Sessions can assign children only to their own Task")
			}
		}
		sess, err := d.db.Sessions().Get(ctx, sessID)
		if errors.Is(err, storage.ErrNotFound) {
			return errResult(reqID, ErrCodeNotFound, "session not found")
		}
		if !CanManageSession(ctx, actor, sess, d.pa) {
			return errResult(reqID, ErrCodePermissionDenied, "caller cannot manage target session")
		}
		t, err := d.getTaskRow(ctx, taskID)
		if errors.Is(err, sql.ErrNoRows) {
			return errResult(reqID, ErrCodeNotFound, "task not found")
		}
		if t["status"] != "open" {
			return errResult(reqID, ErrCodeTaskNotOpen, "target task is not open")
		}
		d.writeMu.Lock()
		updRes, err := d.db.Writer().ExecContext(ctx, `UPDATE sessions SET task_id = ?, revision = revision + 1, updated_at = datetime('now') WHERE id = ?`, taskID, sessID)
		d.writeMu.Unlock()
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		if n, raErr := updRes.RowsAffected(); raErr != nil || n != 1 {
			return errResult(reqID, ErrCodeInternalError, fmt.Sprintf("session.attach_task affected %d rows", n))
		}
		updated, _ := d.db.Sessions().Get(ctx, sessID)
		return okResult(reqID, map[string]any{"session": updated.ToWire()})

	case "session.set_subtask_state":
		sessID := strParam(params, "session_id")
		state := strParam(params, "state")
		sess, err := d.db.Sessions().Get(ctx, sessID)
		if errors.Is(err, storage.ErrNotFound) {
			return errResult(reqID, ErrCodeNotFound, "session not found")
		}
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		if !CanManageSession(ctx, actor, sess, d.pa) {
			return errResult(reqID, ErrCodePermissionDenied, "caller cannot manage target session")
		}
		// R9-P0-2: Transactional session+turn lifecycle update — NEVER leave sessions.status='done'
		// with an orphaned turns.status='running' row or stale bot turn origin!
		d.writeMu.Lock()
		tx, txErr := d.db.Writer().BeginTx(ctx, nil)
		if txErr != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, txErr.Error())
		}
		defer func() { _ = tx.Rollback() }()

		var runningTurns int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ? AND status = 'running'`, sessID).Scan(&runningTurns); err != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		targetStatus := "new"
		if state == "completed" {
			targetStatus = "done"
			if runningTurns > 0 {
				tRes, tErr := tx.ExecContext(ctx, `
					UPDATE turns SET status = 'completed', stop_reason = 'completed', completed_at = datetime('now')
					WHERE session_id = ? AND status = 'running'
				`, sessID)
				if tErr != nil {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeInternalError, tErr.Error())
				}
				if n, raErr := tRes.RowsAffected(); raErr != nil || n != int64(runningTurns) {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeInternalError, fmt.Sprintf("failed to finalize running turns (expected=%d affected=%d)", runningTurns, n))
				}
			}
			var activeDelivs int
			if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ? AND state IN ('started', 'steered')`, sessID).Scan(&activeDelivs); err != nil {
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeInternalError, err.Error())
			}
			if activeDelivs > 0 {
				dRes, dErr := tx.ExecContext(ctx, `
					UPDATE tool_deliveries SET state = 'completed', updated_at = datetime('now')
					WHERE session_id = ? AND state IN ('started', 'steered')
				`, sessID)
				if dErr != nil {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeInternalError, dErr.Error())
				}
				if n, raErr := dRes.RowsAffected(); raErr != nil || n != int64(activeDelivs) {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeInternalError, fmt.Sprintf("failed to finalize active deliveries (expected=%d affected=%d)", activeDelivs, n))
				}
			}
			var botID string
			if bErr := tx.QueryRowContext(ctx, `SELECT id FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL`, sessID).Scan(&botID); bErr == nil && botID != "" {
				var origCnt int
				if cErr := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = ?`, "pa.active_origin."+botID).Scan(&origCnt); cErr != nil {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeInternalError, cErr.Error())
				}
				if origCnt > 0 {
					oRes, oErr := tx.ExecContext(ctx, `DELETE FROM config WHERE key = ?`, "pa.active_origin."+botID)
					if oErr != nil {
						d.writeMu.Unlock()
						return errResult(reqID, ErrCodeInternalError, oErr.Error())
					}
					if n, raErr := oRes.RowsAffected(); raErr != nil || n != int64(origCnt) {
						d.writeMu.Unlock()
						return errResult(reqID, ErrCodeInternalError, "failed to clear bot origin on subtask completion")
					}
				}
			} else if bErr != nil && !errors.Is(bErr, sql.ErrNoRows) {
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeInternalError, bErr.Error())
			}
		} else if runningTurns > 0 {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeConflict, "cannot transition session with active running turn back to new")
		}

		sRes, sErr := tx.ExecContext(ctx, `
			UPDATE sessions SET status = ?, revision = revision + 1, updated_at = datetime('now')
			WHERE id = ?
		`, targetStatus, sessID)
		if sErr != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, sErr.Error())
		}
		if n, raErr := sRes.RowsAffected(); raErr != nil || n != 1 {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, "failed to update session subtask state")
		}
		if err := tx.Commit(); err != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		d.writeMu.Unlock()
		updated, uErr := d.db.Sessions().Get(ctx, sessID)
		if uErr != nil {
			return errResult(reqID, ErrCodeInternalError, uErr.Error())
		}
		return okResult(reqID, map[string]any{"session": updated.ToWire()})

	case "session.archive":
		sessID := strParam(params, "session_id")
		sess, err := d.db.Sessions().Get(ctx, sessID)
		if errors.Is(err, storage.ErrNotFound) {
			return errResult(reqID, ErrCodeNotFound, "session not found")
		}
		if !CanManageSession(ctx, actor, sess, d.pa) {
			return errResult(reqID, ErrCodePermissionDenied, "caller cannot manage target session")
		}
		if actor.Role == RolePABot && (sess.Status == "running" || sess.Status == "pending") {
			return errResult(reqID, ErrCodeConflict, "PA bots may archive only completed or stale sessions")
		}
		updated, err := d.db.Sessions().SetArchived(ctx, sessID, boolParam(params, "archived"), sess.Revision)
		if errors.Is(err, storage.ErrConflict) {
			return errResult(reqID, ErrCodeConflict, "concurrent session modification")
		}
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		return okResult(reqID, map[string]any{"session": updated.ToWire()})

	case "session.send":
		sessID := strParam(params, "session_id")
		text := strParam(params, "text")
		busy := strParam(params, "busy")
		if busy == "" {
			busy = "queue"
		}
		sess, err := d.db.Sessions().Get(ctx, sessID)
		if errors.Is(err, storage.ErrNotFound) {
			return errResult(reqID, ErrCodeNotFound, "session not found")
		}
		if !CanManageSession(ctx, actor, sess, d.pa) {
			return errResult(reqID, ErrCodePermissionDenied, "caller cannot send to target session")
		}
		if sess.Status == "closed" {
			return errResult(reqID, ErrCodeSessionClosed, "session is closed")
		}
		if sess.Status == "running" && busy == "fail" {
			return errResult(reqID, ErrCodeSessionBusy, "session is currently running")
		}

		// Preserve structured items, context_items, composer_document (P1-4).
		drv := d.sessionDriver()
		sendReq := pa.SendMessageRequest{
			SessionID:        sessID,
			Text:             text,
			Busy:             busy,
			Items:            mapSliceParam(params, "items"),
			ContextItems:     mapSliceParam(params, "context_items"),
			ComposerDocument: mapParam(params, "composer_document"),
		}
		var deliv pa.DeliveryResult
		feedbackCtx := ctx
		if actor.Kind == ActorInternalSession && actor.Role == RolePABot {
			feedbackCtx = session.WithFeedbackActorKind(ctx, "pa_bot")
			deliv, err = d.pa.SendWorkerFollowup(feedbackCtx, actor.SessionID, sess, sendReq)
		} else {
			feedbackCtx = session.WithFeedbackActorKind(ctx, "owner")
			if actor.Role == RoleAdmin { // an assistant that is busy keeps it as part of the direct conversation
				feedbackCtx = session.WithOwnerComposer(feedbackCtx)
			}
			deliv, err = drv.SendMessage(feedbackCtx, sendReq)
		}
		if err != nil {
			errLower := strings.ToLower(err.Error())
			if errors.Is(err, pa.ErrConflict) || strings.Contains(errLower, "session busy") || strings.Contains(errLower, "session is busy") {
				return errResult(reqID, ErrCodeSessionBusy, err.Error())
			}
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		d.publishSessionUpdated(sessID)
		return okResult(reqID, deliv)

	case "session.cancel_delivery":
		delivID := strParam(params, "delivery_id")
		var sessID, state string
		var qID sql.NullString
		err := d.db.Reader().QueryRowContext(ctx, `SELECT session_id, state, queue_id FROM tool_deliveries WHERE id = ?`, delivID).Scan(&sessID, &state, &qID)
		if errors.Is(err, sql.ErrNoRows) {
			return errResult(reqID, ErrCodeNotFound, "delivery not found")
		}
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		sess, err := d.db.Sessions().Get(ctx, sessID)
		if err != nil || !CanManageSession(ctx, actor, sess, d.pa) {
			return errResult(reqID, ErrCodePermissionDenied, "caller cannot cancel delivery for target session")
		}
		if state != "queued" {
			return errResult(reqID, ErrCodeDeliveryNotCancelable, fmt.Sprintf("delivery in state %q cannot be cancelled", state))
		}
		now := d.clock().UTC().Format(time.RFC3339Nano)
		d.writeMu.Lock()
		tx, txErr := d.db.Writer().BeginTx(ctx, nil)
		if txErr != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, txErr.Error())
		}
		if qID.Valid && qID.String != "" {
			qRes, qErr := tx.ExecContext(ctx, `DELETE FROM queue_entries WHERE id = ? AND session_id = ?`, qID.String, sessID)
			if qErr != nil {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeInternalError, qErr.Error())
			}
			if n, raErr := qRes.RowsAffected(); raErr != nil || n != 1 {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeDeliveryNotCancelable, fmt.Sprintf("queued entry %q could not be deleted (affected=%d)", qID.String, n))
			}
		}
		dRes, err := tx.ExecContext(ctx, `UPDATE tool_deliveries SET state = 'cancelled', updated_at = ? WHERE id = ? AND state = 'queued'`, now, delivID)
		if err != nil {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		if n, raErr := dRes.RowsAffected(); raErr != nil || n != 1 {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeDeliveryNotCancelable, fmt.Sprintf("delivery cancel affected %d rows", n))
		}
		if err := tx.Commit(); err != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		d.writeMu.Unlock()
		d.endWithdrawnAssignments(ctx, sessID)
		return okResult(reqID, map[string]any{
			"delivery_id": delivID,
			"state":       "cancelled",
			"session_id":  sessID,
		})

	case "session.wait":
		if !waitSemHeld {
			select {
			case d.waitSem <- struct{}{}:
				defer func() { <-d.waitSem }()
			default:
				return retryableErrResult(reqID, ErrCodeConflict, "too many concurrent session.wait calls")
			}
		}
		return d.execSessionWait(ctx, actor, reqID, params)

	case "session.stop":
		sessID := strParam(params, "session_id")
		sess, err := d.db.Sessions().Get(ctx, sessID)
		if errors.Is(err, storage.ErrNotFound) {
			return errResult(reqID, ErrCodeNotFound, "session not found")
		}
		if !CanManageSession(ctx, actor, sess, d.pa) {
			return errResult(reqID, ErrCodePermissionDenied, "caller cannot stop target session")
		}
		if expRevStr := strParam(params, "expected_session_revision"); expRevStr != "" {
			if expRevStr != strconv.Itoa(sess.Revision) {
				return errResult(reqID, ErrCodeConflict, fmt.Sprintf("expected session revision %s, actual %d", expRevStr, sess.Revision))
			}
		}
		drv := d.sessionDriver()
		stopCtx := ctx
		if actor.Kind == ActorInternalSession && actor.Role == RolePABot {
			stopCtx = session.WithFeedbackActorKind(ctx, "pa_bot")
		} else {
			stopCtx = session.WithFeedbackActorKind(ctx, "owner")
		}
		alreadyIdle, err := drv.StopSession(stopCtx, sessID)
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		d.publishSessionUpdated(sessID)
		return okResult(reqID, map[string]any{"already_idle": alreadyIdle})
	}
	return errResult(reqID, ErrCodeInvalidArgument, "unsupported session method")
}

func (d *Dispatcher) sessionDriver() pa.SessionDriver {
	if d != nil && d.pa != nil {
		if drv := d.pa.Sessions(); drv != nil {
			return drv
		}
	}
	return pa.NewSQLiteSessionDriver(d.db)
}

// execSessionWait implements event-driven waiting (subscribing to Bus + short poll
// fallback) so waits wake immediately once a session becomes idle or receives an
// interaction instead of timing out needlessly (P1-5).
func (d *Dispatcher) execSessionWait(ctx context.Context, actor Actor, reqID string, params map[string]any) ToolResult {
	sessID := strParam(params, "session_id")
	delivID := strParam(params, "delivery_id")
	timeoutMs := intParam(params, "timeout_ms", 0)
	untilList := strSliceParam(params, "until")
	waitForInteraction := len(untilList) == 0 || containsStr(untilList, "interaction")
	waitForTerminal := len(untilList) == 0 || containsStr(untilList, "turn_terminal")

	// P1-4: Resolve, authorize, track, and return requested delivery_id (or explicit NOT_FOUND)!
	lookupDelivery := func() (map[string]any, string, error) {
		if delivID == "" {
			return nil, "", nil
		}
		var dSessID, dState string
		var turnID, queueID sql.NullString
		var turnNum sql.NullInt64
		err := d.db.Reader().QueryRowContext(ctx, `
			SELECT session_id, turn_id, turn_number, queue_id, state
			FROM tool_deliveries WHERE id = ?
		`, delivID).Scan(&dSessID, &turnID, &turnNum, &queueID, &dState)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, "", storage.ErrNotFound
		}
		if err != nil {
			return nil, "", err
		}
		if dSessID != sessID {
			return nil, "", storage.ErrNotFound
		}
		rec := map[string]any{
			"delivery_id": delivID,
			"session_id":  dSessID,
			"state":       dState,
		}
		if turnID.Valid {
			rec["turn_id"] = turnID.String
		}
		if turnNum.Valid {
			rec["turn_number"] = int(turnNum.Int64)
		}
		if queueID.Valid {
			rec["queue_id"] = queueID.String
		}
		return rec, dState, nil
	}

	check := func() (storage.Session, []map[string]any, map[string]any, bool, error) {
		sess, err := d.db.Sessions().Get(ctx, sessID)
		if err != nil {
			return storage.Session{}, nil, nil, false, err
		}
		if !CanReadSession(ctx, actor, sess, d.pa) {
			return storage.Session{}, nil, nil, false, pa.ErrPermissionDenied
		}
		delivMap, delivState, dErr := lookupDelivery()
		if dErr != nil {
			return storage.Session{}, nil, nil, false, dErr
		}
		interactions := []map[string]any{}
		if CanManageSession(ctx, actor, sess, d.pa) {
			interactions = d.listPendingInteractions(ctx, sessID)
		}
		terminal := sess.Status != "running"
		if delivID != "" {
			// P1-4: Recognize ALL terminal delivery states (including stopped/aborted/error).
			switch delivState {
			case "completed", "failed", "cancelled", "stopped", "aborted", "error":
				terminal = true
			default:
				terminal = false
			}
		}
		done := (waitForInteraction && len(interactions) > 0) || (waitForTerminal && terminal)
		return sess, interactions, delivMap, done, nil
	}

	buildResp := func(sess storage.Session, interactions []map[string]any, delivMap map[string]any, done bool) ToolResult {
		out := map[string]any{
			"session":      sess.ToWire(),
			"interactions": interactions,
			"timed_out":    !done,
		}
		if delivMap != nil {
			out["delivery"] = delivMap
		}
		return okResult(reqID, out)
	}

	mapCheckErr := func(err error) ToolResult {
		if errors.Is(err, pa.ErrPermissionDenied) {
			return errResult(reqID, ErrCodePermissionDenied, "caller is not authorized to wait on target session")
		}
		if errors.Is(err, storage.ErrNotFound) {
			if delivID != "" {
				return errResult(reqID, ErrCodeNotFound, "session or delivery not found")
			}
			return errResult(reqID, ErrCodeNotFound, "session not found")
		}
		return errResult(reqID, ErrCodeInternalError, err.Error())
	}

	sess, interactions, delivMap, done, err := check()
	if err != nil {
		return mapCheckErr(err)
	}
	if done || timeoutMs == 0 {
		return buildResp(sess, interactions, delivMap, done)
	}

	var busCh <-chan bus.Event
	var unsub func()
	if d.bus != nil {
		busCh, unsub = d.bus.Subscribe(bus.TopicWildcard, 32)
		defer unsub()
	}

	timer := time.NewTimer(time.Duration(timeoutMs) * time.Millisecond)
	defer timer.Stop()
	ticker := time.NewTicker(15 * time.Millisecond)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return errResult(reqID, ErrCodeTimeout, "wait cancelled")
		case <-timer.C:
			// R7-P1-2: Propagate authorization/lookup errors on timeout recheck — NEVER return empty success!
			latest, ints, dMap, isDone, cErr := check()
			if cErr != nil {
				return mapCheckErr(cErr)
			}
			return buildResp(latest, ints, dMap, isDone)
		case _, ok := <-busCh:
			if !ok {
				busCh = nil
			}
			latest, ints, dMap, isDone, cErr := check()
			if cErr != nil {
				return mapCheckErr(cErr)
			}
			if isDone {
				return buildResp(latest, ints, dMap, true)
			}
		case <-ticker.C:
			latest, ints, dMap, isDone, cErr := check()
			if cErr != nil {
				return mapCheckErr(cErr)
			}
			if isDone {
				return buildResp(latest, ints, dMap, true)
			}
		}
	}
}

// --- 4. Queue (P1-4 strict CAS revision + real turn dispatch on send_now) ---

type queryRower interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

func computeQueueRevisionFrom(ctx context.Context, qr queryRower, sessionID string) string {
	rows, err := qr.QueryContext(ctx, `
		SELECT id, position, text, updated_at FROM queue_entries WHERE session_id = ? ORDER BY position ASC, id ASC
	`, sessionID)
	if err != nil {
		return "qrev-empty"
	}
	defer rows.Close()
	h := sha256.New()
	h.Write([]byte(sessionID))
	count := 0
	for rows.Next() {
		var id, text, upd string
		var pos int
		if err := rows.Scan(&id, &pos, &text, &upd); err == nil {
			count++
			_, _ = fmt.Fprintf(h, "|%s:%d:%s:%s", id, pos, upd, text)
		}
	}
	if count == 0 {
		return "qrev-empty"
	}
	return "qrev-" + hex.EncodeToString(h.Sum(nil))[:16]
}

func (d *Dispatcher) computeQueueRevision(ctx context.Context, sessionID string) string {
	return computeQueueRevisionFrom(ctx, d.db.Reader(), sessionID)
}

// execQueue performs all queue mutations atomically inside a single SQLite write
// transaction checking expected_queue_revision INSIDE the tx (P0-4, P1-2, P1-3).
func (d *Dispatcher) execQueue(ctx context.Context, actor Actor, reqID, method string, params map[string]any) ToolResult {
	sessID := strParam(params, "session_id")
	sess, err := d.db.Sessions().Get(ctx, sessID)
	if errors.Is(err, storage.ErrNotFound) {
		return errResult(reqID, ErrCodeNotFound, "session not found")
	}
	if err != nil {
		return errResult(reqID, ErrCodeInternalError, err.Error())
	}
	if !CanManageSession(ctx, actor, sess, d.pa) {
		return errResult(reqID, ErrCodePermissionDenied, "caller cannot mutate queue for target session")
	}
	expRev := strParam(params, "expected_queue_revision")

	d.writeMu.Lock()
	tx, err := d.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		d.writeMu.Unlock()
		return errResult(reqID, ErrCodeInternalError, err.Error())
	}
	defer func() { _ = tx.Rollback() }()

	// P1-2: Check expected_queue_revision INSIDE the same write transaction!
	if expRev != "" {
		actualRev := computeQueueRevisionFrom(ctx, tx, sessID)
		if expRev != actualRev {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeConflict, fmt.Sprintf("expected queue revision %q, actual %q", expRev, actualRev))
		}
	}

	switch method {
	case "queue.update":
		qID := strParam(params, "queue_id")
		text := strParam(params, "text")
		now := d.clock().UTC().Format(time.RFC3339Nano)
		res, err := tx.ExecContext(ctx, `UPDATE queue_entries SET text = ?, updated_at = ? WHERE id = ? AND session_id = ?`, text, now, qID, sessID)
		if err != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		if n, _ := res.RowsAffected(); n == 0 {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeNotFound, "queue entry not found")
		}
		newRev := computeQueueRevisionFrom(ctx, tx, sessID)
		if err := tx.Commit(); err != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		d.writeMu.Unlock()
		queue := d.listQueueEntries(ctx, sessID)
		return okResult(reqID, map[string]any{"entry": map[string]any{"id": qID, "text": text}, "queue": queue, "queue_revision": newRev})

	case "queue.remove":
		// P0-4 & P1-1: Delete ONLY scoped queue row, verify expected queued delivery update RowsAffected (reject RAISE(IGNORE))!
		qID := strParam(params, "queue_id")
		var queuedDelivCount int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE queue_id = ? AND session_id = ? AND state = 'queued'`, qID, sessID).Scan(&queuedDelivCount); err != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		res, err := tx.ExecContext(ctx, `DELETE FROM queue_entries WHERE id = ? AND session_id = ?`, qID, sessID)
		if err != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		if n, _ := res.RowsAffected(); n != 1 {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeNotFound, "queue entry not found")
		}
		dRes, err := tx.ExecContext(ctx, `
			UPDATE tool_deliveries SET state = 'cancelled', updated_at = datetime('now')
			WHERE queue_id = ? AND session_id = ? AND state = 'queued'
		`, qID, sessID)
		if err != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		if n, raErr := dRes.RowsAffected(); raErr != nil || int(n) != queuedDelivCount {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, "failed to cancel queued delivery record")
		}
		newRev := computeQueueRevisionFrom(ctx, tx, sessID)
		if err := tx.Commit(); err != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		d.writeMu.Unlock()
		d.endWithdrawnAssignments(ctx, sessID)
		queue := d.listQueueEntries(ctx, sessID)
		return okResult(reqID, map[string]any{"removed": qID, "queue": queue, "queue_revision": newRev})

	case "queue.clear":
		// P1-1 (R5): Verify expected RowsAffected counts on BOTH queue_entries DELETE and
		// tool_deliveries UPDATE so SQLite RAISE(IGNORE) NEVER commits partial state!
		before := listQueueEntriesFrom(ctx, tx, sessID)
		var queuedDelivCount int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ? AND state = 'queued'`, sessID).Scan(&queuedDelivCount); err != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		delRes, err := tx.ExecContext(ctx, `DELETE FROM queue_entries WHERE session_id = ?`, sessID)
		if err != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		if n, raErr := delRes.RowsAffected(); raErr != nil || int(n) != len(before) {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, "failed to delete all queued entries")
		}
		updRes, err := tx.ExecContext(ctx, `UPDATE tool_deliveries SET state = 'cancelled', updated_at = datetime('now') WHERE session_id = ? AND state = 'queued'`, sessID)
		if err != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		if n, raErr := updRes.RowsAffected(); raErr != nil || int(n) != queuedDelivCount {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, "failed to cancel all queued delivery records")
		}
		newRev := computeQueueRevisionFrom(ctx, tx, sessID)
		if err := tx.Commit(); err != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		d.writeMu.Unlock()
		d.endWithdrawnAssignments(ctx, sessID)
		return okResult(reqID, map[string]any{"removed": before, "queue": []any{}, "queue_revision": newRev})

	case "queue.send_now":
		// P1-2 & P1-3: Claim ONLY observed queue row(s) atomically inside ONE tx, preserving full
		// structured items/context_items/composer_document, steering existing running turn (never 2 running turns)
		// or starting ONLY the single idle head entry!
		type qRow struct {
			id, text, createdAt  string
			pos                  int
			items, ctxItems, doc sql.NullString
		}
		rows, qErr := tx.QueryContext(ctx, `
			SELECT id, position, text, items_json, context_items_json, composer_document_json, created_at
			FROM queue_entries WHERE session_id = ? AND `+session.QueueStartableSQL+` ORDER BY position ASC, id ASC
		`, sessID)
		if qErr != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, qErr.Error())
		}
		var allRows []qRow
		for rows.Next() {
			var r qRow
			if sErr := rows.Scan(&r.id, &r.pos, &r.text, &r.items, &r.ctxItems, &r.doc, &r.createdAt); sErr == nil {
				allRows = append(allRows, r)
			}
		}
		_ = rows.Close()
		if len(allRows) == 0 {
			newRev := computeQueueRevisionFrom(ctx, tx, sessID)
			d.writeMu.Unlock()
			return okResult(reqID, map[string]any{"mode": "noop", "affected": []any{}, "queue": []any{}, "queue_revision": newRev})
		}

		var liveStatus string
		var modelNull, effortNull sql.NullString
		if sErr := tx.QueryRowContext(ctx, `SELECT status, model, thinking_effort FROM sessions WHERE id = ?`, sessID).Scan(&liveStatus, &modelNull, &effortNull); sErr != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, sErr.Error())
		}

		// When idle, start ONLY the queue head; when running, steer all observed entries into the existing running turn.
		claimed := allRows[:1]
		resMode := "started"
		if liveStatus == "running" {
			claimed = allRows
			resMode = "steered"
		}

		// Load queued delivery metadata (including strict turn_origin provenance) BEFORE mutating anything (Add-P0-1, R13-P0-1, R13-P1-2).
		type claimedDelivery struct {
			id     string
			origin *pa.TurnOrigin
		}
		claimedDelivs := make(map[string]claimedDelivery, len(claimed))
		for _, r := range claimed {
			var dID string
			var snap sql.NullString
			qErr := tx.QueryRowContext(ctx, `SELECT id, config_snapshot_json FROM tool_deliveries WHERE queue_id = ? AND session_id = ?`, r.id, sessID).Scan(&dID, &snap)
			if qErr == nil && dID != "" {
				orig, _, oErr := pa.ExtractTurnOriginFromConfigStrict(snap.String)
				if oErr != nil {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeConflict, "queued delivery has malformed or inconsistent turn_origin: "+oErr.Error())
				}
				claimedDelivs[r.id] = claimedDelivery{id: dID, origin: orig}
			} else if qErr != nil && !errors.Is(qErr, sql.ErrNoRows) {
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeInternalError, qErr.Error())
			}
		}

		// R13-P1-2: Unconditionally inspect running turns with LIMIT 2 BEFORE deleting ANY queue entry!
		// Reject >1 running turns, reject running turns when session is not running, validate active turn
		// embedded turn_id, and reject any queued item carrying a mismatched/stale turn_id!
		type qRunningTurn struct {
			id      string
			turnNum int
			inp     string
			cfg     string
		}
		var qRunning []qRunningTurn
		rtRows, rtErr := tx.QueryContext(ctx, `
			SELECT id, turn_number, COALESCE(input_json, ''), COALESCE(config_json, '')
			FROM turns WHERE session_id = ? AND status = 'running'
			ORDER BY turn_number DESC LIMIT 2
		`, sessID)
		if rtErr != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, rtErr.Error())
		}
		for rtRows.Next() {
			var rt qRunningTurn
			if sErr := rtRows.Scan(&rt.id, &rt.turnNum, &rt.inp, &rt.cfg); sErr != nil {
				_ = rtRows.Close()
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeInternalError, sErr.Error())
			}
			qRunning = append(qRunning, rt)
		}
		if rErr := rtRows.Err(); rErr != nil {
			_ = rtRows.Close()
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, rErr.Error())
		}
		_ = rtRows.Close()
		if len(qRunning) > 1 {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeConflict, "inconsistent session has multiple simultaneously running turns")
		}
		if liveStatus != "running" && len(qRunning) > 0 {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeConflict, "inconsistent idle session has an active running turn")
		}

		// P0-5, Add-P0-1 & R13-P1-2: Check origin & turn_id compatibility across ALL claimed entries
		// AND against the active running turn BEFORE deleting any queue rows!
		headOrigin := claimedDelivs[claimed[0].id].origin
		for _, r := range claimed[1:] {
			cd := claimedDelivs[r.id]
			if !turnOriginsCompatible(headOrigin, cd.origin) {
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeConflict, "cannot merge queued messages with conflicting conversation origins")
			}
		}
		var activeTurnID, activeInputStr, activeCfgStr string
		var activeTurnNum int
		var hasActiveTurn bool
		if liveStatus == "running" && len(qRunning) == 1 {
			activeTurnID = qRunning[0].id
			activeTurnNum = qRunning[0].turnNum
			activeInputStr = qRunning[0].inp
			activeCfgStr = qRunning[0].cfg
			hasActiveTurn = true
			activeOrig, _, aErr := pa.ExtractTurnOriginFromConfigStrict(activeCfgStr)
			if aErr != nil {
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeConflict, "active running turn has malformed turn_origin: "+aErr.Error())
			}
			if activeOrig != nil && activeOrig.TurnID != "" && activeOrig.TurnID != activeTurnID {
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeConflict, "active running turn embedded turn_id mismatch")
			}
			for _, r := range claimed {
				cd := claimedDelivs[r.id]
				if cd.origin != nil && cd.origin.TurnID != "" && cd.origin.TurnID != activeTurnID {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeConflict, "queued message carries mismatched or stale turn_id")
				}
				if !turnOriginsCompatible(activeOrig, cd.origin) {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeConflict, "cannot steer queued message with different conversation origin into active turn")
				}
			}
		} else {
			// Starting a new turn (idle or running without active turn): queued entries MUST NOT carry a stale turn_id!
			for _, r := range claimed {
				cd := claimedDelivs[r.id]
				if cd.origin != nil && cd.origin.TurnID != "" {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeConflict, "queued message carries unexpected turn_id before turn start")
				}
			}
		}

		// Delete ONLY the claimed entry IDs inside this transaction (never deleting subsequently enqueued rows!).
		affected := make([]map[string]any, 0, len(claimed))
		texts := make([]string, 0, len(claimed))
		var mergedItems, mergedCtx []map[string]any
		var claimedDocs []any
		for _, r := range claimed {
			delRes, err := tx.ExecContext(ctx, `DELETE FROM queue_entries WHERE id = ? AND session_id = ?`, r.id, sessID)
			if err != nil {
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeInternalError, err.Error())
			}
			if n, _ := delRes.RowsAffected(); n != 1 {
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeConflict, "queued entry was concurrently modified")
			}
			affected = append(affected, map[string]any{
				"id":         r.id,
				"position":   r.pos,
				"text":       r.text,
				"created_at": r.createdAt,
			})
			if r.text != "" {
				texts = append(texts, r.text)
			}
			its, ctxs, doc := pa.DecodeQueueStructuredColumns(r.items, r.ctxItems, r.doc)
			mergedItems = append(mergedItems, its...)
			mergedCtx = append(mergedCtx, ctxs...)
			if doc != nil {
				claimedDocs = append(claimedDocs, doc)
			}
		}
		combinedText := strings.Join(texts, "\n\n")
		mergedDoc := pa.MergeComposerDocuments(claimedDocs)

		var turnID string
		var turnNum int
		var cfgJSON string
		if liveStatus == "running" {
			// P1-3: Steer the EXISTING active running turn (never launch a second running turn!)
			// preserving prior context_items and ALL ordered composer_document entries!
			if hasActiveTurn {
				turnID = activeTurnID
				turnNum = activeTurnNum
				var existingItems []map[string]any
				_ = json.Unmarshal([]byte(activeInputStr), &existingItems)
				existingItems = append(existingItems, map[string]any{"type": "text", "text": combinedText, "steered": true})
				existingItems = append(existingItems, mergedItems...)
				newInputBytes, _ := json.Marshal(existingItems)

				existingCfg := map[string]any{}
				_ = json.Unmarshal([]byte(activeCfgStr), &existingCfg)
				if len(mergedCtx) > 0 {
					var allCtx []any
					if prev, ok := existingCfg["context_items"].([]any); ok {
						allCtx = append(allCtx, prev...)
					}
					for _, ci := range mergedCtx {
						allCtx = append(allCtx, ci)
					}
					existingCfg["context_items"] = allCtx
				}
				if len(claimedDocs) > 0 {
					var allDocs []any
					if prevDocs, ok := existingCfg["composer_documents"].([]any); ok {
						allDocs = append(allDocs, prevDocs...)
					} else if prevDoc, ok := existingCfg["composer_document"].(map[string]any); ok && prevDoc != nil {
						allDocs = append(allDocs, prevDoc)
					}
					allDocs = append(allDocs, claimedDocs...)
					existingCfg["composer_documents"] = allDocs
					existingCfg["composer_document"] = pa.MergeComposerDocuments(allDocs)
				}
				newCfgBytes, _ := json.Marshal(existingCfg)
				cfgJSON = string(newCfgBytes)

				uTurnRes, err := tx.ExecContext(ctx, `UPDATE turns SET input_json = ?, config_json = ? WHERE id = ?`, string(newInputBytes), cfgJSON, turnID)
				if err != nil {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeInternalError, err.Error())
				}
				if n, raErr := uTurnRes.RowsAffected(); raErr != nil || n != 1 {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeInternalError, "failed to update steered turn row")
				}
				evData, _ := json.Marshal(map[string]any{"text": combinedText, "steered": true})
				evRes, err := tx.ExecContext(ctx, `INSERT INTO events (id, session_id, turn_id, call_id, type, data) VALUES (?, ?, ?, ?, 'user_message', ?)`,
					uuid.NewString(), sessID, turnID, uuid.NewString(), string(evData))
				if err != nil {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeInternalError, err.Error())
				}
				if n, raErr := evRes.RowsAffected(); raErr != nil || n != 1 {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeInternalError, "failed to insert steered event row")
				}
			} else {
				// No active turn row existed despite status='running'; start 1 turn preserving verified headOrigin.
				if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(turn_number), 0) + 1 FROM turns WHERE session_id = ?`, sessID).Scan(&turnNum); err != nil {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeInternalError, err.Error())
				}
				turnID = uuid.NewString()
				inJSON, cJSON := pa.BuildTurnPayload(combinedText, mergedItems, mergedCtx, mergedDoc, modelNull.String, effortNull.String, headOrigin)
				cfgJSON = cJSON
				if len(claimedDocs) > 1 {
					cfgJSON = attachComposerDocuments(cfgJSON, claimedDocs)
				}
				tRes, err := tx.ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json) VALUES (?, ?, ?, 'running', ?, ?)`,
					turnID, sessID, turnNum, inJSON, cfgJSON)
				if err != nil {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeInternalError, err.Error())
				}
				if n, raErr := tRes.RowsAffected(); raErr != nil || n != 1 {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeInternalError, "failed to insert recovery turn row")
				}
			}
		} else {
			if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(turn_number), 0) + 1 FROM turns WHERE session_id = ?`, sessID).Scan(&turnNum); err != nil {
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeInternalError, err.Error())
			}
			turnID = uuid.NewString()
			inJSON, cJSON := pa.BuildTurnPayload(combinedText, mergedItems, mergedCtx, mergedDoc, modelNull.String, effortNull.String, headOrigin)
			cfgJSON = cJSON
			tRes, err := tx.ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json) VALUES (?, ?, ?, 'running', ?, ?)`,
				turnID, sessID, turnNum, inJSON, cfgJSON)
			if err != nil {
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeInternalError, err.Error())
			}
			if n, raErr := tRes.RowsAffected(); raErr != nil || n != 1 {
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeInternalError, "failed to insert started turn row")
			}
			sRes, err := tx.ExecContext(ctx, `UPDATE sessions SET status = 'running', revision = revision + 1, updated_at = datetime('now') WHERE id = ?`, sessID)
			if err != nil {
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeInternalError, err.Error())
			}
			if n, raErr := sRes.RowsAffected(); raErr != nil || n != 1 {
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeInternalError, "failed to update session running state")
			}
		}

		// P1-1 & P1-2: Update/insert tool_deliveries and require RowsAffected == 1 (reject silent SQLite RAISE(IGNORE)!)
		var primaryDeliveryID string
		for _, r := range claimed {
			if cd, ok := claimedDelivs[r.id]; ok && cd.id != "" {
				if primaryDeliveryID == "" {
					primaryDeliveryID = cd.id
				}
				uRes, uErr := tx.ExecContext(ctx, `
					UPDATE tool_deliveries SET state = ?, turn_id = ?, turn_number = ?, queue_id = NULL, config_snapshot_json = ?, updated_at = datetime('now')
					WHERE id = ? AND session_id = ?
				`, resMode, turnID, turnNum, cfgJSON, cd.id, sessID)
				if uErr != nil {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeInternalError, uErr.Error())
				}
				if n, raErr := uRes.RowsAffected(); raErr != nil || n != 1 {
					d.writeMu.Unlock()
					return errResult(reqID, ErrCodeInternalError, "failed to update claimed delivery record")
				}
			}
		}
		if primaryDeliveryID == "" {
			primaryDeliveryID = uuid.NewString()
			insRes, err := tx.ExecContext(ctx, `
				INSERT INTO tool_deliveries (id, session_id, turn_id, turn_number, state, config_snapshot_json)
				VALUES (?, ?, ?, ?, ?, ?)
			`, primaryDeliveryID, sessID, turnID, turnNum, resMode, cfgJSON)
			if err != nil {
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeInternalError, err.Error())
			}
			if n, raErr := insRes.RowsAffected(); raErr != nil || n != 1 {
				d.writeMu.Unlock()
				return errResult(reqID, ErrCodeInternalError, "failed to insert delivery record")
			}
		}

		newRev := computeQueueRevisionFrom(ctx, tx, sessID)
		remaining := listQueueEntriesFrom(ctx, tx, sessID)
		if err := tx.Commit(); err != nil {
			d.writeMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		d.writeMu.Unlock()
		d.publishSessionUpdated(sessID)
		return okResult(reqID, map[string]any{
			"mode":           resMode,
			"affected":       affected,
			"delivery_id":    primaryDeliveryID,
			"turn_id":        turnID,
			"queue":          remaining,
			"queue_revision": newRev,
		})
	}
	d.writeMu.Unlock()
	return errResult(reqID, ErrCodeInvalidArgument, "unsupported queue method")
}

// --- 6. Interaction (P0-4 strict category/option validation + driver dispatch + CAS) ---

func (d *Dispatcher) execInteraction(ctx context.Context, actor Actor, reqID, method string, params map[string]any) ToolResult {
	switch method {
	case "interaction.list":
		// R12-P1-4 & R13-P1-10: Run post-start expiry recovery scoped strictly to targetSessID when filtered!
		targetSessID := strParam(params, "session_id")
		d.reconcileExpiredOnDemand(ctx, targetSessID, "")
		var rows *sql.Rows
		var err error
		if targetSessID != "" {
			rows, err = d.db.Reader().QueryContext(ctx, `
				SELECT id, session_id, category, description, status, revision, native_options_json, created_at
				FROM proxy_interactions WHERE session_id = ? AND status = 'pending' ORDER BY created_at ASC
			`, targetSessID)
		} else {
			rows, err = d.db.Reader().QueryContext(ctx, `
				SELECT id, session_id, category, description, status, revision, native_options_json, created_at
				FROM proxy_interactions WHERE status = 'pending' ORDER BY created_at ASC
			`)
		}
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		defer rows.Close()

		visible := []map[string]any{}
		for rows.Next() {
			var id, sessID, cat, desc, status, created string
			var rev int
			var nativeOpts sql.NullString
			if err := rows.Scan(&id, &sessID, &cat, &desc, &status, &rev, &nativeOpts, &created); err != nil {
				return errResult(reqID, ErrCodeInternalError, err.Error())
			}
			sess, sErr := d.db.Sessions().Get(ctx, sessID)
			if sErr != nil || !CanManageSession(ctx, actor, sess, d.pa) {
				continue
			}
			item := map[string]any{
				"id":          id,
				"session_id":  sessID,
				"category":    cat,
				"description": desc,
				"status":      status,
				"revision":    strconv.Itoa(rev),
				"created_at":  created,
			}
			if nativeOpts.Valid && nativeOpts.String != "" {
				item["native_options"] = json.RawMessage(nativeOpts.String)
			}
			visible = append(visible, item)
		}
		return okResult(reqID, map[string]any{"interactions": visible})

	case "interaction.respond":
		sessID := strParam(params, "session_id")
		interID := strParam(params, "interaction_id")
		sess, err := d.db.Sessions().Get(ctx, sessID)
		if errors.Is(err, storage.ErrNotFound) {
			return errResult(reqID, ErrCodeNotFound, "session not found")
		}
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		if !CanManageSession(ctx, actor, sess, d.pa) {
			return errResult(reqID, ErrCodePermissionDenied, "caller cannot respond to interactions on unmanaged session")
		}
		// P0-6: Require non-nil provider interaction runtime (never pretend success with nil runtime!).
		if d.interactionRt == nil {
			return errResult(reqID, ErrCodeExecutorNotReady, "interaction runtime is not attached")
		}

		// P0-2: Check JSON field PRESENCE (not merely non-empty) so `decision` + `answers:{}` is rejected!
		rawDec, hasDecKey := params["decision"]
		hasDecision := hasDecKey && rawDec != nil
		rawNat, hasNatKey := params["native_option_id"]
		hasNative := hasNatKey && rawNat != nil
		rawAns, hasAnsKey := params["answers"]
		hasAnswers := hasAnsKey && rawAns != nil

		decision := strParam(params, "decision")
		nativeOptID := strParam(params, "native_option_id")
		answersObj := mapParam(params, "answers")
		expRevStr := strParam(params, "expected_interaction_revision")

		// P0-2, P0-6 (R5), P1-10 (R5): Validate AND transactionally RESERVE the pending interaction ('pending' -> 'resolving')
		// with HOST-WIDE shared live in-flight fencing across sibling dispatchers + durable post-runtime execution fence +
		// panic-safe heartbeat cleanup so neither clock skew across sibling dispatchers nor post-runtime SQLite failures
		// can EVER execute provider runtime twice, and panics NEVER leak heartbeat renewals!
		fenceKey := interactionFenceKey(d.dbKey, sessID, interID)
		execFence := "inflight:" + d.ledger.InstanceID() + ":" + uuid.NewString()

		var category string
		var rev int
		globalInteractionMu.Lock()
		if _, active := globalInFlightFences[fenceKey]; active {
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeConflict, "interaction response is actively executing in flight")
		}
		d.writeMu.Lock()
		tx, txErr := d.db.Writer().BeginTx(ctx, nil)
		if txErr != nil {
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, txErr.Error())
		}
		var status string
		var subjectNull, nativeOptsNull, resolvedByNull, resolvedAtNull sql.NullString
		err = tx.QueryRowContext(ctx, `
			SELECT category, status, revision, subject_json, native_options_json, resolved_by, resolved_at
			FROM proxy_interactions WHERE id = ? AND session_id = ?
		`, interID, sessID).Scan(&category, &status, &rev, &subjectNull, &nativeOptsNull, &resolvedByNull, &resolvedAtNull)
		if errors.Is(err, sql.ErrNoRows) {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeNotFound, "interaction not found")
		}
		if err != nil {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}

		// R7-P1-4: Observe durable SQLite resolution FIRST (BEFORE returning cached rejection)
		// so stale in-memory execution entries for resolved revisions are evicted cleanly!
		execKey := interactionExecutedKey(d.dbKey, sessID, interID, rev)
		dispatchKey := interactionDispatchConfigKey(interID, rev)
		panicFallbackKey := interactionPanicFallbackKey(interID, rev)
		if status == "resolved" {
			delete(globalExecutedInteractions, execKey)
			delete(globalPanickedInteractions, execKey)
			if rev > 1 {
				delete(globalExecutedInteractions, interactionExecutedKey(d.dbKey, sessID, interID, rev-1))
				delete(globalPanickedInteractions, interactionExecutedKey(d.dbKey, sessID, interID, rev-1))
			}
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeInteractionAlreadyResolved, "interaction already resolved")
		}
		// R11-P0-2, R11-P1-3 & R11-P2-1: Read authoritative `dispatchKey` BEFORE handling panic fallback so we
		// strictly enforce exact execution fence equality and NEVER overwrite existing terminal markers!
		var rawDispRec string
		dispRecErr := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, dispatchKey).Scan(&rawDispRec)
		hasDispRec := dispRecErr == nil && strings.TrimSpace(rawDispRec) != ""
		if dispRecErr != nil && !errors.Is(dispRecErr, sql.ErrNoRows) {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, dispRecErr.Error())
		}
		var existingDisp durableDispatchRecord
		validExistingDisp := false
		if hasDispRec {
			if parsed, ok := parseDurableDispatchRecordStrict(rawDispRec); ok {
				existingDisp = parsed
				validExistingDisp = true
			}
		}

		// R9-P1-3, R10-P1-4, R11-P1-3 & R11-P2-1: Check BOTH durable secondary panic fallback key AND host-wide
		// unresolved panic guard. Strictly validate the fallback record AND require exact execution fence
		// equality against the authoritative interaction/dispatch record before healing; quarantine invalid or
		// fence-mismatched fallbacks WITHOUT mutating authoritative records, and NEVER overwrite terminal markers!
		var rawPanicFB string
		pfErr := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, panicFallbackKey).Scan(&rawPanicFB)
		hasDurablePanicFB := pfErr == nil
		if pfErr != nil && !errors.Is(pfErr, sql.ErrNoRows) {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, pfErr.Error())
		}
		memPanicRaw, hasMemPanic := globalPanickedInteractions[execKey]
		if hasDurablePanicFB || hasMemPanic {
			var fbRec durableDispatchRecord
			hasValidFB := false
			if hasDurablePanicFB {
				if parsedFB, ok := parseValidPanickedFallbackRecord(rawPanicFB, sessID, interID, rev); ok {
					fbRec = parsedFB
					hasValidFB = true
				} else {
					// R10-P1-4 & R13-P2-2: Quarantine invalid/mismatched fallback record ONLY — NEVER overwrite dispatchKey
					// or mutate proxy_interactions, and ONLY report "quarantined" when DELETE actually committed 1 row!
					quarantined := false
					qRes, qErr := tx.ExecContext(ctx, `DELETE FROM config WHERE key = ? AND value = ?`, panicFallbackKey, rawPanicFB)
					if qErr == nil {
						if n, raErr := qRes.RowsAffected(); raErr == nil && n == 1 {
							if cmErr := tx.Commit(); cmErr == nil {
								quarantined = true
							}
						} else {
							_ = tx.Rollback()
						}
					} else {
						_ = tx.Rollback()
					}
					d.writeMu.Unlock()
					globalInteractionMu.Unlock()
					if !quarantined {
						return errResult(reqID, ErrCodeInternalError, "failed to quarantine invalid or mismatched interaction panic fallback (0 rows deleted)")
					}
					return errResult(reqID, ErrCodeUnknownOutcome, "invalid or mismatched interaction panic fallback quarantined")
				}
			}
			if !hasValidFB && hasMemPanic {
				if parsedFB, ok := parseValidPanickedFallbackRecord(memPanicRaw, sessID, interID, rev); ok {
					fbRec = parsedFB
					hasValidFB = true
				} else {
					delete(globalPanickedInteractions, execKey)
					_ = tx.Rollback()
					d.writeMu.Unlock()
					globalInteractionMu.Unlock()
					return errResult(reqID, ErrCodeUnknownOutcome, "invalid in-memory interaction panic guard quarantined")
				}
			}

			// R11-P1-3 & R12-P1-5: Require BOTH authoritative records (`proxy_interactions` AND `dispatchKey`)
			// to exist with valid matching execution fences! NEVER allow a fallback alone to mutate a resolving
			// interaction or synthesize/insert a missing authoritative dispatch marker!
			fenceMatches := hasDispRec && validExistingDisp &&
				existingDisp.SessionID == sessID &&
				existingDisp.InteractionID == interID &&
				existingDisp.Revision == rev &&
				isValidExecutionFence(existingDisp.Fence) &&
				fbRec.Fence == existingDisp.Fence
			if status == "pending" {
				fenceMatches = false
			}
			if status == "resolving" && (!resolvedByNull.Valid || !isValidExecutionFence(resolvedByNull.String) || fbRec.Fence != resolvedByNull.String) {
				fenceMatches = false
			}
			if !fenceMatches {
				quarantined := false
				if hasDurablePanicFB {
					qRes, qErr := tx.ExecContext(ctx, `DELETE FROM config WHERE key = ? AND value = ?`, panicFallbackKey, rawPanicFB)
					if qErr == nil {
						if n, raErr := qRes.RowsAffected(); raErr == nil && n == 1 {
							if cmErr := tx.Commit(); cmErr == nil {
								quarantined = true
							}
						} else {
							_ = tx.Rollback()
						}
					} else {
						_ = tx.Rollback()
					}
				} else {
					delete(globalPanickedInteractions, execKey)
					_ = tx.Rollback()
					quarantined = true
				}
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				if !quarantined {
					return errResult(reqID, ErrCodeInternalError, "failed to quarantine unverified or fence-mismatched interaction panic fallback (0 rows deleted)")
				}
				return errResult(reqID, ErrCodeUnknownOutcome, "unverified or fence-mismatched interaction panic fallback quarantined")
			}

			// R11-P2-1: Protect existing terminal markers (`executed`, `failed_uncertain`, `panicked_uncertain`)
			// from being overwritten by a subsequent panic fallback heal!
			existingTerminal := isTerminalDispatchState(existingDisp.State)
			healAt := d.clock().UTC().Format(fixedUTCFormat)
			healedInt := status == "failed"
			if status == "resolving" {
				nextResolvedBy := "uncertain:runtime_panic"
				if existingTerminal && existingDisp.State == "executed" {
					nextResolvedBy = "executed:reconciled"
				}
				if hRes, hErr := tx.ExecContext(ctx, `
					UPDATE proxy_interactions SET status = 'failed', resolved_by = ?, resolved_at = ?
					WHERE id = ? AND session_id = ? AND status = 'resolving' AND revision = ? AND resolved_by = ?
				`, nextResolvedBy, healAt, interID, sessID, rev, fbRec.Fence); hErr == nil {
					if n, raErr := hRes.RowsAffected(); raErr == nil && n == 1 {
						healedInt = true
					}
				}
			}
			healedDisp := existingTerminal
			if !existingTerminal {
				canonFBBytes, _ := json.Marshal(fbRec)
				dRes, dErr := tx.ExecContext(ctx, `
					UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?
				`, string(canonFBBytes), dispatchKey, rawDispRec)
				if dErr == nil {
					if n, raErr := dRes.RowsAffected(); raErr == nil && n == 1 {
						healedDisp = true
					}
				}
			}
			if healedInt && healedDisp {
				if hasDurablePanicFB {
					dRes, dErr := tx.ExecContext(ctx, `DELETE FROM config WHERE key = ? AND value = ?`, panicFallbackKey, rawPanicFB)
					if dErr != nil || func() bool { n, raErr := dRes.RowsAffected(); return raErr != nil || n != 1 }() {
						_ = tx.Rollback()
						d.writeMu.Unlock()
						globalInteractionMu.Unlock()
						return errResult(reqID, ErrCodeUnknownOutcome, "failed to clean reconciled interaction panic fallback")
					}
				}
				if cmErr := tx.Commit(); cmErr == nil {
					delete(globalPanickedInteractions, execKey)
				}
			} else {
				_ = tx.Rollback()
			}
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			if existingTerminal && existingDisp.State == "executed" {
				return errResult(reqID, ErrCodeInteractionAlreadyResolved, "provider runtime already executed this interaction revision")
			}
			return errResult(reqID, ErrCodeUnknownOutcome, "prior runtime panic left interaction outcome uncertain; refusing automatic re-execution")
		}
		// P0-3 (R6), R7-P0-2, & R11-P0-2: Check BOTH host-wide in-memory execution fence AND strictly validated
		// durable dispatch record in SQLite `config` (`mcp.interaction_dispatch.<id>.<rev>`).
		// Any contradictory/non-canonical durable record MUST fail closed as uncertain (NEVER `failed_revert`)!
		if globalExecutedInteractions[execKey] || (resolvedByNull.Valid && strings.HasPrefix(resolvedByNull.String, "executed:")) {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeInteractionAlreadyResolved, "provider runtime already executed this interaction revision")
		}
		if hasDispRec {
			if !validExistingDisp {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				if status == "resolving" {
					d.reconcileExpiredOnDemand(ctx, sessID, interID)
				}
				return errResult(reqID, ErrCodeUnknownOutcome, "corrupted or non-canonical durable interaction dispatch record")
			}
			if existingDisp.State == "executed" {
				verifiedExec := existingDisp.SessionID == sessID && existingDisp.InteractionID == interID &&
					existingDisp.Revision == rev && isValidExecutionFence(existingDisp.Fence) &&
					(status != "resolving" || (resolvedByNull.Valid && existingDisp.Fence == resolvedByNull.String))
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				if status == "resolving" {
					d.reconcileExpiredOnDemand(ctx, sessID, interID)
				}
				if verifiedExec {
					return errResult(reqID, ErrCodeInteractionAlreadyResolved, "provider runtime already executed this interaction revision")
				}
				return errResult(reqID, ErrCodeUnknownOutcome, "unverified or fence-mismatched executed dispatch marker")
			}
			if existingDisp.State == "failed_uncertain" || existingDisp.State == "panicked_uncertain" {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				if status == "resolving" {
					d.reconcileExpiredOnDemand(ctx, sessID, interID)
				}
				return errResult(reqID, ErrCodeUnknownOutcome, "durable dispatch record indicates prior uncertain execution")
			}
		}
		// R14-P1-6, R15-P1-3 & R15-P2-2: Check durable secondary executed marker AND un-reconciled
		// host-wide confirmed execution provenance BEFORE checking reclaimable `failed_revert`!
		execFallbackKey := interactionExecutedFallbackKey(interID, rev)
		var rawExecFB string
		if efErr := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, execFallbackKey).Scan(&rawExecFB); efErr == nil && strings.TrimSpace(rawExecFB) != "" {
			if efRec, ok := parseDurableDispatchRecordStrict(rawExecFB); ok &&
				efRec.State == "executed" && efRec.SessionID == sessID && efRec.InteractionID == interID &&
				efRec.Revision == rev && isValidExecutionFence(efRec.Fence) &&
				(status != "resolving" || (resolvedByNull.Valid && efRec.Fence == resolvedByNull.String)) {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				if status == "resolving" {
					d.reconcileExpiredOnDemand(ctx, sessID, interID)
				}
				return errResult(reqID, ErrCodeInteractionAlreadyResolved, "provider runtime already executed this interaction revision")
			}
		}
		if scRec, hasSC := readSidecarExecProvenance(d.sidecarDir, d.dbKey, interID, rev); hasSC &&
			scRec.SessionID == sessID && isValidExecutionFence(scRec.Fence) &&
			(status != "resolving" || (resolvedByNull.Valid && scRec.Fence == resolvedByNull.String)) {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			if status == "resolving" {
				d.reconcileExpiredOnDemand(ctx, sessID, interID)
			}
			return errResult(reqID, ErrCodeInteractionAlreadyResolved, "provider runtime already executed this interaction revision")
		}
		if memExecRaw, hasMemExec := globalExecutedProvenance[execKey]; hasMemExec && strings.TrimSpace(memExecRaw) != "" {
			if mRec, ok := parseDurableDispatchRecordStrict(memExecRaw); ok &&
				mRec.State == "executed" && mRec.SessionID == sessID && mRec.InteractionID == interID &&
				mRec.Revision == rev && isValidExecutionFence(mRec.Fence) &&
				(status != "resolving" || (resolvedByNull.Valid && mRec.Fence == resolvedByNull.String)) {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				if status == "resolving" {
					d.reconcileExpiredOnDemand(ctx, sessID, interID)
				}
				return errResult(reqID, ErrCodeInteractionAlreadyResolved, "provider runtime already executed this interaction revision")
			}
		}

		nowTime := d.clock().UTC()
		nowFixed := nowTime.Format(fixedUTCFormat)
		reclaimingExpiredLease := false
		if status == "resolving" {
			// R8-P0-2 & R15-P2-1: Require a strictly parsed, valid canonical UTC expiry timestamp;
			// treat `now >= leaseExp` (`!leaseExp.After(nowTime)`) as expired consistently with Ledger!
			if !resolvedAtNull.Valid {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				return errResult(reqID, ErrCodeUnknownOutcome, "resolving interaction lacks valid expiry timestamp")
			}
			leaseExp, validExp := parseStrictCanonicalUTC(resolvedAtNull.String)
			if !validExp {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				return errResult(reqID, ErrCodeUnknownOutcome, "resolving interaction has malformed expiry timestamp")
			}
			if leaseExp.After(nowTime) {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				return errResult(reqID, ErrCodeConflict, "interaction response is already in flight")
			}
			// P0-3 (R6), R7-P0-2, & R8-P0-2: NEVER auto-reclaim/re-execute an expired 'resolving' row
			// unless we have complete, strictly validated durable proof (`failed_revert` with valid canonical
			// fence matching resolved_by, exact session/interaction/rev, and valid timestamp)!
			if !hasDispRec || !resolvedByNull.Valid || !isValidReclaimableFailedRevert(existingDisp, sessID, interID, rev, resolvedByNull.String, true) {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				// R12-P1-4: Recover expired stranded resolving interaction & expired ledger rows on demand!
				d.reconcileExpiredOnDemand(ctx, sessID, interID)
				return errResult(reqID, ErrCodeUnknownOutcome, "prior provider dispatch outcome is uncertain or unverified; refusing automatic re-execution")
			}
			reclaimingExpiredLease = true
		} else if status != "pending" {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeInteractionAlreadyResolved, "interaction already resolved")
		} else if hasDispRec && !isValidReclaimableFailedRevert(existingDisp, sessID, interID, rev, "", false) {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeUnknownOutcome, "durable dispatch record indicates prior uncertain execution")
		}
		if expRevStr != "" && expRevStr != strconv.Itoa(rev) {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeConflict, fmt.Sprintf("expected interaction revision %s, actual %d", expRevStr, rev))
		}

		// P0-1 (R6): Enforce exact TS packages/host/src/tool/service.ts:144-189,1148-1168 rules!
		// Parse native_options_json strictly first, check mutual exclusion with `decision`,
		// and run validateInteractionAnswers BEFORE native/question dispatch!
		advertisedOptionIDs, optParseErr := parseAdvertisedOptionIDsStrict(nativeOptsNull.String)
		if optParseErr != nil {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeInvalidInteractionResponse, "malformed native_options payload: "+optParseErr.Error())
		}
		if hasDecision && (hasNative || hasAnswers) {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeInvalidInteractionResponse, "decision cannot be combined with native_option_id or answers")
		}
		if len(advertisedOptionIDs) > 0 {
			if hasDecision {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				return errResult(reqID, ErrCodeInvalidInteractionResponse, "Use native_option_id without a generic decision")
			}
			if nativeOptID == "" || !advertisedOptionIDs[nativeOptID] {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				return errResult(reqID, ErrCodeInvalidInteractionResponse, fmt.Sprintf("native_option_id %q is not in advertised native_options", nativeOptID))
			}
			// TS service.ts:1148: Validate inputs/questions BEFORE native dispatch (honoring cancelInputOptionalActions)!
			// Reject extraneous answers on plain native choices that declare no questions/inputs.
			if qErr := validateInteractionAnswers(subjectNull.String, answersObj, hasAnswers, nativeOptID, false); qErr != nil {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				return errResult(reqID, ErrCodeInvalidInteractionResponse, qErr.Error())
			}
		} else if category == "native_choice" {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeInvalidInteractionResponse, "native_choice has no advertised native_options")
		} else if category == "question" {
			if hasDecision {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				return errResult(reqID, ErrCodeInvalidInteractionResponse, "Questions are answered with answers, not a decision")
			}
			if hasNative {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				return errResult(reqID, ErrCodeInvalidInteractionResponse, "question interaction does not advertise native_options")
			}
			if qErr := validateInteractionAnswers(subjectNull.String, answersObj, hasAnswers, "", true); qErr != nil {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				return errResult(reqID, ErrCodeInvalidInteractionResponse, qErr.Error())
			}
		} else {
			if hasNative {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				return errResult(reqID, ErrCodeInvalidInteractionResponse, "interaction does not advertise native_options")
			}
			if hasAnswers {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				return errResult(reqID, ErrCodeInvalidInteractionResponse, "answers are only valid for question interactions or native inputs")
			}
			if !hasDecision || decision == "" {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				return errResult(reqID, ErrCodeInvalidInteractionResponse, "decision is required")
			}
			allowed, aErr := allowedDecisionsForInteraction(category, subjectNull.String)
			if aErr != nil {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				return errResult(reqID, ErrCodeInvalidInteractionResponse, aErr.Error())
			}
			if !allowed[decision] {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				return errResult(reqID, ErrCodeInvalidInteractionResponse, fmt.Sprintf("decision %q is not advertised/allowed for category %q", decision, category))
			}
			if qErr := validateInteractionAnswers(subjectNull.String, answersObj, hasAnswers, "", false); qErr != nil {
				_ = tx.Rollback()
				d.writeMu.Unlock()
				globalInteractionMu.Unlock()
				return errResult(reqID, ErrCodeInvalidInteractionResponse, qErr.Error())
			}
		}

		// P0-3 (R6): Atomically reserve pending -> resolving AND persist durable pre-dispatch marker
		// (`state:"dispatched"`) inside the SAME transaction, requiring RowsAffected == 1 on BOTH!
		// If the durable marker cannot be persisted, roll back and NEVER invoke provider runtime!
		leaseExpStr := nowTime.Add(interactionResolveLease).Format(fixedUTCFormat)
		makeDispRec := func(stName, atStr string) string {
			b, _ := json.Marshal(durableDispatchRecord{
				State:         stName,
				Fence:         execFence,
				SessionID:     sessID,
				InteractionID: interID,
				Revision:      rev,
				At:            atStr,
			})
			return string(b)
		}
		dispRaw := makeDispRec("dispatched", nowFixed)

		var dispRes sql.Result
		var dispErr error
		if hasDispRec {
			dispRes, dispErr = tx.ExecContext(ctx, `
				UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?
			`, dispRaw, dispatchKey, rawDispRec)
		} else {
			dispRes, dispErr = tx.ExecContext(ctx, `
				INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
			`, dispatchKey, dispRaw)
		}
		if dispErr != nil {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, "failed to persist durable pre-dispatch marker: "+dispErr.Error())
		}
		if n, raErr := dispRes.RowsAffected(); raErr != nil || n != 1 {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, "durable pre-dispatch marker write affected 0 rows")
		}

		var resv sql.Result
		var resvErr error
		if reclaimingExpiredLease {
			// R8-P0-2: Exact CAS match against observed valid resolved_by and resolved_at (never allow NULL expiry!).
			resv, resvErr = tx.ExecContext(ctx, `
				UPDATE proxy_interactions
				SET status = 'resolving', resolved_by = ?, resolved_at = ?
				WHERE id = ? AND session_id = ? AND status = 'resolving' AND revision = ? AND resolved_by = ? AND resolved_at = ?
			`, execFence, leaseExpStr, interID, sessID, rev, resolvedByNull.String, resolvedAtNull.String)
		} else {
			resv, resvErr = tx.ExecContext(ctx, `
				UPDATE proxy_interactions
				SET status = 'resolving', resolved_by = ?, resolved_at = ?
				WHERE id = ? AND session_id = ? AND status = 'pending' AND revision = ?
			`, execFence, leaseExpStr, interID, sessID, rev)
		}
		if resvErr != nil {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, resvErr.Error())
		}
		if n, _ := resv.RowsAffected(); n != 1 {
			_ = tx.Rollback()
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeConflict, "interaction was concurrently claimed")
		}
		if err := tx.Commit(); err != nil {
			d.writeMu.Unlock()
			globalInteractionMu.Unlock()
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		globalInFlightFences[fenceKey] = execFence
		d.writeMu.Unlock()
		globalInteractionMu.Unlock()
		defer d.publishRequestAnswered(sessID, interID) // however it ends; copies of the request may close

		normalExit := false
		// R8-P0-4 & R9-P1-3: Once execution enters provider runtime, panic recovery MUST NEVER restore 'pending'
		// or delete the durable dispatch marker — check BOTH err AND RowsAffected==1 on BOTH panic-terminal SQL
		// writes, persisting durable secondary panic fallback AND retaining an unresolved host-wide terminal guard
		// if either write fails or affects 0 rows so recovery is always deterministic!
		defer func() {
			if !normalExit {
				cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 3*time.Second)
				panicAt := d.clock().UTC().Format(fixedUTCFormat)
				uncRaw := makeDispRec("panicked_uncertain", panicAt)
				d.writeMu.Lock()
				cfgRes, cfgErr := d.db.Writer().ExecContext(cleanCtx, `
					UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?
				`, uncRaw, dispatchKey, dispRaw)
				cfgOK := cfgErr == nil && func() bool { n, raErr := cfgRes.RowsAffected(); return raErr == nil && n == 1 }()

				intRes, intErr := d.db.Writer().ExecContext(cleanCtx, `
					UPDATE proxy_interactions SET status = 'failed', resolved_by = 'uncertain:runtime_panic', resolved_at = ?
					WHERE id = ? AND session_id = ? AND status = 'resolving' AND revision = ? AND resolved_by = ?
				`, panicAt, interID, sessID, rev, execFence)
				intOK := intErr == nil && func() bool { n, raErr := intRes.RowsAffected(); return raErr == nil && n == 1 }()

				fbOK := true
				if !cfgOK || !intOK {
					// R10-P1-5: Explicitly check BOTH err AND RowsAffected==1 on secondary durable panic fallback INSERT!
					fbRes, fbErr := d.db.Writer().ExecContext(cleanCtx, `
						INSERT OR REPLACE INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
					`, panicFallbackKey, uncRaw)
					fbOK = fbErr == nil && func() bool { n, raErr := fbRes.RowsAffected(); return raErr == nil && n == 1 }()
				}
				d.writeMu.Unlock()
				cleanCancel()

				if !cfgOK || !intOK || !fbOK {
					globalInteractionMu.Lock()
					globalPanickedInteractions[execKey] = uncRaw
					globalInteractionMu.Unlock()
				}
			}
			globalInteractionMu.Lock()
			if globalInFlightFences[fenceKey] == execFence {
				delete(globalInFlightFences, fenceKey)
			}
			// R7-P1-4: If the last dispatcher closed while this fence was live (refs==0),
			// evict cached execution entries for d.dbKey immediately upon releasing the final live fence!
			evictDBExecCacheIfIdleLocked(d.dbKey)
			globalInteractionMu.Unlock()
		}()

		// Active lease heartbeat goroutine keeps DB lease fresh while provider runtime is executing.
		// P1-10 (R5) & R12-P1-3: Defer stop + join IMMEDIATELY after launch so recovered panics NEVER leak
		// heartbeat renewals, AND check both err and RowsAffected()==1 on every interaction lease renewal —
		// if interaction lease renewal fails/is ignored, fail the lease guard and cancel runtime immediately!
		lg, _ := ctx.Value(ctxKeyLeaseGuard{}).(*leaseLossGuard)
		rtCtx, cancelRT := context.WithCancelCause(ctx)
		defer cancelRT(nil)

		hbStop := make(chan struct{})
		hbDone := make(chan struct{})
		var hbStopOnce sync.Once
		stopHeartbeat := func() {
			hbStopOnce.Do(func() {
				close(hbStop)
				<-hbDone
			})
		}
		var interLeaseErrMu sync.Mutex
		var interLeaseErr error
		recordInterLeaseLoss := func(err error) {
			interLeaseErrMu.Lock()
			if interLeaseErr == nil {
				interLeaseErr = err
			}
			interLeaseErrMu.Unlock()
			if lg != nil {
				lg.Fail(err)
			}
			cancelRT(err)
		}
		getAnyLeaseLoss := func() error {
			interLeaseErrMu.Lock()
			e := interLeaseErr
			interLeaseErrMu.Unlock()
			if e != nil {
				return e
			}
			if lg != nil {
				return lg.Err()
			}
			return nil
		}
		go func() {
			defer close(hbDone)
			tk := time.NewTicker(d.leaseRenewalInterval)
			defer tk.Stop()
			for {
				select {
				case <-hbStop:
					return
				case <-tk.C:
					// R15-P1-1: Acquire SQLite BEGIN IMMEDIATE write tx FIRST, sample authoritative clock
					// INSIDE tx, strictly parse resolved_at (no lexical SQL > comparison!), and CAS-update!
					hbCtx, hbCancel := context.WithTimeout(context.Background(), 2*time.Second)
					d.writeMu.Lock()
					hbTx, hbErr := d.db.Writer().BeginTx(hbCtx, nil)
					if hbErr == nil {
						var curResAt sql.NullString
						qErr := hbTx.QueryRowContext(hbCtx, `
							SELECT resolved_at FROM proxy_interactions
							WHERE id = ? AND session_id = ? AND status = 'resolving' AND revision = ? AND resolved_by = ?
						`, interID, sessID, rev, execFence).Scan(&curResAt)
						if qErr != nil {
							hbErr = fmt.Errorf("interaction lease renewal reservation missing: %w", qErr)
						} else {
							nowHB := d.clock().UTC()
							curExp, validExp := parseStrictCanonicalUTC(curResAt.String)
							if !curResAt.Valid || !validExp || !curExp.After(nowHB) {
								hbErr = errors.New("interaction lease expired or has malformed resolved_at")
							} else {
								nextLease := nowHB.Add(interactionResolveLease).Format(fixedUTCFormat)
								hbRes, uErr := hbTx.ExecContext(hbCtx, `
									UPDATE proxy_interactions SET resolved_at = ?
									WHERE id = ? AND session_id = ? AND status = 'resolving' AND revision = ? AND resolved_by = ? AND resolved_at = ?
								`, nextLease, interID, sessID, rev, execFence, curResAt.String)
								if uErr != nil {
									hbErr = uErr
								} else if n, raErr := hbRes.RowsAffected(); raErr != nil || n != 1 {
									hbErr = fmt.Errorf("interaction lease renewal lost reservation (affected=%d)", n)
								}
							}
						}
						if hbErr == nil {
							hbErr = hbTx.Commit()
						} else {
							_ = hbTx.Rollback()
						}
					}
					d.writeMu.Unlock()
					hbCancel()
					if hbErr != nil {
						recordInterLeaseLoss(fmt.Errorf("interaction lease renewal failed: %w", hbErr))
						return
					}
				}
			}
		}()
		defer stopHeartbeat()

		// Dispatch to provider runtime exactly ONCE for the winning fenced reservation (P0-3, P0-6, P1-10).
		rtErr := d.interactionRt.RespondInteraction(rtCtx, InteractionRespondRequest{
			SessionID:      sessID,
			InteractionID:  interID,
			Category:       category,
			Decision:       decision,
			NativeOptionID: nativeOptID,
			Answers:        answersObj,
			CallerID:       actor.CallerID,
		})
		stopHeartbeat()
		normalExit = true

		finCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if rtErr != nil {
			// R7-P0-3: Transport timeouts (context.DeadlineExceeded), cancellations, network errors,
			// or any error lacking explicit pre-dispatch non-execution proof MUST NOT revert to 'pending'
			// or write 'failed_revert' (which would permit duplicate execution after lease expiry)!
			if !isProvablePreDispatchFailure(rtErr) {
				d.writeMu.Lock()
				uncAt := d.clock().UTC().Format(fixedUTCFormat)
				uncRaw := makeDispRec("failed_uncertain", uncAt)
				cRes, cErr := d.db.Writer().ExecContext(finCtx, `
					UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?
				`, uncRaw, dispatchKey, dispRaw)
				iRes, iErr := d.db.Writer().ExecContext(finCtx, `
					UPDATE proxy_interactions SET status = 'failed', resolved_by = 'uncertain:transport_error', resolved_at = ?
					WHERE id = ? AND session_id = ? AND status = 'resolving' AND revision = ? AND resolved_by = ?
				`, uncAt, interID, sessID, rev, execFence)
				d.writeMu.Unlock()
				cOK := cErr == nil && func() bool { n, e := cRes.RowsAffected(); return e == nil && n == 1 }()
				iOK := iErr == nil && func() bool { n, e := iRes.RowsAffected(); return e == nil && n == 1 }()
				if !cOK || !iOK {
					return errResult(reqID, ErrCodeUnknownOutcome, "provider interaction dispatch outcome uncertain and durable uncertain-state persistence failed: "+rtErr.Error())
				}
				return errResult(reqID, ErrCodeUnknownOutcome, "provider interaction dispatch outcome uncertain: "+rtErr.Error())
			}

			// Provable pre-dispatch failure (provider definitely did NOT execute).
			// Revert proxy_interactions back to pending AND remove/mark dispatch record!
			reverted := false
			for attempt := 0; attempt < 2; attempt++ {
				d.writeMu.Lock()
				revRes, revErr := d.db.Writer().ExecContext(finCtx, `
					UPDATE proxy_interactions SET status = 'pending', resolved_by = NULL, resolved_at = NULL
					WHERE id = ? AND session_id = ? AND status = 'resolving' AND revision = ? AND resolved_by = ?
				`, interID, sessID, rev, execFence)
				d.writeMu.Unlock()
				if revErr == nil {
					if n, _ := revRes.RowsAffected(); n == 1 {
						reverted = true
						break
					}
				}
			}
			if !reverted {
				// Record complete, verified durable proof ("failed_revert" bound to exact fence/session/interaction/rev)
				// so ONLY a matching expired lease can safely recover (R7-P0-2)!
				frRaw := makeDispRec("failed_revert", d.clock().UTC().Format(fixedUTCFormat))
				d.writeMu.Lock()
				frRes, frErr := d.db.Writer().ExecContext(finCtx, `
					UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?
				`, frRaw, dispatchKey, dispRaw)
				d.writeMu.Unlock()
				if frErr != nil || func() bool { n, raErr := frRes.RowsAffected(); return raErr != nil || n != 1 }() {
					return errResult(reqID, ErrCodeUnknownOutcome, "provider interaction dispatch failed and reservation/marker revert failed: "+rtErr.Error())
				}
				return errResult(reqID, ErrCodeUnknownOutcome, "provider interaction dispatch failed and reservation revert failed (lease will auto-expire): "+rtErr.Error())
			}
			// Reverted proxy_interactions cleanly; delete pre-dispatch marker (checking RowsAffected == 1)!
			d.writeMu.Lock()
			delRes, delErr := d.db.Writer().ExecContext(finCtx, `DELETE FROM config WHERE key = ? AND value = ?`, dispatchKey, dispRaw)
			d.writeMu.Unlock()
			if delErr != nil || func() bool { n, raErr := delRes.RowsAffected(); return raErr != nil || n != 1 }() {
				frRaw := makeDispRec("failed_revert", d.clock().UTC().Format(fixedUTCFormat))
				d.writeMu.Lock()
				frRes, frErr := d.db.Writer().ExecContext(finCtx, `UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?`, frRaw, dispatchKey, dispRaw)
				d.writeMu.Unlock()
				if frErr != nil || func() bool { n, raErr := frRes.RowsAffected(); return raErr != nil || n != 1 }() {
					return errResult(reqID, ErrCodeUnknownOutcome, "provider interaction dispatch failed and dispatch marker cleanup/revert failed: "+rtErr.Error())
				}
			}
			return errResult(reqID, ErrCodeExecutorNotReady, "provider interaction dispatch failed: "+rtErr.Error())
		}

		// P0-3 (R6), R13-P1-6, R13-P1-7, R13-P1-8, R15-P1-1 & R15-P1-3: Runtime execution SUCCEEDED!
		// Immediately record host-wide execution fence, then commit ALL terminal state transitions
		// ATOMICALLY inside ONE SQLite BEGIN IMMEDIATE transaction with clock sampled INSIDE the tx!
		globalInteractionMu.Lock()
		globalExecutedInteractions[execKey] = true
		globalInteractionMu.Unlock()

		// R15-P1-3: Checked secondary executed-marker persistence helper! Verifies SQL error,
		// RowsAffected()==1, AND persisted readback; if persistence fails/is suppressed by trigger,
		// retains host-wide `globalExecutedProvenance[execKey]` and returns an explicit error!
		persistSecondaryExecMarker := func(rawExec string) error {
			secKey := interactionExecutedFallbackKey(interID, rev)
			d.writeMu.Lock()
			secRes, secErr := d.db.Writer().ExecContext(finCtx, `
				INSERT OR REPLACE INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
			`, secKey, rawExec)
			var persistedVal string
			var rbErr error
			if secErr == nil {
				if n, raErr := secRes.RowsAffected(); raErr != nil || n != 1 {
					secErr = fmt.Errorf("secondary executed marker insert affected %d rows", n)
				} else {
					rbErr = d.db.Writer().QueryRowContext(finCtx, `SELECT value FROM config WHERE key = ?`, secKey).Scan(&persistedVal)
					if rbErr != nil || persistedVal != rawExec {
						secErr = fmt.Errorf("secondary executed marker readback mismatch (err=%v)", rbErr)
					}
				}
			}
			d.writeMu.Unlock()
			if secErr != nil {
				// R16-P1-2: Persist durable on-disk sidecar provenance alongside the SQLite file
				// (temp+fsync+rename+dir fsync) so confirmed execution survives a genuine OS process restart!
				scErr := writeSidecarExecProvenance(d.sidecarDir, d.dbKey, interID, rev, rawExec)
				globalInteractionMu.Lock()
				globalExecutedProvenance[execKey] = rawExec
				globalInteractionMu.Unlock()
				if scErr != nil {
					return fmt.Errorf("%w (sidecar: %v)", secErr, scErr)
				}
				return secErr
			}
			return nil
		}

		ledState, _ := ctx.Value(ctxKeyLedgerExec{}).(*ledgerExecState)

		leaseErr := getAnyLeaseLoss()
		if leaseErr == nil && ledState != nil {
			if rErr := d.ledger.RenewLeaseWithToken(finCtx, ledState.callerID, ledState.idempotencyKey, ledState.leaseToken); rErr != nil {
				leaseErr = rErr
			}
		}

		// R13-P1-7, R15-P1-1 & R15-P1-3: Atomic lease-loss finalization! Sample authoritative timestamp
		// INSIDE ltx (after BEGIN IMMEDIATE), commit durable `executed` marker + `proxy_interactions='failed'`
		// (`executed:lease_lost`) + `tool_requests='failed'` (if still owned by us) in ONE transaction!
		if leaseErr != nil {
			leaseFailRes := errResult(reqID, ErrCodeUnknownOutcome, "lease lost during interaction execution; refusing split finalization: "+leaseErr.Error())
			d.writeMu.Lock()
			ltx, ltxErr := d.db.Writer().BeginTx(finCtx, nil)
			if ltxErr != nil {
				d.writeMu.Unlock()
				if ledState != nil {
					ledState.skipSeparateComplete = true
				}
				fallbackExec := makeDispRec("executed", d.clock().UTC().Format(fixedUTCFormat))
				if secErr := persistSecondaryExecMarker(fallbackExec); secErr != nil {
					leaseFailRes = errResult(reqID, ErrCodeUnknownOutcome, leaseFailRes.Error.Message+"; secondary executed marker persistence failed: "+secErr.Error())
				}
				return leaseFailRes
			}
			leaseNow := d.clock().UTC().Format(fixedUTCFormat)
			leaseExecRaw := makeDispRec("executed", leaseNow)
			atomicErr := error(nil)
			// 1. Update durable dispatch marker -> "executed" (assert RowsAffected == 1).
			execRes, execMarkErr := ltx.ExecContext(finCtx, `
				UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?
			`, leaseExecRaw, dispatchKey, dispRaw)
			if execMarkErr != nil {
				atomicErr = execMarkErr
			} else if n, raErr := execRes.RowsAffected(); raErr != nil || n != 1 {
				atomicErr = fmt.Errorf("update executed marker affected %d rows", n)
			}
			// 2. Update proxy_interactions -> status='failed', resolved_by='executed:lease_lost' (assert RowsAffected == 1).
			if atomicErr == nil {
				iRes, iErr := ltx.ExecContext(finCtx, `
					UPDATE proxy_interactions
					SET status = 'failed', resolved_by = 'executed:lease_lost', resolved_at = ?
					WHERE id = ? AND session_id = ? AND status = 'resolving' AND revision = ? AND resolved_by = ?
				`, leaseNow, interID, sessID, rev, execFence)
				if iErr != nil {
					atomicErr = iErr
				} else if n, raErr := iRes.RowsAffected(); raErr != nil || n != 1 {
					atomicErr = fmt.Errorf("update lease-lost interaction affected %d rows", n)
				}
			}
			// 3. Finalize tool_requests -> 'failed' INSIDE this same tx if still stamped with our exact
			// (instance_id, lease_token) (even if lease expired — NEVER touching a transferred owner!)
			if atomicErr == nil && ledState != nil {
				_, atomicErr = d.ledger.FailLeaseLostTx(finCtx, ltx, ledState.callerID, ledState.idempotencyKey, ledState.leaseToken, leaseFailRes)
			}
			if atomicErr == nil {
				atomicErr = ltx.Commit()
			} else {
				_ = ltx.Rollback()
			}
			d.writeMu.Unlock()
			if ledState != nil {
				if atomicErr == nil {
					ledState.committed = true
					d.ledger.ClearActiveToken(ledState.callerID, ledState.idempotencyKey)
				} else {
					// Rollback kept ALL rows consistent; do NOT let dispatchInternal mutate tool_requests separately!
					ledState.skipSeparateComplete = true
				}
			}
			if atomicErr != nil {
				// R14-P1-6 & R15-P1-3: Persist checked secondary executed marker (with readback + in-process guard)!
				if secErr := persistSecondaryExecMarker(leaseExecRaw); secErr != nil {
					return errResult(reqID, ErrCodeUnknownOutcome,
						fmt.Sprintf("lease lost during interaction execution and rollback/secondary provenance persistence failed (tx=%v, secondary=%v)", atomicErr, secErr))
				}
			}
			return leaseFailRes
		}

		storedDecision := decision
		if storedDecision == "" {
			storedDecision = nativeOptID
		}
		var answersJSON sql.NullString
		if len(answersObj) > 0 {
			b, _ := json.Marshal(answersObj)
			answersJSON = sql.NullString{String: string(b), Valid: true}
		}
		okToolRes := okResult(reqID, map[string]any{"interaction_id": interID, "resolved": true})

		// R13-P1-8 & R15-P1-1: Acquire SQLite BEGIN IMMEDIATE transaction FIRST, sample authoritative
		// `now` INSIDE ftx, strictly parse & verify `proxy_interactions.resolved_at > now` (NO lexical
		// SQL string comparison!), and commit tool_requests + proxy_interactions + marker delete ATOMICALLY!
		d.writeMu.Lock()
		ftx, ftxErr := d.db.Writer().BeginTx(finCtx, nil)
		if ftxErr != nil {
			d.writeMu.Unlock()
			if ledState != nil {
				ledState.skipSeparateComplete = true
			}
			fallbackExec := makeDispRec("executed", d.clock().UTC().Format(fixedUTCFormat))
			if secErr := persistSecondaryExecMarker(fallbackExec); secErr != nil {
				return errResult(reqID, ErrCodeUnknownOutcome,
					fmt.Sprintf("provider runtime executed but SQLite finalization transaction failed (%v) and secondary provenance persistence failed (%v)", ftxErr, secErr))
			}
			return errResult(reqID, ErrCodeUnknownOutcome, "provider runtime executed but SQLite finalization transaction failed: "+ftxErr.Error())
		}
		finNowTime := d.clock().UTC()
		finNow := finNowTime.Format(fixedUTCFormat)
		execRaw := makeDispRec("executed", finNow)
		var finErr error
		var curResAt sql.NullString
		providerResolved := false
		if qErr := ftx.QueryRowContext(finCtx, `
			SELECT resolved_at FROM proxy_interactions
			WHERE id = ? AND session_id = ? AND status = 'resolving' AND revision = ? AND resolved_by = ?
		`, interID, sessID, rev, execFence).Scan(&curResAt); qErr != nil {
			if errors.Is(qErr, sql.ErrNoRows) {
				var status, resolvedBy string
				var resolvedDecision sql.NullString
				resolutionErr := ftx.QueryRowContext(finCtx, `
					SELECT status, decision, resolved_by FROM proxy_interactions WHERE id = ? AND session_id = ?
				`, interID, sessID).Scan(&status, &resolvedDecision, &resolvedBy)
				if resolutionErr == nil && status == "resolved" && resolvedDecision.Valid &&
					interactionResolvedDecisionMatches(storedDecision, nativeOptID, nativeOptsNull.String, resolvedDecision.String) &&
					(resolvedBy == "auto" || resolvedBy == actor.CallerID) {
					providerResolved = true
				} else if resolutionErr != nil {
					finErr = fmt.Errorf("interaction reservation missing or closed before finalization: %w", resolutionErr)
				} else {
					finErr = errors.New("interaction was closed by a different decision or actor before finalization")
				}
			} else {
				finErr = fmt.Errorf("interaction reservation lookup before finalization failed: %w", qErr)
			}
		} else {
			curExp, validExp := parseStrictCanonicalUTC(curResAt.String)
			if !curResAt.Valid || !validExp || !curExp.After(finNowTime) {
				finErr = errors.New("interaction lease expired or has malformed resolved_at before finalization")
			}
		}
		if finErr == nil && ledState != nil {
			finErr = d.ledger.CompleteWithTokenTx(finCtx, ftx, ledState.callerID, ledState.idempotencyKey, ledState.leaseToken, okToolRes)
		}
		if finErr == nil && !providerResolved {
			res, uErr := ftx.ExecContext(finCtx, `
				UPDATE proxy_interactions
				SET status = 'resolved', decision = ?, answers_json = ?, resolved_by = ?, resolved_at = ?, revision = revision + 1
				WHERE id = ? AND session_id = ? AND status = 'resolving' AND revision = ? AND resolved_by = ? AND resolved_at = ?
			`, storedDecision, answersJSON, actor.CallerID, finNow, interID, sessID, rev, execFence, curResAt.String)
			if uErr != nil {
				finErr = uErr
			} else if n, raErr := res.RowsAffected(); raErr != nil || n != 1 {
				finErr = fmt.Errorf("interaction finalization affected %d rows", n)
			}
		}
		if finErr == nil {
			delRes, dErr := ftx.ExecContext(finCtx, `DELETE FROM config WHERE key = ? AND value = ?`, dispatchKey, dispRaw)
			if dErr != nil {
				finErr = dErr
			} else if n, raErr := delRes.RowsAffected(); raErr != nil || n != 1 {
				finErr = fmt.Errorf("delete dispatch marker affected %d rows", n)
			}
		}
		if finErr == nil {
			finErr = ftx.Commit()
		} else {
			_ = ftx.Rollback()
		}
		d.writeMu.Unlock()

		if finErr != nil {
			// R14-P1-6 & R15-P1-3: Finalization rolled back without a ledger commit.
			// ALWAYS suppress separate ledger completion after
			// confirmed runtime execution, try upgrading dispatchKey -> "executed", and if that fails/is
			// ignored persist checked secondary marker (retaining globalExecutedProvenance on double fault)!
			if ledState != nil {
				ledState.skipSeparateComplete = true
			}
			d.writeMu.Lock()
			updRes, updErr := d.db.Writer().ExecContext(finCtx, `
				UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?
			`, execRaw, dispatchKey, dispRaw)
			upgraded := updErr == nil && func() bool { n, raErr := updRes.RowsAffected(); return raErr == nil && n == 1 }()
			d.writeMu.Unlock()
			if !upgraded {
				if secErr := persistSecondaryExecMarker(execRaw); secErr != nil {
					return errResult(reqID, ErrCodeUnknownOutcome,
						fmt.Sprintf("provider runtime executed but atomic SQLite finalization failed (%v) and secondary provenance persistence failed (%v)", finErr, secErr))
				}
			}
			return errResult(reqID, ErrCodeUnknownOutcome, "provider runtime executed but atomic SQLite finalization failed: "+finErr.Error())
		}

		if ledState != nil {
			ledState.committed = true
			d.ledger.ClearActiveToken(ledState.callerID, ledState.idempotencyKey)
		}
		globalInteractionMu.Lock()
		delete(globalExecutedInteractions, execKey)
		globalInteractionMu.Unlock()
		d.publishSessionUpdated(sessID)
		return okToolRes
	}
	return errResult(reqID, ErrCodeInvalidArgument, "unsupported interaction method")
}

func interactionResolvedDecisionMatches(storedDecision, nativeOptionID, rawOptions, actual string) bool {
	if actual == storedDecision {
		return true
	}
	if nativeOptionID == "" {
		return false
	}
	var options []struct {
		ID       string `json:"id"`
		OptionID string `json:"optionId"`
		Kind     string `json:"kind"`
	}
	if json.Unmarshal([]byte(rawOptions), &options) != nil {
		return false
	}
	kind := ""
	for _, option := range options {
		id := option.OptionID
		if id == "" {
			id = option.ID
		}
		if id == nativeOptionID {
			kind = option.Kind
			break
		}
	}
	if kind == "" {
		switch nativeOptionID {
		case "acceptForSession", "grantForSession", "allow_always":
			kind = "allow_always"
		case "accept", "grantForTurn", "allow_once":
			kind = "allow_once"
		case "decline", "deny", "reject_once", "reject_always", "cancel":
			kind = "reject_once"
		}
	}
	switch kind {
	case "allow_once":
		return actual == "allow_once"
	case "allow_always":
		return actual == "allow_session"
	case "reject_once", "reject_always":
		return actual == "decline"
	default:
		return false
	}
}

// extractUniqueStringList parses an array of non-empty strings from a metadata field.
func extractStringSet(raw any) (map[string]bool, error) {
	arr, ok := raw.([]any)
	if !ok {
		return nil, errors.New("expected array of strings")
	}
	out := make(map[string]bool, len(arr))
	for _, el := range arr {
		s, ok := el.(string)
		if !ok || strings.TrimSpace(s) == "" {
			return nil, errors.New("expected non-empty string element")
		}
		out[strings.TrimSpace(s)] = true
	}
	return out, nil
}

func stringSetsEqual(a, b map[string]bool) bool {
	if len(a) != len(b) {
		return false
	}
	for k := range a {
		if !b[k] {
			return false
		}
	}
	return true
}

func trimRFC8259Space(s string) string {
	return strings.Trim(s, " \t\r\n")
}

// decodeStrictJSONMapUseNumber parses a single RFC-8259 JSON object with UseNumber() (so numeric
// overflow like -1e999/1e999 parses matching V8 JSON.parse) while strictly rejecting trailing
// tokens and non-RFC-8259 whitespace such as BOM, \v, \f, or NBSP (R13-P2-1, R14-P1-1).
func decodeStrictJSONMapUseNumber(raw string) (map[string]any, error) {
	if !json.Valid([]byte(raw)) {
		return nil, errors.New("invalid JSON syntax or trailing tokens")
	}
	var obj map[string]any
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&obj); err != nil {
		return nil, err
	}
	if _, eofErr := dec.Token(); !errors.Is(eofErr, io.EOF) {
		return nil, errors.New("unexpected trailing JSON token")
	}
	return obj, nil
}

// allowedDecisionsForInteraction derives exact advertised allowed decisions from the
// interaction category and subject_json matching TS packages/host/src/tool/projections.ts:43-51,
// rejecting conflicting metadata aliases (scopeOptions vs scope_options, planActions vs plan_actions) (P0-2, P0-5, R14-P1-1).
func allowedDecisionsForInteraction(category, subjectJSON string) (map[string]bool, error) {
	var subj map[string]any
	if trimRFC8259Space(subjectJSON) != "" {
		parsed, err := decodeStrictJSONMapUseNumber(subjectJSON)
		if err != nil {
			return nil, fmt.Errorf("malformed subject_json: %w", err)
		}
		subj = parsed
	}
	switch category {
	case "exit_plan_mode":
		if subj != nil {
			rawCamel, hasCamel := subj["planActions"]
			rawSnake, hasSnake := subj["plan_actions"]
			var setCamel, setSnake map[string]bool
			var err error
			if hasCamel {
				if setCamel, err = extractStringSet(rawCamel); err != nil {
					return nil, fmt.Errorf("invalid planActions: %w", err)
				}
			}
			if hasSnake {
				if setSnake, err = extractStringSet(rawSnake); err != nil {
					return nil, fmt.Errorf("invalid plan_actions: %w", err)
				}
			}
			if hasCamel && hasSnake && !stringSetsEqual(setCamel, setSnake) {
				return nil, errors.New("conflicting planActions and plan_actions metadata")
			}
			if hasCamel && len(setCamel) > 0 {
				return setCamel, nil
			}
			if hasSnake && len(setSnake) > 0 {
				return setSnake, nil
			}
		}
		return map[string]bool{
			"accept_with_auto": true,
			"accept_with_ask":  true,
			"keep_planning":    true,
		}, nil
	default:
		// Default approvals ONLY allow allow_once + decline; allow_session is ONLY permitted
		// if scopeOptions explicitly advertises "session" (with no conflicting alias!).
		out := map[string]bool{
			"allow_once": true,
			"decline":    true,
		}
		if subj != nil {
			rawCamel, hasCamel := subj["scopeOptions"]
			rawSnake, hasSnake := subj["scope_options"]
			var setCamel, setSnake map[string]bool
			var err error
			if hasCamel {
				if setCamel, err = extractStringSet(rawCamel); err != nil {
					return nil, fmt.Errorf("invalid scopeOptions: %w", err)
				}
			}
			if hasSnake {
				if setSnake, err = extractStringSet(rawSnake); err != nil {
					return nil, fmt.Errorf("invalid scope_options: %w", err)
				}
			}
			if hasCamel && hasSnake && !stringSetsEqual(setCamel, setSnake) {
				return nil, errors.New("conflicting scopeOptions and scope_options metadata")
			}
			active := setCamel
			if !hasCamel {
				active = setSnake
			}
			if active["session"] {
				out["allow_session"] = true
			}
		}
		return out, nil
	}
}

// validateInteractionAnswers strictly validates question AND input answers against advertised
// schema in subject_json matching TS packages/host/src/tool/service.ts:144-189:
// - runs BEFORE native dispatch (enforcing required inputs on native submit while permitting cancelInputOptionalActions)
// - enforces canonical question key (rejecting duplicate answers via alias keys for one question)
// - enforces single-select (exactly 1 string) vs multi-select cardinality on questions
// - enforces required/type (boolean, multi_select, string) and choice `value` (NOT label!) on inputs
// - rejects extraneous/unrelated answer keys not declared in questions or inputs (P0-1 R6, P0-2 R5).
// jsTruthy implements ECMA-262 ToBoolean semantics for JSON-decoded values (R10-P0-3).
func jsTruthy(v any) bool {
	if v == nil {
		return false
	}
	switch tv := v.(type) {
	case bool:
		return tv
	case float64:
		return tv != 0 && !math.IsNaN(tv)
	case int:
		return tv != 0
	case int64:
		return tv != 0
	case string:
		return tv != ""
	case json.Number:
		f, err := tv.Float64()
		if err != nil {
			// R13-P2-1: Overflow to +/-Infinity (-1e999 / 1e999) is truthy in ECMA-262; underflow to 0 is falsy!
			return errors.Is(err, strconv.ErrRange) && math.IsInf(f, 0)
		}
		return f != 0 && !math.IsNaN(f)
	default:
		// Objects and arrays are ALWAYS truthy in JS (even [] and {}).
		return true
	}
}

// isECMAWhitespace matches exact ECMAScript StrWhiteSpace (WhiteSpace | LineTerminator) per ECMA-262 §7.1.4.1.1:
// includes BOM/ZWNBSP (\uFEFF), LS (\u2028), PS (\u2029), NBSP (\u00A0), and all Unicode Space_Separator (Zs),
// while excluding non-ECMAScript whitespace such as NEL (\u0085) (R12-P0-3).
func isECMAWhitespace(r rune) bool {
	switch r {
	case '\u0009', '\u000A', '\u000B', '\u000C', '\u000D',
		'\u0020', '\u00A0', '\u1680',
		'\u2000', '\u2001', '\u2002', '\u2003', '\u2004', '\u2005',
		'\u2006', '\u2007', '\u2008', '\u2009', '\u200A',
		'\u2028', '\u2029', '\u202F', '\u205F', '\u3000', '\uFEFF':
		return true
	default:
		return false
	}
}

// jsStringGreaterThanZero evaluates exact ECMA-262 `ToNumber(s) > 0` for a string without
// accepting Go strconv.ParseFloat extensions (`_`, `inf`, `0x...p...`, `\u0085`) and properly
// handling overflow (`"1e999"`, oversized `0x`/`0b`/`0o`) as `+Infinity > 0` (R12-P0-3).
func jsStringGreaterThanZero(raw string) bool {
	s := strings.TrimFunc(raw, isECMAWhitespace)
	if s == "" {
		return false
	}
	if s == "Infinity" || s == "+Infinity" {
		return true
	}
	if s == "-Infinity" {
		return false
	}
	// Exact prefixed integer literals: 0x/0X, 0b/0B, 0o/0O (NO sign, NO underscores, NO exponent).
	if len(s) >= 3 && s[0] == '0' {
		switch s[1] {
		case 'x', 'X':
			nonZero := false
			for i := 2; i < len(s); i++ {
				c := s[i]
				if (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F') {
					if c != '0' {
						nonZero = true
					}
				} else {
					return false
				}
			}
			return nonZero
		case 'b', 'B':
			nonZero := false
			for i := 2; i < len(s); i++ {
				c := s[i]
				if c == '0' || c == '1' {
					if c == '1' {
						nonZero = true
					}
				} else {
					return false
				}
			}
			return nonZero
		case 'o', 'O':
			nonZero := false
			for i := 2; i < len(s); i++ {
				c := s[i]
				if c >= '0' && c <= '7' {
					if c != '0' {
						nonZero = true
					}
				} else {
					return false
				}
			}
			return nonZero
		}
	}
	// Exact ECMA-262 StrDecimalLiteral: [+-]? ( Digits ('.' Digits?)? | '.' Digits ) ( [eE] [+-]? Digits )?
	idx := 0
	neg := false
	if s[idx] == '+' {
		idx++
	} else if s[idx] == '-' {
		neg = true
		idx++
	}
	if idx >= len(s) {
		return false
	}
	intStart := idx
	nonZeroMantissa := false
	for idx < len(s) && s[idx] >= '0' && s[idx] <= '9' {
		if s[idx] != '0' {
			nonZeroMantissa = true
		}
		idx++
	}
	intDigits := idx - intStart
	fracDigits := 0
	if idx < len(s) && s[idx] == '.' {
		idx++
		fracStart := idx
		for idx < len(s) && s[idx] >= '0' && s[idx] <= '9' {
			if s[idx] != '0' {
				nonZeroMantissa = true
			}
			idx++
		}
		fracDigits = idx - fracStart
	}
	if intDigits == 0 && fracDigits == 0 {
		return false
	}
	if idx < len(s) && (s[idx] == 'e' || s[idx] == 'E') {
		idx++
		if idx < len(s) && (s[idx] == '+' || s[idx] == '-') {
			idx++
		}
		expStart := idx
		for idx < len(s) && s[idx] >= '0' && s[idx] <= '9' {
			idx++
		}
		if idx == expStart {
			return false
		}
	}
	if idx != len(s) {
		return false
	}
	if neg || !nonZeroMantissa {
		return false
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil {
		if errors.Is(err, strconv.ErrRange) && math.IsInf(f, 1) {
			return true
		}
		return false
	}
	return f > 0
}

// jsArrayToString implements ECMA-262 Array.prototype.toString() (`arr.join(",")`) iteratively
// with O(1) fast unwrapping of nested single-element arrays and an explicit stack (no artificial
// 64-level recursion limit, matching V8 for 66+ level nested arrays), returning threw=true if any
// object with a non-callable own `toString` throws TypeError (R12-P0-3, R13-P2-1).
func jsArrayToString(arr []any) (string, bool) {
	cur := arr
	for len(cur) == 1 {
		sub, ok := cur[0].([]any)
		if !ok {
			break
		}
		cur = sub
	}
	type frame struct {
		elems []any
		idx   int
		parts []string
	}
	stack := []frame{{elems: cur, idx: 0, parts: make([]string, 0, len(cur))}}
	for len(stack) > 0 {
		top := &stack[len(stack)-1]
		if top.idx >= len(top.elems) {
			joined := strings.Join(top.parts, ",")
			stack = stack[:len(stack)-1]
			if len(stack) == 0 {
				return joined, false
			}
			parent := &stack[len(stack)-1]
			parent.parts = append(parent.parts, joined)
			continue
		}
		el := top.elems[top.idx]
		top.idx++
		switch tv := el.(type) {
		case nil:
			top.parts = append(top.parts, "")
		case bool:
			if tv {
				top.parts = append(top.parts, "true")
			} else {
				top.parts = append(top.parts, "false")
			}
		case float64:
			top.parts = append(top.parts, strconv.FormatFloat(tv, 'g', -1, 64))
		case int:
			top.parts = append(top.parts, strconv.Itoa(tv))
		case int64:
			top.parts = append(top.parts, strconv.FormatInt(tv, 10))
		case json.Number:
			top.parts = append(top.parts, tv.String())
		case string:
			top.parts = append(top.parts, tv)
		case []any:
			sub := tv
			for len(sub) == 1 {
				next, ok := sub[0].([]any)
				if !ok {
					break
				}
				sub = next
			}
			stack = append(stack, frame{elems: sub, idx: 0, parts: make([]string, 0, len(sub))})
		case map[string]any:
			if _, hasToString := tv["toString"]; hasToString {
				return "", true
			}
			top.parts = append(top.parts, "[object Object]")
		default:
			top.parts = append(top.parts, "")
		}
	}
	return "", false
}

// jsGreaterThanZero implements exact ECMA-262 relational `v > 0` (`ToPrimitive` -> `ToNumber` > 0)
// for JSON-decoded values, returning (gtZero, threwTypeError) (R11-P0-3, R12-P0-3, R13-P2-1).
func jsGreaterThanZero(v any) (bool, bool) {
	if v == nil {
		return false, false
	}
	switch tv := v.(type) {
	case bool:
		return tv, false
	case float64:
		return tv > 0, false
	case int:
		return tv > 0, false
	case int64:
		return tv > 0, false
	case json.Number:
		return jsStringGreaterThanZero(tv.String()), false
	case string:
		return jsStringGreaterThanZero(tv), false
	case []any:
		s, threw := jsArrayToString(tv)
		if threw {
			return false, true
		}
		return jsStringGreaterThanZero(s), false
	case map[string]any:
		// Any own JSON `toString` property is non-callable while `valueOf` never yields a primitive -> TypeError!
		if _, hasToString := tv["toString"]; hasToString {
			return false, true
		}
		return false, false
	default:
		return false, false
	}
}

func validateInteractionAnswers(subjectJSON string, answers map[string]any, hasAnswers bool, optionID string, requireNonEmptyWhenNoSchema bool) error {
	if trimRFC8259Space(subjectJSON) == "" {
		if requireNonEmptyWhenNoSchema {
			if !hasAnswers || len(answers) == 0 {
				return errors.New("question interaction requires non-empty answers")
			}
			for k, v := range answers {
				if strings.TrimSpace(k) == "" || !answerValueNonEmpty(v) {
					return fmt.Errorf("answer for %q must be non-empty", k)
				}
			}
			return nil
		}
		// R10-P0-3: Match TS service.ts:144-189 — schema-less interactions with no questions/inputs accept extra answers!
		return nil
	}
	// R13-P2-1 & R14-P1-1: Decode with UseNumber() + strict RFC-8259 + EOF verification so numeric
	// overflow (-1e999/1e999) matches V8 JSON.parse AND trailing tokens / non-RFC-8259 whitespace are rejected!
	subj, err := decodeStrictJSONMapUseNumber(subjectJSON)
	if err != nil {
		return fmt.Errorf("malformed question subject_json: %w", err)
	}

	valuesOptional := false
	if optionID != "" {
		if rawCancel, ok := subj["cancelInputOptionalActions"].([]any); ok {
			for _, el := range rawCancel {
				if s, ok := el.(string); ok && s == optionID {
					valuesOptional = true
					break
				}
			}
		}
	}

	rawQs, hasQs := subj["questions"]
	rawInputs, hasInputs := subj["inputs"]
	var qList, inputList []any
	if hasQs && rawQs != nil {
		if arr, ok := rawQs.([]any); ok {
			qList = arr
		}
	}
	if hasInputs && rawInputs != nil {
		if arr, ok := rawInputs.([]any); ok {
			inputList = arr
		}
	}
	if len(qList) == 0 && len(inputList) == 0 {
		if requireNonEmptyWhenNoSchema {
			if !hasAnswers || len(answers) == 0 {
				return errors.New("question interaction requires non-empty answers")
			}
			for k, v := range answers {
				if strings.TrimSpace(k) == "" || !answerValueNonEmpty(v) {
					return fmt.Errorf("answer for %q must be non-empty", k)
				}
			}
			return nil
		}
		// R10-P0-3: Match TS service.ts:144-189 — schema-less interactions with no questions/inputs accept extra answers!
		return nil
	}

	// R10-P0-3 & R9-P0-3: Exact 1:1 parity with TS origin/release/0.7.9:packages/host/src/tool/service.ts:144-189:
	// - canonical question key is ONLY `question` (NO id/header fallback!)
	// - cardinality uses ECMA-262 truthiness (`jsTruthy`) on `multiSelect` ONLY
	// - question options MUST be objects with string `label` (NO scalar string fallback, non-array options rejected!)
	// - input choices MUST be objects with string `value` (NO scalar string fallback, non-array choices rejected!)
	// - `input.required` uses ECMA-262 truthiness (`jsTruthy`)
	// - `input.choices` membership enforced across ALL input types (including boolean!)
	for i, rawQ := range qList {
		qm, ok := rawQ.(map[string]any)
		if !ok || qm == nil {
			return fmt.Errorf("malformed questions[%d] schema", i)
		}
		// R10-P0-3(b): Require canonical `question` field ONLY — NO id/header alias fallback!
		qKey, hasQKey := qm["question"].(string)
		if !hasQKey {
			if valuesOptional {
				continue
			}
			return fmt.Errorf("Missing answer: undefined")
		}

		ans, exists := answers[qKey]
		if !exists {
			if valuesOptional {
				continue
			}
			return fmt.Errorf("Missing answer: %s", qKey)
		}
		var selected []any
		switch av := ans.(type) {
		case []any:
			selected = av
		case []string:
			selected = make([]any, len(av))
			for j, s := range av {
				selected[j] = s
			}
		default:
			selected = []any{ans}
		}
		selectedStrs := make([]string, len(selected))
		for j, el := range selected {
			s, ok := el.(string)
			if !ok {
				return fmt.Errorf("Invalid answer type: %s", qKey)
			}
			selectedStrs[j] = s
		}
		// R10-P0-3(e): Match JS truthiness on `multiSelect` (truthy non-booleans like 1 or "yes" are truthy!).
		if !jsTruthy(qm["multiSelect"]) && len(selectedStrs) != 1 {
			return fmt.Errorf("Choose one answer: %s", qKey)
		}
		// R10-P0-3(a): Question options MUST be an array of objects with string `label` (NO scalar string fallback!).
		rawOpts, okOpts := qm["options"].([]any)
		if !okOpts {
			return fmt.Errorf("malformed options list for question: %s", qKey)
		}
		allowed := map[string]bool{}
		for _, ro := range rawOpts {
			// R11-P0-3: Match TS `question.options.map(option => option.label)` — null element throws TypeError!
			if ro == nil {
				return fmt.Errorf("malformed null option in question: %s", qKey)
			}
			if ov, ok := ro.(map[string]any); ok {
				if s, ok := ov["label"].(string); ok {
					allowed[s] = true
				}
			}
		}
		for _, val := range selectedStrs {
			if !allowed[val] {
				return fmt.Errorf("Answer is not an advertised option: %s", qKey)
			}
		}
	}

	for i, rawIn := range inputList {
		im, ok := rawIn.(map[string]any)
		if !ok || im == nil {
			return fmt.Errorf("malformed inputs[%d] schema", i)
		}
		id, hasID := im["id"].(string)
		label, _ := im["label"].(string)
		if label == "" {
			label = id
		}
		typ, _ := im["type"].(string)
		reqFlag := jsTruthy(im["required"])

		var ans any
		var exists bool
		if hasID {
			ans, exists = answers[id]
		}
		if !exists {
			if reqFlag && !valuesOptional {
				return fmt.Errorf("Missing answer: %s", label)
			}
			continue
		}
		switch typ {
		case "boolean":
			if _, ok := ans.(bool); !ok {
				return fmt.Errorf("%s requires a boolean", label)
			}
		case "multi_select":
			switch av := ans.(type) {
			case []any:
				for _, el := range av {
					if _, ok := el.(string); !ok {
						return fmt.Errorf("%s requires multiple choices", label)
					}
				}
			case []string:
				// valid string slice
			default:
				return fmt.Errorf("%s requires multiple choices", label)
			}
		default:
			if _, ok := ans.(string); !ok {
				return fmt.Errorf("%s requires one string value", label)
			}
		}
		// R10-P0-3 & R11-P0-3 (TS service.ts:181-187):
		// Exact ECMA-262 evaluation of `if (input.choices && input.choices.length > 0)`:
		// - falsy (`null`, `false`, `0`, `""`), `true`, numbers, empty `[]`, and objects with `!(length > 0)` (including `{}`) skip the check!
		// - non-empty strings or objects with `length > 0` enter the check and throw TypeError on `.map(...)` -> reject!
		// - non-empty arrays iterate elements: ANY `null` element throws TypeError on `choice.value` -> reject!
		// - non-null object elements contribute string `value` ONLY (NO scalar string fallback!).
		if rawChVal, hasChKey := im["choices"]; hasChKey && jsTruthy(rawChVal) {
			var rawCh []any
			switch ch := rawChVal.(type) {
			case []any:
				if len(ch) > 0 {
					rawCh = ch
				}
			case string:
				if len(ch) > 0 {
					return fmt.Errorf("%s has malformed choices", label)
				}
			case map[string]any:
				if lv, hasLen := ch["length"]; hasLen {
					if gt, threw := jsGreaterThanZero(lv); gt || threw {
						return fmt.Errorf("%s has malformed choices", label)
					}
				}
			default:
				// true or non-zero number: (.length === undefined), !(undefined > 0) -> JS skips check!
			}
			if len(rawCh) > 0 {
				allowed := map[string]bool{}
				for _, rc := range rawCh {
					if rc == nil {
						return fmt.Errorf("%s has malformed null choice", label)
					}
					if cv, ok := rc.(map[string]any); ok {
						if s, ok := cv["value"].(string); ok {
							allowed[s] = true
						}
					}
				}
				var selected []any
				switch av := ans.(type) {
				case []any:
					selected = av
				case []string:
					selected = make([]any, len(av))
					for j, s := range av {
						selected[j] = s
					}
				default:
					selected = []any{ans}
				}
				for _, el := range selected {
					s, ok := el.(string)
					if !ok || !allowed[s] {
						return fmt.Errorf("%s must use an advertised choice", label)
					}
				}
			}
		}
	}
	return nil
}

func answerValueNonEmpty(v any) bool {
	switch tv := v.(type) {
	case bool:
		return true
	case string:
		return strings.TrimSpace(tv) != ""
	case []any:
		if len(tv) == 0 {
			return false
		}
		for _, el := range tv {
			s, ok := el.(string)
			if !ok || strings.TrimSpace(s) == "" {
				return false
			}
		}
		return true
	case []string:
		if len(tv) == 0 {
			return false
		}
		for _, s := range tv {
			if strings.TrimSpace(s) == "" {
				return false
			}
		}
		return true
	default:
		return false
	}
}

func parseAdvertisedOptionIDsStrict(raw string) (map[string]bool, error) {
	out := map[string]bool{}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "null" {
		return out, nil
	}
	var list []any
	if err := json.Unmarshal([]byte(trimmed), &list); err != nil {
		return nil, fmt.Errorf("expected JSON array: %w", err)
	}
	for i, elem := range list {
		item, ok := elem.(map[string]any)
		if !ok || item == nil {
			return nil, fmt.Errorf("native_options[%d] must be an object", i)
		}
		var optID string
		if rawID, has := item["optionId"]; has {
			s, ok := rawID.(string)
			if !ok || strings.TrimSpace(s) == "" {
				return nil, fmt.Errorf("native_options[%d].optionId must be a non-empty string", i)
			}
			optID = s
		} else if rawID, has := item["id"]; has {
			s, ok := rawID.(string)
			if !ok || strings.TrimSpace(s) == "" {
				return nil, fmt.Errorf("native_options[%d].id must be a non-empty string", i)
			}
			optID = s
		} else {
			return nil, fmt.Errorf("native_options[%d] missing optionId/id", i)
		}
		out[optID] = true
	}
	return out, nil
}

// --- 7. PA (18 methods) ---

func (d *Dispatcher) execPA(ctx context.Context, actor Actor, reqID, method string, params map[string]any) ToolResult {
	if d.pa == nil {
		return errResult(reqID, ErrCodeExecutorNotReady, "PA engine is not configured")
	}

	if method == "pa.progress" {
		res, err := d.pa.RecordProgress(ctx, actor.SessionID, strParam(params, "note"))
		if err != nil {
			return mapPAError(reqID, err)
		}
		return okResult(reqID, res)
	}

	botID := actor.BotID
	if botID == "" && actor.SessionID != "" {
		if bot, err := d.pa.GetBotBySessionID(ctx, actor.SessionID); err == nil {
			botID = bot.ID
		}
	}
	if botID == "" {
		return errResult(reqID, ErrCodePermissionDenied, "caller session is not bound to an active PA bot")
	}

	// P0-1: Fail closed if persisted active turn origin or actor scope is unreadable/malformed!
	effectiveOrigin, origErr := d.pa.ActiveTurnOriginChecked(ctx, botID)
	if origErr != nil {
		return errResult(reqID, ErrCodePermissionDenied, origErr.Error())
	}
	if actor.SearchScope != pa.SearchScopeDM && actor.SearchScope != pa.SearchScopeChannel {
		return errResult(reqID, ErrCodePermissionDenied, "caller credential has invalid authorization scope")
	}
	if actor.SearchScope == pa.SearchScopeChannel {
		if effectiveOrigin.Scope != pa.SearchScopeChannel {
			effectiveOrigin = pa.TurnOrigin{Scope: pa.SearchScopeChannel}
		}
	}

	if result, handled := d.execPAExpansion(ctx, actor, reqID, method, params, botID, effectiveOrigin); handled {
		return result
	}

	switch method {
	case "pa.routes":
		cands, err := d.pa.SelectRoutes(ctx, botID, pa.RouteRequest{
			Difficulty:           strParam(params, "difficulty"),
			AgentID:              strParam(params, "agent_id"),
			Model:                strParam(params, "model"),
			Effort:               strParam(params, "effort"),
			RequiredCapabilities: strSliceParam(params, "required_capabilities"),
			DeadlineAt:           strParam(params, "deadline_at"),
			EstimatedMinutes:     intParam(params, "estimated_minutes", 0),
		})
		if err != nil {
			return mapPAError(reqID, err)
		}
		return okResult(reqID, map[string]any{"candidates": cands})

	case "pa.status":
		res, err := d.pa.GetStatus(ctx, botID, pa.StatusRequest{
			Mode:         strParam(params, "mode"),
			DetailID:     strParam(params, "detail_id"),
			Cursor:       strParam(params, "cursor"),
			CallerOrigin: &effectiveOrigin,
		})
		if err != nil {
			return mapPAError(reqID, err)
		}
		return okResult(reqID, res)

	case "pa.delegate":
		var stepStr string
		if rawStep, ok := params["step"]; ok && rawStep != nil {
			stepStr = fmt.Sprint(rawStep)
		}
		res, err := d.pa.Delegate(ctx, botID, pa.DelegateRequest{
			RouteRequest: pa.RouteRequest{
				Difficulty:           strParam(params, "difficulty"),
				AgentID:              strParam(params, "agent_id"),
				Model:                strParam(params, "model"),
				Effort:               strParam(params, "effort"),
				RequiredCapabilities: strSliceParam(params, "required_capabilities"),
				DeadlineAt:           strParam(params, "deadline_at"),
				EstimatedMinutes:     intParam(params, "estimated_minutes", 0),
			},
			Title:        strParam(params, "title"),
			Spec:         strParam(params, "spec"),
			Reason:       strParam(params, "reason"),
			JobID:        strParam(params, "job_id"),
			RootID:       strParam(params, "root_id"),
			Step:         stepStr,
			CallerOrigin: &effectiveOrigin,
		})
		if err != nil {
			return mapPAError(reqID, err)
		}
		return okResult(reqID, res)

	case "pa.connectors.list":
		if d.conn == nil {
			return errResult(reqID, ErrCodeExecutorNotReady, "connector service unavailable")
		}
		bindings, err := d.conn.ListBindings(ctx, botID)
		if err != nil {
			return mapConnectorError(reqID, err)
		}
		return okResult(reqID, map[string]any{"bindings": bindings})

	case "pa.connectors.create":
		if d.conn == nil {
			return errResult(reqID, ErrCodeExecutorNotReady, "connector service unavailable")
		}
		var wakePtr *bool
		if v, ok := params["wake"].(bool); ok {
			wakePtr = &v
		}
		res, err := d.conn.CreateBinding(ctx, botID, connector.CreateBindingRequest{
			Name:        strParam(params, "name"),
			Description: strParam(params, "description"),
			Wake:        wakePtr,
		})
		if err != nil {
			return mapConnectorError(reqID, err)
		}
		return okResult(reqID, map[string]any{
			"binding":      res.Binding,
			"send_command": res.SendCommand,
			"example":      res.Example,
		})

	case "pa.connectors.rotate":
		if d.conn == nil {
			return errResult(reqID, ErrCodeExecutorNotReady, "connector service unavailable")
		}
		res, err := d.conn.RotateBinding(ctx, botID, strParam(params, "binding_id"))
		if err != nil {
			return mapConnectorError(reqID, err)
		}
		return okResult(reqID, map[string]any{
			"binding":      res.Binding,
			"send_command": res.SendCommand,
			"example":      res.Example,
		})

	case "pa.connectors.revoke":
		if d.conn == nil {
			return errResult(reqID, ErrCodeExecutorNotReady, "connector service unavailable")
		}
		revoked, err := d.conn.RevokeBinding(ctx, botID, strParam(params, "binding_id"))
		if err != nil {
			return mapConnectorError(reqID, err)
		}
		return okResult(reqID, map[string]any{"revoked": revoked})

	case "pa.deadline":
		res, err := d.pa.ScheduleDeadline(ctx, botID, pa.DeadlineRequest{
			DueAt:        strParam(params, "due_at"),
			Note:         strParam(params, "note"),
			AssignmentID: strParam(params, "assignment_id"),
			JobID:        strParam(params, "job_id"),
			CallerOrigin: &effectiveOrigin,
		})
		if err != nil {
			return mapPAError(reqID, err)
		}
		return okResult(reqID, res)

	case "pa.finish":
		job, err := d.pa.FinishWorkWithOrigin(ctx, botID, strParam(params, "job_id"), strParam(params, "summary"), strParam(params, "outcome"), &effectiveOrigin)
		if err != nil {
			return mapPAError(reqID, err)
		}
		return okResult(reqID, map[string]any{"job_id": job.ID, "status": job.Status})

	case "pa.work":
		job, err := d.pa.OpenWorkWithOrigin(ctx, botID, strParam(params, "title"), strParam(params, "goal"), &effectiveOrigin)
		if err != nil {
			return mapPAError(reqID, err)
		}
		return okResult(reqID, map[string]any{"job_id": job.ID, "status": job.Status})

	case "pa.ask":
		res, err := d.pa.AskOwner(ctx, botID, pa.AskRequest{
			Question:      strParam(params, "question"),
			Options:       strSliceParam(params, "options"),
			JobID:         strParam(params, "job_id"),
			SessionID:     strParam(params, "session_id"),
			InteractionID: strParam(params, "interaction_id"),
			CallerOrigin:  &effectiveOrigin,
		})
		if err != nil {
			return mapPAError(reqID, err)
		}
		return okResult(reqID, res)

	case "pa.search":
		scopeParam := strParam(params, "scope")
		orig, verified, oErr := d.pa.VerifiedActiveOrigin(ctx, botID)
		if oErr != nil {
			return errResult(reqID, ErrCodePermissionDenied, oErr.Error())
		}
		if !verified || !validPAScope(orig.Scope) || !validPAScope(effectiveOrigin.Scope) {
			return errResult(reqID, ErrCodePermissionDenied, "pa.search requires a verified active turn origin")
		}
		res, err := d.pa.Search(ctx, botID, pa.SearchRequest{
			Query:        strParam(params, "query"),
			Scope:        scopeParam,
			Limit:        intParam(params, "limit", 10),
			CallerScope:  effectiveOrigin.Scope,
			CallerOrigin: &effectiveOrigin,
		})
		if err != nil {
			return mapPAError(reqID, err)
		}
		d.recordTurnMemorySearchHits(ctx, actor, orig, res)
		return okResult(reqID, res)

	case "pa.memory.read":
		orig, verified, oErr := d.pa.VerifiedActiveOrigin(ctx, botID)
		if oErr != nil || !verified || !validPAScope(orig.Scope) || !validPAScope(effectiveOrigin.Scope) {
			return errResult(reqID, ErrCodePermissionDenied, "pa.memory.read requires a verified active PA turn")
		}
		res, err := d.pa.ReadBotMemory(ctx, botID,
			strParam(params, "path"),
			intParam(params, "line", 1),
			intParam(params, "column", 0),
			intParam(params, "max_chars", pa.DefaultMemoryChars),
		)
		if err != nil {
			return mapPAError(reqID, err)
		}
		d.recordTurnMemoryRead(ctx, actor, orig)
		return okResult(reqID, res)

	case "pa.channel.read", "pa.channel.react", "pa.channel.reply", "pa.channel.post":
		liveOrigin, running, liveErr := d.pa.ActiveRunningTurnOrigin(ctx, botID)
		if liveErr != nil || !running {
			return errResult(reqID, ErrCodePermissionDenied, fmt.Sprintf("%s requires a live running PA turn", method))
		}
		if !validPAScope(actor.SearchScope) {
			return errResult(reqID, ErrCodePermissionDenied, "caller credential has an invalid IM scope")
		}
		if !validPAScope(liveOrigin.Scope) {
			return errResult(reqID, ErrCodePermissionDenied, "active PA turn has an invalid IM scope")
		}

		switch method {
		case "pa.channel.read":
			targetChannelID := strParam(params, "channel_id")
			if targetChannelID == "" {
				targetChannelID = liveOrigin.ChannelID
			}
			if targetChannelID != "" {
				if memErr := d.verifyBotChannelMembership(ctx, botID, targetChannelID); memErr != nil {
					return errResult(reqID, ErrCodePermissionDenied, memErr.Error())
				}
			}

		case "pa.channel.post":
			targetChannelID := strParam(params, "channel_id")
			if targetChannelID == "" {
				return errResult(reqID, ErrCodeInvalidArgument, "channel_id is required for pa.channel.post")
			}
			if memErr := d.verifyBotChannelMembership(ctx, botID, targetChannelID); memErr != nil {
				return errResult(reqID, ErrCodePermissionDenied, memErr.Error())
			}

		case "pa.channel.react":
			entryID := strParam(params, "entry_id")
			if memErr := d.verifyBotMessageMembership(ctx, botID, entryID); memErr != nil {
				return errResult(reqID, ErrCodePermissionDenied, memErr.Error())
			}

		case "pa.channel.reply":
			effectiveRoot := strParam(params, "root_id")
			if effectiveRoot == "" {
				effectiveRoot = liveOrigin.RootID
			}
			if effectiveRoot != "" {
				if memErr := d.verifyBotMessageMembership(ctx, botID, effectiveRoot); memErr != nil {
					return errResult(reqID, ErrCodePermissionDenied, memErr.Error())
				}
			}
		}
		ch := d.channel
		if ch == nil && d.pa != nil {
			ch = d.pa.Channel()
		}
		if ch == nil {
			return errResult(reqID, ErrCodeCapabilityNotSupported, "IM channel driver is not attached")
		}
		var out any
		var err error
		switch method {
		case "pa.channel.read":
			chID := strParam(params, "channel_id")
			if chID == "" {
				chID = liveOrigin.ChannelID
			}
			ep := strParam(params, "epoch")
			if ep == "" {
				ep = liveOrigin.Epoch
			}
			out, err = ch.ReadChannel(ctx, pa.ChannelReadRequest{
				BotID:     botID,
				ChannelID: chID,
				Epoch:     ep,
				RootID:    strParam(params, "root_id"),
				Cursor:    strParam(params, "cursor"),
				Around:    strParam(params, "around"),
				Limit:     intParam(params, "limit", 50),
			})
		case "pa.channel.react":
			out, err = ch.ReactEntry(ctx, pa.ChannelReactRequest{
				BotID:   botID,
				EntryID: strParam(params, "entry_id"),
				Emoji:   normalizeReactionEmoji(strParam(params, "emoji")),
				Present: boolParam(params, "present"),
			})
		case "pa.channel.reply":
			replyRoot := strParam(params, "root_id")
			if replyRoot == "" {
				replyRoot = liveOrigin.RootID
			}
			if replyRoot == "" {
				out, err = ch.PostChannel(ctx, pa.ChannelPostRequest{
					BotID:           botID,
					Text:            strParam(params, "text"),
					MentionedBotIDs: strSliceParam(params, "mentioned_bot_ids"),
				})
			} else {
				out, err = ch.ReplyChannel(ctx, pa.ChannelReplyRequest{
					BotID:           botID,
					Text:            strParam(params, "text"),
					RootID:          replyRoot,
					MentionedBotIDs: strSliceParam(params, "mentioned_bot_ids"),
					AlsoSend:        boolParam(params, "also_send"),
				})
			}
		case "pa.channel.post":
			out, err = ch.PostChannel(ctx, pa.ChannelPostRequest{
				BotID:           botID,
				ChannelID:       strParam(params, "channel_id"),
				Text:            strParam(params, "text"),
				MentionedBotIDs: strSliceParam(params, "mentioned_bot_ids"),
			})
		}
		if err != nil && method == "pa.channel.read" {
			return mapPAError(reqID, err)
		}
		if err != nil {
			return errResult(reqID, ErrCodeInternalError, err.Error())
		}
		if method == "pa.channel.reply" || method == "pa.channel.post" {
			d.recordOutboundIMReply(ctx, liveOrigin.TurnID, actor.SessionID, botID, out)
		}
		return okResult(reqID, out)
	}
	return errResult(reqID, ErrCodeInvalidArgument, "unsupported pa method")
}

// --- 8. Schedules (9 methods) ---

func (d *Dispatcher) execSchedule(ctx context.Context, actor Actor, reqID, method string, params map[string]any) ToolResult {
	if d.sched == nil {
		return errResult(reqID, ErrCodeExecutorNotReady, "schedule engine is not configured")
	}
	if actor.Kind != ActorInternalSession || actor.SessionID == "" {
		return errResult(reqID, ErrCodePermissionDenied, "schedule.* tools require an internal session caller")
	}
	if actor.Role == RolePAWorker {
		return errResult(reqID, ErrCodePermissionDenied, "PA worker sessions cannot call schedule.* methods")
	}

	switch method {
	case "schedule.preview":
		trig, err := parseTriggerParam(params["trigger"])
		if err != nil {
			return errResult(reqID, ErrCodeInvalidArgument, err.Error())
		}
		res, err := d.sched.Preview(schedule.PreviewRequest{
			Trigger:  trig,
			Timezone: strParam(params, "timezone"),
			After:    strParam(params, "after"),
			Limit:    intParam(params, "limit", 5),
		})
		if err != nil {
			return mapScheduleError(reqID, err)
		}
		return okResult(reqID, res)

	case "schedule.create":
		trig, err := parseTriggerParam(params["trigger"])
		if err != nil {
			d.logToolAccessAudit(ctx, actor, method, "denied", "invalid_trigger")
			return errResult(reqID, ErrCodeInvalidArgument, err.Error())
		}
		// confirmation_timeout_ms is deprecated and intentionally ignored; schedules are created directly.
		creator := actor.SessionID
		var target *schedule.ScheduleTarget
		if actor.BotID != "" {
			creator = actor.BotID
			target = &schedule.ScheduleTarget{Kind: "bot", BotID: actor.BotID}
		} else {
			target = &schedule.ScheduleTarget{Kind: "session", SessionID: actor.SessionID}
		}
		created, err := d.sched.Create(ctx, schedule.CreateScheduleRequest{
			CreatedBy:        creator,
			ControlSessionID: actor.SessionID,
			Target:           target,
			Name:             strParam(params, "name"),
			Prompt:           strParam(params, "prompt"),
			Trigger:          trig,
			Timezone:         strParam(params, "timezone"),
			MisfirePolicy:    strParam(params, "misfire_policy"),
		})
		if err != nil {
			res := mapScheduleError(reqID, err)
			denyReason := ErrCodeInternalError
			if res.Error != nil && res.Error.Code != "" {
				denyReason = res.Error.Code
			}
			d.logToolAccessAudit(ctx, actor, method, "error", denyReason)
			return res
		}
		d.logToolAccessAudit(ctx, actor, method, "allowed", "")
		d.logScheduleCreatedAudit(actor, created)
		return okResult(reqID, map[string]any{
			"schedule": created,
		})

	case "schedule.list":
		list, nextCursor, err := d.sched.List(ctx, schedule.ListFilter{
			Statuses:         strSliceParam(params, "status"),
			ControlSessionID: actor.SessionID,
			Limit:            intParam(params, "limit", 200),
			Cursor:           strParam(params, "cursor"),
		})
		if err != nil {
			return mapScheduleError(reqID, err)
		}
		var nc any
		if nextCursor != "" {
			nc = nextCursor
		}
		return okResult(reqID, map[string]any{"schedules": list, "next_cursor": nc})

	case "schedule.get":
		schedID := strParam(params, "schedule_id")
		s, err := d.sched.Get(ctx, schedID)
		if err != nil {
			return mapScheduleError(reqID, err)
		}
		if s.ControlSessionID != actor.SessionID {
			return errResult(reqID, ErrCodePermissionDenied, "schedule belongs to a different control session")
		}
		out := map[string]any{"schedule": s}
		if boolParam(params, "include_runs") {
			runs, _, _ := d.sched.ListRuns(ctx, schedID, "", 20)
			out["runs"] = runs
		}
		return okResult(reqID, out)

	case "schedule.update":
		schedID := strParam(params, "schedule_id")
		s, err := d.sched.Get(ctx, schedID)
		if err != nil {
			return mapScheduleError(reqID, err)
		}
		if s.ControlSessionID != actor.SessionID {
			return errResult(reqID, ErrCodePermissionDenied, "schedule belongs to a different control session")
		}
		expRev := intParam(params, "expected_revision", 0)
		req := schedule.UpdateScheduleRequest{ExpectedRevision: &expRev}
		if v, ok := params["name"].(string); ok {
			req.Name = &v
		}
		if v, ok := params["prompt"].(string); ok {
			req.Prompt = &v
		}
		if v, ok := params["timezone"].(string); ok {
			req.Timezone = &v
		}
		if v, ok := params["misfire_policy"].(string); ok {
			req.MisfirePolicy = &v
		}
		if rawTrig, ok := params["trigger"]; ok && rawTrig != nil {
			tr, err := parseTriggerParam(rawTrig)
			if err != nil {
				return errResult(reqID, ErrCodeInvalidArgument, err.Error())
			}
			req.Trigger = &tr
		}
		updated, err := d.sched.Update(ctx, schedID, req)
		if err != nil {
			return mapScheduleError(reqID, err)
		}
		return okResult(reqID, map[string]any{"schedule": updated})

	case "schedule.pause", "schedule.resume", "schedule.archive":
		schedID := strParam(params, "schedule_id")
		s, err := d.sched.Get(ctx, schedID)
		if err != nil {
			return mapScheduleError(reqID, err)
		}
		if s.ControlSessionID != actor.SessionID {
			return errResult(reqID, ErrCodePermissionDenied, "schedule belongs to a different control session")
		}
		var revPtr *int
		if r, has := optIntParam(params, "expected_revision"); has {
			revPtr = &r
		}
		var updated schedule.Schedule
		switch method {
		case "schedule.pause":
			updated, err = d.sched.Pause(ctx, schedID, revPtr)
		case "schedule.resume":
			updated, err = d.sched.Resume(ctx, schedID, revPtr)
		case "schedule.archive":
			updated, err = d.sched.Archive(ctx, schedID, revPtr)
		}
		if err != nil {
			return mapScheduleError(reqID, err)
		}
		return okResult(reqID, map[string]any{"schedule": updated})

	case "schedule.run_now":
		schedID := strParam(params, "schedule_id")
		s, err := d.sched.Get(ctx, schedID)
		if err != nil {
			return mapScheduleError(reqID, err)
		}
		if s.ControlSessionID != actor.SessionID {
			return errResult(reqID, ErrCodePermissionDenied, "schedule belongs to a different control session")
		}
		run, err := d.sched.RunNow(ctx, schedID)
		if err != nil {
			return mapScheduleError(reqID, err)
		}
		return okResult(reqID, map[string]any{"run": run})
	}
	return errResult(reqID, ErrCodeInvalidArgument, "unsupported schedule method")
}

// --- Helpers ---

func (d *Dispatcher) mergeSessionConfigJSON(ctx context.Context, sessionID string, sessionPatch, turnPatch map[string]any) error {
	d.writeMu.Lock()
	defer d.writeMu.Unlock()
	tx, err := d.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	var curSessJSON, curTurnJSON sql.NullString
	if err := tx.QueryRowContext(ctx, `SELECT session_config_json, turn_config_json FROM sessions WHERE id = ?`, sessionID).Scan(&curSessJSON, &curTurnJSON); err != nil {
		return err
	}
	nextSessJSON := curSessJSON
	if sessionPatch != nil {
		merged := map[string]any{}
		if curSessJSON.Valid && curSessJSON.String != "" {
			_ = json.Unmarshal([]byte(curSessJSON.String), &merged)
		}
		for k, v := range sessionPatch {
			if v == nil {
				delete(merged, k)
			} else {
				merged[k] = v
			}
		}
		raw, mErr := json.Marshal(merged)
		if mErr != nil {
			return mErr
		}
		nextSessJSON = sql.NullString{String: string(raw), Valid: true}
	}
	nextTurnJSON := curTurnJSON
	if turnPatch != nil {
		merged := map[string]any{}
		if curTurnJSON.Valid && curTurnJSON.String != "" {
			_ = json.Unmarshal([]byte(curTurnJSON.String), &merged)
		}
		for k, v := range turnPatch {
			if v == nil {
				delete(merged, k)
			} else {
				merged[k] = v
			}
		}
		raw, mErr := json.Marshal(merged)
		if mErr != nil {
			return mErr
		}
		nextTurnJSON = sql.NullString{String: string(raw), Valid: true}
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE sessions SET session_config_json = ?, turn_config_json = ?, updated_at = datetime('now')
		WHERE id = ?
	`, nextSessJSON, nextTurnJSON, sessionID); err != nil {
		return err
	}
	return tx.Commit()
}

// endWithdrawnAssignments ends the assignments of messages that were taken out of a Worker's
// queue.
func (d *Dispatcher) endWithdrawnAssignments(ctx context.Context, sessionID string) {
	if d.pa != nil {
		_ = d.pa.SettleWorkerTurns(ctx, sessionID, "")
	}
}

func (d *Dispatcher) publishRequestAnswered(sessionID, interactionID string) {
	if d.bus != nil {
		d.bus.Publish(bus.Event{Topic: "approval:updated", SessionID: sessionID, Payload: interactionID, Timestamp: d.clock().UTC()})
	}
}

func (d *Dispatcher) publishSessionUpdated(sessionID string) {
	if d.bus == nil {
		return
	}
	d.bus.Publish(bus.Event{
		Topic:     "session:updated",
		SessionID: sessionID,
		Payload:   map[string]any{"session_id": sessionID},
		Timestamp: d.clock().UTC(),
	})
}

func (d *Dispatcher) getTaskRow(ctx context.Context, id string) (map[string]any, error) {
	row := d.db.Reader().QueryRowContext(ctx, `
		SELECT id, name, description, status, pinned, sort_order, created_at, updated_at FROM tasks WHERE id = ?
	`, id)
	return scanTaskRow(row)
}

func scanTaskRow(row interface{ Scan(...any) error }) (map[string]any, error) {
	var id, name, status, created, updated string
	var desc sql.NullString
	var pinned, sortOrder int
	if err := row.Scan(&id, &name, &desc, &status, &pinned, &sortOrder, &created, &updated); err != nil {
		return nil, err
	}
	var descVal any
	if desc.Valid {
		descVal = desc.String
	}
	return map[string]any{
		"id":          id,
		"name":        name,
		"description": descVal,
		"status":      status,
		"pinned":      pinned != 0,
		"sort_order":  sortOrder,
		"created_at":  created,
		"updated_at":  updated,
	}, nil
}

func (d *Dispatcher) listTaskSessionsWire(ctx context.Context, taskID string) []storage.SessionWire {
	all, err := d.db.Sessions().List(ctx, storage.SessionArchiveAll)
	if err != nil {
		return []storage.SessionWire{}
	}
	out := []storage.SessionWire{}
	for _, s := range all {
		if s.TaskID != nil && *s.TaskID == taskID {
			out = append(out, s.ToWire())
		}
	}
	return out
}

func (d *Dispatcher) listEventsForTurns(ctx context.Context, sessionID string, turnIDs []string) []map[string]any {
	if len(turnIDs) == 0 {
		return []map[string]any{}
	}
	ph := make([]string, len(turnIDs))
	args := make([]any, 0, len(turnIDs)+1)
	args = append(args, sessionID)
	for i, tid := range turnIDs {
		ph[i] = "?"
		args = append(args, tid)
	}
	rows, err := d.db.Reader().QueryContext(ctx, `
		SELECT id, turn_id, call_id, type, data, sequence, created_at
		FROM events
		WHERE session_id = ? AND turn_id IN (`+strings.Join(ph, ",")+`)
		ORDER BY sequence ASC
	`, args...)
	if err != nil {
		return []map[string]any{}
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, turnID, callID, typ, dataStr, created string
		var seq sql.NullInt64
		if err := rows.Scan(&id, &turnID, &callID, &typ, &dataStr, &seq, &created); err == nil {
			out = append(out, map[string]any{
				"id":         id,
				"session_id": sessionID,
				"turn_id":    turnID,
				"call_id":    callID,
				"type":       typ,
				"data":       json.RawMessage(dataStr),
				"sequence":   seq.Int64,
				"created_at": created,
			})
		}
	}
	return out
}

func listQueueEntriesFrom(ctx context.Context, qr queryRower, sessionID string) []map[string]any {
	rows, err := qr.QueryContext(ctx, `
		SELECT q.id, q.position, q.text, q.created_at, COALESCE(h.reason, '')
		FROM queue_entries q LEFT JOIN queue_entry_holds h ON h.queue_id = q.id
		WHERE q.session_id = ? ORDER BY q.position ASC
	`, sessionID)
	if err != nil {
		return []map[string]any{}
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, text, created, heldReason string
		var pos int
		if err := rows.Scan(&id, &pos, &text, &created, &heldReason); err == nil {
			entry := map[string]any{"id": id, "position": pos, "text": text, "created_at": created}
			if heldReason != "" {
				entry["hold_reason"] = heldReason // set aside: it isn't sent by itself
			}
			out = append(out, entry)
		}
	}
	return out
}

func (d *Dispatcher) listQueueEntries(ctx context.Context, sessionID string) []map[string]any {
	return listQueueEntriesFrom(ctx, d.db.Reader(), sessionID)
}

func (d *Dispatcher) listPendingInteractions(ctx context.Context, sessionID string) []map[string]any {
	rows, err := d.db.Reader().QueryContext(ctx, `
		SELECT id, category, description, status, revision, native_options_json, created_at
		FROM proxy_interactions WHERE session_id = ? AND status = 'pending' ORDER BY created_at ASC
	`, sessionID)
	if err != nil {
		return []map[string]any{}
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, cat, desc, status, created string
		var rev int
		var nativeOpts sql.NullString
		if err := rows.Scan(&id, &cat, &desc, &status, &rev, &nativeOpts, &created); err == nil {
			item := map[string]any{
				"id":          id,
				"session_id":  sessionID,
				"category":    cat,
				"description": desc,
				"status":      status,
				"revision":    strconv.Itoa(rev),
				"created_at":  created,
			}
			if nativeOpts.Valid && nativeOpts.String != "" {
				item["native_options"] = json.RawMessage(nativeOpts.String)
			}
			out = append(out, item)
		}
	}
	return out
}

func parseTriggerParam(raw any) (schedule.ScheduleTrigger, error) {
	b, err := json.Marshal(raw)
	if err != nil {
		return schedule.ScheduleTrigger{}, err
	}
	var tr schedule.ScheduleTrigger
	if err := json.Unmarshal(b, &tr); err != nil {
		return schedule.ScheduleTrigger{}, err
	}
	return tr, nil
}

func mapPAError(reqID string, err error) ToolResult {
	switch {
	case errors.Is(err, pa.ErrNotFound):
		return errResult(reqID, ErrCodeNotFound, err.Error())
	case errors.Is(err, pa.ErrInvalidArgument), errors.Is(err, pa.ErrPathOutsideJail):
		return errResult(reqID, ErrCodeInvalidArgument, err.Error())
	case errors.Is(err, pa.ErrPermissionDenied):
		return errResult(reqID, ErrCodePermissionDenied, err.Error())
	case errors.Is(err, pa.ErrAgentNotReady), errors.Is(err, pa.ErrNotImplemented):
		return errResult(reqID, ErrCodeAgentNotReady, err.Error())
	case errors.Is(err, pa.ErrConflict):
		return errResult(reqID, ErrCodeConflict, err.Error())
	default:
		return errResult(reqID, ErrCodeInternalError, err.Error())
	}
}

func mapConnectorError(reqID string, err error) ToolResult {
	switch {
	case errors.Is(err, connector.ErrNotFound):
		return errResult(reqID, ErrCodeNotFound, err.Error())
	case errors.Is(err, connector.ErrInvalidArgument):
		return errResult(reqID, ErrCodeInvalidArgument, err.Error())
	case errors.Is(err, connector.ErrForbidden):
		return errResult(reqID, ErrCodePermissionDenied, err.Error())
	case errors.Is(err, connector.ErrConflict), errors.Is(err, connector.ErrLimitExceeded):
		return errResult(reqID, ErrCodeConflict, err.Error())
	default:
		return errResult(reqID, ErrCodeInternalError, err.Error())
	}
}

func mapScheduleError(reqID string, err error) ToolResult {
	switch {
	case errors.Is(err, schedule.ErrNotFound):
		return errResult(reqID, ErrCodeNotFound, err.Error())
	case errors.Is(err, schedule.ErrPermissionDenied):
		return errResult(reqID, ErrCodePermissionDenied, err.Error())
	case errors.Is(err, schedule.ErrInvalidArgument), errors.Is(err, schedule.ErrIntervalTooFrequent):
		return errResult(reqID, ErrCodeInvalidArgument, err.Error())
	case errors.Is(err, schedule.ErrRevisionConflict), errors.Is(err, schedule.ErrConflict):
		return errResult(reqID, ErrCodeConflict, err.Error())
	case errors.Is(err, schedule.ErrConfirmationExpired), errors.Is(err, schedule.ErrConfirmationRejected):
		return errResult(reqID, ErrCodeScheduleCreateRejected, err.Error())
	default:
		return errResult(reqID, ErrCodeInternalError, err.Error())
	}
}

func strPtr(s string) *string {
	t := strings.TrimSpace(s)
	if t == "" {
		return nil
	}
	return &t
}

func strParam(m map[string]any, key string) string {
	v, _ := m[key].(string)
	return v
}

func nullableStrParam(m map[string]any, key string) sql.NullString {
	v, ok := m[key].(string)
	if !ok {
		return sql.NullString{}
	}
	return sql.NullString{String: v, Valid: true}
}

func boolParam(m map[string]any, key string) bool {
	v, _ := m[key].(bool)
	return v
}

func intParam(m map[string]any, key string, fallback int) int {
	if v, ok := optIntParam(m, key); ok {
		return v
	}
	return fallback
}

func optIntParam(m map[string]any, key string) (int, bool) {
	v, exists := m[key]
	if !exists || v == nil {
		return 0, false
	}
	switch n := v.(type) {
	case float64:
		return int(n), true
	case int:
		return n, true
	case int64:
		return int(n), true
	default:
		return 0, false
	}
}

func strSliceParam(m map[string]any, key string) []string {
	raw, ok := m[key].([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func mapParam(m map[string]any, key string) map[string]any {
	v, _ := m[key].(map[string]any)
	return v
}

func mapSliceParam(m map[string]any, key string) []map[string]any {
	raw, ok := m[key].([]any)
	if !ok {
		return nil
	}
	out := make([]map[string]any, 0, len(raw))
	for _, item := range raw {
		if obj, ok := item.(map[string]any); ok {
			out = append(out, obj)
		}
	}
	return out
}

func containsStr(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}

// turnOriginsCompatible enforces that queued messages can ONLY steer into an active turn
// with matching conversation origin (rejecting DM <-> channel or cross-channel/epoch/root steering) (Add-P0-1).
func turnOriginsCompatible(active, queued *pa.TurnOrigin) bool {
	if active == nil && queued == nil {
		return true
	}
	if active == nil || queued == nil {
		// Never steer a channel-tagged message into an untagged turn or untagged into a tagged DM/channel turn.
		return false
	}
	return active.Scope == queued.Scope &&
		active.ChannelID == queued.ChannelID &&
		active.Epoch == queued.Epoch &&
		active.RootID == queued.RootID &&
		active.MembershipGeneration == queued.MembershipGeneration
}

func attachComposerDocuments(cfgJSON string, docs []any) string {
	var m map[string]any
	if err := json.Unmarshal([]byte(cfgJSON), &m); err != nil || m == nil {
		return cfgJSON
	}
	m["composer_documents"] = docs
	b, err := json.Marshal(m)
	if err != nil {
		return cfgJSON
	}
	return string(b)
}

// verifyBotChannelMembership strictly verifies that the conversation exists in im_conversations
// AND that the bot holds an active, explicitly local_bot_id-bound bot membership (fail closed!) (P0-4).
func (d *Dispatcher) verifyBotChannelMembership(ctx context.Context, botID, channelID string) error {
	if verifier, ok := d.im.(IMVerifier); ok && verifier != nil {
		return verifier.VerifyBotConversationMembership(ctx, botID, channelID)
	}
	var convCount int
	if err := d.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_conversations WHERE id = ?`, channelID).Scan(&convCount); err != nil {
		return fmt.Errorf("failed to verify channel existence: %w", err)
	}
	if convCount == 0 {
		return fmt.Errorf("channel %q does not exist", channelID)
	}
	var memberCount int
	if err := d.db.Reader().QueryRowContext(ctx, `
		SELECT COUNT(1)
		FROM im_conversation_members cm
		JOIN im_members m ON m.id = cm.member_id
		WHERE cm.conversation_id = ?
		  AND m.local_bot_id = ?
		  AND m.kind = 'bot'
		  AND m.status = 'active'
	`, channelID, botID).Scan(&memberCount); err != nil {
		return fmt.Errorf("failed to verify bot channel membership: %w", err)
	}
	if memberCount == 0 {
		return fmt.Errorf("bot %q does not have an active bot membership in channel %q", botID, channelID)
	}
	return nil
}

// checkChannelEntryOwnership positively verifies whether targetID exists in im_messages or pa_events
// and belongs to the bot's active channel/epoch/root (P1-16->P0).
func (d *Dispatcher) checkChannelEntryOwnership(ctx context.Context, botID, targetID string, live pa.TurnOrigin) (found bool, owns bool, err error) {
	if strings.TrimSpace(targetID) == "" {
		return false, false, nil
	}
	if verifier, ok := d.im.(IMVerifier); ok && verifier != nil {
		vFound, vOwns, vErr := verifier.CheckChannelEntryOwnership(ctx, botID, targetID, live)
		if vErr != nil || vFound {
			return vFound, vOwns, vErr
		}
	}
	var msgConvID string
	var msgRootNull sql.NullString
	mErr := d.db.Reader().QueryRowContext(ctx, `SELECT conversation_id, root_id FROM im_messages WHERE id = ?`, targetID).Scan(&msgConvID, &msgRootNull)
	if mErr == nil {
		if msgConvID != live.ChannelID {
			return true, false, nil
		}
		if live.RootID != "" {
			if targetID != live.RootID && (!msgRootNull.Valid || msgRootNull.String != live.RootID) {
				return true, false, nil
			}
		}
		return true, true, nil
	}
	if !errors.Is(mErr, sql.ErrNoRows) {
		return false, false, mErr
	}

	var evBotID, evTurnSrc string
	eErr := d.db.Reader().QueryRowContext(ctx, `SELECT bot_id, turn_source FROM pa_events WHERE id = ?`, targetID).Scan(&evBotID, &evTurnSrc)
	if eErr == nil {
		if evBotID != botID || evTurnSrc == "dm" {
			return true, false, nil
		}
		rawEvOrig, ok, gErr := d.db.Settings().GetRaw(ctx, "pa.event_origin."+targetID)
		if gErr != nil || !ok || strings.TrimSpace(rawEvOrig) == "" {
			return true, false, nil
		}
		evOrig, uErr := pa.ParseTurnOriginStrict(rawEvOrig)
		if uErr != nil {
			return true, false, nil
		}
		if evOrig.Scope != pa.SearchScopeChannel || evOrig.ChannelID != live.ChannelID || evOrig.Epoch != live.Epoch || evOrig.MembershipGeneration != live.MembershipGeneration {
			return true, false, nil
		}
		// P0-4 (R5): Thread-scoped origins (live.RootID != "") MUST require exact RootID match
		// (or targetID == live.RootID), strictly rejecting unrelated rootless PA events!
		if live.RootID != "" {
			if targetID != live.RootID && evOrig.RootID != live.RootID {
				return true, false, nil
			}
		}
		return true, true, nil
	}
	if !errors.Is(eErr, sql.ErrNoRows) {
		return false, false, eErr
	}
	return false, false, nil
}
