package pa

import (
	"cmp"
	"context"
)

// IsQuestionRoot distinguishes owner-only posts from IM messages. Their
// follow preferences belong in the Host, never in the shared IM service.
func (e *Engine) IsQuestionRoot(ctx context.Context, channel, root string) bool {
	entries, err := e.conversationEntries(ctx)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		t := entry.card.Target
		if t.ChannelID == channel && t.RootID == root && t.EntryID == root {
			return true
		}
	}
	return false
}

type questionThreadSource interface {
	ListFollowedThreadsWithQuestions(context.Context, map[string]map[string]bool) (map[string]any, error)
}

// Existing IM roots still go through the bridge's membership and unfollow
// checks. Only the identifiers of those roots cross the bridge.
func followedPage(ctx context.Context, bridge UnifiedIMBridge, entries []decisionEntry) (map[string]any, error) {
	source, ok := bridge.(questionThreadSource)
	if !ok || len(entries) == 0 {
		return bridge.ListFollowedThreads(ctx)
	}
	roots := map[string]map[string]bool{}
	for _, entry := range entries {
		t := entry.card.Target
		if t.EntryID != t.RootID {
			if roots[t.ChannelID] == nil {
				roots[t.ChannelID] = map[string]bool{}
			}
			roots[t.ChannelID][t.RootID] = true
		}
	}
	return source.ListFollowedThreadsWithQuestions(ctx, roots)
}

func (p decisionEntry) followedRoot() map[string]any {
	m := p.message(1)
	kind, title := "group", p.room.Title
	if p.room.DM {
		kind, title = "dm", p.botName
	}
	return map[string]any{
		"channelId": p.room.ID, "epoch": p.room.Epoch, "channelKind": kind,
		"channelTitle":   wireText(cmp.Or(title, p.room.ID), 512),
		"lastActivityAt": p.At, "followedReason": "mentioned",
		"root": map[string]any{
			"id": m["id"], "kind": "post", "createdAt": p.At, "seq": 1,
			"author": m["author"], "text": wireText(m["text"].(string), 512),
			"summary": map[string]any{"replyCount": 0, "unreadReplyCount": 0, "hasUnreadReplies": false, "latestReply": nil},
		},
	}
}

func addQuestionThreads(ctx context.Context, bridge UnifiedIMBridge, rows map[string]map[string]any, entries []decisionEntry) {
	_, scoped := bridge.(questionThreadSource)
	for _, entry := range entries {
		t := entry.card.Target
		id := t.ChannelID + "\x00" + t.RootID
		if t.EntryID == t.RootID {
			rows[id] = entry.followedRoot()
			continue
		}
		row := rows[id]
		if row == nil && !scoped {
			// Legacy IM lists participated roots only.
			row, _ = bridge.GetFollowedThread(ctx, t.RootID)
			if row["channelId"] == t.ChannelID && row["epoch"] == t.Epoch {
				row["followedReason"] = "mentioned"
				rows[id] = row
			}
		}
		if row["channelId"] != t.ChannelID || row["epoch"] != t.Epoch {
			continue
		}
		root, _ := row["root"].(map[string]any)
		addQuestionReply(root, entry.message(1), row)
	}
}

// Followed summaries have an excerpt and activity time; conversation
// summaries do not. Neither changes the IM read cursor or unread count.
func addQuestionReply(root, m, followed map[string]any) {
	summary, ok := root["summary"].(map[string]any)
	if !ok {
		return
	}
	n, _ := summary["replyCount"].(int)
	summary["replyCount"] = n + 1
	latest, _ := summary["latestReply"].(map[string]any)
	created := m["createdAt"].(int64)
	if at, _ := latest["at"].(int64); at > created {
		return
	}
	latest = map[string]any{"id": m["id"], "author": m["author"], "at": created}
	if followed != nil {
		latest["excerpt"] = wireText(m["text"].(string), 512)
		followed["lastActivityAt"] = created
	}
	summary["latestReply"] = latest
}
