package lifecycle

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestDesktopLogMarkers(t *testing.T) {
	var buf bytes.Buffer
	LogProvisioning(&buf, "codex", "0.4.5", "/tmp/runtimes/codex")
	LogAppliedMigration(&buf, "0001_init.sql")

	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 lines, got %d: %q", len(lines), buf.String())
	}
	provRe := regexp.MustCompile(`^\[gian\] provisioning (\S+) \S+ into `)
	migRe := regexp.MustCompile(`^\[gian\] applied migration `)
	if !provRe.MatchString(lines[0]) {
		t.Fatalf("provisioning marker does not match Desktop regex: %q", lines[0])
	}
	if !migRe.MatchString(lines[1]) {
		t.Fatalf("migration marker does not match Desktop regex: %q", lines[1])
	}
}

func TestWatchStdinEOF(t *testing.T) {
	r, w := io.Pipe()
	var triggered atomic.Bool
	done := WatchStdinEOF(r, func() {
		triggered.Store(true)
	})

	if _, err := w.Write([]byte("keepalive")); err != nil {
		t.Fatalf("write pipe: %v", err)
	}
	if triggered.Load() {
		t.Fatalf("should not trigger before EOF")
	}
	if err := w.Close(); err != nil {
		t.Fatalf("close writer: %v", err)
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatalf("timed out waiting for stdin EOF watcher")
	}
	if !triggered.Load() {
		t.Fatalf("expected onEOF callback to fire")
	}
}

func TestRunShutdownCleanAndPartial(t *testing.T) {
	var logBuf bytes.Buffer
	var order []string
	status := RunShutdown([]ShutdownStep{
		{
			Name:    "http",
			Timeout: time.Second,
			Run: func(ctx context.Context) error {
				order = append(order, "http")
				return nil
			},
		},
		{
			Name:    "db",
			Timeout: time.Second,
			Run: func(ctx context.Context) error {
				order = append(order, "db")
				return nil
			},
		},
	}, &logBuf)
	if status != DrainClean {
		t.Fatalf("expected clean drain, got %q (log: %s)", status, logBuf.String())
	}
	if len(order) != 2 || order[0] != "http" || order[1] != "db" {
		t.Fatalf("unexpected step order: %v", order)
	}

	// Timeout + error still runs subsequent steps and returns DrainPartial.
	logBuf.Reset()
	var ranAfter atomic.Bool
	status = RunShutdown([]ShutdownStep{
		{
			Name:    "hung-proxy",
			Timeout: 30 * time.Millisecond,
			Run: func(ctx context.Context) error {
				<-ctx.Done()
				return ctx.Err()
			},
		},
		{
			Name:    "failing-step",
			Timeout: time.Second,
			Run: func(ctx context.Context) error {
				return errors.New("boom")
			},
		},
		{
			Name:    "db-close",
			Timeout: time.Second,
			Run: func(ctx context.Context) error {
				ranAfter.Store(true)
				return nil
			},
		},
	}, &logBuf)
	if status != DrainPartial {
		t.Fatalf("expected partial drain, got %q", status)
	}
	if !ranAfter.Load() {
		t.Fatalf("expected subsequent step to still execute")
	}
}

func TestRunShutdownContinuesAfterHookPanic(t *testing.T) {
	stop := make(chan struct{})
	stopHook := func(context.Context) error {
		close(stop)
		return nil
	}
	var logBuf bytes.Buffer
	var drained atomic.Bool
	status := RunShutdown([]ShutdownStep{
		{Name: "stop", Run: stopHook},
		{Name: "duplicate-stop", Run: stopHook},
		{Name: "flush", Run: func(context.Context) error {
			drained.Store(true)
			return nil
		}},
	}, &logBuf)
	if status != DrainPartial || !drained.Load() || !strings.Contains(logBuf.String(), "duplicate-stop") {
		t.Fatalf("shutdown status=%q flushed=%v log=%q", status, drained.Load(), logBuf.String())
	}
}

func TestWriteDrainedMarkerAtomicFormat(t *testing.T) {
	markerPath := filepath.Join(t.TempDir(), "run", "host-99.drained")
	if err := WriteDrainedMarker(markerPath, 4242, DrainClean); err != nil {
		t.Fatalf("WriteDrainedMarker clean: %v", err)
	}
	raw, err := os.ReadFile(markerPath)
	if err != nil {
		t.Fatalf("read marker: %v", err)
	}
	desktopRe := regexp.MustCompile(`^(\d+) (clean|partial)\s*$`)
	if !desktopRe.MatchString(string(raw)) || string(raw) != "4242 clean\n" {
		t.Fatalf("marker mismatch: got %q", string(raw))
	}

	if err := WriteDrainedMarker(markerPath, 4242, DrainPartial); err != nil {
		t.Fatalf("WriteDrainedMarker partial: %v", err)
	}
	raw, err = os.ReadFile(markerPath)
	if err != nil {
		t.Fatalf("read partial marker: %v", err)
	}
	if string(raw) != "4242 partial\n" {
		t.Fatalf("partial marker mismatch: got %q", string(raw))
	}
}
