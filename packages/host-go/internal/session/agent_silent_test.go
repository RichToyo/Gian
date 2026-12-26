package session

import (
	"context"
	"errors"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

const testCallLimit = 3 * time.Second

func (e *queueEnv) pid() int {
	e.t.Helper()
	ls := e.getLiveSession(e.sess.ID)
	if ls == nil {
		e.t.Fatal("no agent process")
	}
	return ls.client.PID()
}

func (e *queueEnv) turn(id string) (status, reason string) {
	e.t.Helper()
	if err := e.db.Reader().QueryRow(`SELECT status, COALESCE(error_json, '') FROM turns WHERE id = ?`, id).Scan(&status, &reason); err != nil {
		e.t.Fatal(err)
	}
	return status, reason
}

func alive(pid int) bool { return syscall.Kill(pid, 0) == nil }

// neighbour is a second session of the same agent, in the same process.
func (e *queueEnv) neighbour() *queueEnv {
	e.t.Helper()
	sess, err := e.CreateSession(context.Background(), CreateSessionInput{WorkspaceID: e.sess.WorkspaceID, AgentID: e.sess.AgentID, Executor: "codex"})
	if err != nil {
		e.t.Fatal(err)
	}
	n := &queueEnv{Manager: e.Manager, t: e.t, db: e.db, sess: sess}
	if n.pid() != e.pid() {
		e.t.Fatal("the two sessions should share a process")
	}
	return n
}

func TestSilentAgentIsReplaced(t *testing.T) {
	t.Parallel()
	e := newQueueEnvWithLimit(t, testCallLimit)
	pid := e.pid()
	_, err := e.SendMessage(context.Background(), SendMessageInput{SessionID: e.sess.ID, Text: "mute:first", Busy: "queue"})
	if !errors.Is(err, proxy.ErrNoAnswer) || !strings.Contains(err.Error(), "didn't answer within") {
		t.Fatalf("got %v", err)
	}
	waitUntil(t, 10*time.Second, func() bool { return !alive(pid) }, "the silent process is stopped")
	e.send("second")
	e.wantTurns("mute:first", "second")
	var firstTurn string
	if err := e.db.Reader().QueryRow(`SELECT id FROM turns WHERE turn_number = 1`).Scan(&firstTurn); err != nil {
		t.Fatal(err)
	}
	if status, reason := e.turn(firstTurn); status != "failed" || !strings.Contains(reason, "didn't answer within") {
		t.Fatalf("status %q, reason %q", status, reason)
	}
}

// Some agents run every session in one process. A session that gets no answer must not take the
// healthy turns of the others down.
func TestSilentAgentKeepsWorkingForOthers(t *testing.T) {
	t.Parallel()
	e := newQueueEnvWithLimit(t, testCallLimit)
	other := e.neighbour()
	pid := e.pid()
	work := other.send("hold:work")
	if _, err := e.SendMessage(context.Background(), SendMessageInput{SessionID: e.sess.ID, Text: "mute:first", Busy: "queue"}); !errors.Is(err, proxy.ErrNoAnswer) {
		t.Fatalf("got %v", err)
	}
	e.send("second") // connects again
	e.wantTurns("mute:first", "second")
	if status, _ := other.turn(work.TurnID); status != "running" || !alive(pid) || e.pid() != pid || other.pid() != pid {
		t.Fatalf("the other session's turn is %q, process alive: %v", status, alive(pid))
	}
	if _, err := other.StopSession(context.Background(), other.sess.ID, nil); err != nil { // the agent still listens to it
		t.Fatal(err)
	}
	if status, _ := other.turn(work.TurnID); status != "stopped" {
		t.Fatalf("the other session's turn is %q", status)
	}
}

func TestSilentAgentWhileConnecting(t *testing.T) {
	t.Parallel()
	e := newQueueEnvWithLimit(t, testCallLimit)
	other := e.neighbour()
	work := other.send("hold:work")
	pid := e.pid()
	e.takeLiveSession(e.sess.ID)
	if err := syscall.Kill(pid, syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	if _, err := e.RecoverSession(context.Background(), e.sess.ID); !errors.Is(err, proxy.ErrNoAnswer) {
		t.Fatalf("got %v", err)
	}
	time.Sleep(200 * time.Millisecond)
	if status, _ := other.turn(work.TurnID); status != "running" || !alive(pid) {
		t.Fatalf("the other session's turn is %q, process alive: %v", status, alive(pid))
	}
	_ = syscall.Kill(pid, syscall.SIGCONT)
	if _, err := other.StopSession(context.Background(), other.sess.ID, nil); err != nil {
		t.Fatal(err)
	}
	// Nobody works in it any more: now a silent process is stopped, and the next message gets a new one.
	_ = syscall.Kill(pid, syscall.SIGSTOP)
	if _, err := e.RecoverSession(context.Background(), e.sess.ID); !errors.Is(err, proxy.ErrNoAnswer) {
		t.Fatalf("got %v", err)
	}
	waitUntil(t, 10*time.Second, func() bool { return !alive(pid) }, "the silent process is stopped")
	e.send("hello")
	e.wantTurns("hello")
}

func TestAgentThatNeverStarts(t *testing.T) {
	t.Parallel()
	e := newQueueEnvWithLimit(t, testCallLimit)
	pid := e.pid()
	spawn := e.proxySpawner
	broken := true
	e.proxySpawner = func(ctx context.Context, s storage.Session, path string) (proxy.SpawnSpec, error) {
		spec, err := spawn(ctx, s, path)
		if broken {
			spec.Command, spec.Args = "/bin/sleep", []string{"600"}
		}
		return spec, err
	}
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	waitUntil(t, 5*time.Second, func() bool { return e.getLiveSession(e.sess.ID) == nil }, "the old process is gone")
	if _, err := e.RecoverSession(context.Background(), e.sess.ID); !errors.Is(err, proxy.ErrNoAnswer) {
		t.Fatalf("got %v", err)
	}
	broken = false
	e.send("hello")
	e.wantTurns("hello")
}

func TestStopEndsTheTurnOfASilentAgent(t *testing.T) {
	t.Parallel()
	e := newQueueEnvWithLimit(t, testCallLimit)
	pid := e.pid()
	first := e.send("hold:first")
	_ = syscall.Kill(pid, syscall.SIGSTOP)
	if _, err := e.StopSession(context.Background(), e.sess.ID, nil); err != nil {
		t.Fatal(err)
	}
	if status, _ := e.turn(first.TurnID); status != "stopped" {
		t.Fatalf("the turn is %q", status)
	}
	waitUntil(t, 10*time.Second, func() bool { return !alive(pid) }, "the silent process is stopped")
	e.send("second")
	e.wantTurns("hold:first", "second")
}
