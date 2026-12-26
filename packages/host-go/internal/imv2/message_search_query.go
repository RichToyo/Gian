package imv2

import (
	"cmp"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/RichToyo/Gian-IM/pkg/contract"
)

const (
	messageSearchDefaultLimit = 20
	messageSearchMaxLimit     = 50
	// Totals, senders and conversations are counted over at most this many of
	// the newest matches.
	messageSearchCountCap = 1000
	// A term set with this many matches is common enough that walking the
	// messages from the newest finds a page sooner than sorting all matches.
	messageSearchCommon = 4000
)

type messageSearchKind string

const (
	messageSearchAnyKind  messageSearchKind = ""
	messageSearchChannels messageSearchKind = "channel" // in channels, their threads too
	messageSearchDMs      messageSearchKind = "dm"      // in direct messages, their threads too
	messageSearchThreads  messageSearchKind = "thread"  // replies in threads, anywhere
)

type messageSearchFilter struct {
	conversationID string
	senderID       string
	kind           messageSearchKind
	// only: the search is about conversationID alone. The senders, and what is
	// not indexed yet, are counted there and not over every conversation.
	only bool
}

// messageSearchPos is a place in the result order: newest first, and the later
// one in the database first when two have the same millisecond.
type messageSearchPos struct{ ts, seq int64 }

func (p messageSearchPos) compare(o messageSearchPos) int {
	return cmp.Or(cmp.Compare(p.ts, o.ts), cmp.Compare(p.seq, o.seq))
}

type messageSearchHit struct {
	messageSearchPos
	conv, sender string
}

type messageSearchCoverage struct {
	State    string `json:"state"` // "ready" | "building" | "error" (not getting any further)
	Complete bool   `json:"complete"`
	Indexed  int    `json:"indexed"`
	Pending  int    `json:"pending"`
}

type messageSearchPage struct {
	messages []contract.Message
	next     *messageSearchPos
	coverage messageSearchCoverage
	// Only for a first page:
	counted           bool
	total             int
	totalComplete     bool
	senders           []messageSearchCount
	conversations     []messageSearchCount
	conversationsByID map[string]contract.Conversation
	dmPeers           map[string]string
}

type messageSearchCount struct {
	id    string
	count int
}

var (
	errMessageSearchCursor     = errors.New("search cursor does not belong to this search")
	errMessageSearchNotCovered = errors.New("this search does not cover the conversation")
)

// messageSearchCursor ties a cursor to its terms and filters.
type messageSearchCursor struct {
	Search string `json:"s"`
	TS     int64  `json:"t"`
	Seq    int64  `json:"q"`
}

func messageSearchFingerprint(terms []string, f messageSearchFilter) string {
	raw, _ := json.Marshal([]any{terms, f.conversationID, f.senderID, f.kind, f.only})
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:8])
}

func encodeMessageSearchCursor(p messageSearchPos, terms []string, f messageSearchFilter) string {
	raw, _ := json.Marshal(messageSearchCursor{Search: messageSearchFingerprint(terms, f), TS: p.ts, Seq: p.seq})
	return base64.RawURLEncoding.EncodeToString(raw)
}

func decodeMessageSearchCursor(raw string, terms []string, f messageSearchFilter) (*messageSearchPos, error) {
	if raw == "" {
		return nil, nil
	}
	data, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil {
		return nil, errMessageSearchCursor
	}
	var c messageSearchCursor
	if err := json.Unmarshal(data, &c); err != nil || c.Search != messageSearchFingerprint(terms, f) {
		return nil, errMessageSearchCursor
	}
	return &messageSearchPos{ts: c.TS, seq: c.Seq}, nil
}

// messageSearchReader is one consistent look at the database.
type messageSearchReader struct {
	ctx context.Context
	tx  *sql.Tx
	// visible holds the conversations this search may answer from.
	visible map[string]contract.Conversation
	ids     map[int64]string // index key -> conversation or sender ID
	keys    map[string]int64
	noted   []contract.Message // changed since they were indexed, as they are now
}

