// Package requesttest runs tests of the messenger on the request store, without a session manager.
package requesttest

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// On tells whether the tests run with the messages on the request store. GIAN_TEST_PA_REQUESTS=1
// turns that on for all packages.
func On() bool { return os.Getenv("GIAN_TEST_PA_REQUESTS") == "1" }

// Open returns the database of a new Host that has these assistants.
func Open(t testing.TB, bots ...string) *sqlite.DB {
	t.Helper()
	db, err := sqlite.Open(context.Background(), sqlite.Options{Path: filepath.Join(t.TempDir(), "main.db"), LogWriter: io.Discard})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	must(t, db, `INSERT INTO workspaces (id, name, path) VALUES ('w', 'W', '/tmp/w')`)
	for _, bot := range bots {
		must(t, db, `INSERT INTO sessions (id, workspace_id, executor) VALUES (?, 'w', 'codex')`, "session-"+bot)
		must(t, db, `INSERT INTO pa_bots (id, name, session_id) VALUES (?, ?, ?)`, bot, bot, "session-"+bot)
	}
	return db
}

func must(t testing.TB, db *sqlite.DB, query string, args ...any) {
	t.Helper()
	if _, err := db.Writer().Exec(query, args...); err != nil {
		t.Fatalf("%s: %v", query, err)
	}
}

// WakeFunc is the one of package imv2, whose own tests use this package.
type WakeFunc = func(context.Context, im.BotWakeRequest) (im.BotWakeResult, error)

// Agent turns the stub of a test into an assistant whose turns are over at once, and keeps the
// records that the session manager keeps. After an error nobody knows whether the agent got the
// message.
func Agent(t testing.TB, db *sqlite.DB, wake WakeFunc) WakeFunc {
	return func(ctx context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
		sessionID, turnID := "session-"+req.LocalBotID, "turn-"+req.DeliveryID
		must(t, db, `INSERT INTO turns (id, session_id, turn_number, status, started_at)
			VALUES (?1, ?2, (SELECT COUNT(*) + 1 FROM turns WHERE session_id = ?2), 'running', strftime('%Y-%m-%dT%H:%M:%SZ'))`, turnID, sessionID)
		must(t, db, `INSERT INTO tool_deliveries (id, session_id, turn_id, state) VALUES (?, ?, ?, 'dispatching')`, req.DeliveryID, sessionID, turnID)
		res, err := wake(ctx, req)
		delivery, turn := "completed", "completed"
		if err != nil {
			delivery, turn = "ambiguous", "error"
		}
		must(t, db, `UPDATE turns SET status = ?, completed_at = strftime('%Y-%m-%dT%H:%M:%SZ') WHERE id = ?`, turn, turnID)
		must(t, db, `UPDATE tool_deliveries SET state = ? WHERE id = ?`, delivery, req.DeliveryID)
		return res, err
	}
}
