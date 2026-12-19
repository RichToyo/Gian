package im

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

const maxWakeAckFileBytes = 1 << 20 // 1 MiB strict ledger file size limit (R11-P1-3)

// ErrUnsafeAckPath is returned when the wake acknowledgment ledger path or any entry
// inside it traverses a symlink, parent segment, or non-regular file (R8 P1-6, R11-P1-4).
var ErrUnsafeAckPath = errors.New("im wake ack: unsafe or symlinked ledger path")

// ErrWakeDispatchConflict is returned when RecordStart discovers a newer attempt's
// marker/ack or a conflicting lease owner for the same attempt (R11-P1-2).
var ErrWakeDispatchConflict = errors.New("im wake ack: conflicting or stale dispatch marker")

// ErrOversizedAckFile is returned when a ledger artifact exceeds maxWakeAckFileBytes (R11-P1-3).
var ErrOversizedAckFile = errors.New("im wake ack: ledger file exceeds 1 MiB limit")

// WakeDispatchAck is a crash-durable sidecar record written atomically on disk
// immediately after BotWakeDriver returns and BEFORE SQLite finalization completes (R7 P1-2).
// If SQLite's writer is contended, shutdown times out, or the process crashes before
// FinalizeWakeIntent commits, ReconcileDurableWakeAcks replays this record on restart
// BEFORE RecoverStrandedWakeIntents runs so an already-dispatched intent is finalized
// rather than re-dispatched at attempt 2.
type WakeDispatchAck struct {
	IntentID       string      `json:"intent_id"`
	EnrollmentID   string      `json:"enrollment_id,omitempty"`
	ConversationID string      `json:"conversation_id"`
	MessageID      string      `json:"message_id"`
	BotMemberID    string      `json:"bot_member_id"`
	Attempt        int         `json:"attempt"`
	LeaseOwner     string      `json:"lease_owner"`
	Status         string      `json:"status"`
	Dispatched     bool        `json:"dispatched"`
	DispatchedAt   string      `json:"dispatched_at"`
	Receipt        Receipt     `json:"receipt"`
	StatusDetail   string      `json:"status_detail,omitempty"`
	Meta           ReceiptMeta `json:"meta"`
}

type wakeDispatchStartMarker struct {
	IntentID     string `json:"intent_id"`
	EnrollmentID string `json:"enrollment_id,omitempty"`
	Attempt      int    `json:"attempt"`
	LeaseOwner   string `json:"lease_owner"`
}

type ambiguousAckEntry struct {
	Filename   string
	IntentIDs  []string
	Attempt    int
	LeaseOwner string
	Parsed     bool
	Reason     string
}

type wakeAckInspection struct {
	DirSafe      bool
	Valid        []WakeDispatchAck
	ValidDigests map[string][32]byte
	Ambiguous    []ambiguousAckEntry
}

type topLevelAckScan struct {
	IntentIDs          []string
	IntentKeyCount     int
	DuplicateKey       bool
	HasNonCanonicalKey bool
}

func scanNestedJSONValue(dec *json.Decoder, open json.Delim, out *topLevelAckScan) error {
	if open == '{' {
		seen := make(map[string]int)
		for dec.More() {
			ktok, kerr := dec.Token()
			if kerr != nil {
				return kerr
			}
			key, ok := ktok.(string)
			if !ok {
				return errors.New("expected object key")
			}
			lowerKey := strings.ToLower(key)
			seen[lowerKey]++
			if seen[lowerKey] > 1 {
				out.DuplicateKey = true
			}
			if err := scanOneNestedJSONValue(dec, out); err != nil {
				return err
			}
		}
		// Consume closing '}'
		_, err := dec.Token()
		return err
	}
	// Array '['
	for dec.More() {
		if err := scanOneNestedJSONValue(dec, out); err != nil {
			return err
		}
	}
	// Consume closing ']'
	_, err := dec.Token()
	return err
}

func scanOneNestedJSONValue(dec *json.Decoder, out *topLevelAckScan) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	if d, ok := tok.(json.Delim); ok && (d == '{' || d == '[') {
		return scanNestedJSONValue(dec, d, out)
	}
	return nil
}

// scanTopLevelAckJSON streams the entire JSON object from start to EOF/error using
// UseNumber() (surviving extreme numeric tokens like 1e400; R12-P1-5), collecting EVERY
// valid top-level intent_id case-insensitively (catching mixed-case INTENT_ID; R12-P1-5),
// flagging duplicate and non-canonical keys at BOTH top-level and nested objects while
// strictly excluding nested object/array intent_id values from top-level IntentIDs
// (R10-P1-3, R11-P1-5, R12-P1-3, R12-P1-5, R13-P1-1, R13-P1-4).
func scanTopLevelAckJSON(raw []byte) topLevelAckScan {
	var out topLevelAckScan
	seenKeys := make(map[string]int)

	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	tok, err := dec.Token()
	if err != nil {
		return out
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return out
	}
	for dec.More() {
		ktok, kerr := dec.Token()
		if kerr != nil {
			return out
		}
		key, ok := ktok.(string)
		if !ok {
			return out
		}
		lowerKey := strings.ToLower(key)
		if key != lowerKey {
			out.HasNonCanonicalKey = true
		}
		seenKeys[lowerKey]++
		if seenKeys[lowerKey] > 1 {
			out.DuplicateKey = true
		}
		if lowerKey == "intent_id" {
			out.IntentKeyCount++
			vtok, verr := dec.Token()
			if verr != nil {
				return out
			}
			switch v := vtok.(type) {
			case string:
				out.IntentIDs = addUniqueIntentID(out.IntentIDs, v)
			case json.Delim:
				if v == '{' || v == '[' {
					if err := scanNestedJSONValue(dec, v, &out); err != nil {
						return out
					}
				}
			}
			continue
		}
		if err := scanOneNestedJSONValue(dec, &out); err != nil {
			return out
		}
	}
	return out
}

func addUniqueIntentIDs(ids []string, more []string) []string {
	for _, id := range more {
		ids = addUniqueIntentID(ids, id)
	}
	return ids
}

func addUniqueIntentID(ids []string, id string) []string {
	if !ValidateEntityID(id) {
		return ids
	}
	for _, existing := range ids {
		if existing == id {
			return ids
		}
	}
	return append(ids, id)
}

func isValidReceiptPhase(p ReceiptPhase) bool {
	switch p {
	case PhasePickedUp, PhaseThinking, PhaseWorking, PhaseDelegating, PhaseNeedsYou, PhaseDone, PhaseFailed:
		return true
	default:
		return false
	}
}

func isValidDispatchState(d DispatchState) bool {
	switch d {
	case DispatchQueued, DispatchFailed, DispatchOffline, DispatchPaused, DispatchCancelled:
		return true
	default:
		return false
	}
}

func isStrictNonNegIntJSON(raw json.RawMessage) (int, bool) {
	b := bytes.TrimSpace(raw)
	if len(b) == 0 || b[0] == '"' || b[0] == '-' {
		return 0, false
	}
	for _, ch := range b {
		if ch < '0' || ch > '9' {
			return 0, false
		}
	}
	var v int
	if err := json.Unmarshal(b, &v); err != nil || v < 0 {
		return 0, false
	}
	return v, true
}

