package imv2

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"
)

// messageHistory reads parts of this Host's conversations from the local IM
// database (im-v2.db). The SDK can only list a whole conversation, or walk one
// to list a thread; here a page costs what is on the page. Each method answers
// with the messages the SDK would, in its order, so its callers do the same
// with a part as with all of it. Conversations on a server have no part reads.
//
// The connections are read-only and apart from the SDK's single one. SQLite
// still lets no write commit during a read, so every read here is short, and
// none may call the SDK before it is done.
type messageHistory struct {
	path   string
	read   *sql.DB
	store  messageSearchStore
	logger *slog.Logger
	chunk  int // messages read at once when a conversation is put in order
	// indexed: the timeline index is there. SQLite would not always choose it.
	// shares: the one of the messages with an attachment or a link is.
	// mentionIndexed: mention candidates can be read in global sequence order.
	indexed, shares, mentionIndexed atomic.Bool

	mu     sync.Mutex
	orders map[historyScope]*historyOrder
	used   []historyScope // least recently used first

	scanMu   sync.Mutex
	counts   map[string]unreadCount
	mentions map[string]mentionScan
}

// historyScope is a conversation's timeline, or the replies of one thread.
type historyScope struct{ conv, root string }

const (
	historyTimeline = `root_id IS NULL OR also_send=1`
	// Without this index a timeline read passes over the replies between two
	// posts. It changes no answer, so an older Host, which only keeps it up to
	// date as SQLite does by itself, and a Host that is still building it both
	// work without knowing about it.
	historyIndex = `CREATE INDEX IF NOT EXISTS host_timeline ON messages(conv, seq) WHERE ` + historyTimeline
	// These byte markers only narrow the candidates of a conversation's Files,
	// Links and Images (history_search.go): the SDK's JSON encoder leaves
	// slashes unescaped, and the decoded message decides every match. Without
	// the index, those reads pass over every message of the conversation.
	historyShares     = `instr(data, CAST('"attachments"' AS BLOB)) OR instr(data, CAST('://' AS BLOB))`
	historyShareIndex = `CREATE INDEX IF NOT EXISTS host_shares ON messages(conv, seq) WHERE ` + historyShares
	// Overselect on the stored JSON, then apply the exact SDK body or actor
	// test in Go. Keep the global order even across different conversations.
	mentionCandidate = `(instr(data, '@') > 0 OR instr(data, '"mentions"') > 0 OR instr(data, '\u0040') > 0)`
	mentionIndex     = `CREATE INDEX IF NOT EXISTS host_mention_candidates ON messages(seq, conv) WHERE ` + mentionCandidate
	// Conversations and threads whose order is remembered.
	historyMaxOrders = 64
)

// rows names the table, and the index to walk it by.
func (h *messageHistory) rows(s historyScope) string {
	if s.root == "" && h.indexed.Load() {
		return `messages INDEXED BY host_timeline`
	}
	return `messages`
}

func (s historyScope) where() (string, []any) {
	if s.root == "" {
		return `conv = ? AND (` + historyTimeline + `)`, []any{s.conv}
	}
	return `conv = ? AND root_id = ?`, []any{s.conv, s.root}
}

func openMessageHistory(path string, store messageSearchStore, logger *slog.Logger) (*messageHistory, error) {
	if path == "" || strings.Contains(path, "?") || strings.Contains(path, ":memory:") {
		return nil, errors.New("reading parts of a conversation needs a database file")
	}
	read, err := sql.Open("sqlite3", path+"?_query_only=1&_busy_timeout=5000")
	if err != nil {
		return nil, err
	}
	read.SetMaxOpenConns(4)
	if logger == nil {
		logger = slog.Default()
	}
	return &messageHistory{path: path, read: read, store: store, logger: logger, chunk: 2000, orders: make(map[historyScope]*historyOrder), counts: make(map[string]unreadCount), mentions: make(map[string]mentionScan)}, nil
}

func (h *messageHistory) Close() error { return h.read.Close() }

