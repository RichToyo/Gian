package lifecycle

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"
)

// DrainStatus is written to GIAN_HOST_DRAINED_MARKER on shutdown.
type DrainStatus string

const (
	DrainClean   DrainStatus = "clean"
	DrainPartial DrainStatus = "partial"
)

// Default per-step shutdown budgets staying inside Desktop's 15s wait budget.
const (
	BudgetCatalog  = 2 * time.Second
	BudgetToolRPC  = 2 * time.Second
	BudgetHTTP     = 4 * time.Second
	BudgetServices = 5 * time.Second
	BudgetStorage  = 2 * time.Second
)

// ShutdownStep represents one bounded teardown unit.
type ShutdownStep struct {
	Name    string
	Timeout time.Duration
	Run     func(ctx context.Context) error
}

// LogProvisioning emits the Desktop-parsed provisioning progress line.
// Matches /^\[gian\] provisioning (\S+) \S+ into /.
func LogProvisioning(w io.Writer, runtimeName, version, targetDir string) {
	if w == nil {
		return
	}
	_, _ = fmt.Fprintf(w, "[gian] provisioning %s %s into %s\n", runtimeName, version, targetDir)
}

// LogAppliedMigration emits the Desktop-parsed migration progress line.
// Matches /^\[gian\] applied migration /.
func LogAppliedMigration(w io.Writer, filename string) {
	if w == nil {
		return
	}
	_, _ = fmt.Fprintf(w, "[gian] applied migration %s\n", filename)
}

// WatchStdinEOF reads from r until EOF (or error) and invokes onEOF once.
// Returns a channel closed when the watcher goroutine exits.
func WatchStdinEOF(r io.Reader, onEOF func()) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		if r == nil {
			return
		}
		buf := make([]byte, 256)
		for {
			_, err := r.Read(buf)
			if err != nil {
				if onEOF != nil {
					onEOF()
				}
				return
			}
		}
	}()
	return done
}

// RunShutdown executes all shutdown steps sequentially with per-step deadlines.
// Any failed or timed-out step is logged and degrades the overall status to
// DrainPartial while allowing remaining cleanup steps to proceed.
func RunShutdown(steps []ShutdownStep, logWriter io.Writer) DrainStatus {
	if logWriter == nil {
		logWriter = io.Discard
	}
	status := DrainClean
	for _, step := range steps {
		if step.Run == nil {
			continue
		}
		timeout := step.Timeout
		if timeout <= 0 {
			timeout = 2 * time.Second
		}
		stepCtx, cancel := context.WithTimeout(context.Background(), timeout)
		errCh := make(chan error, 1)
		go func(fn func(context.Context) error) {
			defer func() {
				if recovered := recover(); recovered != nil {
					errCh <- fmt.Errorf("shutdown hook panicked: %v", recovered)
				}
			}()
			errCh <- fn(stepCtx)
		}(step.Run)

		select {
		case err := <-errCh:
			cancel()
			if err != nil {
				status = DrainPartial
				_, _ = fmt.Fprintf(logWriter, "[gian] shutdown: %s failed: %v\n", step.Name, err)
			}
		case <-stepCtx.Done():
			cancel()
			status = DrainPartial
			_, _ = fmt.Fprintf(logWriter, "[gian] shutdown: %s did not finish within %dms; continuing\n", step.Name, timeout.Milliseconds())
		}
	}
	return status
}

// WriteDrainedMarker atomically writes "<pid> clean\n" or "<pid> partial\n" to
// markerPath so Desktop's ManagedHostDrainCoordinator can verify drain completion.
func WriteDrainedMarker(markerPath string, pid int, status DrainStatus) error {
	if markerPath == "" {
		return nil
	}
	if status != DrainClean && status != DrainPartial {
		return fmt.Errorf("lifecycle: invalid drain status %q", status)
	}
	dir := filepath.Dir(markerPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("lifecycle: create drained marker dir: %w", err)
	}
	tmp, err := os.CreateTemp(dir, ".gian-drained-*.tmp")
	if err != nil {
		return fmt.Errorf("lifecycle: create drained marker temp file: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := func() { _ = os.Remove(tmpPath) }

	content := fmt.Sprintf("%d %s\n", pid, status)
	if _, err := tmp.WriteString(content); err != nil {
		_ = tmp.Close()
		cleanup()
		return fmt.Errorf("lifecycle: write drained marker: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		cleanup()
		return fmt.Errorf("lifecycle: sync drained marker: %w", err)
	}
	if err := tmp.Close(); err != nil {
		cleanup()
		return fmt.Errorf("lifecycle: close drained marker: %w", err)
	}
	if err := os.Rename(tmpPath, markerPath); err != nil {
		cleanup()
		return fmt.Errorf("lifecycle: rename drained marker: %w", err)
	}
	return nil
}