// validateWakeDispatchAck enforces complete, positive-attempt, non-empty-lease,
// canonical Receipt (valid phase/dispatch state, non-negative queue_position, valid
// updated_at timestamp), canonical ReceiptMeta, and filename-matched identities before
// any sidecar ack can reconcile SQLite (R8 P1-4, P1-5, P1-6, R14-P2-1, R15-P2-2).
func validateWakeDispatchAck(ack WakeDispatchAck, filename string) error {
	if !ValidateEntityID(ack.IntentID) {
		return errors.New("missing or invalid intent_id")
	}
	if filename != "" && filename != ack.IntentID+".json" {
		return fmt.Errorf("filename %q does not match intent_id %q", filename, ack.IntentID)
	}
	if ack.Attempt <= 0 {
		return errors.New("attempt must be positive")
	}
	if strings.TrimSpace(ack.LeaseOwner) == "" {
		return errors.New("lease_owner is required")
	}
	if !ValidateEntityID(ack.ConversationID) || !ValidateEntityID(ack.MessageID) || !ValidateEntityID(ack.BotMemberID) {
		return errors.New("conversation_id, message_id, and bot_member_id are required")
	}
	if ack.Status != "done" && ack.Status != "failed" {
		return fmt.Errorf("invalid terminal status %q", ack.Status)
	}
	if !ack.Dispatched || strings.TrimSpace(ack.DispatchedAt) == "" {
		return errors.New("dispatched=true and dispatched_at are required")
	}
	if _, err := ParseTimestamp(ack.DispatchedAt); err != nil {
		return fmt.Errorf("invalid dispatched_at: %w", err)
	}
	if ack.Receipt.MessageID != ack.MessageID || ack.Receipt.BotMemberID != ack.BotMemberID {
		return errors.New("receipt identity mismatch")
	}
	if strings.TrimSpace(ack.Receipt.UpdatedAt) == "" {
		return errors.New("receipt.updated_at is required")
	}
	if _, err := ParseTimestamp(ack.Receipt.UpdatedAt); err != nil {
		return fmt.Errorf("invalid receipt.updated_at: %w", err)
	}
	if ack.Receipt.Phase == nil && ack.Receipt.Dispatch == nil {
		return errors.New("receipt requires phase or dispatch state")
	}
	if ack.Receipt.Phase != nil && !isValidReceiptPhase(*ack.Receipt.Phase) {
		return fmt.Errorf("invalid receipt phase %q", *ack.Receipt.Phase)
	}
	if ack.Receipt.Dispatch != nil && !isValidDispatchState(*ack.Receipt.Dispatch) {
		return fmt.Errorf("invalid receipt dispatch state %q", *ack.Receipt.Dispatch)
	}
	if ack.Receipt.QueuePosition != nil && *ack.Receipt.QueuePosition < 0 {
		return errors.New("receipt.queue_position must be non-negative")
	}
	if ack.Meta.MessageID != ack.MessageID || ack.Meta.BotMemberID != ack.BotMemberID {
		return errors.New("meta identity mismatch")
	}
	if ack.Meta.HopCount < 0 {
		return errors.New("meta hop_count must be non-negative")
	}
	return nil
}

func isJSONNullRaw(raw json.RawMessage) bool {
	return bytes.Equal(bytes.TrimSpace(raw), []byte("null"))
}

// validateWakeAckRawJSON enforces exact canonical keys, zero unknown/missing/null
// fields, and strict JSON types on the top-level ack object and its nested "meta"
// (ReceiptMeta: exact PascalCase MessageID, BotMemberID, IsRemote, HopCount) and
// "receipt" (Receipt: exact lowercase snake_case keys) objects (R14-P2-1).
func validateWakeAckRawJSON(raw []byte) error {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		return fmt.Errorf("decode top-level ack object: %w", err)
	}
	if top == nil {
		return errors.New("ack must be a JSON object")
	}
	allowedTop := map[string]bool{
		"intent_id":       true,
		"enrollment_id":   true,
		"conversation_id": true,
		"message_id":      true,
		"bot_member_id":   true,
		"attempt":         true,
		"lease_owner":     true,
		"status":          true,
		"dispatched":      true,
		"dispatched_at":   true,
		"receipt":         true,
		"status_detail":   true,
		"meta":            true,
	}
	for k := range top {
		if !allowedTop[k] {
			return fmt.Errorf("unknown top-level ack field %q", k)
		}
	}
	for _, reqTop := range []string{"intent_id", "conversation_id", "message_id", "bot_member_id", "attempt", "lease_owner", "status", "dispatched", "dispatched_at", "receipt", "meta"} {
		v, exists := top[reqTop]
		if !exists || isJSONNullRaw(v) {
			return fmt.Errorf("top-level ack field %q is required and must be non-null", reqTop)
		}
	}

	// Validate nested "meta" (ReceiptMeta) strictly: exact 4 canonical PascalCase keys,
	// no snake_case/unknown/extra/missing keys, no null or wrong-typed values.
	metaRaw := top["meta"]
	var metaMap map[string]json.RawMessage
	if err := json.Unmarshal(metaRaw, &metaMap); err != nil || metaMap == nil {
		return errors.New("meta must be a JSON object")
	}
	requiredMetaKeys := []string{"MessageID", "BotMemberID", "IsRemote", "HopCount"}
	if len(metaMap) != len(requiredMetaKeys) {
		return fmt.Errorf("meta must contain exact canonical keys %v", requiredMetaKeys)
	}
	for _, rk := range requiredMetaKeys {
		v, exists := metaMap[rk]
		if !exists || isJSONNullRaw(v) {
			return fmt.Errorf("meta.%s is required and must be non-null", rk)
		}
	}
	var metaMsgID, metaBotID string
	if err := json.Unmarshal(metaMap["MessageID"], &metaMsgID); err != nil || metaMsgID == "" {
		return errors.New("meta.MessageID must be a non-empty string")
	}
	if err := json.Unmarshal(metaMap["BotMemberID"], &metaBotID); err != nil || metaBotID == "" {
		return errors.New("meta.BotMemberID must be a non-empty string")
	}
	isRemBytes := bytes.TrimSpace(metaMap["IsRemote"])
	if !bytes.Equal(isRemBytes, []byte("true")) && !bytes.Equal(isRemBytes, []byte("false")) {
		return errors.New("meta.IsRemote must be a boolean")
	}
	if _, ok := isStrictNonNegIntJSON(metaMap["HopCount"]); !ok {
		return errors.New("meta.HopCount must be a non-negative integer")
	}

	// Validate nested "receipt" (Receipt) strictly: exact 6 canonical lowercase snake_case
	// keys present, valid phase/dispatch state (at least one non-null), non-negative integral
	// queue_position (or null), and required valid canonical updated_at timestamp (R15-P2-2).
	recRaw := top["receipt"]
	var recMap map[string]json.RawMessage
	if err := json.Unmarshal(recRaw, &recMap); err != nil || recMap == nil {
		return errors.New("receipt must be a JSON object")
	}
	requiredRecKeys := []string{"message_id", "bot_member_id", "phase", "dispatch", "queue_position", "updated_at"}
	if len(recMap) != len(requiredRecKeys) {
		return fmt.Errorf("receipt must contain exact canonical keys %v", requiredRecKeys)
	}
	for _, rk := range requiredRecKeys {
		if _, exists := recMap[rk]; !exists {
			return fmt.Errorf("receipt.%s is required", rk)
		}
	}
	for _, req := range []string{"message_id", "bot_member_id"} {
		v := recMap[req]
		if isJSONNullRaw(v) {
			return fmt.Errorf("receipt.%s must be non-null", req)
		}
		var s string
		if err := json.Unmarshal(v, &s); err != nil || s == "" {
			return fmt.Errorf("receipt.%s must be a non-empty string", req)
		}
	}
	if isJSONNullRaw(recMap["updated_at"]) {
		return errors.New("receipt.updated_at must not be null")
	}
	var updStr string
	if err := json.Unmarshal(recMap["updated_at"], &updStr); err != nil || strings.TrimSpace(updStr) == "" {
		return errors.New("receipt.updated_at must be a non-empty string")
	}
	if _, err := ParseTimestamp(updStr); err != nil {
		return fmt.Errorf("receipt.updated_at invalid timestamp: %w", err)
	}

	phaseNull := isJSONNullRaw(recMap["phase"])
	dispatchNull := isJSONNullRaw(recMap["dispatch"])
	if phaseNull && dispatchNull {
		return errors.New("receipt requires non-null phase or dispatch")
	}
	if !phaseNull {
		var ps string
		if err := json.Unmarshal(recMap["phase"], &ps); err != nil || !isValidReceiptPhase(ReceiptPhase(ps)) {
			return fmt.Errorf("invalid receipt.phase %q", ps)
		}
	}
	if !dispatchNull {
		var ds string
		if err := json.Unmarshal(recMap["dispatch"], &ds); err != nil || !isValidDispatchState(DispatchState(ds)) {
			return fmt.Errorf("invalid receipt.dispatch %q", ds)
		}
	}
	if !isJSONNullRaw(recMap["queue_position"]) {
		if _, ok := isStrictNonNegIntJSON(recMap["queue_position"]); !ok {
			return errors.New("receipt.queue_position must be a non-negative integer or null")
		}
	}
	return nil
}

// parseAckFilenameIntentID extracts the intent ID prefix from ledger filenames
// (<intentID>.json, <intentID>.dispatching, <intentID>.<rand>.tmp).
func parseAckFilenameIntentID(name string) string {
	switch {
	case strings.HasSuffix(name, ".json"):
		id := strings.TrimSuffix(name, ".json")
		if ValidateEntityID(id) {
			return id
		}
	case strings.HasSuffix(name, ".dispatching"):
		id := strings.TrimSuffix(name, ".dispatching")
		if ValidateEntityID(id) {
			return id
		}
	case strings.HasSuffix(name, ".tmp"):
		if idx := strings.IndexByte(name, '.'); idx > 0 {
			id := name[:idx]
			if ValidateEntityID(id) {
				return id
			}
		}
	}
	return ""
}