// buildIndex adds the indexes once, each between two message writes.
func (h *messageHistory) buildIndex(ctx context.Context) error {
	var errs []error
	for _, index := range []struct {
		name, ddl string
		there     *atomic.Bool
	}{
		{"host_timeline", historyIndex, &h.indexed},
		{"host_shares", historyShareIndex, &h.shares},
		{"host_mention_candidates", mentionIndex, &h.mentionIndexed},
	} {
		var found int
		err := h.read.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, index.name).Scan(&found)
		if err == nil && found == 0 {
			err = h.addIndex(ctx, index.ddl)
		}
		index.there.Store(err == nil)
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}

func (h *messageHistory) addIndex(ctx context.Context, ddl string) error {
	return h.store.serialize(func() error {
		write, err := sql.Open("sqlite3", h.path+"?_txlock=immediate&_busy_timeout=5000")
		if err != nil {
			return err
		}
		defer func() { _ = write.Close() }()
		_, err = write.ExecContext(ctx, ddl)
		return err
	})
}

func (h *messageHistory) run(ctx context.Context) {
	if err := h.buildIndex(ctx); err != nil && ctx.Err() == nil {
		h.logger.Warn("imv2 history index could not be added; reading goes on without it", "error", sanitizeErr(err))
	}
}

type historyQuerier interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

// eachMessage hands over the rows of a query (seq, data) until fn has enough.
func eachMessage(ctx context.Context, q historyQuerier, query string, args []any, fn func(contract.Message) (more bool)) error {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var seq int64
		var data sql.RawBytes
		if err := rows.Scan(&seq, &data); err != nil {
			return err
		}
		var msg contract.Message
		if err := json.Unmarshal(data, &msg); err != nil {
			return err
		}
		if !fn(msg) {
			return nil
		}
	}
	return rows.Err()
}

func listMessages(ctx context.Context, q historyQuerier, query string, args []any) ([]contract.Message, error) {
	out := []contract.Message{}
	err := eachMessage(ctx, q, query, args, func(m contract.Message) bool { out = append(out, m); return true })
	return out, err
}

// snapshot runs fn on one state of the database.
func (h *messageHistory) snapshot(ctx context.Context, fn func(*sql.Tx) error) error {
	tx, err := h.read.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	return fn(tx)
}

// first lists the oldest messages.
func (h *messageHistory) first(ctx context.Context, s historyScope, limit int) ([]contract.Message, error) {
	where, args := s.where()
	return listMessages(ctx, h.read, `SELECT seq, data FROM `+h.rows(s)+` WHERE `+where+` ORDER BY seq LIMIT ?`, append(args, limit))
}

// thread lists a thread's root, when it is in the conversation, and all its replies.
func (h *messageHistory) thread(ctx context.Context, conv, root string) ([]contract.Message, error) {
	return listMessages(ctx, h.read, `SELECT seq, data FROM messages WHERE id = ?2 AND conv = ?1
		UNION ALL SELECT seq, data FROM messages WHERE conv = ?1 AND root_id = ?2 AND id <> ?2 ORDER BY 1`, []any{conv, root})
}

// window lists the entries pageBounds needs to cut out one page exactly as from
// the whole list: the entry the page is placed by, and one more than a page on
// the sides it can reach. An entry that is not in the list is not in the window
// either, which then ends at the newest message.
func (h *messageHistory) window(ctx context.Context, s historyScope, cursor, around string, limit int) ([]contract.Message, error) {
	where, args := s.where()
	var older, newer []contract.Message
	err := h.snapshot(ctx, func(tx *sql.Tx) error {
		place, through, count := cursor, int64(math.MaxInt64), limit+1
		if around != "" {
			place = around
		}
		if place != "" {
			var at int64
			err := tx.QueryRowContext(ctx, `SELECT seq FROM messages WHERE id = ? AND `+where, append([]any{place}, args...)...).Scan(&at)
			switch {
			case errors.Is(err, sql.ErrNoRows) && around != "":
				return nil
			case errors.Is(err, sql.ErrNoRows):
			case err != nil:
				return err
			case around == "":
				through, count = at, limit+2
			default:
				through = at - 1
				if newer, err = listMessages(ctx, tx, `SELECT seq, data FROM `+h.rows(s)+` WHERE `+where+` AND seq >= ? ORDER BY seq LIMIT ?`, append(slices.Clone(args), at, limit+1)); err != nil {
					return err
				}
			}
		}
		var err error
		older, err = listMessages(ctx, tx, `SELECT seq, data FROM `+h.rows(s)+` WHERE `+where+` AND seq <= ? ORDER BY seq DESC LIMIT ?`, append(slices.Clone(args), through, count))
		return err
	})
	if err != nil {
		return nil, err
	}
	slices.Reverse(older)
	return append(older, newer...), nil
}

