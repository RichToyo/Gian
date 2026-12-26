package imv2

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"github.com/RichToyo/Gian-IM/pkg/contract"
)

type historySearch struct {
	messageSearchFilter
	terms []string
	limit int
	after *messageSearchPos
}

// A hit and a count are both per message, even for a group of attachments.
type historyHits struct {
	historySearch
	shares bool // host_shares is there
	counts map[string]int
	places []messageSearchPos
}

func (h *historyHits) add(tab string, pos messageSearchPos) {
	h.counts[tab]++
	if tab == string(h.kind) && (h.after == nil || pos.compare(*h.after) < 0) {
		h.places = append(h.places, pos)
		// Keep a bounded selection even for a common word in a long history.
		if len(h.places) == 2*(h.limit+1) {
			h.newest()
		}
	}
}

func (h *historyHits) newest() {
	slices.SortFunc(h.places, func(a, b messageSearchPos) int { return b.compare(a) })
	h.places = h.places[:min(len(h.places), h.limit+1)]
}

func historyAttachmentTab(a contract.AttachmentRef) string {
	if strings.TrimSpace(a.ID) == "" || a.ID == "." || a.ID == ".." || strings.ContainsAny(a.ID, "/\\") {
		return ""
	}
	if attachmentKindFromRef(a) == "image" {
		return "images"
	}
	return "files"
}

func (s historySearch) matchesFilename(a contract.AttachmentRef) bool {
	return containsAllSearchTerms(foldSearchText(displaySearchText(a.Name)), s.terms)
}

func (h *historyHits) consider(m contract.Message, indexed bool) {
	if m.DeletedAt != nil || m.ConversationID != h.conversationID || h.senderID != "" && m.Sender.ID != h.senderID {
		return
	}
	pos := messageSearchPos{m.CreatedAt.UnixMilli(), m.Seq}
	browse := len(h.terms) == 0
	body := !browse && containsAllSearchTerms(messageSearchBody(m), h.terms)
	if body && !indexed {
		h.add("messages", pos)
		h.add("all", pos)
	}
	if (browse || body) && strings.Contains(m.Body, "://") && len(historyLinks(m.Body)) > 0 {
		h.add("links", pos)
	}
	var files, images bool
	for _, a := range m.Attachments {
		if !browse && !body && !h.matchesFilename(a) {
			continue
		}
		switch historyAttachmentTab(a) {
		case "files":
			files = true
		case "images":
			images = true
		}
	}
	if files {
		h.add("files", pos)
	}
	if images {
		h.add("images", pos)
	}
	if !browse && !body && (files || images) {
		h.add("all", pos)
	}
}

// Resolve membership, count, page and hydrate against the same SQLite snapshot.
// Read the SDK's conversation index without a root filter: thread-only replies
// are not part of the normal timeline.
func (s historySearch) search(ctx context.Context, history *messageHistory, owner string, indexed bool) (historyPage, []contract.Message, error) {
	// Asked before the snapshot: one that is there then is in the snapshot too.
	h := historyHits{historySearch: s, shares: history.shares.Load()}
	var page historyPage
	var messages []contract.Message
	err := history.snapshot(ctx, func(tx *sql.Tx) error {
		var visible int
		err := tx.QueryRowContext(ctx, `SELECT 1 FROM conversations c JOIN members m ON m.conv=c.id
			WHERE c.id=? AND c.company=? AND m.id=? AND json_extract(c.data,'$.archived')=0`,
			s.conversationID, DefaultLocalCompanyID, owner).Scan(&visible)
		if errors.Is(err, sql.ErrNoRows) {
			return errMessageSearchNotCovered
		}
		if err != nil {
			return err
		}
		h.counts = map[string]int{"all": 0, "messages": 0, "files": 0, "links": 0, "images": 0}
		page.Counts = h.counts
		if err := h.collect(ctx, tx, indexed); err != nil {
			return err
		}
		h.newest()
		if len(h.places) > s.limit {
			h.places = h.places[:s.limit]
			cursor := encodeMessageSearchCursor(h.places[s.limit-1], s.terms, s.messageSearchFilter)
			page.HasMore, page.NextCursor = true, &cursor
		}
		seqs := make([]int64, len(h.places))
		for i, pos := range h.places {
			seqs[i] = pos.seq
		}
		found, err := messagesBySeq(ctx, tx, seqs)
		if err != nil {
			return err
		}
		bySeq := make(map[int64]contract.Message, len(found))
		for _, m := range found {
			if m.ConversationID == s.conversationID && m.DeletedAt == nil && (s.senderID == "" || m.Sender.ID == s.senderID) {
				bySeq[m.Seq] = m
			}
		}
		for _, seq := range seqs {
			if m, ok := bySeq[seq]; ok {
				messages = append(messages, m)
			}
		}
		return nil
	})
	return page, messages, err
}

