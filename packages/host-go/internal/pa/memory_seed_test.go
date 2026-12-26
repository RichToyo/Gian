package pa_test

import (
	"errors"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func TestMemorySeedWriteFailure(t *testing.T) {
	// Limit only a disposable child process, forcing the seed write to stop
	// partway through the header without filling the disk.
	const key = "GIAN_TEST_MEMORY_SEED_DIR"
	if dir := os.Getenv(key); dir != "" {
		signal.Ignore(syscall.SIGXFSZ)
		if err := syscall.Setrlimit(syscall.RLIMIT_FSIZE, &syscall.Rlimit{Cur: 4, Max: 4}); err != nil {
			t.Fatal(err)
		}
		if _, err := pa.EnsureMemoryDir(dir, "bot"); err == nil {
			t.Fatal("seed succeeded despite file size limit")
		}
		return
	}
	dir := t.TempDir()
	child := exec.Command(os.Args[0], "-test.run=^TestMemorySeedWriteFailure$")
	child.Env = append(os.Environ(), key+"="+dir)
	if out, err := child.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	root, err := pa.BotMemoryDir(dir, "bot")
	if err != nil {
		t.Fatal(err)
	}
	if raw, err := os.ReadFile(filepath.Join(root, "MEMORY.md")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed seed published %q, err=%v", raw, err)
	}
	if _, err := pa.EnsureMemoryDir(dir, "bot"); err != nil {
		t.Fatal(err)
	}
	result, err := pa.ReadMemory(dir, "bot", "MEMORY.md", 1, 0, 0)
	if err != nil || result.Text != "# Memory\n\n" {
		t.Fatalf("retry returned %q, %v", result.Text, err)
	}
}
