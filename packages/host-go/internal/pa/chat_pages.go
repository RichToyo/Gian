package pa

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Decision entries belong only to this owner's projection. Never post the
// approval or its inputs to IM (which may be shared with other people).
func (p decisionEntry) message(seq int) map[string]any {
	target := p.card.Target
	m := map[string]any{
		"id": target.EntryID, "seq": seq, "createdAt": p.At, "text": wireText(p.Title, 262144),
		"author":          map[string]any{"kind": "bot", "id": p.botID, "name": wireText(p.botName, 512)},
		"mentionedBotIds": []string{}, "attachments": []any{},
	}
	// Conversation messages have no resolution fields. A decision is an
	// actionable control, not a record of a previous answer.
	if !p.closed {
		m["decision"] = p.card
	} else {
		status := "Answered"
		if p.Kind == "approval" {
			status = "Resolved"
		}
		suffix := "\n\n" + status
		if p.resolvedAt != "" {
			suffix += " at " + p.resolvedAt
		}
		if p.resolution != "" {
			suffix += ": " + wireText(p.resolution, 65536)
		}
		m["text"] = wireText(p.Title, 262144-len(suffix)) + suffix
	}
	if target.RootID == target.EntryID {
		m["kind"] = "post"
		m["summary"] = map[string]any{"replyCount": 0, "latestReply": nil, "hasUnreadReplies": false}
	} else {
		m["kind"] = "reply"
		m["rootId"] = target.RootID
		m["alsoSend"] = true
	}
	return m
}

type chatPage struct {
	channel, root, cursor, around string
	ownerBefore                   string
	limit                         int
	at                            *int64
	cards                         []decisionEntry
}

func (e *Engine) preparePage(w http.ResponseWriter, r *http.Request) *chatPage {
	q := r.URL.Query()
	p := &chatPage{channel: r.PathValue("channelId"), root: r.PathValue("rootId"), cursor: strings.TrimSpace(q.Get("cursor")), around: strings.TrimSpace(q.Get("around")), limit: parseIntQuery(r, "limit", 50)}
	if p.limit < 1 || p.limit > 100 {
		p.limit = 50
	}
	if q.Has("at") {
		at, err := strconv.ParseInt(q.Get("at"), 10, 64)
		if err != nil {
			for _, layout := range []string{time.RFC3339Nano, time.DateOnly} {
				if t, e := time.Parse(layout, q.Get("at")); e == nil {
					at = t.UnixMilli()
					err = nil
					break
				}
			}
		}
		if err != nil || at < 0 || at > 9007199254740991 || p.cursor != "" || p.around != "" || p.root != "" || len(q["at"]) != 1 {
			writeJSON(w, 400, map[string]string{"error": "Invalid history timestamp"})
			return nil
		}
		p.at = &at
	}
	if p.cursor != "" && !strings.HasPrefix(p.cursor, "owner-before:") {
		return p
	}
	cards, err := e.conversationEntries(r.Context())
	if err != nil {
		writeError(w, err)
		return nil
	}
	for _, c := range cards {
		target := c.card.Target
		if target.ChannelID != p.channel || (p.root != "" && target.RootID != p.root) {
			continue
		}
		if p.root == target.EntryID {
			writeJSON(w, 200, map[string]any{
				"channelId": p.channel, "epoch": target.Epoch, "revision": c.revision, "readThrough": 0, "deliveredThrough": 0, "visibleFence": nil,
				"nextCursor": nil, "newerCursor": nil, "root": c.message(1), "items": []any{},
			})
			return nil
		}
		p.cards = append(p.cards, c)
	}
	if cursor, ok := strings.CutPrefix(p.cursor, "owner-before:"); ok {
		p.ownerBefore, p.cursor, _ = strings.Cut(cursor, ":")
		if p.ownerBefore != "" {
			i := slices.IndexFunc(p.cards, func(c decisionEntry) bool { return c.card.OccurrenceID == p.ownerBefore })
			p.cards = p.cards[:max(i, 0)]
		}
	}
	return p
}

