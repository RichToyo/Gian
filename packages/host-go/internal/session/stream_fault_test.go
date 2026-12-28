package session

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type streamFixture struct {
	*Manager
	t   *testing.T
	log string
}

func newStreamFixture(t *testing.T, early string) streamFixture {
	t.Helper()
	m, _, _, _, dir := newTestSessionEnv(t, strings.Join([]string{proxy.CapSessionReplay, proxy.CapSessionFork, proxy.CapSessionForkAtTurn}, ","))
	log := filepath.Join(dir, "streams.log")
	m.SetHostServices(newStubHostServiceIssuer("http://example.test/mcp"))
	spawn := m.proxySpawner
	m.proxySpawner = func(ctx context.Context, s storage.Session, cwd string) (proxy.SpawnSpec, error) {
		spec, err := spawn(ctx, s, cwd)
		spec.EnvOptions.ExtraOverrides["GIAN_TEST_STREAM_LOG"] = log
		spec.EnvOptions.ExtraOverrides["GIAN_TEST_EARLY_UPDATE"] = early
		spec.EnvOptions.ExtraOverrides["GIAN_TEST_SAME_STREAM_RESUME"] = "1"
		return spec, err
	}
	return streamFixture{m, t, log}
}

func (f streamFixture) create(id string) *liveSession {
	f.t.Helper()
	if _, err := f.CreateSession(f.t.Context(), CreateSessionInput{ID: id, Executor: "codex"}); err != nil {
		f.t.Fatal(err)
	}
	return f.getLiveSession(id)
}

func (f streamFixture) send(id, text string) string {
	f.t.Helper()
	r, err := f.SendMessage(f.t.Context(), SendMessageInput{SessionID: id, Text: text, Busy: "fail"})
	if err != nil || r.State != "started" {
		f.t.Fatalf("send %q: %+v, %v", text, r, err)
	}
	return r.TurnID
}

func (f streamFixture) terminal(id, turn, want string) string {
	f.t.Helper()
	var status, detail string
	waitUntil(f.t, 5*time.Second, func() bool {
		err := f.db.Reader().QueryRowContext(f.t.Context(), "SELECT status, COALESCE(error_json,'') FROM turns WHERE id=?", turn).Scan(&status, &detail)
		return err == nil && status != "running" && !f.hasActiveTurn(id)
	}, "terminal turn "+turn)
	if status != want {
		f.t.Fatalf("turn %s: got %s (%s), want %s", turn, status, detail, want)
	}
	return detail
}

func (f streamFixture) expectTrace(want string) {
	f.t.Helper()
	got, err := os.ReadFile(f.log)
	if err != nil || string(got) != want {
		f.t.Fatalf("stream RPCs (%v):\n%s\nwant:\n%s", err, got, want)
	}
}

func TestStreamRegistrationImmediateUpdate(t *testing.T) {
	for _, timing := range []string{"before", "after"} {
		t.Run(timing, func(t *testing.T) {
			f := newStreamFixture(t, timing)
			ls := f.create("early")
			// The helper emits seq 1 before it answers the subsequent catalog.list.
			f.liveMu.RLock()
			rev := ls.turnConfigRevision
			f.liveMu.RUnlock()
			if rev != "early" {
				t.Fatalf("lost session.updated seq 1 %s the create response: revision %q", timing, rev)
			}
			f.terminal("early", f.send("early", "hello"), "completed")
		})
	}
}

func TestStreamSidechatResumeSameLiveStream(t *testing.T) {
	f := newStreamFixture(t, "")
	ctx := t.Context()
	f.create("parent")
	sc, err := f.CreateSidechat(ctx, "parent", "child")
	if err != nil {
		t.Fatal(err)
	}
	live := f.getLiveSession(sc.ID)
	resume := func(state string) {
		t.Helper()
		got, err := f.ResumeSidechat(ctx, sc.ID, "parent")
		if err != nil || got.Status != "open" || got.State != state || derefStrPtr(got.StreamID) != live.streamID {
			t.Fatalf("resume: status=%q state=%q stream=%q err=%v", got.Status, got.State, derefStrPtr(got.StreamID), err)
		}
	}
	waitEvent := func(turnID, event string) {
		t.Helper()
		waitUntil(t, 5*time.Second, func() bool {
			var count int
			err := f.db.Reader().QueryRowContext(ctx,
				"SELECT COUNT(*) FROM sidechat_events WHERE sidechat_id=? AND turn_id=? AND event_type=?",
				sc.ID, turnID, event).Scan(&count)
			return err == nil && count == 1 && (event != "state.turn-completed" || !f.hasActiveTurn(sc.ID))
		}, event+" on "+turnID)
	}

	resume("idle") // The Web client resumes immediately after opening.
	turn := f.send(sc.ID, "hold:open")
	waitEvent(turn, "state.turn-started")
	resume("running")
	if !f.hasActiveTurn(sc.ID) {
		t.Fatal("same-stream resume lost the active turn")
	}
	if _, err := live.client.TurnInterrupt(ctx, proxy.TurnInterruptParams{
		SessionID: sc.ID, StreamID: live.streamID, TurnID: turn,
	}); err != nil {
		t.Fatal(err)
	}
	waitEvent(turn, "state.turn-completed")
	resume("idle")
	waitEvent(f.send(sc.ID, "next"), "state.turn-completed")
	if !live.client.StreamReady(sc.ID, live.streamID) {
		t.Fatal("ordered events after resume faulted the live stream")
	}
}

