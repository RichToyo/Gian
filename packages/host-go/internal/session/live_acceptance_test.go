package session

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func liveFixture(t *testing.T, env map[string]string) streamFixture {
	f := newStreamFixture(t, "")
	spawn := f.proxySpawner
	f.proxySpawner = func(ctx context.Context, s storage.Session, cwd string) (proxy.SpawnSpec, error) {
		spec, err := spawn(ctx, s, cwd)
		for k, v := range env {
			spec.EnvOptions.ExtraOverrides[k] = v
		}
		return spec, err
	}
	return f
}

func TestDelayedNativeSessionRestart(t *testing.T) {
	f := liveFixture(t, map[string]string{"GIAN_TEST_LAZY_NATIVE": "1"})
	ls := f.create("pi")
	if ls.nativeSessionID != "" {
		t.Fatal("unexpected initial ID")
	}
	turn := f.send("pi", "first")
	f.terminal("pi", turn, "completed")
	f.handleProxyNotification(&proxy.Notification{Client: ls.client, StreamID: ls.streamID, SessionID: "pi", Scope: proxy.ScopeSession, Method: proxy.NotifySessionUpdated, Data: proxy.SessionUpdatedData{NativeSession: &proxy.NativeSessionRef{ID: "pi-native"}}})
	if ls.nativeSessionID != "pi-native" {
		t.Fatal("missing live native ID")
	}
	if err := f.Close(t.Context()); err != nil {
		t.Fatal(err)
	}
	f.Manager = restartTestManager(t, f.Manager)
	recovered, err := f.RecoverSession(t.Context(), "pi")
	if err != nil || derefStrPtr(recovered.NativeSessionID) != "pi-native" {
		t.Fatalf("resume: %+v %v", recovered, err)
	}
	log, err := os.ReadFile(f.log)
	if err != nil || !strings.Contains(string(log), "create pi stream-pi pi-native\n") {
		t.Fatalf("missing resume RPC: %s %v", log, err)
	}
}

func TestKilledCLIDirectSend(t *testing.T) {
	for _, code := range []string{"SESSION_STALE", "SESSION_CLOSED", "SESSION_NOT_FOUND"} {
		t.Run(code, func(t *testing.T) {
			f := liveFixture(t, map[string]string{"GIAN_TEST_STALE_START": code})
			f.create("direct")
			id := f.send("direct", "hello")
			f.terminal("direct", id, "completed")
			f.expectTrace(fmt.Sprintf("create direct stream-direct -\nstart direct stream-direct %s\nclose direct stream-direct -\ncreate direct stream-direct-2 native-direct\nstart direct stream-direct-2 %s\n", id, id))
		})
	}
}

func TestKilledCLIBeforeFirstNativePrompt(t *testing.T) {
	f := liveFixture(t, map[string]string{
		"GIAN_TEST_STALE_START":           "SESSION_STALE",
		"GIAN_TEST_REJECT_NATIVE_SESSION": "native-first",
	})
	f.create("first")
	f.terminal("first", f.send("first", "hello"), "completed")
}

func TestKilledCLIQueuedSend(t *testing.T) {
	for _, always := range []string{"0", "1"} {
		t.Run("always-stale-"+always, func(t *testing.T) {
			f := liveFixture(t, map[string]string{"GIAN_TEST_STALE_START": "SESSION_STALE", "GIAN_TEST_ALWAYS_STALE": always})
			f.create("queue")
			if _, _, _, err := f.AddQueue(t.Context(), "queue", "hello", nil, nil, nil, ""); err != nil {
				t.Fatal(err)
			}
			f.startQueue("queue", 0)
			waitUntil(t, 10*time.Second, func() bool {
				q, _, err := f.ListQueue(t.Context(), "queue")
				return err == nil && !f.hasActiveTurn("queue") && ((always == "1" && len(q) == 1 && q[0].HoldReason != "") || (always == "0" && len(q) == 0))
			}, "queue settlement")
			var messages, turns int
			if err := f.db.Reader().QueryRow("SELECT COUNT(*),(SELECT COUNT(*) FROM turns WHERE session_id='queue') FROM events WHERE session_id='queue' AND type='user_message'").Scan(&messages, &turns); err != nil || messages != 1 || turns != 1 {
				t.Fatalf("turns %d messages %d: %v", turns, messages, err)
			}
			log, err := os.ReadFile(f.log)
			if err != nil || strings.Count(string(log), "start queue ") != 2 {
				t.Fatalf("wrong retry count: %s %v", log, err)
			}
		})
	}
}

func TestForceRecoverHealthyConnector(t *testing.T) {
	f := liveFixture(t, nil)
	old := f.create("force")
	if _, err := f.recoverSession(t.Context(), "force", true); err != nil {
		t.Fatal(err)
	}
	fresh := f.getLiveSession("force")
	if fresh == nil || fresh == old || fresh.streamID == old.streamID || old.client.StreamReady("force", old.streamID) {
		t.Fatal("did not replace the healthy stream")
	}
	f.terminal("force", f.send("force", "hello"), "completed")
}