func (p *chatPage) write(w http.ResponseWriter, page map[string]any) {
	items, _ := page["items"].([]map[string]any)
	if items == nil {
		items = []map[string]any{}
	}
	if p.at != nil {
		items = windowAt(page, items, *p.at, p.limit)
	} else if len(p.cards) > 0 && (p.around == "" || p.aroundCard()) {
		native := items
		items = make([]map[string]any, 0, len(native)+len(p.cards))
		seq := 0
		owner := map[string]bool{}
		roots := map[string]map[string]any{}
		if root, ok := page["root"].(map[string]any); ok {
			roots[p.root] = root
		}
		for _, row := range native {
			if id, ok := row["id"].(string); ok {
				roots[id] = row
			}
		}
		for _, c := range p.cards {
			if c.card.Target.Epoch != page["epoch"] {
				continue
			}
			for len(native) > 0 {
				at, _ := native[0]["createdAt"].(int64)
				if c.closed && at > c.At {
					break
				}
				seq, _ = native[0]["seq"].(int)
				items = append(items, native[0])
				native = native[1:]
			}
			// Keep native sequences and read fences intact. The Web's stable
			// sequence sort keeps a historical answer after its predecessor.
			if len(native) == 0 {
				seq++
			} else if seq == 0 {
				next, _ := native[0]["seq"].(int)
				seq = max(1, next-1)
			}
			m := c.message(max(1, seq))
			owner[c.card.Target.EntryID] = true
			if root := roots[c.card.Target.RootID]; root != nil {
				addQuestionReply(root, m, nil)
			}
			items = append(items, m)
		}
		items = append(items, native...)
		if p.around != "" {
			i := slices.IndexFunc(items, func(m map[string]any) bool { return m["id"] == p.around })
			if i >= 0 && i < len(items)-p.limit {
				items = items[:i+(p.limit+1)/2]
			}
		}
		if len(items) > p.limit {
			// Advance both sources independently. An owner ID is never a
			// valid cursor in the IM store.
			items = items[len(items)-p.limit:]
			before, cursor := p.ownerBefore, p.cursor
			for _, m := range slices.Backward(items) {
				id := m["id"].(string)
				if owner[id] {
					before = id
				} else {
					cursor = id
				}
			}
			page["nextCursor"] = "owner-before:" + before + ":" + cursor
		}
	}
	page["items"] = items
	writeJSON(w, 200, page)
}

func (p *chatPage) aroundCard() bool {
	return slices.ContainsFunc(p.cards, func(c decisionEntry) bool { return c.card.OccurrenceID == p.around })
}

// Use the first entry at or after the selected instant. Outside the timeline
// clamp to the oldest/newest page. Cursors still name real IM entries.
func windowAt(page map[string]any, items []map[string]any, at int64, limit int) []map[string]any {
	i := slices.IndexFunc(items, func(m map[string]any) bool { ms, _ := m["createdAt"].(int64); return ms >= at })
	if i < 0 {
		i = len(items)
	}
	start := max(0, min(i-limit/2, len(items)-limit))
	end := min(start+limit, len(items))
	if start > 0 {
		page["nextCursor"] = items[start]["id"]
	}
	if end < len(items) {
		page["newerCursor"] = items[end]["id"]
	}
	return items[start:end]
}

func (p *chatPage) read(ctx context.Context, b UnifiedIMBridge) (map[string]any, error) {
	reader, _ := b.(aroundReader)
	if p.at != nil {
		if timed, ok := b.(interface {
			GetHistoryAt(context.Context, string, int64, int) (map[string]any, error)
		}); ok {
			return timed.GetHistoryAt(ctx, p.channel, *p.at, p.limit)
		}
		cursor := ""
		for {
			page, err := b.GetHistory(ctx, p.channel, cursor, 100)
			if err != nil {
				return nil, err
			}
			rows, _ := page["items"].([]map[string]any)
			next, _ := page["nextCursor"].(string)
			if len(rows) == 0 {
				return page, nil
			}
			ms, _ := rows[0]["createdAt"].(int64)
			if ms <= *p.at || next == "" {
				if reader == nil {
					return page, nil
				}
				i := slices.IndexFunc(rows, func(m map[string]any) bool { t, _ := m["createdAt"].(int64); return t >= *p.at })
				if i < 0 {
					i = len(rows) - 1
				}
				id, _ := rows[i]["id"].(string)
				return reader.GetHistoryAround(ctx, p.channel, id, p.limit)
			}
			if next == cursor {
				return nil, fmt.Errorf("history cursor did not advance")
			}
			cursor = next
		}
	}
	if p.around != "" && reader != nil && !p.aroundCard() {
		if p.root == "" {
			return reader.GetHistoryAround(ctx, p.channel, p.around, p.limit)
		}
		return reader.GetThreadAround(ctx, p.channel, p.root, p.around, p.limit)
	}
	if p.root == "" {
		return b.GetHistory(ctx, p.channel, p.cursor, p.limit)
	}
	return b.GetThread(ctx, p.channel, p.root, p.cursor, p.limit)
}