// discoverSQLiteAckDir inspects PRAGMA database_list to derive a crash-safe sidecar
// directory alongside file-backed SQLite databases without changing any schema/signature.
// Returns "" for purely in-memory databases.
func discoverSQLiteAckDir(ctx context.Context, db *sql.DB) string {
	if db == nil {
		return ""
	}
	rows, err := db.QueryContext(ctx, `PRAGMA database_list`)
	if err != nil {
		return ""
	}
	defer rows.Close()

	for rows.Next() {
		var seq int
		var name, file string
		if err := rows.Scan(&seq, &name, &file); err != nil {
			continue
		}
		if name == "main" {
			file = strings.TrimSpace(file)
			if file == "" || file == ":memory:" || strings.HasPrefix(file, "file::memory:") {
				return ""
			}
			if strings.HasPrefix(file, "file:") {
				file = strings.TrimPrefix(file, "file:")
				if idx := strings.IndexByte(file, '?'); idx >= 0 {
					file = file[:idx]
				}
			}
			if file == "" || file == ":memory:" {
				return ""
			}
			return file + ".im-wake-acks"
		}
	}
	return ""
}

type refSem struct {
	sem  chan struct{}
	refs int
}

type wakePurgeGate func(fn func() error) error

type wakePurgeGateKey struct{}

func withWakePurgeGate(ctx context.Context, gate wakePurgeGate) context.Context {
	if gate == nil {
		return ctx
	}
	return context.WithValue(ctx, wakePurgeGateKey{}, gate)
}

type wakeAckStore struct {
	dir               string
	mu                sync.Mutex
	intentMu          map[string]*refSem
	syncDirFn         func(*os.Root) error // optional test hook; nil uses syncConfinedRootDir
	afterStartFlockFn func()               // optional test hook invoked in RecordStartCtx right after flock
}

func (a *wakeAckStore) syncRootDir(root *os.Root) error {
	a.mu.Lock()
	fn := a.syncDirFn
	a.mu.Unlock()
	if fn != nil {
		return fn(root)
	}
	return syncConfinedRootDir(root)
}

func (a *wakeAckStore) runAfterStartFlock() {
	a.mu.Lock()
	fn := a.afterStartFlockFn
	a.mu.Unlock()
	if fn != nil {
		fn()
	}
}

func newWakeAckStore(dir string) *wakeAckStore {
	return &wakeAckStore{
		dir:      dir,
		intentMu: make(map[string]*refSem),
	}
}

func (a *wakeAckStore) releaseIntentRef(intentID string, entry *refSem) {
	a.mu.Lock()
	entry.refs--
	if entry.refs == 0 && a.intentMu[intentID] == entry {
		delete(a.intentMu, intentID)
	}
	a.mu.Unlock()
}

// lockIntentCtx serializes in-process operations per intent using a cancellation-aware
// reference-counted semaphore so canceled callers unblock immediately and idle entries
// are evicted when refs reach 0 (R11-P2-1, R13-P2-1).
func (a *wakeAckStore) lockIntentCtx(ctx context.Context, intentID string) (func(), error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, checkWriteCancelCause(ctx, err)
		}
	}
	a.mu.Lock()
	if a.intentMu == nil {
		a.intentMu = make(map[string]*refSem)
	}
	entry, ok := a.intentMu[intentID]
	if !ok {
		entry = &refSem{sem: make(chan struct{}, 1)}
		a.intentMu[intentID] = entry
	}
	entry.refs++
	a.mu.Unlock()

	if ctx == nil {
		entry.sem <- struct{}{}
	} else {
		select {
		case entry.sem <- struct{}{}:
			if err := ctx.Err(); err != nil {
				<-entry.sem
				a.releaseIntentRef(intentID, entry)
				return nil, checkWriteCancelCause(ctx, err)
			}
		case <-ctx.Done():
			a.releaseIntentRef(intentID, entry)
			return nil, checkWriteCancelCause(ctx, ctx.Err())
		}
	}

	return func() {
		<-entry.sem
		a.releaseIntentRef(intentID, entry)
	}, nil
}

// lockIntent serializes in-process operations per intent without cancellation.
func (a *wakeAckStore) lockIntent(intentID string) func() {
	unlock, _ := a.lockIntentCtx(nil, intentID)
	return unlock
}

// intentMutexCount reports the current number of tracked per-intent mutexes (for R11-P2-1 tests).
func (a *wakeAckStore) intentMutexCount() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return len(a.intentMu)
}

// flockLedgerCtx acquires an exclusive OS-level advisory lock (flock) on the confined ledger
// directory inode using non-blocking LOCK_EX|LOCK_NB retries so context cancellation / Close()
// aborts contended flock waits immediately instead of blocking past CloseTimeout (R11-P1-1, R12-P1-1).
func flockLedgerCtx(ctx context.Context, root *os.Root) (func(), error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, checkWriteCancelCause(ctx, err)
		}
	}
	dirFile, err := root.Open(".")
	if err != nil {
		return nil, fmt.Errorf("im wake ack: open dir for flock: %w", err)
	}
	backoff := 1 * time.Millisecond
	for {
		err = syscall.Flock(int(dirFile.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			if ctx != nil {
				if cerr := ctx.Err(); cerr != nil {
					_ = syscall.Flock(int(dirFile.Fd()), syscall.LOCK_UN)
					_ = dirFile.Close()
					return nil, checkWriteCancelCause(ctx, cerr)
				}
			}
			break
		}
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			if ctx != nil {
				timer := time.NewTimer(backoff)
				select {
				case <-ctx.Done():
					timer.Stop()
					_ = dirFile.Close()
					return nil, checkWriteCancelCause(ctx, ctx.Err())
				case <-timer.C:
				}
			} else {
				time.Sleep(backoff)
			}
			if backoff < 5*time.Millisecond {
				backoff += time.Millisecond
			}
			continue
		}
		_ = dirFile.Close()
		return nil, fmt.Errorf("im wake ack: flock dir: %w", err)
	}
	return func() {
		_ = syscall.Flock(int(dirFile.Fd()), syscall.LOCK_UN)
		_ = dirFile.Close()
	}, nil
}

func flockLedger(root *os.Root) (func(), error) {
	return flockLedgerCtx(context.Background(), root)
}

func (a *wakeAckStore) enabled() bool {
	return a != nil && a.dir != ""
}

// openConfinedAckRoot walks every ancestor component from "/" down to a.dir using
// os.OpenRoot + Lstat with zero symlink following, rejecting symlinked ledger directories
// and non-directory targets (R8 P1-6).
func (a *wakeAckStore) openConfinedAckRoot(create bool) (*os.Root, error) {
	if !a.enabled() {
		return nil, os.ErrNotExist
	}
	if hasParentTraversalSegment(a.dir) {
		return nil, fmt.Errorf("%w: parent traversal forbidden", ErrUnsafeAckPath)
	}
	absDir, err := filepath.Abs(filepath.Clean(a.dir))
	if err != nil {
		return nil, fmt.Errorf("%w: resolve path: %v", ErrUnsafeAckPath, err)
	}
	absDir = normalizeMacOSSystemPrefix(absDir)

	slash := string(filepath.Separator)
	fsRoot, err := os.OpenRoot(slash)
	if err != nil {
		return nil, fmt.Errorf("im wake ack: open filesystem root: %w", err)
	}
	relDir := strings.TrimPrefix(absDir, slash)
	root, err := walkConfinedPath(fsRoot, relDir, create)
	if err != nil {
		if !create && errors.Is(err, ErrKeyNotFound) {
			return nil, os.ErrNotExist
		}
		if errors.Is(err, ErrUnsafeKeyPath) {
			return nil, fmt.Errorf("%w: %v", ErrUnsafeAckPath, err)
		}
		return nil, err
	}
	return root, nil
}

func syncConfinedRootDir(root *os.Root) error {
	d, err := root.Open(".")
	if err != nil {
		return err
	}
	syncErr := d.Sync()
	closeErr := d.Close()
	if syncErr != nil {
		return syncErr
	}
	return closeErr
}

