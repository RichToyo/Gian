package sqlite_test

import (
	"strings"
	"sync"
	"testing"
)

func TestPALifecycleSchemaIsLazyAndIdempotent(t *testing.T) {
	db, _ := openTestDB(t)
	count := func() int {
		var n int
		if err := db.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('pa_connector_lifecycle','pa_connector_event_receipts','pa_deadline_connector_links')`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if n := count(); n != 0 {
		t.Fatalf("Open eagerly installed %d lifecycle tables", n)
	}
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			if err := db.EnsurePALifecycleSchema(t.Context()); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if n := count(); n != 3 {
		t.Fatalf("lifecycle tables=%d", n)
	}
}

// The Workers of a task are counted for each task of the list. Without an index
// of its own each count walks over all Workers of the bot: 0.9 seconds for
// 3,000 tasks.
func TestPALifecycleCountsWorkersByIndex(t *testing.T) {
	db, _ := openTestDB(t)
	if err := db.EnsurePALifecycleSchema(t.Context()); err != nil {
		t.Fatal(err)
	}
	var id, parent, unused int
	var detail string
	// EXPLAIN runs nothing, so a reader wouldn't notice that the schema is newer than what it knows.
	if err := db.Writer().QueryRowContext(t.Context(), `EXPLAIN QUERY PLAN SELECT 1 FROM pa_assignments w WHERE w.bot_id=? AND w.job_id=?`, "b", "j").Scan(&id, &parent, &unused, &detail); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(detail, "idx_pa_assignments_work (bot_id=? AND job_id=?)") {
		t.Fatalf("plan: %s", detail)
	}
}