// search answers one page. visible reports whether the owner has joined a
// conversation on this Host; membership is read from the database.
func (x *messageSearchIndex) search(ctx context.Context, ownerID string, joined func(string) bool, terms []string, filter messageSearchFilter, after *messageSearchPos, limit int) (messageSearchPage, error) {
	page := messageSearchPage{}
	tx, err := x.read.BeginTx(ctx, nil)
	if err != nil {
		return page, err
	}
	defer func() { _ = tx.Rollback() }()
	r := &messageSearchReader{ctx: ctx, tx: tx}
	if page.coverage, err = r.loadNoted(filter); err != nil {
		return page, err
	}
	if !page.coverage.Complete && x.stuck() {
		page.coverage.State = "error"
	}
	if len(terms) == 0 && !filter.only {
		return page, nil
	}
	if err := r.loadVisible(ownerID, joined); err != nil {
		return page, err
	}
	if filter.only {
		conv, ok := r.visible[filter.conversationID]
		if !ok {
			return page, errMessageSearchNotCovered
		}
		r.visible = map[string]contract.Conversation{conv.ID: conv}
	}
	if len(terms) == 0 {
		return page, nil
	}

	want := limit + 1
	if after == nil {
		want = messageSearchCountCap + 1
	}
	hits, err := r.find(terms, filter, after, want)
	if err != nil {
		return page, err
	}
	if after == nil {
		page.counted = true
		page.total, page.totalComplete = min(len(hits), messageSearchCountCap), len(hits) <= messageSearchCountCap
		all := hits
		if filter.conversationID != "" && !filter.only || filter.senderID != "" {
			// The choices stay the same while one of them is picked.
			if all, err = r.find(terms, messageSearchFilter{kind: filter.kind}, nil, messageSearchCountCap); err != nil {
				return page, err
			}
		}
		page.senders = countSearchHits(all, func(h messageSearchHit) string { return h.sender })
		page.conversations = countSearchHits(all, func(h messageSearchHit) string { return h.conv })
	}
	if len(hits) > limit {
		hits = hits[:limit]
		page.next = &hits[limit-1].messageSearchPos
	}
	if page.messages, err = r.load(hits, terms); err != nil {
		return page, err
	}
	page.conversationsByID = r.visible
	page.dmPeers, err = r.loadDMPeers(ownerID, page)
	return page, err
}

func countSearchHits(hits []messageSearchHit, key func(messageSearchHit) string) []messageSearchCount {
	at := make(map[string]int)
	out := []messageSearchCount{}
	for _, hit := range hits {
		id := key(hit)
		i, ok := at[id]
		if !ok {
			i = len(out)
			at[id] = i
			out = append(out, messageSearchCount{id: id})
		}
		out[i].count++
	}
	// Most matches first; among equals, the one with the newest match.
	slices.SortStableFunc(out, func(a, b messageSearchCount) int { return b.count - a.count })
	return out
}

// loadNoted reads the messages that changed since they were indexed, and how
// much of what the search is about the index has.
func (r *messageSearchReader) loadNoted(f messageSearchFilter) (messageSearchCoverage, error) {
	cover := messageSearchCoverage{}
	before, err := messageSearchBackfillBefore(r.ctx, r.tx)
	if err != nil {
		return cover, err
	}
	about, args := ``, []any{before}
	if f.only {
		about, args = ` AND conv = ?`, []any{f.conversationID, before, f.conversationID}
	}
	var total, older, noted int
	if err := r.tx.QueryRowContext(r.ctx, `SELECT (SELECT COUNT(*) FROM messages WHERE 1`+about+`), (SELECT COUNT(*) FROM messages WHERE seq < ?`+about+`), (SELECT COUNT(*) FROM host_search_pending)`, args...).
		Scan(&total, &older, &noted); err != nil {
		return cover, err
	}
	cover.Complete = (before <= 0 || f.only && older == 0) && noted <= messageSearchMaxPending
	cover.State = "ready"
	if !cover.Complete {
		cover.State = "building"
		cover.Pending = min(total, older+max(0, noted-messageSearchMaxPending))
	}
	cover.Indexed = total - cover.Pending

	rows, err := r.tx.QueryContext(r.ctx, `SELECT m.data FROM (SELECT seq FROM host_search_pending ORDER BY seq DESC LIMIT ?) p JOIN messages m ON m.seq = p.seq`, messageSearchMaxPending)
	if err != nil {
		return cover, err
	}
	r.noted, err = scanSearchMessages(rows)
	return cover, err
}