func writeConfinedAtomicFile(root *os.Root, intentID, finalName string, raw []byte, syncDir func(*os.Root) error) error {
	if syncDir == nil {
		syncDir = syncConfinedRootDir
	}
	if info, err := root.Lstat(finalName); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return fmt.Errorf("%w: non-regular target %q", ErrUnsafeAckPath, finalName)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	var rnd [8]byte
	_, _ = rand.Read(rnd[:])
	tmpName := intentID + "." + hex.EncodeToString(rnd[:]) + ".tmp"

	f, err := root.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("im wake ack: create tmp: %w", err)
	}
	if _, err := f.Write(raw); err != nil {
		_ = f.Close()
		_ = root.Remove(tmpName)
		return fmt.Errorf("im wake ack: write: %w", err)
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = root.Remove(tmpName)
		return fmt.Errorf("im wake ack: sync: %w", err)
	}
	if err := f.Close(); err != nil {
		_ = root.Remove(tmpName)
		return fmt.Errorf("im wake ack: close: %w", err)
	}
	if err := root.Rename(tmpName, finalName); err != nil {
		_ = root.Remove(tmpName)
		return fmt.Errorf("im wake ack: rename: %w", err)
	}
	return syncDir(root)
}

func removeConfinedRegularFile(root *os.Root, name string) (bool, error) {
	info, err := root.Lstat(name)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return false, fmt.Errorf("%w: refusing to remove non-regular entry %q", ErrUnsafeAckPath, name)
	}
	if err := root.Remove(name); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

// parseStrictWakeStartMarker applies unified strict single-pass JSON scanning,
// canonical-key checking, and semantic marker validation across EVERY start-marker
// read, admission, and conditional deletion path (R12-P1-3, R13-P1-4).
func parseStrictWakeStartMarker(raw []byte, expectedIntentID string) (wakeDispatchStartMarker, error) {
	scan := scanTopLevelAckJSON(raw)
	if scan.DuplicateKey || scan.HasNonCanonicalKey || scan.IntentKeyCount != 1 {
		return wakeDispatchStartMarker{}, fmt.Errorf("%w: damaged or duplicate-key start marker for %q", ErrWakeDispatchConflict, expectedIntentID)
	}
	var marker wakeDispatchStartMarker
	if err := json.Unmarshal(raw, &marker); err != nil {
		return wakeDispatchStartMarker{}, fmt.Errorf("%w: malformed start marker for %q: %v", ErrWakeDispatchConflict, expectedIntentID, err)
	}
	if marker.IntentID != expectedIntentID || marker.Attempt <= 0 || strings.TrimSpace(marker.LeaseOwner) == "" {
		return wakeDispatchStartMarker{}, fmt.Errorf("%w: invalid start marker for %q", ErrWakeDispatchConflict, expectedIntentID)
	}
	return marker, nil
}

// parseStrictWakeDispatchAck applies unified strict single-pass JSON scanning,
// canonical-key checking, nested ReceiptMeta/Receipt raw JSON validation, typed
// decoding, AND complete validateWakeDispatchAck identity/provenance checks across
// EVERY ack read, replacement, and conditional deletion path (R12-P1-3, R13-P1-1,
// R13-P1-4, R14-P2-1).
func parseStrictWakeDispatchAck(raw []byte, expectedIntentID string) (WakeDispatchAck, error) {
	scan := scanTopLevelAckJSON(raw)
	if scan.DuplicateKey || scan.HasNonCanonicalKey || scan.IntentKeyCount != 1 {
		return WakeDispatchAck{}, fmt.Errorf("%w: damaged or duplicate-key existing ack for %q", ErrWakeDispatchConflict, expectedIntentID)
	}
	if err := validateWakeAckRawJSON(raw); err != nil {
		return WakeDispatchAck{}, fmt.Errorf("%w: invalid ack schema for %q: %v", ErrWakeDispatchConflict, expectedIntentID, err)
	}
	var ack WakeDispatchAck
	if err := json.Unmarshal(raw, &ack); err != nil {
		return WakeDispatchAck{}, fmt.Errorf("%w: malformed existing ack for %q: %v", ErrWakeDispatchConflict, expectedIntentID, err)
	}
	if err := validateWakeDispatchAck(ack, expectedIntentID+".json"); err != nil {
		return WakeDispatchAck{}, fmt.Errorf("%w: invalid existing ack for %q: %v", ErrWakeDispatchConflict, expectedIntentID, err)
	}
	return ack, nil
}

// RecordStart writes a pre-dispatch durable marker (<intentID>.dispatching) BEFORE
// WakeBot is invoked.
func (a *wakeAckStore) RecordStart(intentID, enrollmentID string, attempt int, leaseOwner string) error {
	return a.RecordStartCtx(context.Background(), intentID, enrollmentID, attempt, leaseOwner)
}

// RecordStartCtx writes a pre-dispatch durable marker (<intentID>.dispatching) BEFORE
// WakeBot is invoked, using context-aware per-intent locking + flock (R12-P1-1, R13-P2-1)
// and strict fail-closed validation of existing markers and acks (rejecting duplicate keys,
// mixed-case keys, malformed/damaged acks, older attempts, conflicting leases, and
// already-acknowledged attempts; R11-P1-2, R12-P1-3, R13-P1-1).
func (a *wakeAckStore) RecordStartCtx(ctx context.Context, intentID, enrollmentID string, attempt int, leaseOwner string) error {
	if !a.enabled() {
		return nil
	}
	if !ValidateEntityID(intentID) || attempt <= 0 || strings.TrimSpace(leaseOwner) == "" {
		return errors.New("im wake ack: invalid dispatch start marker fields")
	}
	unlock, lerr := a.lockIntentCtx(ctx, intentID)
	if lerr != nil {
		return lerr
	}
	defer unlock()

	root, err := a.openConfinedAckRoot(true)
	if err != nil {
		return err
	}
	defer root.Close()

	unflock, ferr := flockLedgerCtx(ctx, root)
	if ferr != nil {
		return ferr
	}
	defer unflock()
	a.runAfterStartFlock()

	// R11-P1-2, R11-P1-4, R12-P1-3 & R13-P1-4: Inspect existing .dispatching marker strictly
	// and fail closed on FIFO/symlink/oversized/duplicate-key/non-canonical/damaged markers,
	// older attempts, or conflicting same-attempt leases!
	existingRaw, rerr := readConfinedRegularFile(root, intentID+".dispatching")
	if rerr != nil && !errors.Is(rerr, os.ErrNotExist) {
		return rerr
	}
	if rerr == nil {
		existing, perr := parseStrictWakeStartMarker(existingRaw, intentID)
		if perr != nil {
			return perr
		}
		if existing.Attempt > attempt {
			return fmt.Errorf("%w: existing attempt %d supersedes %d", ErrWakeDispatchConflict, existing.Attempt, attempt)
		}
		if existing.Attempt == attempt && existing.LeaseOwner != leaseOwner {
			return fmt.Errorf("%w: conflicting lease %q vs %q for attempt %d", ErrWakeDispatchConflict, existing.LeaseOwner, leaseOwner, attempt)
		}
	}

	// R12-P1-3 & R13-P1-1: Apply complete strict duplicate-key, type, and semantic ack validation
	// on any existing <intentID>.json ack; refuse malformed/damaged provenance AND any already-
	// acknowledged attempt (existingAck.Attempt >= attempt, even with matching lease)!
	existingAckRaw, aerr := readConfinedRegularFile(root, intentID+".json")
	if aerr != nil && !errors.Is(aerr, os.ErrNotExist) {
		return aerr
	}
	if aerr == nil {
		existingAck, perr := parseStrictWakeDispatchAck(existingAckRaw, intentID)
		if perr != nil {
			return perr
		}
		if existingAck.Attempt >= attempt {
			return fmt.Errorf("%w: existing ack (attempt %d, lease %q) already acknowledges or supersedes attempt %d",
				ErrWakeDispatchConflict, existingAck.Attempt, existingAck.LeaseOwner, attempt)
		}
	}

	raw, err := json.Marshal(wakeDispatchStartMarker{
		IntentID:     intentID,
		EnrollmentID: enrollmentID,
		Attempt:      attempt,
		LeaseOwner:   leaseOwner,
	})
	if err != nil {
		return err
	}
	return writeConfinedAtomicFile(root, intentID, intentID+".dispatching", raw, a.syncRootDir)
}

func ackSupersedesStartMarker(attempt int, leaseOwner string, marker wakeDispatchStartMarker) bool {
	if !ValidateEntityID(marker.IntentID) || marker.Attempt <= 0 || strings.TrimSpace(marker.LeaseOwner) == "" {
		return false
	}
	return attempt > marker.Attempt || (attempt == marker.Attempt && leaseOwner == marker.LeaseOwner)
}