// Use the existing folded text only for up-to-date rows. Read pending edits
// and unindexed history directly, without the global search's pending cap.
// Attachment refs and URLs are in the SDK JSON, not in the search index.
func (h *historyHits) collect(ctx context.Context, tx *sql.Tx, indexed bool) error {
	scope, args := `m.conv=?`, []any{h.conversationID}
	if h.senderID != "" {
		scope += ` AND m.sender=?`
		args = append(args, h.senderID)
	}
	if len(h.terms) == 0 {
		return h.collectMessages(ctx, tx, `0`, h.sharesFrom(), scope+` AND (`+historyShares+`)`, args)
	}
	if !indexed {
		return h.collectMessages(ctx, tx, `0`, `messages m`, scope, args)
	}
	before, err := messageSearchBackfillBefore(ctx, tx)
	if err != nil {
		return err
	}
	const current = `(m.seq >= ? AND m.seq NOT IN (SELECT seq FROM host_search_pending))`
	if err := h.collectText(ctx, tx, scope+" AND "+current, append(slices.Clone(args), before)); err != nil {
		return err
	}
	if err := h.collectMessages(ctx, tx, current, h.sharesFrom(), scope+` AND (`+historyShares+`)`, append([]any{before}, args...)); err != nil {
		return err
	}
	// What the index doesn't have yet, without those that were just read.
	if before > 0 {
		if err := h.collectMessages(ctx, tx, `0`, `messages m`, scope+` AND m.seq < ? AND NOT (`+historyShares+`)`, append(slices.Clone(args), before)); err != nil {
			return err
		}
	}
	return h.collectMessages(ctx, tx, `0`, `host_search_pending p CROSS JOIN messages m ON m.seq = p.seq`,
		scope+` AND m.seq >= ? AND NOT (`+historyShares+`)`, append(slices.Clone(args), before))
}

// sharesFrom names the messages, and the index of those with an attachment or a link.
func (h *historyHits) sharesFrom() string {
	if h.shares {
		return `messages m INDEXED BY host_shares`
	}
	return `messages m`
}

// collectMessages decides on the messages themselves; current: whether the
// folded text of a row counted already.
func (h *historyHits) collectMessages(ctx context.Context, tx *sql.Tx, current, from, where string, args []any) error {
	rows, err := tx.QueryContext(ctx, `SELECT m.data, `+current+` FROM `+from+` WHERE `+where, args...)
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var data sql.RawBytes
		var currentRow bool
		if err := rows.Scan(&data, &currentRow); err != nil {
			return err
		}
		var m contract.Message
		if err := json.Unmarshal(data, &m); err != nil {
			return err
		}
		h.consider(m, currentRow)
	}
	return rows.Err()
}

func (h *historyHits) collectText(ctx context.Context, tx *sql.Tx, where string, args []any) error {
	for _, term := range h.terms {
		where += ` AND instr(d.body, ?) > 0`
		args = append(args, term)
	}
	rows, err := tx.QueryContext(ctx, `SELECT d.ts, m.seq FROM messages m JOIN host_search_docs d ON d.seq=m.seq WHERE `+where, args...)
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var p messageSearchPos
		if err := rows.Scan(&p.ts, &p.seq); err != nil {
			return err
		}
		h.add("all", p)
		h.add("messages", p)
	}
	return rows.Err()
}

var historyURL = regexp.MustCompile(`(?i)\bhttps?://[^\s<>"'|\x60\p{Z}\x{3002}\x{ff0c}\x{ff01}\x{ff1f}]+`)

func historyLinks(body string) []string {
	out := []string{}
	seen := make(map[string]bool)
	for _, raw := range historyURL.FindAllString(body, -1) {
		raw = strings.TrimRight(raw, ".,;:!?*~")
		for _, pair := range []string{"()", "[]", "{}"} {
			close := pair[1:]
			extra := strings.Count(raw, close) - strings.Count(raw, pair[:1])
			for extra > 0 && strings.HasSuffix(raw, close) {
				raw = strings.TrimRight(raw[:len(raw)-1], ".,;:!?*~")
				extra--
			}
		}
		u, err := url.Parse(raw)
		if err != nil || u.Hostname() == "" {
			continue
		}
		link := u.String()
		if !seen[link] {
			out = append(out, link)
			seen[link] = true
		}
	}
	return out
}