// threadSummary is what a post or a thread's head says about the replies.
type threadSummary struct {
	replies int
	last    contract.Message
	// fromOthers is the seq of the newest reply by somebody else that was not
	// deleted: the thread has unread replies until the owner has read that far.
	fromOthers int64
}

func summarizeThread(replies []contract.Message, isOwner func(string) bool) threadSummary {
	out := threadSummary{replies: len(replies)}
	for _, m := range replies {
		out.last = m
		if m.DeletedAt == nil && !isOwner(m.Sender.ID) {
			out.fromOthers = max(out.fromOthers, m.Seq)
		}
	}
	return out
}

// summaries describes the threads under these roots. A long thread is counted
// in its index; its messages are read from the newest until one is unread.
func (h *messageHistory) summaries(ctx context.Context, conv string, roots []string, isOwner func(string) bool) (map[string]threadSummary, error) {
	ids, err := json.Marshal(roots)
	if err != nil {
		return nil, err
	}
	out := make(map[string]threadSummary, len(roots))
	err = h.snapshot(ctx, func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, `SELECT r.value, (SELECT COUNT(*) FROM messages WHERE conv = ? AND root_id = r.value) FROM json_each(?) r`, conv, string(ids))
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var id string
			var sum threadSummary
			if err := rows.Scan(&id, &sum.replies); err != nil {
				return err
			}
			out[id] = sum
		}
		if err := rows.Err(); err != nil {
			return err
		}
		for id, sum := range out {
			if sum.replies == 0 {
				continue
			}
			first := true
			where, args := historyScope{conv, id}.where()
			if err := eachMessage(ctx, tx, `SELECT seq, data FROM messages WHERE `+where+` ORDER BY seq DESC`, args, func(m contract.Message) bool {
				if first {
					sum.last, first = m, false
				}
				if m.DeletedAt == nil && !isOwner(m.Sender.ID) {
					sum.fromOthers = m.Seq
				}
				return sum.fromOthers == 0
			}); err != nil {
				return err
			}
			out[id] = sum
		}
		return nil
	})
	return out, err
}

// deletedMark is in the data of a deleted message only: the SDK leaves the
// field out of all others, and inside a text its quotes are escaped.
var deletedMark = []byte(`"deleted_at"`)

// unreadCount remembers how many messages were unread up to a place, so that
// the sidebar does not count a channel nobody reads over and over.
type unreadCount struct {
	owner          string
	after, through int64
	n              int
}

// unread counts the timeline's messages after a place that somebody else wrote.
func (h *messageHistory) unread(ctx context.Context, conv string, after int64, owner string) (int, error) {
	// Held while counting: a message deleted meanwhile is forgotten afterwards.
	h.scanMu.Lock()
	defer h.scanMu.Unlock()
	known := h.counts[conv]
	if known.owner != owner || known.after != after {
		known = unreadCount{owner: owner, after: after, through: after}
	}
	timeline := historyScope{conv: conv}
	where, args := timeline.where()
	var n int
	var last sql.NullInt64
	err := h.read.QueryRowContext(ctx, `SELECT COUNT(CASE WHEN sender NOT IN (?, ?, ?) AND instr(data, ?) = 0 THEN 1 END), MAX(seq) FROM `+h.rows(timeline)+` WHERE `+where+` AND seq > ?`,
		append(append([]any{owner, DefaultLocalOwnerID, legacyLocalOwnerID, deletedMark}, args...), known.through)...).Scan(&n, &last)
	if err != nil {
		return 0, err
	}
	known.n += n
	known.through = max(known.through, last.Int64)
	h.counts[conv] = known
	return known.n, nil
}

// mentionScan remembers which messages up to a place mention somebody.
type mentionScan struct {
	who     string
	through int64
	seqs    []int64
}