func removeStartMarkerIfSuperseded(root *os.Root, intentID string, attempt int, leaseOwner string) (bool, error) {
	raw, err := readConfinedRegularFile(root, intentID+".dispatching")
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		// R12-P2-1 & R13-P1-4: Surface ErrUnsafeAckPath (FIFO/symlink) and oversized/read errors explicitly.
		return false, err
	}
	marker, perr := parseStrictWakeStartMarker(raw, intentID)
	if perr != nil {
		return false, perr
	}
	if !ackSupersedesStartMarker(attempt, leaseOwner, marker) {
		return false, nil
	}
	return removeConfinedRegularFile(root, intentID+".dispatching")
}

// Record atomically persists a validated post-dispatch acknowledgment (<intentID>.json)
// inside the confined ledger directory.
func (a *wakeAckStore) Record(ack WakeDispatchAck) error {
	_, _, err := a.RecordWithDigest(ack)
	return err
}

// RecordWithDigest atomically persists a validated post-dispatch acknowledgment (<intentID>.json)
// serialized across goroutines AND independent OS processes via flock, returning the exact
// SHA-256 digest of the written bytes (recorded=true) or recorded=false if a newer/conflicting
// ack already existed on disk. Propagates ErrOversizedAckFile, ErrWakeDispatchConflict on ANY
// semantically invalid/mismatched existing ack, and all non-ErrNotExist read or safety errors
// instead of overwriting existing evidence (R10-P1-1, R11-P1-1, P1-3, R12-P1-4, R13-P1-1).
func (a *wakeAckStore) RecordWithDigest(ack WakeDispatchAck) ([32]byte, bool, error) {
	return a.RecordWithDigestCtx(context.Background(), ack)
}

func (a *wakeAckStore) RecordWithDigestCtx(ctx context.Context, ack WakeDispatchAck) ([32]byte, bool, error) {
	var zero [32]byte
	if !a.enabled() {
		return zero, false, nil
	}
	if err := validateWakeDispatchAck(ack, ""); err != nil {
		return zero, false, fmt.Errorf("im wake ack: invalid ack: %w", err)
	}
	unlock, lerr := a.lockIntentCtx(ctx, ack.IntentID)
	if lerr != nil {
		return zero, false, lerr
	}
	defer unlock()

	root, err := a.openConfinedAckRoot(true)
	if err != nil {
		return zero, false, err
	}
	defer root.Close()

	unflock, ferr := flockLedgerCtx(ctx, root)
	if ferr != nil {
		return zero, false, ferr
	}
	defer unflock()

	// R10-P1-1, R11-P1-1, R12-P1-4 & R13-P1-1: Propagate ErrOversizedAckFile, ALL non-ErrNotExist
	// read/safety failures, AND full parseStrictWakeDispatchAck validation errors so semantically
	// invalid, incomplete, mismatched, or renamed existing acks are NEVER overwritten!
	existingRaw, rerr := readConfinedRegularFile(root, ack.IntentID+".json")
	if rerr != nil && !errors.Is(rerr, os.ErrNotExist) {
		return zero, false, rerr
	}
	if rerr == nil {
		existing, perr := parseStrictWakeDispatchAck(existingRaw, ack.IntentID)
		if perr != nil {
			return zero, false, perr
		}
		if existing.Attempt > ack.Attempt || (existing.Attempt == ack.Attempt && existing.LeaseOwner != ack.LeaseOwner) {
			return zero, false, nil
		}
	}

	raw, err := json.Marshal(ack)
	if err != nil {
		return zero, false, fmt.Errorf("im wake ack: marshal: %w", err)
	}
	if len(raw) > maxWakeAckFileBytes {
		return zero, false, fmt.Errorf("%w: serialized ack for %q exceeds %d bytes", ErrOversizedAckFile, ack.IntentID, maxWakeAckFileBytes)
	}
	if err := writeConfinedAtomicFile(root, ack.IntentID, ack.IntentID+".json", raw, a.syncRootDir); err != nil {
		return zero, false, err
	}
	if removed, _ := removeStartMarkerIfSuperseded(root, ack.IntentID, ack.Attempt, ack.LeaseOwner); removed {
		_ = syncConfinedRootDir(root)
	}
	return sha256.Sum256(raw), true, nil
}

