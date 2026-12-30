package parequest

import (
	"context"
	"regexp"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imwake"
)

// The table grows by one row with every message. What runs for a message, or whenever something
// ended, must not read all of it, or all deliveries or turns.
func TestQueriesUseAnIndex(t *testing.T) {
	w := newWorld(t)
	seen := map[string][]any{}
	w.store.trace = func(query string, args []any) { seen[query] = args }
	w.story()
	group := w.ask("n1", "").ID
	turn := w.start(group)
	w.steer(w.ask("n2", "").ID, turn)
	w.endOffline(turn)
	must(w.store.Group(t.Context(), group))
	w.deleted("n1")
	must(w.store.Busy(t.Context()))
	must(w.store.Find(t.Context(), bot, conv, "n1"))
	w.must(w.store.SkipAck(t.Context(), w.ask("n3", "").ID))
	must(w.store.Remove(t.Context(), w.get(must(one(w.store.list(t.Context(), w.db.Reader(), `message_id = 'n3'`))).ID).ID))
	w.must(w.store.BotDeleted(t.Context(), "b2"))
	delete(seen, `SELECT `+columns+` FROM pa_requests WHERE message_id = 'n3'`+oldestFirst) // of this test
	if len(seen) < 20 {
		t.Fatalf("only %d queries", len(seen))
	}
	scan := regexp.MustCompile(`^SCAN `)
	explain := func(query string, args []any) (steps []string) {
		rows, err := w.db.Reader().QueryContext(context.Background(), `EXPLAIN QUERY PLAN `+query, args...)
		if err != nil {
			t.Fatalf("%s: %v", query, err)
		}
		defer rows.Close()
		for rows.Next() {
			var id, parent, unused int
			var step string
			w.must(rows.Scan(&id, &parent, &unused, &step))
			steps = append(steps, step)
		}
		return steps
	}
	for query, args := range seen {
		for _, step := range explain(query, args) {
			if scan.MatchString(step) && step != "SCAN CONSTANT ROW" {
				t.Errorf("%s\n%s", query, step)
			}
		}
	}
	// This is what it looks like when a query reads everything.
	if steps := explain(`SELECT id FROM pa_requests WHERE reason = ''`, nil); !scan.MatchString(strings.Join(steps, "\n")) {
		t.Fatalf("%q", steps)
	}
}

func (w *world) endOffline(turn string) {
	w.im.fail = offline
	w.end(turn, "completed")
	w.im.fail = nil
}

// The start reads more, but it knows nothing of im_wakes any more once that is empty.
func TestStartOnAnEmptyDatabase(t *testing.T) {
	w := newWorld(t)
	w.must(w.store.MoveWakes(t.Context(), func(imwake.Wake) bool { t.Error("asked"); return false }))
	w.must(w.store.Start(t.Context()))
	if again := w.settle(); !again.IsZero() {
		t.Fatal(again)
	}
}
