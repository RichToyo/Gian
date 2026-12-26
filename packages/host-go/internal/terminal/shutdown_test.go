package terminal

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
)

func TestResizePTYConcurrentClose(t *testing.T) {
	master, slave, err := openPTY(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer slave.Close()
	done := make(chan error, 1)
	go func() { done <- resizePTY(master, 100, 40) }()
	_ = master.Close()
	if err := <-done; err != nil && !errors.Is(err, os.ErrClosed) {
		t.Fatalf("resize raced with descriptor release: %v", err)
	}
}

func TestPTYCloseInterruptsReadWithOpenSlave(t *testing.T) {
	master, slave, err := openPTY(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer slave.Close()
	defer master.Close()
	m := NewManager(nil)
	s := &ptySession{master: master, ring: newRingBuffer(1024)}
	s.readWG.Add(1)
	go m.readLoop(s)
	// Confirm that readLoop has entered Read, then keep the slave open.
	if _, err := slave.Write([]byte("ready")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return len(s.ring.snapshotBase64()) != 0 })
	_ = master.Close()
	done := make(chan struct{})
	go func() {
		s.readWG.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		_ = slave.Close()
		<-done
		t.Fatal("PTY reader remained blocked after master close")
	}
}

func TestPTYCloseInterruptsBlockedInput(t *testing.T) {
	master, slave, err := openPTY(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer slave.Close()
	defer master.Close()
	m := NewManager(nil)
	m.terms["tab"] = &ptySession{master: master}
	done := make(chan error, 1)
	go func() {
		input := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("line\n", 1<<17)))
		done <- m.WriteBase64("tab", input)
	}()
	// Leave the input queue full after confirming that input reached the slave.
	if _, err := slave.Read(make([]byte, 5)); err != nil {
		t.Fatal(err)
	}
	_ = master.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		_ = slave.Close()
		<-done
		t.Fatal("blocked input survived PTY close")
	}
}

func waitFor(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatal("condition not reached")
		}
		time.Sleep(time.Millisecond)
	}
}

// Hold the previous session between process exit and reader completion.
// This leaves a deterministic window inside Spawn after detaching the old tab.
func pendingRestart(t *testing.T, m *Manager) (chan struct{}, <-chan error) {
	t.Helper()
	drain := make(chan struct{})
	m.terms["tab"] = &ptySession{exited: true, done: drain}
	result := make(chan error, 1)
	go func() {
		_, err := m.Spawn(SpawnOptions{TermID: "tab", Shell: "/bin/sh", CWD: "/"})
		result <- err
	}()
	synctest.Wait()
	if m.get("tab") != nil {
		t.Fatal("restart did not detach previous session")
	}
	return drain, result
}

func TestKillDuringRestart(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := NewManager(nil)
		defer m.Close(context.Background())
		drain, spawned := pendingRestart(t, m)
		killed := make(chan struct{})
		go func() {
			m.Kill("tab")
			close(killed)
		}()
		synctest.Wait()
		close(drain)
		if err := <-spawned; err != nil {
			t.Fatal(err)
		}
		<-killed
		if m.Replay("tab").Alive {
			t.Error("terminal survived a concurrent tab close")
		}
	})
}

func TestConcurrentRestartsKeepNewestSession(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := NewManager(nil)
		defer m.Close(context.Background())
		drain, first := pendingRestart(t, m)
		second := make(chan error, 1)
		go func() {
			_, err := m.Spawn(SpawnOptions{TermID: "tab", Shell: "/usr/bin/true", CWD: "/"})
			second <- err
		}()
		synctest.Wait()
		close(drain)
		if err := <-first; err != nil {
			t.Fatal(err)
		}
		if err := <-second; err != nil {
			t.Fatal(err)
		}
		if got := m.get("tab").cmd.Path; got != "/usr/bin/true" {
			t.Errorf("older restart overwrote the newer session: %s", got)
		}
	})
}

func TestCloseJoinsRestart(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := NewManager(nil)
		drain, spawned := pendingRestart(t, m)
		for range 2 {
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			err := m.Close(ctx)
			cancel()
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Errorf("close reported %v while restart was draining", err)
			}
		}
		close(drain)
		select {
		case err := <-spawned:
			if err == nil {
				t.Error("spawn succeeded after shutdown")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("spawn stuck waiting for a session with no waiter")
		}
		if err := m.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
}

func TestTerminateRemainingProcessGroup(t *testing.T) {
	t.Run("shell group", func(t *testing.T) {
		testTerminateChild(t, `
(trap '' HUP; echo ready > ready; exec sleep 30) </dev/null >/dev/null 2>&1 &
echo $! > pid
wait
`, false)
	})
	t.Run("foreground job", func(t *testing.T) {
		testTerminateChild(t, `
set -m
/bin/sh -c 'trap "" HUP; echo $$ > pid; echo ready > ready; exec sleep 30'
`, true)
	})
}

func testTerminateChild(t *testing.T, body string, foreground bool) {
	dir := t.TempDir()
	script := filepath.Join(dir, "shell")
	if err := os.WriteFile(script, []byte("#!/bin/sh\n"+body), 0700); err != nil {
		t.Fatal(err)
	}
	m := NewManager(nil)
	defer m.Close(context.Background())
	if _, err := m.Spawn(SpawnOptions{TermID: "group", CWD: dir, Shell: script}); err != nil {
		t.Fatal(err)
	}
	child := 0
	waitFor(t, func() bool {
		data, _ := os.ReadFile(filepath.Join(dir, "pid"))
		child, _ = strconv.Atoi(strings.TrimSpace(string(data)))
		_, err := os.Stat(filepath.Join(dir, "ready"))
		return child > 0 && err == nil
	})
	defer func() {
		if t.Failed() {
			_ = syscall.Kill(child, syscall.SIGKILL)
		}
	}()
	wantGroup := m.get("group").pid
	if foreground {
		wantGroup = child
	}
	if group, err := syscall.Getpgid(child); err != nil || group != wantGroup {
		t.Fatalf("unexpected child group %d: %v", group, err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*closeGraceTimeout)
	defer cancel()
	if err := m.Close(ctx); err != nil {
		t.Fatalf("shutdown stalled with child %d: %v", child, err)
	}
	deadline := time.Now().Add(time.Second)
	for syscall.Kill(child, 0) != syscall.ESRCH {
		if time.Now().After(deadline) {
			t.Fatalf("child %d survived terminal close", child)
		}
		time.Sleep(time.Millisecond)
	}
}
