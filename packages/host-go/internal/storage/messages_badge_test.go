package storage

import (
	"encoding/json"
	"os"
	"testing"
)

// The number on the Dock and in the app: packages/shared counts the same table in
// test/messages-badge.test.mjs.
func TestTheBadgeCountsLikeTheApp(t *testing.T) {
	data, err := os.ReadFile("../../../shared/test/fixtures/messages-badge.json")
	if err != nil {
		t.Fatal(err)
	}
	var table []struct {
		Name     string `json:"name"`
		Sessions []struct {
			ID        string  `json:"id"`
			Archived  int     `json:"archived"`
			Type      string  `json:"type"`
			Status    string  `json:"status"`
			Unread    int     `json:"unread"`
			Quiet     *bool   `json:"quiet_for_owner"`
			CreatedBy *string `json:"created_by_actor_kind"`
		} `json:"sessions"`
		Bots []struct {
			SessionID string `json:"sessionId"`
			PausedAt  *int64 `json:"pausedAt"`
			OpenAsks  int    `json:"openAsks"`
		} `json:"bots"`
		Conversations []BadgeConversation `json:"conversations"`
		Badge         int                 `json:"badge"`
	}
	if err := json.Unmarshal(data, &table); err != nil {
		t.Fatal(err)
	}
	if len(table) < 10 {
		t.Fatalf("the table has %d rows", len(table))
	}
	for _, row := range table {
		var sessions []BadgeSession
		for _, s := range row.Sessions {
			sessions = append(sessions, BadgeSession{ID: s.ID, Archived: s.Archived, Type: s.Type, Status: s.Status, Unread: s.Unread, QuietForOwner: s.Quiet, CreatedByActorKind: s.CreatedBy})
		}
		var bots []BadgeBot
		for _, b := range row.Bots {
			bots = append(bots, BadgeBot{SessionID: b.SessionID, Paused: b.PausedAt != nil, OpenAsks: b.OpenAsks})
		}
		if got := ComputeMessagesBadgeCount(sessions, bots, row.Conversations...); got != row.Badge {
			t.Errorf("%s: %d, want %d", row.Name, got, row.Badge)
		}
	}
}
