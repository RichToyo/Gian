package pa_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func concurrentWrites(t *testing.T, n int, write func(int) error) {
	t.Helper()
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range n {
		wg.Go(func() {
			<-start
			if err := write(i); err != nil {
				t.Errorf("writer %d: %v", i, err)
			}
		})
	}
	close(start)
	wg.Wait()
}

func TestMemoryConcurrentAppends(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"MEMORY.md", "notes/work.md", "journal/day.md"} {
		t.Run(name, func(t *testing.T) {
			const writers = 16
			if _, err := pa.WriteMemory(dir, "bot", name, "start\n"); err != nil {
				t.Fatal(err)
			}
			concurrentWrites(t, writers, func(i int) error {
				_, err := pa.WriteMemoryMode(dir, "bot", name, fmt.Sprintf("line-%02d\n", i), "append")
				return err
			})
			result, err := pa.ReadMemory(dir, "bot", name, 1, 0, 0)
			if err != nil {
				t.Fatal(err)
			}
			for i := range writers {
				if strings.Count(result.Text, fmt.Sprintf("line-%02d\n", i)) != 1 {
					t.Fatalf("missing or duplicate append %d in %q", i, result.Text)
				}
			}
		})
	}
}

func TestConcurrentJournalSyncRecordsCompletionOnce(t *testing.T) {
	ctx := context.Background()
	engine, db, _, dir := setupPATestEnv(t)
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Journal", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO pa_events(id,bot_id,kind,turn_source,payload_json,created_at)
        VALUES('completion',?,'worker.completed','dm','{"report":"unique result"}',?)`, bot.ID, time.Now().Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}
	concurrentWrites(t, 12, func(int) error { return engine.SyncJournal(ctx, bot.ID) })
	journal, err := os.ReadFile(filepath.Join(dir, "bots", bot.ID, "memory", "journal", time.Now().Format(time.DateOnly)+".md"))
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(string(journal), "unique result"); n != 1 {
		t.Fatalf("completion recorded %d times", n)
	}
}

func TestJournalRejectsRedirectedDirectory(t *testing.T) {
	dir := t.TempDir()
	root, err := pa.EnsureMemoryDir(dir, "bot")
	if err != nil {
		t.Fatal(err)
	}
	journal := filepath.Join(root, "journal")
	if err := os.Remove(journal); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("notes", journal); err != nil {
		t.Fatal(err)
	}
	if err := pa.AppendJournal(dir, "bot", "line", time.Now()); !errors.Is(err, pa.ErrPathOutsideJail) {
		t.Fatalf("redirected journal write: %v", err)
	}
	notes, err := os.ReadDir(filepath.Join(root, "notes"))
	if err != nil || len(notes) != 0 {
		t.Fatalf("notes: %v, %v", notes, err)
	}
}

func TestJournalRejectsPipeWithoutReader(t *testing.T) {
	dir := t.TempDir()
	root, err := pa.EnsureMemoryDir(dir, "bot")
	if err != nil {
		t.Fatal(err)
	}
	at := time.Now()
	name := filepath.Join(root, "journal", at.Format("2006-01-02")+".md")
	if err := syscall.Mkfifo(name, 0600); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- pa.AppendJournal(dir, "bot", "line", at) }()
	select {
	case err := <-done:
		if !errors.Is(err, pa.ErrPathOutsideJail) {
			t.Fatalf("pipe write: %v", err)
		}
	case <-time.After(2 * time.Second):
		// Release a blocked writer on regression.
		reader, err := os.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer reader.Close()
		<-done
		t.Fatal("journal blocked waiting for a pipe reader")
	}
}

func TestMemoryTreeLimitAcrossDirectories(t *testing.T) {
	dir := t.TempDir()
	root, err := pa.EnsureMemoryDir(dir, "bot")
	if err != nil {
		t.Fatal(err)
	}
	for i := range pa.PAMemoryMaxFiles {
		if err := os.WriteFile(filepath.Join(root, "journal", fmt.Sprintf("%d.md", i)), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pa.WriteMemory(dir, "bot", "notes/extra.md", "extra"); err != nil {
		t.Fatal(err)
	}
	entries, err := pa.ListMemoryTree(dir, "bot")
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != pa.PAMemoryMaxFiles {
		t.Fatalf("listed %d files, cap %d", len(entries), pa.PAMemoryMaxFiles)
	}
}
