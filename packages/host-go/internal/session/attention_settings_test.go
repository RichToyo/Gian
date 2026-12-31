package session

import (
	"context"
	"maps"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func TestTheSettingsSayWhatNotifiesNotWhatCounts(t *testing.T) {
	ctx := context.Background()
	mgr, db, events, _, _ := newTestSessionEnv(t, "")
	told, stop := events.Subscribe("attention", 16)
	defer stop()
	badges, stopBadges := events.Subscribe("attention:badge", 64)
	defer stopBadges()
	repo, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "settings", Path: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	settings := map[string]any{"enabled": true, "session_done": true, "approval_needed": true, "errors": true}
	unread, name := 0, strings.Repeat("n", 140)
	for _, c := range []struct {
		name, status string
		patch        map[string]any
		want         bool
	}{
		{"all on", "completed", map[string]any{}, true},
		{"finished turns off", "completed", map[string]any{"session_done": false}, false},
		{"finished turns off, a failed one", "failed", map[string]any{"session_done": false}, true},
		{"errors off", "failed", map[string]any{"session_done": true, "errors": false}, false},
		{"the main switch off", "completed", map[string]any{"errors": true, "enabled": false}, false},
		{"on again", "completed", map[string]any{"enabled": true}, true},
	} {
		maps.Copy(settings, c.patch)
		if _, err := db.Settings().Patch(ctx, map[string]any{"notifications": settings}); err != nil {
			t.Fatal(err)
		}
		s, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &repo.ID, Executor: "codex", Name: &name})
		if err != nil {
			t.Fatal(err)
		}
		turn, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: s.ID, Text: "hold:test"})
		if err != nil {
			t.Fatal(err)
		}
		if err := mgr.finishTurnTransaction(ctx, s.ID, turn.TurnID, c.status, "completed", ""); err != nil {
			t.Fatal(err)
		}
		select {
		case ev := <-told:
			msg := ev.Payload.(ws.SessionAttentionMessage)
			if !c.want || msg.SessionID != s.ID || msg.Validate() != nil {
				t.Errorf("%s: told %+v", c.name, msg)
			}
		default:
			if c.want {
				t.Errorf("%s: nobody was told", c.name)
			}
		}
		if c.status == "completed" {
			unread++
		}
		if got := mgr.BadgeCount(ctx); got != unread {
			t.Errorf("%s: the number is %d, want %d", c.name, got, unread)
		}
		sent := -1
		for len(badges) > 0 {
			sent = (<-badges).Payload.(ws.AttentionBadgeMessage).Count
		}
		if sent != unread {
			t.Errorf("%s: the Dock hears %d, want %d", c.name, sent, unread)
		}
	}
}