// mentioning lists the timeline's messages that is accepts; it says whether a
// message mentions who. Only messages with a mention or an @ are looked at.
func (h *messageHistory) mentioning(ctx context.Context, conv, who string, is func(contract.Message) bool) (found []contract.Message, err error) {
	h.scanMu.Lock()
	defer h.scanMu.Unlock()
	known, ok := h.mentions[conv]
	if !ok || known.who != who {
		known = mentionScan{who: who, through: math.MinInt64}
	}
	timeline := historyScope{conv: conv}
	where, args := timeline.where()
	args = append(args, known.through)
	err = h.snapshot(ctx, func(tx *sql.Tx) error {
		var last sql.NullInt64
		if err := tx.QueryRowContext(ctx, `SELECT MAX(seq) FROM `+h.rows(timeline)+` WHERE `+where+` AND seq > ?`, args...).Scan(&last); err != nil {
			return err
		}
		if last.Valid {
			if err := eachMessage(ctx, tx, `SELECT seq, data FROM `+h.mentionRows()+` WHERE `+where+` AND seq > ? AND `+mentionCandidate+` ORDER BY seq`,
				args, func(m contract.Message) bool {
					if is(m) {
						known.seqs = append(known.seqs, m.Seq)
					}
					return true
				}); err != nil {
				return err
			}
			known.through = last.Int64
		}
		found, err = messagesBySeq(ctx, tx, known.seqs)
		return err
	})
	if err == nil {
		h.mentions[conv] = known
	}
	return found, err
}

func (h *messageHistory) mentionRows() string {
	if h.mentionIndexed.Load() {
		return `messages INDEXED BY host_mention_candidates`
	}
	return `messages`
}

// Keep messages outermost so SQLite walks the sparse index newest first,
// rather than sorting the company's entire history before the first result.
func (h *messageHistory) mentionSearchSQL() string {
	return `SELECT seq, data FROM ` + h.mentionRows() + `
		WHERE ` + mentionCandidate + `
		AND EXISTS (SELECT 1 FROM conversations c WHERE c.id = messages.conv AND c.company = ?)
		AND EXISTS (SELECT 1 FROM members mb WHERE mb.conv = messages.conv AND mb.id = ?)
		ORDER BY seq DESC`
}

// SearchMessages accelerates Home's local @handle search. As in the SDK,
// the limit applies before Home discards timeline messages and code spans.
func (c *clockedLocalStore) SearchMessages(ctx context.Context, company, conv string, visible []string, query string, limit int) ([]contract.Message, error) {
	h := c.history.Load()
	needle := strings.ToLower(strings.TrimSpace(query))
	if h != nil && conv == "" && len(visible) == 1 && strings.HasPrefix(needle, "@") && limit > 0 && limit <= 500 {
		found := []contract.Message{}
		err := eachMessage(ctx, h.read, h.mentionSearchSQL(), []any{company, visible[0]}, func(m contract.Message) bool {
			if m.DeletedAt == nil && strings.Contains(strings.ToLower(m.Body), needle) {
				found = append(found, m)
			}
			return len(found) < limit
		})
		if err == nil {
			return found, nil
		}
	}
	return c.Store.SearchMessages(ctx, company, conv, visible, query, limit)
}

// messagesBySeq lists these messages in the order they are stored.
func messagesBySeq(ctx context.Context, q historyQuerier, seqs []int64) ([]contract.Message, error) {
	if len(seqs) == 0 {
		return nil, nil
	}
	raw, err := json.Marshal(seqs)
	if err != nil {
		return nil, err
	}
	return listMessages(ctx, q, `SELECT seq, data FROM messages WHERE seq IN (SELECT value FROM json_each(?)) ORDER BY seq`, []any{string(raw)})
}

// forget is for when a message changed that may have been counted or looked at.
func (h *messageHistory) forget(conv string) {
	h.scanMu.Lock()
	delete(h.counts, conv)
	delete(h.mentions, conv)
	h.scanMu.Unlock()
}

