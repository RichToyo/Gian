package workspace

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestWorkspaceOpenRejectsFIFOWithoutWriter(t *testing.T) {
	dir := t.TempDir()
	pipe := filepath.Join(dir, "pipe")
	if err := syscall.Mkfifo(pipe, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("pipe", filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}
	for name, open := range map[string]func() error{
		"text": func() error { _, err := ReadFile(dir, "pipe", 0); return err },
		"raw":  func() error { _, err := ReadRawFile(dir, "link", 0); return err },
		"tree": func() error { _, err := ListTree(dir, "pipe", false); return err },
	} {
		t.Run(name, func(t *testing.T) {
			done := make(chan error, 1)
			go func() { done <- open() }()
			select {
			case err := <-done:
				if !errors.Is(err, ErrInvalid) {
					t.Fatalf("expected ErrInvalid, got %v", err)
				}
			case <-time.After(time.Second):
				// Release a regressed blocking open before leaving the test.
				w, err := os.OpenFile(pipe, os.O_RDWR|syscall.O_NONBLOCK, 0)
				if err != nil {
					t.Fatal(err)
				}
				defer w.Close()
				t.Fatalf("open waited for a FIFO writer; after release: %v", <-done)
			}
		})
	}
}

func TestRepoLockLifetime(t *testing.T) {
	g := NewGitRunner(1)
	dir := initTempGitRepo(t)
	ctx := t.Context()
	want := errors.New("mutation failed")
	err := g.withRepoLock(ctx, dir, func() error {
		if err := g.Stage(ctx, dir, nil, true); !errors.Is(err, ErrRepoLocked) {
			t.Fatalf("overlapping mutation: %v", err)
		}
		return want
	})
	if err != want {
		t.Fatal(err)
	}
	if err := g.Stage(ctx, dir, nil, true); err != nil {
		t.Fatal(err)
	}
	if len(g.repoLocks) != 0 {
		t.Fatalf("retained %d inactive repository locks", len(g.repoLocks))
	}
}

func TestRepoLockKeyFailureDoesNotBypassLock(t *testing.T) {
	g := NewGitRunner(1)
	dir := initTempGitRepo(t)
	err := g.withRepoLock(t.Context(), dir, func() error {
		// A saturated queue prevents resolving the shared common directory.
		for len(g.queue) < cap(g.queue) {
			g.queue <- struct{}{}
		}
		return g.withRepoLock(t.Context(), dir, func() error {
			t.Fatal("entered the same repository twice under different lock keys")
			return nil
		})
	})
	if !errors.Is(err, ErrGitQueueFull) {
		t.Fatalf("expected queue error, got %v", err)
	}
}

func TestRepoLockRelativeAlias(t *testing.T) {
	g := NewGitRunner(1)
	dir := initTempGitRepo(t)
	t.Chdir(dir)
	err := g.withRepoLock(t.Context(), dir, func() error {
		return g.Stage(t.Context(), ".", nil, true)
	})
	if !errors.Is(err, ErrRepoLocked) {
		t.Fatalf("relative path bypassed the active repository lock: %v", err)
	}
}

func TestEditorLauncherInheritedOutput(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS platform runner")
	}
	// A successful launcher exits while its editor still has stdout open.
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "pid")
	done := make(chan error, 1)
	go func() {
		done <- (defaultPlatformRunner{}).RunCommand(t.Context(), "/bin/sh", []string{
			"-c", `sleep 10 & echo $! > "$1"`, "launcher", pidFile,
		})
	}()
	defer func() {
		data, err := os.ReadFile(pidFile)
		if err != nil {
			t.Fatal(err)
		}
		pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
		if err != nil || pid <= 0 {
			t.Fatal("missing editor PID")
		}
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("launcher waited for the editor to close inherited output")
	}
}
