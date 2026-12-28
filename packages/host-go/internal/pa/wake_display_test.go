package pa

import (
	"bytes"
	"context"
	"encoding/json"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestBotWakeDisplayPendingPayload(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "pending.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	engine, err := NewEngine(EngineOptions{DB: db, DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	bot, err := engine.CreateBot(ctx, CreateBotRequest{Name: "Lead"})
	if err != nil {
		t.Fatal(err)
	}
	ctx = WithBotWakeDisplay(ctx, bot.ID, "Ship it?")
	held := map[string]any{
		"pending_text": "[IM DM] Ship it?", "delivery_id": "del-1",
		"wait_for_idle": true, "items": []any{map[string]any{"id": int64(9007199254740993)}},
	}
	raw, err := json.Marshal(held)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name    string
		payload any
		want    bool
	}{
		{"raw", json.RawMessage(raw), true},
		{"bytes", raw, true},
		{"map", held, true},
		{"not pending", json.RawMessage(`{"text":"ordinary"}`), false},
		{"cleared", json.RawMessage(`{"pending_text":null}`), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tx, err := db.Writer().BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			before, _ := json.Marshal(tc.payload)
			id, err := engine.recordEventWithOriginTx(ctx, tx, bot.ID, "", "", "bot.message", "dm",
				tc.payload, TurnOrigin{Scope: SearchScopeDM}, engine.nowISO())
			if err != nil {
				t.Fatal(err)
			}
			after, _ := json.Marshal(tc.payload)
			if !bytes.Equal(before, after) {
				t.Fatal("modified caller payload")
			}
			var stored []byte
			if err := tx.QueryRowContext(ctx, "SELECT payload_json FROM pa_events WHERE id=?", id).Scan(&stored); err != nil {
				t.Fatal(err)
			}
			var want, got map[string]json.RawMessage
			if tc.want {
				before = raw
			}
			if json.Unmarshal(before, &want) != nil || json.Unmarshal(stored, &got) != nil {
				t.Fatalf("expected JSON object, got %s", stored)
			}
			if tc.want {
				want["pending_display_text"] = json.RawMessage(`"Ship it?"`)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("unexpected stored payload: %s", stored)
			}
		})
	}
}