// Delete removes committed/superseded ack and start-marker files for intentID inside
// the confined ledger directory.
func (a *wakeAckStore) Delete(intentID string) error {
	if !a.enabled() {
		return nil
	}
	if !ValidateEntityID(intentID) {
		return fmt.Errorf("im wake ack: invalid intent_id %q", intentID)
	}
	unlock := a.lockIntent(intentID)
	defer unlock()

	root, err := a.openConfinedAckRoot(false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer root.Close()

	unflock, ferr := flockLedger(root)
	if ferr != nil {
		return ferr
	}
	defer unflock()

	removed1, err1 := removeConfinedRegularFile(root, intentID+".json")
	removed2, err2 := removeConfinedRegularFile(root, intentID+".dispatching")
	if err1 != nil {
		return err1
	}
	if err2 != nil {
		return err2
	}
	if removed1 || removed2 {
		return syncConfinedRootDir(root)
	}
	return nil
}

// ackMatchesExpected distinguishes benign provenance mismatch on a strictly valid ack
// (false, nil) from filesystem safety violations (ErrUnsafeAckPath), oversized/read errors,
// and damaged/non-canonical/semantically-invalid provenance (ErrWakeDispatchConflict; R12-P2-1,
// R13-P1-1, R13-P1-4).
func ackMatchesExpected(root *os.Root, intentID string, expectedAttempt int, expectedLease string, expectedDigest *[32]byte) (bool, error) {
	if expectedAttempt <= 0 || strings.TrimSpace(expectedLease) == "" || expectedDigest == nil {
		return false, nil
	}
	raw, err := readConfinedRegularFile(root, intentID+".json")
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	cur, perr := parseStrictWakeDispatchAck(raw, intentID)
	if perr != nil {
		return false, perr
	}
	if sha256.Sum256(raw) != *expectedDigest {
		return false, nil
	}
	return cur.IntentID == intentID && cur.Attempt == expectedAttempt && cur.LeaseOwner == expectedLease, nil
}

// DeleteMatching removes <intentID>.json ONLY if its on-disk content matches the exact
// recorded/observed provenance (expectedAttempt, expectedLease, and non-nil expectedDigest)
// and removes <intentID>.dispatching ONLY if superseded by (expectedAttempt, expectedLease)
// under cross-process flock, surfacing ErrUnsafeAckPath on FIFO/symlink entries and
// ErrWakeDispatchConflict on damaged provenance (R10-P1-1, R11-P1-1, R11-P1-3, R12-P2-1, R13-P1-4).
func (a *wakeAckStore) DeleteMatching(intentID string, expectedAttempt int, expectedLease string, expectedDigest *[32]byte) error {
	return a.DeleteMatchingCtx(context.Background(), intentID, expectedAttempt, expectedLease, expectedDigest)
}

func (a *wakeAckStore) DeleteMatchingCtx(ctx context.Context, intentID string, expectedAttempt int, expectedLease string, expectedDigest *[32]byte) error {
	if !a.enabled() || !ValidateEntityID(intentID) {
		return nil
	}
	unlock, lerr := a.lockIntentCtx(ctx, intentID)
	if lerr != nil {
		return lerr
	}
	defer unlock()

	root, err := a.openConfinedAckRoot(false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer root.Close()

	unflock, ferr := flockLedgerCtx(ctx, root)
	if ferr != nil {
		return ferr
	}
	defer unflock()

	var removed1, removed2 bool
	var err1, err2 error
	matched, matchErr := ackMatchesExpected(root, intentID, expectedAttempt, expectedLease, expectedDigest)
	if matchErr != nil {
		err1 = matchErr
	} else if matched {
		removed1, err1 = removeConfinedRegularFile(root, intentID+".json")
	}
	removed2, err2 = removeStartMarkerIfSuperseded(root, intentID, expectedAttempt, expectedLease)
	if removed1 || removed2 {
		if serr := syncConfinedRootDir(root); serr != nil && err1 == nil && err2 == nil {
			return serr
		}
	}
	if err1 != nil {
		return err1
	}
	return err2
}

// DeleteAckMatching removes ONLY <intentID>.json and ONLY when its current on-disk content
// matches the exact recorded/observed provenance (expectedAttempt, expectedLease, and non-nil
// expectedDigest) under cross-process flock, surfacing ErrUnsafeAckPath on FIFO/symlink and
// ErrWakeDispatchConflict on damaged provenance (R12-P2-1, R13-P1-4).
func (a *wakeAckStore) DeleteAckMatching(intentID string, expectedAttempt int, expectedLease string, expectedDigest *[32]byte) error {
	return a.DeleteAckMatchingCtx(context.Background(), intentID, expectedAttempt, expectedLease, expectedDigest)
}

func (a *wakeAckStore) DeleteAckMatchingCtx(ctx context.Context, intentID string, expectedAttempt int, expectedLease string, expectedDigest *[32]byte) error {
	if !a.enabled() || !ValidateEntityID(intentID) {
		return nil
	}
	unlock, lerr := a.lockIntentCtx(ctx, intentID)
	if lerr != nil {
		return lerr
	}
	defer unlock()

	root, err := a.openConfinedAckRoot(false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer root.Close()

	unflock, ferr := flockLedgerCtx(ctx, root)
	if ferr != nil {
		return ferr
	}
	defer unflock()

	matched, matchErr := ackMatchesExpected(root, intentID, expectedAttempt, expectedLease, expectedDigest)
	if matchErr != nil {
		return matchErr
	}
	if !matched {
		return nil
	}
	removed, err := removeConfinedRegularFile(root, intentID+".json")
	if err != nil {
		return err
	}
	if removed {
		return syncConfinedRootDir(root)
	}
	return nil
}

// hasIntentEvidenceInLockedRoot checks whether intentID has definitive ledger evidence
// (returning true, nil) vs uncertain ledger state due to an unsafe/unreadable/unidentifiable
// entry (returning false, err — NEVER coercing inspection errors to hasArtifact=true, err=nil
// so deferred-release entries are retained for retry while blocking dispatch fail-closed;
// R15-P1-4, R16-P1-3).
func hasIntentEvidenceInLockedRoot(root *os.Root, intentID string) (bool, error) {
	insp, inspectErr := inspectConfinedRootLocked(root)
	if !insp.DirSafe {
		if inspectErr != nil {
			return false, inspectErr
		}
		return false, errors.New("im wake ack: unsafe ledger directory")
	}
	// First check definitive evidence explicitly attributed to intentID (filename or body).
	for _, ack := range insp.Valid {
		if ack.IntentID == intentID {
			return true, nil
		}
	}
	var unidentifiableErr error
	for _, amb := range insp.Ambiguous {
		if len(amb.IntentIDs) == 0 {
			if unidentifiableErr == nil {
				unidentifiableErr = fmt.Errorf("im wake ack: unidentifiable ledger entry %q (%s)", amb.Filename, amb.Reason)
			}
			continue
		}
		for _, id := range amb.IntentIDs {
			if id == intentID {
				return true, nil
			}
		}
	}
	// No definitive evidence explicitly matched intentID; preserve any inspection/safety error
	// (e.g., an unrelated unsafe symlink or unidentifiable artifact) so callers fail closed
	// WITHOUT discarding deferred-release recovery entries!
	if inspectErr != nil {
		return false, inspectErr
	}
	if unidentifiableErr != nil {
		return false, unidentifiableErr
	}
	return false, nil
}

// HasArtifactCtx reports fail-closed whether ANY ledger artifact (filename-matched,
// renamed body-matched like other.json, .dispatching, .tmp, unreadable, or unidentifiable
// damaged/unsafe entry) exists for intentID using the exact same unified inspection logic
// as InspectCtx (R14-P1-2, R15-P1-4).
func (a *wakeAckStore) HasArtifactCtx(ctx context.Context, intentID string) (bool, error) {
	if !a.enabled() {
		return false, nil
	}
	if !ValidateEntityID(intentID) {
		return true, fmt.Errorf("im wake ack: invalid intent_id %q", intentID)
	}
	unlock, lerr := a.lockIntentCtx(ctx, intentID)
	if lerr != nil {
		return true, lerr
	}
	defer unlock()

	root, err := a.openConfinedAckRoot(false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return true, err
	}
	defer root.Close()

	unflock, ferr := flockLedgerCtx(ctx, root)
	if ferr != nil {
		return true, ferr
	}
	defer unflock()

	has, ierr := hasIntentEvidenceInLockedRoot(root, intentID)
	if ierr != nil {
		return true, ierr
	}
	return has, nil
}

// WithNoArtifactGuardCtx atomically holds both per-intent lock and OS directory flock across
// unified full-ledger artifact inspection (filename + body + .tmp + ambiguous) AND fn(),
// passing a recheck closure so SQLite release transactions can also re-verify zero artifacts
// AFTER acquiring SQLite's writer connection (closing both flocked and raw filesystem races;
// R15-P1-3, R15-P1-4).
func (a *wakeAckStore) WithNoArtifactGuardCtx(ctx context.Context, intentID string, fn func(recheck func() (bool, error)) error) (bool, error) {
	if !a.enabled() {
		return false, fn(func() (bool, error) { return false, nil })
	}
	if !ValidateEntityID(intentID) {
		return false, fmt.Errorf("im wake ack: invalid intent_id %q", intentID)
	}
	unlock, lerr := a.lockIntentCtx(ctx, intentID)
	if lerr != nil {
		return false, lerr
	}
	defer unlock()

	root, err := a.openConfinedAckRoot(true)
	if err != nil {
		return false, err
	}
	defer root.Close()

	unflock, ferr := flockLedgerCtx(ctx, root)
	if ferr != nil {
		return false, ferr
	}
	defer unflock()

	hasArt, ierr := hasIntentEvidenceInLockedRoot(root, intentID)
	if ierr != nil {
		return false, ierr
	}
	if hasArt {
		return true, nil
	}
	detectedDuringTx := false
	recheck := func() (bool, error) {
		h, rerr := hasIntentEvidenceInLockedRoot(root, intentID)
		if rerr != nil {
			return false, rerr
		}
		if h {
			detectedDuringTx = true
		}
		return h, nil
	}
	if ferr := fn(recheck); ferr != nil {
		return false, ferr
	}
	return detectedDuringTx, nil
}

// DeleteStartMatching removes ONLY <intentID>.dispatching when it strictly parses and
// matches the exact (expectedAttempt, expectedLease) provenance under cross-process flock,
// surfacing ErrUnsafeAckPath on FIFO/symlink entries and ErrWakeDispatchConflict on damaged/
// duplicate-key/non-canonical markers (R10-P1-1, R11-P1-1, R12-P2-1, R13-P1-4).
func (a *wakeAckStore) DeleteStartMatching(intentID string, expectedAttempt int, expectedLease string) error {
	return a.DeleteStartMatchingCtx(context.Background(), intentID, expectedAttempt, expectedLease)
}

func (a *wakeAckStore) DeleteStartMatchingCtx(ctx context.Context, intentID string, expectedAttempt int, expectedLease string) error {
	if !a.enabled() || !ValidateEntityID(intentID) || expectedAttempt <= 0 || strings.TrimSpace(expectedLease) == "" {
		return nil
	}
	unlock, lerr := a.lockIntentCtx(ctx, intentID)
	if lerr != nil {
		return lerr
	}
	defer unlock()

	root, err := a.openConfinedAckRoot(false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer root.Close()

	unflock, ferr := flockLedgerCtx(ctx, root)
	if ferr != nil {
		return ferr
	}
	defer unflock()

	raw, err := readConfinedRegularFile(root, intentID+".dispatching")
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	marker, perr := parseStrictWakeStartMarker(raw, intentID)
	if perr != nil {
		return perr
	}
	if marker.Attempt != expectedAttempt || marker.LeaseOwner != expectedLease {
		return nil
	}
	removed, err := removeConfinedRegularFile(root, intentID+".dispatching")
	if err != nil {
		return err
	}
	if removed {
		return syncConfinedRootDir(root)
	}
	return nil
}

// DeleteAckOnly removes ONLY the <intentID>.json ack file without touching any
// <intentID>.dispatching pre-dispatch marker (R9-P1-3).
func (a *wakeAckStore) DeleteAckOnly(intentID string) error {
	if !a.enabled() || !ValidateEntityID(intentID) {
		return nil
	}
	unlock := a.lockIntent(intentID)
	defer unlock()

	root, err := a.openConfinedAckRoot(false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer root.Close()

	unflock, ferr := flockLedger(root)
	if ferr != nil {
		return ferr
	}
	defer unflock()

	removed, err := removeConfinedRegularFile(root, intentID+".json")
	if err != nil {
		return err
	}
	if removed {
		return syncConfinedRootDir(root)
	}
	return nil
}

// DeleteStartOnly removes only the pre-dispatch .dispatching marker (e.g., when a
// company wake is cancelled/purged without writing a final ack).
func (a *wakeAckStore) DeleteStartOnly(intentID string) error {
	if !a.enabled() || !ValidateEntityID(intentID) {
		return nil
	}
	unlock := a.lockIntent(intentID)
	defer unlock()

	root, err := a.openConfinedAckRoot(false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer root.Close()

	unflock, ferr := flockLedger(root)
	if ferr != nil {
		return ferr
	}
	defer unflock()

	removed, err := removeConfinedRegularFile(root, intentID+".dispatching")
	if err != nil {
		return err
	}
	if removed {
		return syncConfinedRootDir(root)
	}
	return nil
}

// Inspect reads every entry in the confined ledger directory fail-closed (R8 P1-3, P1-4, P1-6;
// R9-P1-3, R9-P1-5, R9-P2-1).
//   - Directory-level failures (symlinked dir, unreadable dir, non-directory) return DirSafe=false
//     and an error so recovery refuses to replay ANY claimed intents blindly.
//   - Leaf symlinks and non-regular entries surface ErrUnsafeAckPath while preserving per-intent
//     isolation (DirSafe=true) so unrelated valid acks are still returned in res.Valid (R9-P2-1).
//   - Per-file damaged/incomplete/renamed/temp/dispatching artifacts collect BOTH filename-derived
//     and body-derived intent IDs so renaming a genuine ack to wrong_id.json STILL protects the
//     actual body-referenced intent from replay (R9-P1-5).
//   - An older attempt's .json ack NEVER supersedes a newer attempt's (or unparseable/different-lease)
//     .dispatching or .tmp artifact; instead the older ack is dropped from res.Valid and the newer
//     in-flight artifact holds the intent ambiguous (R9-P1-3).
func (a *wakeAckStore) Inspect() (wakeAckInspection, error) {
	return a.InspectCtx(context.Background())
}

func (a *wakeAckStore) InspectCtx(ctx context.Context) (wakeAckInspection, error) {
	var res wakeAckInspection
	if !a.enabled() {
		res.DirSafe = true
		return res, nil
	}
	root, err := a.openConfinedAckRoot(false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			res.DirSafe = true
			return res, nil
		}
		return res, err
	}
	defer root.Close()

	unflock, ferr := flockLedgerCtx(ctx, root)
	if ferr != nil {
		return res, ferr
	}
	defer unflock()

	return inspectConfinedRootLocked(root)
}

func inspectConfinedRootLocked(root *os.Root) (wakeAckInspection, error) {
	var res wakeAckInspection
	dirFile, err := root.Open(".")
	if err != nil {
		return res, fmt.Errorf("im wake ack: open dir: %w", err)
	}
	entries, err := dirFile.ReadDir(-1)
	_ = dirFile.Close()
	if err != nil {
		return res, fmt.Errorf("im wake ack: readdir: %w", err)
	}
	res.DirSafe = true

	validByIntent := make(map[string]WakeDispatchAck)
	digestByIntent := make(map[string][32]byte)
	var validOrder []string
	var deferredAmbiguous []ambiguousAckEntry
	var unsafeErr error

	for _, ent := range entries {
		name := ent.Name()
		intentFromName := parseAckFilenameIntentID(name)

		info, lerr := root.Lstat(name)
		if lerr != nil {
			deferredAmbiguous = append(deferredAmbiguous, ambiguousAckEntry{
				Filename:  name,
				IntentIDs: addUniqueIntentID(nil, intentFromName),
				Reason:    fmt.Sprintf("lstat failed: %v", lerr),
			})
			continue
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			if unsafeErr == nil {
				unsafeErr = fmt.Errorf("%w: symlink or non-regular entry %q", ErrUnsafeAckPath, name)
			}
			deferredAmbiguous = append(deferredAmbiguous, ambiguousAckEntry{
				Filename:  name,
				IntentIDs: addUniqueIntentID(nil, intentFromName),
				Reason:    "symlink or non-regular entry in ack ledger",
			})
			continue
		}

		// Temp-only (.tmp) or pre-dispatch (.dispatching) artifacts indicate an
		// interrupted dispatch/ack unless superseded by a valid <intentID>.json
		// with matching or strictly higher attempt/lease provenance (R9-P1-3).
		if strings.HasSuffix(name, ".tmp") || strings.HasSuffix(name, ".dispatching") {
			ids := addUniqueIntentID(nil, intentFromName)
			var attempt int
			var leaseOwner string
			parsed := false
			if raw, rerr := readConfinedRegularFile(root, name); rerr == nil {
				scan := scanTopLevelAckJSON(raw)
				ids = addUniqueIntentIDs(ids, scan.IntentIDs)
				var m wakeDispatchStartMarker
				if json.Unmarshal(raw, &m) == nil && !scan.DuplicateKey && !scan.HasNonCanonicalKey && scan.IntentKeyCount <= 1 {
					ids = addUniqueIntentID(ids, m.IntentID)
					if ValidateEntityID(m.IntentID) && m.Attempt > 0 && strings.TrimSpace(m.LeaseOwner) != "" &&
						(intentFromName == "" || intentFromName == m.IntentID) {
						attempt = m.Attempt
						leaseOwner = m.LeaseOwner
						parsed = true
					}
				} else {
					ids = addUniqueIntentID(ids, m.IntentID)
				}
			}
			deferredAmbiguous = append(deferredAmbiguous, ambiguousAckEntry{
				Filename:   name,
				IntentIDs:  ids,
				Attempt:    attempt,
				LeaseOwner: leaseOwner,
				Parsed:     parsed,
				Reason:     "incomplete or interrupted dispatch artifact",
			})
			continue
		}

		if !strings.HasSuffix(name, ".json") {
			continue
		}

		raw, rerr := readConfinedRegularFile(root, name)
		if rerr != nil {
			if errors.Is(rerr, ErrUnsafeAckPath) && unsafeErr == nil {
				unsafeErr = rerr
			}
			deferredAmbiguous = append(deferredAmbiguous, ambiguousAckEntry{
				Filename:  name,
				IntentIDs: addUniqueIntentID(nil, intentFromName),
				Reason:    fmt.Sprintf("unreadable ack file: %v", rerr),
			})
			continue
		}
		// R11-P1-5: Stream-scan the entire top-level JSON object BEFORE typed decoding so ALL
		// top-level intent_id values are protected even across duplicate keys, field-type errors,
		// or truncation (strictly excluding nested object/array keys).
		scan := scanTopLevelAckJSON(raw)
		if scan.IntentKeyCount > 1 || scan.DuplicateKey || scan.HasNonCanonicalKey {
			ids := addUniqueIntentID(nil, intentFromName)
			ids = addUniqueIntentIDs(ids, scan.IntentIDs)
			deferredAmbiguous = append(deferredAmbiguous, ambiguousAckEntry{
				Filename:  name,
				IntentIDs: ids,
				Reason:    "duplicate or non-canonical top-level keys in ack json",
			})
			continue
		}
		if rerr := validateWakeAckRawJSON(raw); rerr != nil {
			ids := addUniqueIntentID(nil, intentFromName)
			ids = addUniqueIntentIDs(ids, scan.IntentIDs)
			deferredAmbiguous = append(deferredAmbiguous, ambiguousAckEntry{
				Filename:  name,
				IntentIDs: ids,
				Reason:    fmt.Sprintf("invalid ack schema: %v", rerr),
			})
			continue
		}
		var ack WakeDispatchAck
		if jerr := json.Unmarshal(raw, &ack); jerr != nil {
			ids := addUniqueIntentID(nil, intentFromName)
			ids = addUniqueIntentID(ids, ack.IntentID)
			ids = addUniqueIntentIDs(ids, scan.IntentIDs)
			deferredAmbiguous = append(deferredAmbiguous, ambiguousAckEntry{
				Filename:  name,
				IntentIDs: ids,
				Reason:    fmt.Sprintf("corrupted ack json: %v", jerr),
			})
			continue
		}
		if verr := validateWakeDispatchAck(ack, name); verr != nil {
			ids := addUniqueIntentID(nil, intentFromName)
			ids = addUniqueIntentID(ids, ack.IntentID)
			ids = addUniqueIntentIDs(ids, scan.IntentIDs)
			deferredAmbiguous = append(deferredAmbiguous, ambiguousAckEntry{
				Filename:   name,
				IntentIDs:  ids,
				Attempt:    ack.Attempt,
				LeaseOwner: ack.LeaseOwner,
				Reason:     fmt.Sprintf("incomplete ack: %v", verr),
			})
			continue
		}
		validByIntent[ack.IntentID] = ack
		digestByIntent[ack.IntentID] = sha256.Sum256(raw)
		validOrder = append(validOrder, ack.IntentID)
	}

	shadowedValid := make(map[string]bool)
	for _, amb := range deferredAmbiguous {
		isInflightArtifact := strings.HasSuffix(amb.Filename, ".tmp") || strings.HasSuffix(amb.Filename, ".dispatching")
		if isInflightArtifact && len(amb.IntentIDs) == 1 && amb.Parsed {
			targetID := amb.IntentIDs[0]
			if ack, ok := validByIntent[targetID]; ok {
				// R9-P1-3: A valid .json ack ONLY supersedes a .dispatching/.tmp artifact when
				// the ack is strictly newer (ack.Attempt > amb.Attempt) OR matches the exact same
				// attempt AND lease_owner (ack.Attempt == amb.Attempt && ack.LeaseOwner == amb.LeaseOwner).
				if ack.Attempt > amb.Attempt || (ack.Attempt == amb.Attempt && ack.LeaseOwner == amb.LeaseOwner) {
					continue
				}
				// Newer/conflicting .dispatching or .tmp wins: drop the stale older .json ack
				// from res.Valid so it cannot overshadow or delete the newer in-flight marker!
				shadowedValid[targetID] = true
			}
		} else {
			for _, id := range amb.IntentIDs {
				if _, ok := validByIntent[id]; ok {
					shadowedValid[id] = true
				}
			}
		}
		res.Ambiguous = append(res.Ambiguous, amb)
	}

	res.ValidDigests = make(map[string][32]byte, len(validOrder))
	for _, id := range validOrder {
		if shadowedValid[id] {
			continue
		}
		res.Valid = append(res.Valid, validByIntent[id])
		res.ValidDigests[id] = digestByIntent[id]
	}
	return res, unsafeErr
}

func readConfinedRegularFile(root *os.Root, name string) ([]byte, error) {
	// R11-P1-4: Lstat + non-blocking no-follow open BEFORE fstat so a FIFO or symlink can
	// NEVER block ledger operations indefinitely or escape directory confinement!
	if linfo, lerr := root.Lstat(name); lerr != nil {
		return nil, lerr
	} else if linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: non-regular entry %q", ErrUnsafeAckPath, name)
	}
	f, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		if errors.Is(err, syscall.ELOOP) {
			return nil, fmt.Errorf("%w: symlink entry %q", ErrUnsafeAckPath, name)
		}
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: non-regular file %q", ErrUnsafeAckPath, name)
	}
	// R11-P1-3: Explicitly reject oversized files (> 1 MiB) instead of silently truncating!
	if info.Size() > maxWakeAckFileBytes {
		return nil, fmt.Errorf("%w: %q (%d bytes)", ErrOversizedAckFile, name, info.Size())
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxWakeAckFileBytes+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > maxWakeAckFileBytes {
		return nil, fmt.Errorf("%w: %q exceeds %d bytes", ErrOversizedAckFile, name, maxWakeAckFileBytes)
	}
	return raw, nil
}

// PurgeCompany removes ALL company-scoped acknowledgment artifacts inside the confined
// ledger directory — including malformed, truncated, unreadable, temp (.tmp), and
// .dispatching files belonging to company intents or unidentifiable non-local artifacts —
// while checking ctx cancellation and purgeFence on EVERY single filesystem mutation so
// ZERO unlinks or dir fsyncs execute after Service.Close() returns (R8 P1-6, P1-7, R11-P1-6).
func (a *wakeAckStore) PurgeCompany(ctx context.Context, companyIntentIDs, localIntentIDs map[string]bool) error {
	if !a.enabled() {
		return nil
	}
	var gate wakePurgeGate
	if ctx != nil {
		gate, _ = ctx.Value(wakePurgeGateKey{}).(wakePurgeGate)
	}
	checkAbort := func() error {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return checkWriteCancelCause(ctx, err)
			}
		}
		if gate != nil {
			if err := gate(func() error { return nil }); err != nil {
				return err
			}
		}
		return nil
	}
	if err := checkAbort(); err != nil {
		return err
	}

	root, err := a.openConfinedAckRoot(false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer root.Close()

	unflock, ferr := flockLedgerCtx(ctx, root)
	if ferr != nil {
		return ferr
	}
	defer unflock()

	if err := checkAbort(); err != nil {
		return err
	}
	dirFile, err := root.Open(".")
	if err != nil {
		return fmt.Errorf("im wake ack purge: open dir: %w", err)
	}
	entries, err := dirFile.ReadDir(-1)
	_ = dirFile.Close()
	if err != nil {
		return fmt.Errorf("im wake ack purge: readdir: %w", err)
	}

	var firstErr error
	removed := false
	for _, ent := range entries {
		if err := checkAbort(); err != nil {
			return err
		}

		name := ent.Name()
		intentID := parseAckFilenameIntentID(name)
		shouldRemove := false

		// 1. Explicitly known company intent ID -> ALWAYS remove regardless of readability/corruption!
		if intentID != "" && companyIntentIDs[intentID] {
			shouldRemove = true
		} else {
			info, lerr := root.Lstat(name)
			if lerr != nil {
				if firstErr == nil {
					firstErr = fmt.Errorf("im wake ack purge: lstat %q: %w", name, lerr)
				}
				continue
			}
			if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
				if firstErr == nil {
					firstErr = fmt.Errorf("%w: unexpected non-regular entry %q during purge", ErrUnsafeAckPath, name)
				}
				continue
			}

			// Inspect file content if readable to distinguish valid local acks from company or damaged artifacts.
			raw, rerr := readConfinedRegularFile(root, name)
			if rerr != nil {
				// Unreadable/oversized file: if not a verified local intent, MUST purge (or fail closed if unremovable!).
				if intentID == "" || !localIntentIDs[intentID] {
					shouldRemove = true
				}
			} else if strings.HasSuffix(name, ".json") {
				var ack WakeDispatchAck
				if jerr := json.Unmarshal(raw, &ack); jerr != nil {
					// Malformed/truncated JSON: purge unless definitely a known local intent.
					if intentID == "" || !localIntentIDs[intentID] {
						shouldRemove = true
					}
				} else if ack.EnrollmentID != "" {
					shouldRemove = true
				} else if !localIntentIDs[ack.IntentID] && !localIntentIDs[intentID] {
					// Incomplete JSON with no local owner -> purge so no company debris remains.
					if validateWakeDispatchAck(ack, name) != nil {
						shouldRemove = true
					}
				}
			} else if strings.HasSuffix(name, ".dispatching") {
				var m wakeDispatchStartMarker
				if jerr := json.Unmarshal(raw, &m); jerr != nil || m.EnrollmentID != "" || (!localIntentIDs[m.IntentID] && !localIntentIDs[intentID]) {
					shouldRemove = true
				}
			} else if strings.HasSuffix(name, ".tmp") {
				// Partial/temp files not owned by an active local intent are purged.
				if intentID == "" || !localIntentIDs[intentID] {
					shouldRemove = true
				}
			}
		}

		if shouldRemove {
			// R11-P1-6: Execute each single unlink inside the Service's per-instance purge gate
			// so Service.Close() atomically waits for at most one in-flight unlink and guarantees
			// ZERO further unlinks after Close() returns (without poisoning other Service instances!).
			var ok bool
			var rerr error
			doRemove := func() error {
				if ctx != nil {
					if cerr := ctx.Err(); cerr != nil {
						return checkWriteCancelCause(ctx, cerr)
					}
				}
				ok, rerr = removeConfinedRegularFile(root, name)
				return nil
			}
			var gateErr error
			if gate != nil {
				gateErr = gate(doRemove)
			} else {
				gateErr = doRemove()
			}
			if gateErr != nil {
				return gateErr
			}
			if rerr != nil {
				if firstErr == nil {
					firstErr = fmt.Errorf("im wake ack purge: remove %q: %w", name, rerr)
				}
				continue
			}
			if ok {
				removed = true
			}
		}
	}

	if removed {
		var serr error
		doSync := func() error {
			if ctx != nil {
				if cerr := ctx.Err(); cerr != nil {
					return checkWriteCancelCause(ctx, cerr)
				}
			}
			serr = syncConfinedRootDir(root)
			return nil
		}
		var gateErr error
		if gate != nil {
			gateErr = gate(doSync)
		} else {
			gateErr = doSync()
		}
		if gateErr != nil {
			return gateErr
		}
		if serr != nil && firstErr == nil {
			firstErr = fmt.Errorf("im wake ack purge: fsync dir: %w", serr)
		}
	}
	return firstErr
}
