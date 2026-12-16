package session

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestEventStoreLegacyArtifactHydration(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: t.TempDir() + "/legacy-art.db"})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	sessA, err := db.Sessions().Create(ctx, storage.Session{
		ID:       "sess-legacy-a",
		Executor: "antigravity",
		Status:   "done",
	})
	if err != nil {
		t.Fatalf("create sessA: %v", err)
	}
	sessB, err := db.Sessions().Create(ctx, storage.Session{
		ID:       "sess-legacy-b",
		Executor: "antigravity",
		Status:   "done",
	})
	if err != nil {
		t.Fatalf("create sessB: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status)
		VALUES ('t-a', ?, 1, 'completed'), ('t-b', ?, 1, 'completed')
	`, sessA.ID, sessB.ID); err != nil {
		t.Fatalf("insert turns: %v", err)
	}

	// Build content-addressed artifacts matching legacy 0.7.9 format.
	sharedText := strings.Repeat("shared-legacy-output-", 500)
	textArt := prepareArtifact("raw.summary", "text", "text/plain; charset=utf-8", []byte(sharedText))

	nestedPayload := map[string]any{
		"content": []any{
			map[string]any{
				"content": map[string]any{
					"text": map[string]any{
						"__gian_artifact": 1,
						"id":              textArt.id,
						"format":          "text",
						"byte_length":     textArt.byteLength,
					},
				},
			},
		},
		"output": map[string]any{
			"__gian_artifact": 1,
			"id":              textArt.id,
			"format":          "text",
			"byte_length":     textArt.byteLength,
		},
	}
	nestedJSON, err := json.Marshal(nestedPayload)
	if err != nil {
		t.Fatalf("marshal nested: %v", err)
	}
	jsonArt := prepareArtifact("raw.details", "json", "application/json", nestedJSON)

	insertArt := func(art preparedArtifact) {
		t.Helper()
		if _, err := db.Writer().ExecContext(ctx, `
			INSERT OR IGNORE INTO event_artifacts (id, mime_type, format, encoding, byte_length, stored_size, chunk_count)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`, art.id, art.mimeType, art.format, art.encoding, art.byteLength, art.storedSize, len(art.chunks)); err != nil {
			t.Fatalf("insert artifact: %v", err)
		}
		for idx, ch := range art.chunks {
			if _, err := db.Writer().ExecContext(ctx, `
				INSERT OR IGNORE INTO event_artifact_chunks (artifact_id, chunk_index, data)
				VALUES (?, ?, ?)
			`, art.id, idx, ch); err != nil {
				t.Fatalf("insert chunk: %v", err)
			}
		}
	}
	insertArt(textArt)
	insertArt(jsonArt)

	// Event 1 in session A uses legacy 0.7.9 dot/bracket paths with nested JSON + shared text artifact.
	evAData, _ := json.Marshal(map[string]any{
		"raw": map[string]any{
			"details": map[string]any{
				"__gian_artifact": 1,
				"id":              jsonArt.id,
				"format":          "json",
				"byte_length":     jsonArt.byteLength,
			},
			"summary": map[string]any{
				"__gian_artifact": 1,
				"id":              textArt.id,
				"format":          "text",
				"byte_length":     textArt.byteLength,
			},
		},
	})
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence)
		VALUES ('ev-a1', ?, 't-a', 'c1', 'tool_result', ?, 1)
	`, sessA.ID, string(evAData)); err != nil {
		t.Fatalf("insert ev-a1: %v", err)
	}
	for _, link := range [][2]string{
		{jsonArt.id, "raw.details"},
		{textArt.id, "raw.details.content[0].content.text"},
		{textArt.id, "raw.details.output"},
		{textArt.id, "raw.summary"},
	} {
		if _, err := db.Writer().ExecContext(ctx, `
			INSERT INTO event_artifact_links (event_id, artifact_id, path) VALUES ('ev-a1', ?, ?)
		`, link[0], link[1]); err != nil {
			t.Fatalf("insert link %v: %v", link, err)
		}
	}

	// A native v2 envelope inside a v3 payload can itself contain a linked display artifact.
	native, _ := json.Marshal(map[string]any{"__gian_event": 2, "provider": "claude", "raw": map[string]any{"private": "native"}, "display": map[string]any{"type": "message", "data": map[string]any{"text": map[string]any{"__gian_artifact": 1, "id": textArt.id}}}})
	wrapper := prepareArtifact("$payload", "json", "application/json", native)
	insertArt(wrapper)
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO events(id,session_id,turn_id,call_id,type,data,sequence)
VALUES ('ev-native',?,'t-a','c3','claude.assistant',json_object('__gian_event',3,'payload',json_object('__gian_artifact',1,'id',?)),2)`, sessA.ID, wrapper.id); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO event_artifact_links(event_id,artifact_id,path) VALUES ('ev-native',?,'$payload'),('ev-native',?,'display.data.text')`, wrapper.id, textArt.id); err != nil {
		t.Fatal(err)
	}

	// Event 2 in session B legitimately shares the exact same content-addressed textArt via its own link.
	evBData, _ := json.Marshal(map[string]any{
		"raw": map[string]any{
			"summary": map[string]any{
				"__gian_artifact": 1,
				"id":              textArt.id,
				"format":          "text",
				"byte_length":     textArt.byteLength,
			},
		},
	})
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence)
		VALUES ('ev-b1', ?, 't-b', 'c2', 'tool_result', ?, 1)
	`, sessB.ID, string(evBData)); err != nil {
		t.Fatalf("insert ev-b1: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO event_artifact_links (event_id, artifact_id, path) VALUES ('ev-b1', ?, 'raw.summary')
	`, textArt.id); err != nil {
		t.Fatalf("insert ev-b1 link: %v", err)
	}

	store := NewEventStore(db, nil)

	// Hydrate session A: both nested JSON and deeply nested dot/bracket text refs must resolve.
	pageA, err := store.ListEventsPage(ctx, sessA.ID, 0, 20)
	if err != nil {
		t.Fatalf("ListEventsPage(sessA) failed: %v", err)
	}
	if len(pageA.Events) != 2 {
		t.Fatal(len(pageA.Events))
	}
	ev := pageA.Events[1]
	if ev.Type != "claude.assistant" || ev.Provider != "claude" || ev.Display == nil || ev.Display.Type != "message" || ev.Display.Data["text"] != sharedText || len(ev.Data) != 0 {
		t.Fatal("native display not projected")
	}
	internal, _, err := store.ListEvents(ctx, sessA.ID, ListEventsOptions{})
	if err != nil || len(internal) != 2 || internal[1].Data["private"] != "native" {
		t.Fatal("missing native data", err)
	}
	rawA := pageA.Events[0].Data["raw"].(map[string]any)
	if got := rawA["summary"].(string); got != sharedText {
		t.Fatalf("sessA raw.summary mismatch (len=%d want=%d)", len(got), len(sharedText))
	}
	detailsA := rawA["details"].(map[string]any)
	if got := detailsA["output"].(string); got != sharedText {
		t.Fatalf("sessA raw.details.output mismatch")
	}
	content0 := detailsA["content"].([]any)[0].(map[string]any)["content"].(map[string]any)
	if got := content0["text"].(string); got != sharedText {
		t.Fatalf("sessA raw.details.content[0].content.text mismatch")
	}

	// Hydrate session B: shared content-addressed artifact resolves cleanly.
	pageB, err := store.ListEventsPage(ctx, sessB.ID, 0, 20)
	if err != nil {
		t.Fatalf("ListEventsPage(sessB) failed: %v", err)
	}
	if got := pageB.Events[0].Data["raw"].(map[string]any)["summary"].(string); got != sharedText {
		t.Fatalf("sessB raw.summary mismatch")
	}

	// Security negative check: unlinked event referencing another session's artifact MUST fail closed!
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence)
		VALUES ('ev-b-spoof', ?, 't-b', 'c3', 'tool_result', ?, 2)
	`, sessB.ID, string(evBData)); err != nil {
		t.Fatalf("insert spoof event: %v", err)
	}
	if _, err := store.ListEventsPage(ctx, sessB.ID, 0, 20); err == nil || !strings.Contains(err.Error(), "artifact ownership mismatch") {
		t.Fatalf("expected artifact ownership mismatch for unlinked event, got: %v", err)
	}
}

func TestAppIconMissingAppReturns204NoContent(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: t.TempDir() + "/icon.db"})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	mgr, err := NewManager(ctx, ManagerOptions{DB: db, DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Close(ctx)

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/apps/icon?name=DefinitelyNotInstalledAppXYZ", nil))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("expected 204 No Content for uninstalled app icon, got %d body=%q", rec.Code, rec.Body.String())
	}
}