// threadRoots hands over the messages that can be the root of a followed
// thread: a stand-in for the replies that were also sent to the timeline (only
// RootID is set), then the posts from the newest, until fn has enough.
func (h *messageHistory) threadRoots(ctx context.Context, conv string, fn func(contract.Message) (more bool)) error {
	return h.snapshot(ctx, func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, `SELECT DISTINCT root_id FROM messages WHERE conv = ? AND root_id IS NOT NULL AND also_send = 1`, conv)
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var root string
			if err := rows.Scan(&root); err != nil {
				return err
			}
			fn(contract.Message{ConversationID: conv, RootID: root, AlsoSend: true})
		}
		if err := rows.Err(); err != nil {
			return err
		}
		return eachMessage(ctx, tx, `SELECT seq, data FROM messages WHERE conv = ? AND root_id IS NULL ORDER BY seq DESC`, []any{conv}, fn)
	})
}

// broadcastRoot is the thread of a reply that was also sent to the timeline;
// "" for every other message.
func (h *messageHistory) broadcastRoot(ctx context.Context, conv, id string) string {
	var root sql.NullString
	_ = h.read.QueryRowContext(ctx, `SELECT root_id FROM messages WHERE id = ? AND conv = ? AND also_send = 1`, id, conv).Scan(&root)
	return root.String
}

// historyOrder is a timeline, or a thread with its root, by the time the
// messages were written. That differs from the order they are stored in when
// imported history arrives late, and no index has it: the time is inside the
// message. So it is read once, and from then on only for what is new.
type historyOrder struct {
	mu      sync.Mutex
	started bool
	through int64 // the places of all messages up to this seq are known
	places  []historyPlace
}

type historyPlace struct {
	at  time.Time
	seq int64
}

func (p historyPlace) compare(o historyPlace) int {
	if c := p.at.Compare(o.at); c != 0 {
		return c
	}
	return int(max(-1, min(1, p.seq-o.seq)))
}

func (h *messageHistory) order(s historyScope) *historyOrder {
	h.mu.Lock()
	defer h.mu.Unlock()
	o := h.orders[s]
	if o == nil {
		if len(h.used) >= historyMaxOrders {
			delete(h.orders, h.used[0])
			h.used = h.used[1:]
		}
		o = &historyOrder{}
		h.orders[s] = o
	} else {
		h.used = slices.DeleteFunc(h.used, func(u historyScope) bool { return u == s })
	}
	h.used = append(h.used, s)
	return o
}

// forgetOrder is for when messages got another time.
func (h *messageHistory) forgetOrder() {
	h.mu.Lock()
	h.orders, h.used = make(map[historyScope]*historyOrder), nil
	h.mu.Unlock()
}

// writtenAt reads the time from a stored message without the rest of it.
func writtenAt(data []byte) (time.Time, error) {
	key := []byte(`"created_at":"`)
	if i := bytes.Index(data, key); i >= 0 {
		text := data[i+len(key):]
		if end := bytes.IndexByte(text, '"'); end >= 0 {
			if at, err := time.Parse(time.RFC3339Nano, string(text[:end])); err == nil {
				return at, nil
			}
		}
	}
	var msg contract.Message
	err := json.Unmarshal(data, &msg)
	return msg.CreatedAt, err
}

func (o *historyOrder) read(ctx context.Context, h *messageHistory, query string, args ...any) (n int, last int64, err error) {
	rows, err := h.read.QueryContext(ctx, query, args...)
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var p historyPlace
		var data sql.RawBytes
		if err := rows.Scan(&p.seq, &data); err != nil {
			return n, last, err
		}
		if p.at, err = writtenAt(data); err != nil {
			return n, last, err
		}
		o.places = append(o.places, p)
		n, last = n+1, p.seq
	}
	return n, last, rows.Err()
}

func (o *historyOrder) update(ctx context.Context, h *messageHistory, s historyScope) (err error) {
	known := len(o.places)
	defer func() {
		if err != nil {
			o.started, o.places = false, nil
		}
	}()
	if !o.started {
		o.through = math.MinInt64
		if s.root != "" {
			if _, _, err := o.read(ctx, h, `SELECT seq, data FROM messages WHERE id = ? AND conv = ?`, s.root, s.conv); err != nil {
				return err
			}
		}
		o.started = true
	}
	where, args := s.where()
	for {
		n, last, err := o.read(ctx, h, `SELECT seq, data FROM `+h.rows(s)+` WHERE `+where+` AND seq > ? ORDER BY seq LIMIT ?`, append(slices.Clone(args), o.through, h.chunk)...)
		if err != nil {
			return err
		}
		if n > 0 {
			o.through = last
		}
		if n < h.chunk {
			break
		}
	}
	if len(o.places) > known && !slices.IsSortedFunc(o.places[max(0, known-1):], historyPlace.compare) {
		slices.SortFunc(o.places, historyPlace.compare)
	}
	return nil
}

