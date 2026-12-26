package sqlite_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestWriteReturnsOwnSnapshotUnderReaderContention(t *testing.T) {
	for _, op := range []string{"create", "update", "patch"} {
		t.Run(op, func(t *testing.T) {
			db, _ := openTestDB(t)
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			agent := storage.Agent{ID: "agent-1", Name: "initial", PluginID: "codex"}
			if op == "update" {
				var err error
				agent, err = db.Agents().Create(ctx, agent)
				if err != nil {
					t.Fatal(err)
				}
			}
			agent.Name = "mono"
			write := func() (string, error) {
				switch op {
				case "create":
					a, err := db.Agents().Create(ctx, agent)
					return a.Name, err
				case "update":
					a, err := db.Agents().Update(ctx, agent)
					return a.Name, err
				default:
					cfg, err := db.Settings().Patch(ctx, map[string]any{"chat_font_family": "mono"})
					return cfg.ChatFontFamily, err
				}
			}

			// Hold the only reader. If the write commits and queues a separate
			// read, let a second writer change the row before releasing it.
			db.Reader().SetMaxOpenConns(1)
			reader, err := db.Reader().Conn(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer reader.Close()
			waits := db.Reader().Stats().WaitCount
			done := make(chan struct{})
			var got string
			var writeErr error
			go func() {
				defer close(done)
				got, writeErr = write()
			}()
			tick := time.NewTicker(time.Millisecond)
			defer tick.Stop()
		wait:
			for db.Reader().Stats().WaitCount == waits {
				select {
				case <-done:
					break wait
				case <-ctx.Done():
					t.Fatal(ctx.Err())
				case <-tick.C:
				}
			}
			stmt := "UPDATE agents SET name = 'serif' WHERE id = 'agent-1'"
			if op == "patch" {
				stmt = "UPDATE config SET value = 'serif' WHERE key = 'chat_font_family'"
			}
			result, err := db.Writer().ExecContext(ctx, stmt)
			if err != nil {
				t.Fatal(err)
			}
			if n, err := result.RowsAffected(); err != nil || n != 1 {
				t.Fatalf("second write affected %d rows: %v", n, err)
			}
			reader.Close()
			<-done
			if writeErr != nil || got != "mono" {
				t.Fatalf("first write returned %q, %v; want its own value mono", got, writeErr)
			}
		})
	}
}

func TestSnapshotDiscardsInvalidTerminalPreferences(t *testing.T) {
	db, _ := openTestDB(t)
	ctx := t.Context()
	defaults := storage.DefaultSystemConfig("127.0.0.1", 8990).Terminal
	invalid := defaults
	invalid.FontSize = 99
	raw, err := json.Marshal(invalid)
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range []string{"null", "{}", string(raw)} {
		if err := db.Settings().SetRaw(ctx, "terminal", value); err != nil {
			t.Fatal(err)
		}
		snapshot, err := db.ReadSnapshot(ctx, 10)
		if err != nil {
			t.Fatal(err)
		}
		if got := snapshot.Config.Terminal; got != defaults {
			t.Errorf("stored %s produced invalid state_sync terminal settings: %+v", value, got)
		}
	}
}
