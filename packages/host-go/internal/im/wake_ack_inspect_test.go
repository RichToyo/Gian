package im

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Direct white-box verification of R9-P2-1: wakeAckStore.Inspect() MUST return ErrUnsafeAckPath
// when leaf symlinks or non-regular files (FIFO) appear in the ledger directory, while keeping
// DirSafe=true and returning unrelated valid acks in res.Valid for per-intent isolation.
func TestR9_P2_1_WakeAckStoreInspectReturnsErrUnsafeAckPathOnLeafSymlinkAndFIFO(t *testing.T) {
	working := PhaseWorking
	mkValid := func(id string) []byte {
		raw, err := json.Marshal(WakeDispatchAck{
			IntentID:       id,
			ConversationID: "conv_insp",
			MessageID:      "msg_insp",
			BotMemberID:    "bot_insp",
			Attempt:        1,
			LeaseOwner:     "lease_insp",
			Status:         "done",
			Dispatched:     true,
			DispatchedAt:   FormatTimestamp(time.Now().UTC()),
			Receipt:        Receipt{MessageID: "msg_insp", BotMemberID: "bot_insp", Phase: &working, UpdatedAt: FormatTimestamp(time.Now().UTC())},
			Meta:           ReceiptMeta{MessageID: "msg_insp", BotMemberID: "bot_insp"},
		})
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		return raw
	}

	t.Run("leaf_symlink", func(t *testing.T) {
		tmp := t.TempDir()
		ackDir := filepath.Join(tmp, "acks")
		if err := os.MkdirAll(ackDir, 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		outside := filepath.Join(tmp, "outside.json")
		_ = os.WriteFile(outside, mkValid("wake_sym_1"), 0o600)
		if err := os.Symlink(outside, filepath.Join(ackDir, "wake_sym_1.json")); err != nil {
			t.Fatalf("symlink: %v", err)
		}
		if err := os.WriteFile(filepath.Join(ackDir, "wake_ok_1.json"), mkValid("wake_ok_1"), 0o600); err != nil {
			t.Fatalf("write ok: %v", err)
		}

		insp, err := newWakeAckStore(ackDir).Inspect()
		if !errors.Is(err, ErrUnsafeAckPath) {
			t.Fatalf("R9-P2-1 VIOLATION: Inspect() on leaf symlink returned err=%v, want ErrUnsafeAckPath", err)
		}
		if !insp.DirSafe || len(insp.Valid) != 1 || insp.Valid[0].IntentID != "wake_ok_1" || len(insp.Ambiguous) != 1 {
			t.Fatalf("unexpected inspection result: %+v", insp)
		}
	})

	t.Run("leaf_fifo", func(t *testing.T) {
		tmp := t.TempDir()
		ackDir := filepath.Join(tmp, "acks")
		if err := os.MkdirAll(ackDir, 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := syscall.Mkfifo(filepath.Join(ackDir, "wake_fifo_1.json"), 0o600); err != nil {
			t.Fatalf("mkfifo: %v", err)
		}
		if err := os.WriteFile(filepath.Join(ackDir, "wake_ok_2.json"), mkValid("wake_ok_2"), 0o600); err != nil {
			t.Fatalf("write ok: %v", err)
		}

		insp, err := newWakeAckStore(ackDir).Inspect()
		if !errors.Is(err, ErrUnsafeAckPath) {
			t.Fatalf("R9-P2-1 VIOLATION: Inspect() on FIFO returned err=%v, want ErrUnsafeAckPath", err)
		}
		if !insp.DirSafe || len(insp.Valid) != 1 || insp.Valid[0].IntentID != "wake_ok_2" || len(insp.Ambiguous) != 1 {
			t.Fatalf("unexpected inspection result: %+v", insp)
		}
	})
}

// R11-P2-1: Recording and deleting 128 distinct intents MUST evict idle mutex entries
// so intentMu returns to size 0 (preventing unbounded memory growth).
func TestR11_P2_1_IntentMutexMapEvictsIdleEntries(t *testing.T) {
	ackDir := filepath.Join(t.TempDir(), "acks")
	ws := newWakeAckStore(ackDir)
	working := PhaseWorking

	for i := 0; i < 128; i++ {
		id := fmt.Sprintf("wake_evict_%03d", i)
		if err := ws.RecordStart(id, "", 1, "lease_evict"); err != nil {
			t.Fatalf("RecordStart %s: %v", id, err)
		}
		digest, recorded, err := ws.RecordWithDigest(WakeDispatchAck{
			IntentID: id, ConversationID: "conv_e", MessageID: "msg_e", BotMemberID: "bot_e",
			Attempt: 1, LeaseOwner: "lease_evict", Status: "done", Dispatched: true,
			DispatchedAt: FormatTimestamp(time.Now().UTC()),
			Receipt:      Receipt{MessageID: "msg_e", BotMemberID: "bot_e", Phase: &working, UpdatedAt: FormatTimestamp(time.Now().UTC())},
			Meta:         ReceiptMeta{MessageID: "msg_e", BotMemberID: "bot_e"},
		})
		if err != nil || !recorded {
			t.Fatalf("RecordWithDigest %s: recorded=%v err=%v", id, recorded, err)
		}
		if err := ws.DeleteMatching(id, 1, "lease_evict", &digest); err != nil {
			t.Fatalf("DeleteMatching %s: %v", id, err)
		}
	}

	if n := ws.intentMutexCount(); n != 0 {
		t.Fatalf("R11-P2-1 VIOLATION: intentMu retained %d idle mutex entries after 128 record/delete cycles (want 0)", n)
	}
	entries, err := os.ReadDir(ackDir)
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected 0 remaining files in ackDir, got %d", len(entries))
	}
}

// R11-P1-5 white-box: scanTopLevelAckJSON MUST collect ALL duplicate top-level intent_id values
// while strictly excluding nested object/array intent_id keys!
func TestR11_P1_5_ScanTopLevelExcludesNestedKeysAndCollectsAllDuplicates(t *testing.T) {
	raw := []byte(`{"nested":{"intent_id":"wake_nested_ignore"},"arr":[{"intent_id":"wake_arr_ignore"}],"intent_id":"wake_top_1","attempt":"1","intent_id":"wake_top_2"}`)
	scan := scanTopLevelAckJSON(raw)
	if !scan.DuplicateKey || scan.IntentKeyCount != 2 {
		t.Fatalf("expected DuplicateKey=true IntentKeyCount=2, got %+v", scan)
	}
	if len(scan.IntentIDs) != 2 || scan.IntentIDs[0] != "wake_top_1" || scan.IntentIDs[1] != "wake_top_2" {
		t.Fatalf("R11-P1-5 VIOLATION: unexpected top-level intent IDs: %+v", scan.IntentIDs)
	}

	// Verify > 1 MiB file is rejected by readConfinedRegularFile instead of silently truncated (R11-P1-3).
	ackDir := filepath.Join(t.TempDir(), "oversize")
	if err := os.MkdirAll(ackDir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	big := strings.Repeat(" ", maxWakeAckFileBytes+16)
	if err := os.WriteFile(filepath.Join(ackDir, "wake_big.json"), []byte(big), 0o600); err != nil {
		t.Fatalf("write big: %v", err)
	}
	root, err := os.OpenRoot(ackDir)
	if err != nil {
		t.Fatalf("OpenRoot: %v", err)
	}
	defer root.Close()
	if _, rerr := readConfinedRegularFile(root, "wake_big.json"); !errors.Is(rerr, ErrOversizedAckFile) {
		t.Fatalf("R11-P1-3 VIOLATION: oversized file expected ErrOversizedAckFile, got %v", rerr)
	}
}

// R11-P2-2 white-box: Even when opCtx ALREADY has errServiceClosing as its cancel cause,
// unrelated SQLite busy/interrupt errors MUST NOT be rewritten to 409 IM_BUSY, and a
// caller-first wrapped context.Canceled MUST NOT be rewritten to 409 IM_BUSY!
func TestR11_P2_2_WhiteBoxNormalizeClosingCancelStrictCausality(t *testing.T) {
	svc := &Service{}
	svc.closing = true

	// 1. opCtx already has errServiceClosing cause, yet returned error is SQLite busy/interrupt.
	opCtx, opCancel := context.WithCancelCause(context.Background())
	opCancel(newClosingBusyError())
	sqliteBusy := errors.New("database is locked (SQLITE_BUSY)")
	if got := svc.normalizeClosingCancel(context.Background(), opCtx, sqliteBusy); got != sqliteBusy {
		t.Fatalf("R11-P2-2 VIOLATION: SQLite busy error was rewritten with existing closing cause: got %v", got)
	}
	if got := checkWriteCancelCause(opCtx, sqliteBusy); got != sqliteBusy {
		t.Fatalf("R11-P2-2 VIOLATION: checkWriteCancelCause rewrote SQLite busy error: got %v", got)
	}

	// 2. Caller cancels FIRST with wrapped context.Canceled, THEN opCancel(newClosingBusyError()) fires.
	callerCtx, callerCancel := context.WithCancelCause(context.Background())
	opCtx2, opCancel2 := context.WithCancelCause(callerCtx)
	wrappedCancel := fmt.Errorf("caller stop: %w", context.Canceled)
	callerCancel(wrappedCancel)
	opCancel2(newClosingBusyError())
	if got := svc.normalizeClosingCancel(callerCtx, opCtx2, wrappedCancel); got != wrappedCancel {
		t.Fatalf("R11-P2-2 VIOLATION: caller-first wrapped cancellation was rewritten: got %v", got)
	}
	if got := checkWriteCancelCause(opCtx2, wrappedCancel); got != wrappedCancel {
		t.Fatalf("R11-P2-2 VIOLATION: checkWriteCancelCause rewrote caller-first wrapped cancellation: got %v", got)
	}

	// 3. Service Close() cancels FIRST while caller is live -> MUST return 409 IM_BUSY!
	var he *HostError
	if got := svc.normalizeClosingCancel(context.Background(), opCtx, context.Canceled); !errors.As(got, &he) || he.Code != HostErrBusy {
		t.Fatalf("R11-P2-2 VIOLATION: close-first cancellation expected 409 IM_BUSY, got %v", got)
	}
}

// R12-P1-6 white-box: A simulated 150ms stalled filesystem op inside wakePurgeGate MUST NOT
// cause Service.Close() (CloseTimeout=5ms) to block past its shutdown ceiling, and once the
// stalled op exits, any subsequent purge op MUST immediately abort with 409 IM_BUSY!
func TestR12_P1_6_StalledPurgeGateRespectsCloseTimeoutAndBlocksSubsequentOps(t *testing.T) {
	svc := &Service{closeTimeout: 5 * time.Millisecond}
	gate := svc.wakePurgeGate()

	inStall := make(chan struct{})
	releaseStall := make(chan struct{})
	stallDone := make(chan error, 1)

	go func() {
		stallDone <- gate(func() error {
			close(inStall)
			<-releaseStall
			return nil
		})
	}()

	<-inStall
	start := time.Now()
	svc.Close()
	elapsed := time.Since(start)
	if elapsed > 60*time.Millisecond {
		close(releaseStall)
		t.Fatalf("R12-P1-6 VIOLATION: Close() blocked %v on stalled purge op (CloseTimeout=5ms)!", elapsed)
	}

	close(releaseStall)
	if err := <-stallDone; err != nil {
		t.Fatalf("stalled op returned unexpected error: %v", err)
	}

	var ranAfterClose bool
	err := gate(func() error {
		ranAfterClose = true
		return nil
	})
	var he *HostError
	if ranAfterClose || !errors.As(err, &he) || he.Code != HostErrBusy {
		t.Fatalf("R12-P1-6 VIOLATION: subsequent purge op after Close ran=%v err=%v (want false, 409 IM_BUSY)", ranAfterClose, err)
	}
}

// R13-P2-1 white-box: While another goroutine holds the per-intent semaphore waiting on a
// contended OS flock, a second RecordStartCtx/RecordWithDigestCtx/DeleteStartMatchingCtx call
// on the SAME intent with a 15ms deadline MUST fail promptly with context.DeadlineExceeded
// (<< 100ms) AND evict the per-intent entry cleanly (intentMutexCount() == 0) once released!
func TestR13_P2_1_ContendedPerIntentLockRespectsContextDeadlineAndEvictsCleanly(t *testing.T) {
	ackDir := filepath.Join(t.TempDir(), "acks")
	if err := os.MkdirAll(ackDir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	ws := newWakeAckStore(ackDir)

	// Hold exclusive OS flock on ackDir so holder goroutine acquires intentMu["wake_r13_p21"]
	// and blocks inside flockLedgerCtx.
	lockDir, err := os.Open(ackDir)
	if err != nil {
		t.Fatalf("open ackDir: %v", err)
	}
	if err := syscall.Flock(int(lockDir.Fd()), syscall.LOCK_EX); err != nil {
		_ = lockDir.Close()
		t.Fatalf("flock: %v", err)
	}
	unlocked := false
	unlockFlock := func() {
		if !unlocked {
			unlocked = true
			_ = syscall.Flock(int(lockDir.Fd()), syscall.LOCK_UN)
			_ = lockDir.Close()
		}
	}
	defer unlockFlock()

	holderCtx, holderCancel := context.WithCancel(context.Background())
	defer holderCancel()
	holderDone := make(chan error, 1)
	go func() {
		holderDone <- ws.RecordStartCtx(holderCtx, "wake_r13_p21", "", 1, "lease_holder")
	}()

	// Wait until holder is registered in intentMu.
	deadlineWait := time.Now().Add(2 * time.Second)
	for ws.intentMutexCount() == 0 && time.Now().Before(deadlineWait) {
		time.Sleep(2 * time.Millisecond)
	}
	if ws.intentMutexCount() != 1 {
		t.Fatalf("expected holder to register 1 intent mutex, got %d", ws.intentMutexCount())
	}

	// Second caller on the SAME intent with a 15ms deadline MUST return DeadlineExceeded quickly!
	shortCtx, shortCancel := context.WithTimeout(context.Background(), 15*time.Millisecond)
	start := time.Now()
	err2 := ws.RecordStartCtx(shortCtx, "wake_r13_p21", "", 2, "lease_waiter")
	elapsed := time.Since(start)
	shortCancel()
	if !errors.Is(err2, context.DeadlineExceeded) {
		t.Fatalf("R13-P2-1 VIOLATION: expected context.DeadlineExceeded, got %v", err2)
	}
	if elapsed > 80*time.Millisecond {
		t.Fatalf("R13-P2-1 VIOLATION: contended per-intent lock blocked %v (deadline 15ms)!", elapsed)
	}

	// Verify DeleteStartMatchingCtx also honors a short deadline while intent lock is held.
	shortCtx2, shortCancel2 := context.WithTimeout(context.Background(), 15*time.Millisecond)
	start2 := time.Now()
	err3 := ws.DeleteStartMatchingCtx(shortCtx2, "wake_r13_p21", 1, "lease_holder")
	elapsed2 := time.Since(start2)
	shortCancel2()
	if !errors.Is(err3, context.DeadlineExceeded) {
		t.Fatalf("R13-P2-1 VIOLATION: DeleteStartMatchingCtx expected context.DeadlineExceeded, got %v", err3)
	}
	if elapsed2 > 80*time.Millisecond {
		t.Fatalf("R13-P2-1 VIOLATION: DeleteStartMatchingCtx blocked %v (deadline 15ms)!", elapsed2)
	}

	// Release holder via cancel + unlock flock, then verify complete map eviction (count == 0).
	holderCancel()
	unlockFlock()
	<-holderDone

	if n := ws.intentMutexCount(); n != 0 {
		t.Fatalf("R13-P2-1 VIOLATION: intentMu leaked %d entries after cancel/release (want 0)", n)
	}
}