var errHistoryMoved = errors.New("messages changed while they were read")

// pageByTime is one page of a timeline, or of a thread with its root, for an
// assistant: messages oldest first, and what bounds makes of the length of the
// list and the position of the message with this ID (-1 when it isn't there).
// root is the thread's root when it comes before the page.
func (h *messageHistory) pageByTime(ctx context.Context, s historyScope, position string, bounds func(n, at int) (start, end int, err error)) (page []contract.Message, start int, root *contract.Message, err error) {
	o := h.order(s)
	o.mu.Lock()
	defer o.mu.Unlock()
	defer func() {
		if errors.Is(err, errHistoryMoved) {
			o.started, o.places = false, nil
		}
	}()
	if err := o.update(ctx, h, s); err != nil {
		return nil, 0, nil, err
	}
	find := func(id string) (int, *contract.Message, error) {
		where, args := s.where()
		if s.root == id {
			where, args = `conv = ?`, []any{s.conv}
		}
		found, err := listMessages(ctx, h.read, `SELECT seq, data FROM messages WHERE id = ? AND `+where, append([]any{id}, args...))
		if err != nil || len(found) == 0 {
			return -1, nil, err
		}
		i, ok := slices.BinarySearchFunc(o.places, historyPlace{found[0].CreatedAt, found[0].Seq}, historyPlace.compare)
		if !ok {
			return -1, nil, errHistoryMoved
		}
		return i, &found[0], nil
	}
	at := -1
	if position != "" {
		if at, _, err = find(position); err != nil {
			return nil, 0, nil, err
		}
	}
	start, end, err := bounds(len(o.places), at)
	if err != nil {
		return nil, 0, nil, err
	}
	if s.root != "" && start > 0 {
		i, msg, err := find(s.root)
		if err != nil {
			return nil, 0, nil, err
		}
		if i >= 0 && i < start {
			root = msg
		}
	}
	seqs := make([]int64, 0, end-start)
	for _, p := range o.places[start:end] {
		seqs = append(seqs, p.seq)
	}
	if page, err = messagesBySeq(ctx, h.read, seqs); err != nil {
		return nil, 0, nil, err
	}
	slices.SortFunc(page, func(a, b contract.Message) int {
		return historyPlace{a.CreatedAt, a.Seq}.compare(historyPlace{b.CreatedAt, b.Seq})
	})
	if !slices.EqualFunc(page, o.places[start:end], func(m contract.Message, p historyPlace) bool { return m.Seq == p.seq && m.CreatedAt.Equal(p.at) }) {
		return nil, 0, nil, errHistoryMoved
	}
	return page, start, root, nil
}

// ListMessages lists a thread without walking through the conversation around
// it, on a connection of its own.
func (c *clockedLocalStore) ListMessages(ctx context.Context, id, root string) ([]contract.Message, error) {
	if h := c.history.Load(); h != nil && root != "" {
		if msgs, err := h.thread(ctx, id, root); err == nil {
			return msgs, nil
		}
	}
	return c.Store.ListMessages(ctx, id, root)
}

// historyOf returns the reader for a conversation of this Host, nil for one on
// a server.
func (r *Runtime) historyOf(ctx context.Context, client sdk.Client, convID string) *messageHistory {
	r.mu.RLock()
	h, local := r.history, r.localClient
	r.mu.RUnlock()
	if h == nil || local == nil {
		return nil
	}
	if split, ok := client.(*splitClient); ok {
		if here, err := split.isLocal(ctx, convID); err != nil || !here {
			return nil
		}
		return h
	}
	if client != local {
		return nil
	}
	return h
}

// readsParts reports whether a conversation needs no copy of all its messages
// in memory, because parts of it can be read when they are needed. r.mu is held.
func (r *Runtime) readsPartsLocked(convID string) bool {
	return r.history != nil && (r.mode == ModeLocal || r.localConvs[convID])
}
