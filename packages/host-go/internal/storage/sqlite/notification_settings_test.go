package sqlite_test

import (
	"context"
	"database/sql"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// A page or a data folder from before v0.8.7 knows four of the choices: the others keep what they were.
func TestNotificationChoicesKeepWhatAnOlderSideDoesNotName(t *testing.T) {
	db, _ := openTestDB(t)
	ctx := context.Background()
	patch := func(value any) (storage.NotificationPreferences, error) {
		cfg, err := db.Settings().Patch(ctx, map[string]any{"notifications": value})
		return cfg.Notifications, err
	}
	four := func(done bool) map[string]any {
		return map[string]any{"enabled": true, "session_done": done, "approval_needed": true, "errors": true}
	}

	want := storage.DefaultNotificationPreferences()
	want.SessionDone = false
	if got, err := patch(four(false)); err != nil || got != want {
		t.Fatalf("an old page's choices gave %+v, %v", got, err)
	}
	all := four(true)
	all["direct_messages"], all["mentions"], all["channel_messages"], all["slack_channels"] = false, true, true, false
	want = storage.NotificationPreferences{Enabled: true, SessionDone: true, ApprovalNeeded: true, Errors: true, Mentions: true, ChannelMessages: true}
	if got, err := patch(all); err != nil || got != want {
		t.Fatalf("a new page's choices gave %+v, %v", got, err)
	}
	want.SessionDone = false
	if got, err := patch(four(false)); err != nil || got != want {
		t.Fatalf("an old page changed the choices it doesn't know: %+v, %v", got, err)
	}

	if _, err := db.Settings().(*sqlite.SettingsRepo).PatchWithHook(ctx, map[string]any{}, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `UPDATE config SET value = '{"enabled":false,"session_done":true,"approval_needed":true,"errors":true}' WHERE key = 'notifications'`)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	want = storage.DefaultNotificationPreferences()
	want.Enabled = false
	if cfg, err := db.Settings().Load(ctx); err != nil || cfg.Notifications != want {
		t.Fatalf("what an older version stored is read as %+v, %v", cfg.Notifications, err)
	}

	missing, unknown, text := four(true), four(true), four(true)
	delete(missing, "errors")
	unknown["vibration"] = true
	text["mentions"] = "yes"
	for name, value := range map[string]any{"a missing choice": missing, "an unknown one": unknown, "a text": text, "a list": []any{}, "nothing": nil} {
		if _, err := patch(value); err == nil {
			t.Errorf("%s was taken", name)
		}
	}
}