func TestStreamFaultSiblingAndRecovery(t *testing.T) {
	f := newStreamFixture(t, "resume")
	a, b := f.create("a"), f.create("b")
	if a.client != b.client {
		t.Fatal("expected a shared proxy")
	}
	sibling := f.send("b", "hold:sibling")
	broken := f.send("a", "hold:sequence-gap")
	if detail := f.terminal("a", broken, "failed"); !strings.Contains(detail, "unexpected sequence 2 (expected 1)") {
		t.Fatalf("unexpected failure: %s", detail)
	}
	if a.client.StreamReady("a", a.streamID) {
		t.Fatal("faulted stream is still registered")
	}
	if f.getLiveSession("b") != b || !f.hasActiveTurn("b") || b.client.IsClosed() {
		t.Fatal("sibling binding or active turn was disturbed")
	}
	// No explicit recovery call. The proxy refuses another start while the old turn runs.
	next := f.send("a", "retry")
	f.terminal("a", next, "completed")
	fresh := f.getLiveSession("a")
	if fresh.client != b.client || fresh.streamID == a.streamID {
		t.Fatal("expected a fresh stream on the same client")
	}
	if _, err := a.client.TurnStart(t.Context(), proxy.TurnStartParams{SessionID: "a", StreamID: a.streamID, TurnID: "late"}); !errors.Is(err, proxy.ErrPreDispatch) {
		t.Fatalf("retired generation accepted a start: %v", err)
	}
	r, err := f.SendMessage(t.Context(), SendMessageInput{SessionID: "b", Text: "continue", Busy: "steer"})
	if err != nil || r.TurnID != sibling {
		t.Fatalf("sibling steer: %+v, %v", r, err)
	}
	f.terminal("b", sibling, "completed")
	f.expectTrace(fmt.Sprintf("create a stream-a -\ncreate b stream-b -\nstart b stream-b %s\nstart a stream-a %s\ninterrupt a stream-a %s\nclose a stream-a -\ncreate a stream-a-2 native-a\nstart a stream-a-2 %s\n", sibling, broken, broken, next))
}

func TestStreamFaultBeforeTurnAck(t *testing.T) {
	f := newStreamFixture(t, "")
	a, b := f.create("a"), f.create("b")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	_, err := f.SendMessage(ctx, SendMessageInput{SessionID: "a", Text: "hold:gap-before-ack"})
	if err == nil || !strings.Contains(err.Error(), "unexpected sequence 2 (expected 1)") {
		t.Fatalf("expected a stream fault, not a process timeout: %v", err)
	}
	f.terminal("a", f.send("a", "next"), "completed")
	f.terminal("b", f.send("b", "still here"), "completed")
	if a.client != b.client || f.getLiveSession("b") != b || b.client.IsClosed() {
		t.Fatal("idle sibling was retired")
	}
}

func TestStreamRenewalRetiresPreviousGeneration(t *testing.T) {
	f := newStreamFixture(t, "before")
	old := f.create("pa")
	last := f.send("pa", "first")
	f.terminal("pa", last, "completed")
	if _, err := f.db.Writer().ExecContext(t.Context(), `
		CREATE TABLE pa_native_seed_receipts(session_id TEXT, native_id TEXT);
		INSERT INTO pa_native_seed_receipts VALUES('pa','native-pa');
		INSERT INTO pa_bots(id,name,session_id) VALUES('bot','Archivist','pa');
	`); err != nil {
		t.Fatal(err)
	}
	if err := f.RenewIdleBotSession(t.Context(), PARenewal{SessionID: "pa", NativeID: "native-pa", BotID: "bot", TurnID: last, Reason: "daily"}); err != nil {
		t.Fatal(err)
	}
	if f.getLiveSession("pa") != nil || old.client.StreamReady("pa", old.streamID) {
		t.Fatal("old stream still attached")
	}
	if _, err := f.RecoverSession(t.Context(), "pa"); err != nil {
		t.Fatal(err)
	}
	fresh := f.getLiveSession("pa")
	if fresh.client != old.client || fresh.streamID == old.streamID {
		t.Fatal("expected replacement stream on the same shared client")
	}
	next := f.send("pa", "second")
	f.terminal("pa", next, "completed")
	f.expectTrace(fmt.Sprintf("create pa stream-pa -\nstart pa stream-pa %s\nclose pa stream-pa -\ncreate pa stream-pa-2 -\nstart pa stream-pa-2 %s\n", last, next))
}