func scanSearchMessages(rows *sql.Rows) ([]contract.Message, error) {
	defer func() { _ = rows.Close() }()
	var out []contract.Message
	for rows.Next() {
		var data []byte
		if err := rows.Scan(&data); err != nil {
			return nil, err
		}
		var msg contract.Message
		if err := json.Unmarshal(data, &msg); err != nil {
			continue
		}
		out = append(out, msg)
	}
	return out, rows.Err()
}

// loadVisible finds the conversations the owner's app lists: the owner is a
// member, joined them on this Host, and they are not archived.
func (r *messageSearchReader) loadVisible(ownerID string, joined func(string) bool) error {
	rows, err := r.tx.QueryContext(r.ctx, `SELECT c.data FROM conversations c
		WHERE c.company = ? AND EXISTS (SELECT 1 FROM members m WHERE m.conv = c.id AND m.id = ?)`, DefaultLocalCompanyID, ownerID)
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()
	r.visible = make(map[string]contract.Conversation)
	for rows.Next() {
		var data []byte
		if err := rows.Scan(&data); err != nil {
			return err
		}
		var conv contract.Conversation
		if err := json.Unmarshal(data, &conv); err != nil {
			return err
		}
		if !conv.Archived && joined(conv.ID) {
			r.visible[conv.ID] = conv
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}

	r.ids, r.keys = make(map[int64]string), make(map[string]int64)
	keys, err := r.tx.QueryContext(r.ctx, `SELECT id, name FROM host_search_keys`)
	if err != nil {
		return err
	}
	defer func() { _ = keys.Close() }()
	for keys.Next() {
		var id int64
		var name string
		if err := keys.Scan(&id, &name); err != nil {
			return err
		}
		r.ids[id], r.keys[name] = name, id
	}
	return keys.Err()
}

// scope lists the visible conversations a filter leaves.
func (r *messageSearchReader) scope(f messageSearchFilter) map[string]bool {
	out := make(map[string]bool)
	for id, conv := range r.visible {
		if f.conversationID != "" && f.conversationID != id ||
			f.kind == messageSearchChannels && conv.Kind != contract.Channel ||
			f.kind == messageSearchDMs && conv.Kind != contract.DM {
			continue
		}
		out[id] = true
	}
	return out
}

// find returns the newest matches after a place, at most limit of them.
func (r *messageSearchReader) find(terms []string, f messageSearchFilter, after *messageSearchPos, limit int) ([]messageSearchHit, error) {
	scope := r.scope(f)
	if len(scope) == 0 {
		return nil, nil
	}
	hits, err := r.findIndexed(terms, f, scope, after, limit)
	if err != nil {
		return nil, err
	}
	indexed := len(hits)
	for _, msg := range r.noted {
		hit := messageSearchHit{messageSearchPos{msg.CreatedAt.UnixMilli(), msg.Seq}, msg.ConversationID, msg.Sender.ID}
		if !scope[hit.conv] || f.senderID != "" && f.senderID != hit.sender || f.kind == messageSearchThreads && msg.RootID == "" ||
			after != nil && hit.compare(*after) >= 0 {
			continue
		}
		if body := messageSearchBody(msg); body != "" && containsAllSearchTerms(body, terms) {
			hits = append(hits, hit)
		}
	}
	if len(hits) > indexed {
		slices.SortFunc(hits, func(a, b messageSearchHit) int { return b.compare(a.messageSearchPos) })
	}
	return hits[:min(len(hits), limit)], nil
}

func (r *messageSearchReader) findIndexed(terms []string, f messageSearchFilter, scope map[string]bool, after *messageSearchPos, limit int) ([]messageSearchHit, error) {
	convs := make([]int64, 0, len(scope))
	for id := range scope {
		if key, ok := r.keys[id]; ok {
			convs = append(convs, key)
		}
	}
	sender, knownSender := r.keys[f.senderID]
	if len(convs) == 0 || f.senderID != "" && !knownSender {
		return nil, nil
	}

	// One or two characters have no trigram: those are looked for in the text
	// of the messages themselves, from the newest. So are very common words.
	from, args := ` FROM host_search_docs d INDEXED BY host_search_docs_time WHERE `, []any{}
	if expr := messageSearchMatchExpr(terms); expr != "" {
		var matches int
		if err := r.tx.QueryRowContext(r.ctx, `SELECT COUNT(*) FROM (SELECT 1 FROM host_search_fts WHERE host_search_fts MATCH ? LIMIT ?)`, expr, messageSearchCommon).Scan(&matches); err != nil {
			return nil, err
		}
		if matches == 0 {
			return nil, nil
		}
		if matches < messageSearchCommon {
			from, args = ` FROM host_search_fts CROSS JOIN host_search_docs d ON d.seq = host_search_fts.rowid WHERE host_search_fts MATCH ? AND `, []any{expr}
		}
	}
	keys, err := json.Marshal(convs)
	if err != nil {
		return nil, err
	}
	where := []string{`d.conv IN (SELECT value FROM json_each(?))`}
	args = append(args, string(keys))
	if f.senderID != "" {
		where, args = append(where, `d.sender = ?`), append(args, sender)
	}
	if f.kind == messageSearchThreads {
		where = append(where, `d.thread = 1`)
	}
	if after != nil {
		where, args = append(where, `(d.ts, d.seq) < (?, ?)`), append(args, after.ts, after.seq)
	}
	for _, term := range terms {
		where, args = append(where, `instr(d.body, ?) > 0`), append(args, term)
	}
	where = append(where, `NOT EXISTS (SELECT 1 FROM host_search_pending p WHERE p.seq = d.seq)`)
	args = append(args, limit)

	rows, err := r.tx.QueryContext(r.ctx, `SELECT d.ts, d.seq, d.conv, d.sender`+from+strings.Join(where, " AND ")+` ORDER BY d.ts DESC, d.seq DESC LIMIT ?`, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []messageSearchHit
	for rows.Next() {
		var hit messageSearchHit
		var conv, sender int64
		if err := rows.Scan(&hit.ts, &hit.seq, &conv, &sender); err != nil {
			return nil, err
		}
		hit.conv, hit.sender = r.ids[conv], r.ids[sender]
		out = append(out, hit)
	}
	return out, rows.Err()
}

// load reads the messages of a page. What is shown comes from the message as
// it is now, and only if it still matches: never from the index.
func (r *messageSearchReader) load(hits []messageSearchHit, terms []string) ([]contract.Message, error) {
	seqs := make([]int64, 0, len(hits))
	for _, hit := range hits {
		seqs = append(seqs, hit.seq)
	}
	raw, err := json.Marshal(seqs)
	if err != nil {
		return nil, err
	}
	rows, err := r.tx.QueryContext(r.ctx, `SELECT data FROM messages WHERE seq IN (SELECT value FROM json_each(?))`, string(raw))
	if err != nil {
		return nil, err
	}
	found, err := scanSearchMessages(rows)
	if err != nil {
		return nil, err
	}
	bySeq := make(map[int64]contract.Message, len(found))
	for _, msg := range found {
		bySeq[msg.Seq] = msg
	}
	out := make([]contract.Message, 0, len(hits))
	for _, hit := range hits {
		msg, ok := bySeq[hit.seq]
		if _, visible := r.visible[msg.ConversationID]; !ok || !visible {
			continue
		}
		if body := messageSearchBody(msg); body != "" && containsAllSearchTerms(body, terms) {
			out = append(out, msg)
		}
	}
	return out, nil
}

// loadDMPeers finds who a direct message on this page is with.
func (r *messageSearchReader) loadDMPeers(ownerID string, page messageSearchPage) (map[string]string, error) {
	want := make(map[string]bool)
	for _, msg := range page.messages {
		want[msg.ConversationID] = true
	}
	for _, conv := range page.conversations {
		want[conv.id] = true
	}
	peers := make(map[string]string)
	for id := range want {
		if r.visible[id].Kind != contract.DM {
			continue
		}
		var peer string
		err := r.tx.QueryRowContext(r.ctx, `SELECT id FROM members WHERE conv = ? AND id <> ? ORDER BY id LIMIT 1`, id, ownerID).Scan(&peer)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		peers[id] = peer
	}
	return peers, nil
}