func TestForkFromBubbleNativeTurn(t *testing.T) {
	f := liveFixture(t, map[string]string{"GIAN_TEST_PROXY_DISABLE_CAPS": ""})
	ls := f.create("parent")
	id := f.send("parent", "hold:fork")
	f.handleProxyNotification(&proxy.Notification{Client: ls.client, Scope: proxy.ScopeTurn, Method: proxy.NotifyTurnCompleted, SessionID: "parent", StreamID: ls.streamID, TurnID: id, SourceTurnID: "native-turn", EventID: "end", Data: proxy.TurnCompletedData{StopReason: "completed"}})
	f.terminal("parent", id, "completed")
	input := ForkSessionInput{SourceSessionID: "parent", Name: "Branch", Anchor: ForkAnchorInput{Type: "turn", TurnID: id, SourceTurnID: "wrong"}}
	if _, _, err := f.ForkSession(t.Context(), input); err == nil {
		t.Fatal("accepted a mismatched anchor")
	}
	input.Anchor.SourceTurnID = "native-turn"
	if _, _, err := f.ForkSession(t.Context(), input); err != nil {
		t.Fatal(err)
	}
}

func TestQueuedSendDuringZCodeExit(t *testing.T) {
	f := liveFixture(t, map[string]string{"GIAN_TEST_STALE_START": "SESSION_STALE"})
	ls := f.create("exiting")
	first := f.send("exiting", "hold:before-crash")
	if _, _, _, err := f.AddQueue(t.Context(), "exiting", "queued once", nil, nil, nil, ""); err != nil {
		t.Fatal(err)
	}
	f.handleProxyNotification(&proxy.Notification{Client: ls.client, Scope: proxy.ScopeTurn, Method: proxy.NotifyTurnFailed, SessionID: "exiting", StreamID: ls.streamID, TurnID: first, SourceTurnID: "turn_first", EventID: "crash", Data: proxy.TurnFailedData{Error: proxy.RuntimeErrorData{Message: "CLI exited"}}})
	waitUntil(t, 10*time.Second, func() bool {
		q, _, err := f.ListQueue(t.Context(), "exiting")
		return err == nil && len(q) == 0 && !f.hasActiveTurn("exiting")
	}, "queued turn after CLI exit")
	var turns, messages, completed int
	if err := f.db.Reader().QueryRow("SELECT COUNT(*),SUM(status='completed'),(SELECT COUNT(*) FROM events WHERE session_id='exiting' AND type='user_message') FROM turns WHERE session_id='exiting'").Scan(&turns, &completed, &messages); err != nil || turns != 2 || completed != 1 || messages != 2 {
		t.Fatalf("turns=%d completed=%d messages=%d err=%v", turns, completed, messages, err)
	}
}

func TestZCodeLegacyForkUsesStoredAssistant(t *testing.T) {
	f := liveFixture(t, map[string]string{"GIAN_TEST_PROXY_DISABLE_CAPS": "", "GIAN_TEST_PROXY_PLUGIN_ID": "zcode"})
	if _, err := f.CreateSession(t.Context(), CreateSessionInput{ID: "legacy", Executor: "zcode"}); err != nil {
		t.Fatal(err)
	}
	ls := f.getLiveSession("legacy")
	id := f.send("legacy", "hold:fork")
	text := "answer"
	for _, n := range []*proxy.Notification{
		{Method: proxy.NotifyContentCompleted, EventID: "text", Data: proxy.ContentCompletedData{Kind: "text", ContentID: "msg_answer", Content: &text}},
		{Method: proxy.NotifyTurnCompleted, EventID: "done", Data: proxy.TurnCompletedData{StopReason: "completed"}},
	} {
		n.Client, n.Scope, n.SessionID, n.StreamID, n.TurnID, n.SourceTurnID = ls.client, proxy.ScopeTurn, "legacy", ls.streamID, id, "turn_old"
		f.handleProxyNotification(n)
	}
	f.terminal("legacy", id, "completed")
	for _, src := range []string{"msg_other", "turn_old", id, "msg_answer"} {
		_, origin, err := f.ForkSession(t.Context(), ForkSessionInput{SourceSessionID: "legacy", Anchor: ForkAnchorInput{Type: "turn", TurnID: id, SourceTurnID: src}})
		if src == "msg_other" {
			if err == nil {
				t.Fatal("accepted unrelated assistant")
			}
			continue
		}
		if err != nil || origin["source_turn_id"] != "msg_answer" {
			t.Fatalf("source=%s origin=%+v err=%v", src, origin, err)
		}
	}
}
