package imv2

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"time"

	sqlite3 "github.com/mattn/go-sqlite3"

	"github.com/RichToyo/Gian-IM/pkg/contract"
)

// The message search index lives in the local IM database (im-v2.db) next to
// the SDK's own tables, in host_search_* objects that only the Host reads.
//
//   - Triggers on `messages` note the seq of every inserted, changed or removed
//     message in host_search_pending, in the message's own transaction. They
//     touch one plain table and nothing else (no FTS5, no JSON functions), so a
//     fault in the index can never fail a message write, and a Host that knows
//     nothing about the index still opens the database and keeps the note.
//   - The indexer turns those notes into host_search_docs (the folded text) and
//     host_search_fts (its trigrams) in small transactions of its own.
//   - A search reads the noted messages straight from `messages` and ignores
//     their indexed text (message_search_query.go), so an edit or a delete
//     counts from the moment it is committed, not from the moment it is indexed.
//   - Messages older than the index are filled in from the newest to the oldest;
//     `backfill_before` is stored with each batch, so a restart carries on.
//
// Bump messageSearchSchema when the shape or the folding (foldSearchRune,
// displaySearchText) changes: the index is then dropped and built again.
const messageSearchSchema = "1"

const (
	// A batch ends at either bound, or as soon as a message write waits.
	messageSearchBatchRows = 256
	messageSearchBatchTime = 10 * time.Millisecond
	// Between two batches the database is left alone for at least this long.
	messageSearchBatchPause = 15 * time.Millisecond
	// A burst of messages is indexed together.
	messageSearchDebounce = 150 * time.Millisecond
	// At most this many noted messages are read by a search. More than that
	// (after an older Host ran for a while, or an import) reads as "building".
	messageSearchMaxPending = 500

	messageSearchMinBackoff = time.Second
	messageSearchMaxBackoff = time.Minute
)

type messageSearchObject struct{ kind, name, ddl string }

// In creation order. The stored definition must match word for word.
var messageSearchObjects = []messageSearchObject{
	{"table", "host_search_state", `CREATE TABLE host_search_state(key TEXT PRIMARY KEY, value TEXT NOT NULL)`},
	{"table", "host_search_pending", `CREATE TABLE host_search_pending(seq INTEGER PRIMARY KEY)`},
	{"table", "host_search_keys", `CREATE TABLE host_search_keys(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)`},
	{"table", "host_search_docs", `CREATE TABLE host_search_docs(seq INTEGER PRIMARY KEY, ts INTEGER NOT NULL, conv INTEGER NOT NULL, sender INTEGER NOT NULL, thread INTEGER NOT NULL, body TEXT NOT NULL)`},
	{"index", "host_search_docs_time", `CREATE INDEX host_search_docs_time ON host_search_docs(ts, seq)`},
	{"table", "host_search_fts", `CREATE VIRTUAL TABLE host_search_fts USING fts5(body, content='host_search_docs', content_rowid='seq', tokenize='trigram case_sensitive 1', detail='none', columnsize=0)`},
	{"trigger", "host_search_insert", `CREATE TRIGGER host_search_insert AFTER INSERT ON messages BEGIN INSERT OR IGNORE INTO host_search_pending(seq) VALUES(NEW.seq); END`},
	{"trigger", "host_search_update", `CREATE TRIGGER host_search_update AFTER UPDATE ON messages BEGIN INSERT OR IGNORE INTO host_search_pending(seq) VALUES(NEW.seq); END`},
	{"trigger", "host_search_delete", `CREATE TRIGGER host_search_delete AFTER DELETE ON messages BEGIN INSERT OR IGNORE INTO host_search_pending(seq) VALUES(OLD.seq); END`},
}

// messageSearchStore is the message store the index shares its file with.
type messageSearchStore interface {
	// serialize runs fn while no message write of this Host is in flight, so
	// the two never meet in SQLite's busy handler.
	serialize(fn func() error) error
	// contended reports whether a message write is waiting for that to end.
	contended() bool
}

type messageSearchIndex struct {
	write  *sql.DB // one connection: the indexer
	read   *sql.DB // read-only connections: searches
	store  messageSearchStore
	logger *slog.Logger
	wake   chan struct{}

	mu       sync.Mutex
	keys     map[string]int64
	stepErr  error // what the last indexing step failed with
	readErr  error // what a search failed with, until the indexer looked at it
	rebuilds int
}

// openMessageSearchIndex opens the index of the database at path and installs
// it when it is missing or out of date. It reads no message, so it takes the
// same few milliseconds however long the history is.
func openMessageSearchIndex(ctx context.Context, path string, store messageSearchStore, logger *slog.Logger) (*messageSearchIndex, error) {
	if path == "" || strings.Contains(path, "?") || strings.Contains(path, ":memory:") {
		return nil, errors.New("message search needs a database file")
	}
	write, err := sql.Open("sqlite3", path+"?_txlock=immediate&_busy_timeout=5000")
	if err != nil {
		return nil, err
	}
	write.SetMaxOpenConns(1)
	read, err := sql.Open("sqlite3", path+"?_query_only=1&_busy_timeout=5000")
	if err != nil {
		_ = write.Close()
		return nil, err
	}
	read.SetMaxOpenConns(4)
	if logger == nil {
		logger = slog.Default()
	}
	x := &messageSearchIndex{
		write: write, read: read, store: store, logger: logger,
		wake: make(chan struct{}, 1), keys: make(map[string]int64),
	}
	if err := x.install(ctx, false); err != nil {
		_ = x.Close()
		return nil, err
	}
	return x, nil
}

func (x *messageSearchIndex) Close() error {
	return errors.Join(x.read.Close(), x.write.Close())
}

// noteWrite tells the indexer that a message transaction was committed.
func (x *messageSearchIndex) noteWrite() {
	select {
	case x.wake <- struct{}{}:
	default:
	}
}

func (x *messageSearchIndex) update(ctx context.Context, fn func(*sql.Tx) error) error {
	return x.store.serialize(func() error {
		tx, err := x.write.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer func() { _ = tx.Rollback() }()
		if err := fn(tx); err != nil {
			return err
		}
		return tx.Commit()
	})
}

// install creates the index objects. An index that does not match this Host
// (another version, or a trigger that went missing, so messages may have gone
// unnoted) is dropped and filled in from the messages again.
func (x *messageSearchIndex) install(ctx context.Context, force bool) error {
	return x.update(ctx, func(tx *sql.Tx) error {
		if !force {
			ok, err := messageSearchInstalled(ctx, tx)
			if err != nil || ok {
				return err
			}
		}
		for i := len(messageSearchObjects) - 1; i >= 0; i-- {
			o := messageSearchObjects[i]
			if _, err := tx.ExecContext(ctx, "DROP "+strings.ToUpper(o.kind)+" IF EXISTS "+o.name); err != nil {
				return fmt.Errorf("drop %s: %w", o.name, err)
			}
		}
		for _, o := range messageSearchObjects {
			if _, err := tx.ExecContext(ctx, o.ddl); err != nil {
				return fmt.Errorf("create %s: %w", o.name, err)
			}
		}
		// Everything up to here is backfilled, everything after it is noted by
		// the triggers created in this same transaction.
		if _, err := tx.ExecContext(ctx, `INSERT INTO host_search_state(key, value)
			SELECT 'backfill_before', COALESCE(MAX(seq), -1) + 1 FROM messages`); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO host_search_state(key, value) VALUES('schema', ?)`, messageSearchSchema); err != nil {
			return err
		}
		x.mu.Lock()
		x.keys = make(map[string]int64)
		x.mu.Unlock()
		return nil
	})
}

func messageSearchInstalled(ctx context.Context, tx *sql.Tx) (bool, error) {
	rows, err := tx.QueryContext(ctx, `SELECT name, sql FROM sqlite_master WHERE name GLOB 'host_search_*' AND sql IS NOT NULL`)
	if err != nil {
		return false, err
	}
	defer func() { _ = rows.Close() }()
	found := make(map[string]string)
	for rows.Next() {
		var name, ddl string
		if err := rows.Scan(&name, &ddl); err != nil {
			return false, err
		}
		found[name] = ddl
	}
	if err := rows.Err(); err != nil {
		return false, err
	}
	for _, o := range messageSearchObjects {
		if found[o.name] != o.ddl {
			return false, nil
		}
	}
	var schema string
	err = tx.QueryRowContext(ctx, `SELECT value FROM host_search_state WHERE key = 'schema'`).Scan(&schema)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, err
	}
	if schema != messageSearchSchema {
		return false, nil
	}
	return messageSearchAnswers(ctx, tx)
}

// messageSearchAnswers checks that the newest indexed message is found by its
// own text: a wiped index answers "nothing" without any error.
func messageSearchAnswers(ctx context.Context, tx *sql.Tx) (bool, error) {
	var seq int64
	var body string
	err := tx.QueryRowContext(ctx, `SELECT seq, body FROM host_search_docs WHERE length(body) >= 3 ORDER BY seq DESC LIMIT 1`).Scan(&seq, &body)
	if errors.Is(err, sql.ErrNoRows) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	var found int
	err = tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM host_search_fts WHERE host_search_fts MATCH ? AND rowid = ?`,
		messageSearchMatchExpr([]string{string([]rune(body)[:3])}), seq).Scan(&found)
	var se sqlite3.Error
	if errors.As(err, &se) && se.ExtendedCode == sqlite3.ErrCorruptVTab {
		return false, nil
	}
	return found == 1, err
}

// run keeps the index up to date until ctx ends.
func (x *messageSearchIndex) run(ctx context.Context) {
	backoff := messageSearchMinBackoff
	for {
		started := time.Now()
		more, err := x.step(ctx)
		if ctx.Err() != nil {
			return
		}
		x.mu.Lock()
		x.stepErr = err
		readErr := x.readErr
		x.readErr = nil
		x.mu.Unlock()
		wait := time.Duration(-1)
		switch {
		case x.rebuildDamaged(ctx, errors.Join(err, readErr)):
			wait = 0
		case err != nil:
			x.logger.Warn("imv2 message search index update failed", "error", sanitizeErr(err))
			wait, backoff = backoff, min(backoff*2, messageSearchMaxBackoff)
		case more:
			backoff = messageSearchMinBackoff
			// Rest as long as the batch took: message writes come first.
			wait = max(messageSearchBatchPause, time.Since(started))
		default:
			backoff = messageSearchMinBackoff
		}
		if wait < 0 {
			select {
			case <-ctx.Done():
				return
			case <-x.wake:
			}
			wait = messageSearchDebounce
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

// searchFailed lets the indexer find out whether the index is damaged.
func (x *messageSearchIndex) searchFailed(err error) {
	x.mu.Lock()
	x.readErr = err
	x.mu.Unlock()
	x.noteWrite()
}

// stuck reports whether the indexer is failing right now.
func (x *messageSearchIndex) stuck() bool {
	x.mu.Lock()
	defer x.mu.Unlock()
	return x.stepErr != nil
}

// rebuildDamaged starts over, once per run, when the index tables themselves
// are at fault. The messages are never touched.
func (x *messageSearchIndex) rebuildDamaged(ctx context.Context, err error) bool {
	var se sqlite3.Error
	if !errors.As(err, &se) {
		return false
	}
	switch se.Code {
	case sqlite3.ErrBusy, sqlite3.ErrLocked, sqlite3.ErrInterrupt, sqlite3.ErrIoErr, sqlite3.ErrFull, sqlite3.ErrReadonly, sqlite3.ErrCantOpen, sqlite3.ErrNotADB, sqlite3.ErrNomem:
		return false // not the index
	case sqlite3.ErrCorrupt:
		// FTS5 reports its own tables with an extended code. Plain corruption is
		// the database: nothing here may write to it more than needed.
		if se.ExtendedCode != sqlite3.ErrCorruptVTab {
			return false
		}
	}
	x.mu.Lock()
	x.rebuilds++
	first := x.rebuilds == 1
	x.mu.Unlock()
	if !first {
		return false
	}
	x.logger.Warn("imv2 message search index is damaged; building it again")
	if err := x.install(ctx, true); err != nil {
		x.logger.Warn("imv2 message search index rebuild failed", "error", sanitizeErr(err))
		return false
	}
	return true
}

// step indexes one batch: noted messages first, then older history. It
// reports whether there is more to do.
func (x *messageSearchIndex) step(ctx context.Context) (more bool, err error) {
	var added map[string]int64
	err = x.update(ctx, func(tx *sql.Tx) error {
		b := &messageSearchBatch{ctx: ctx, tx: tx, index: x, added: make(map[string]int64), deadline: time.Now().Add(messageSearchBatchTime)}
		added = b.added
		noted, err := b.seqs(`SELECT seq FROM host_search_pending ORDER BY seq LIMIT ?`, messageSearchBatchRows)
		if err != nil {
			return err
		}
		for _, seq := range noted {
			if b.full() {
				more = true
				return nil
			}
			if err := b.reindex(seq); err != nil {
				return err
			}
			if err := b.exec(`DELETE FROM host_search_pending WHERE seq = ?`, seq); err != nil {
				return err
			}
		}
		if len(noted) == messageSearchBatchRows {
			more = true
			return nil
		}
		before, err := messageSearchBackfillBefore(ctx, tx)
		if err != nil || before <= 0 {
			return err
		}
		older, err := b.seqs(`SELECT seq FROM messages WHERE seq < ? ORDER BY seq DESC LIMIT ?`, before, messageSearchBatchRows-b.done)
		if err != nil {
			return err
		}
		done := len(older) < messageSearchBatchRows-b.done
		for _, seq := range older {
			if b.full() {
				done = false
				break
			}
			if err := b.reindex(seq); err != nil {
				return err
			}
			before = seq
		}
		if done {
			before = 0
		}
		more = !done
		return b.exec(`UPDATE host_search_state SET value = ? WHERE key = 'backfill_before'`, strconv.FormatInt(before, 10))
	})
	if err != nil {
		return false, err
	}
	x.mu.Lock()
	for name, id := range added {
		x.keys[name] = id
	}
	x.mu.Unlock()
	return more, nil
}

type messageSearchQuerier interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

// messageSearchBackfillBefore is the seq below which messages are not indexed
// yet; 0 once the whole history is.
func messageSearchBackfillBefore(ctx context.Context, q messageSearchQuerier) (int64, error) {
	var raw string
	if err := q.QueryRowContext(ctx, `SELECT value FROM host_search_state WHERE key = 'backfill_before'`).Scan(&raw); err != nil {
		return 0, err
	}
	return strconv.ParseInt(raw, 10, 64)
}

type messageSearchBatch struct {
	ctx      context.Context
	tx       *sql.Tx
	index    *messageSearchIndex
	added    map[string]int64
	deadline time.Time
	done     int
}

// full reports whether the batch is to end. It always takes one message.
func (b *messageSearchBatch) full() bool {
	return b.done > 0 && (b.done >= messageSearchBatchRows || time.Now().After(b.deadline) || b.index.store.contended())
}

func (b *messageSearchBatch) exec(query string, args ...any) error {
	_, err := b.tx.ExecContext(b.ctx, query, args...)
	return err
}

func (b *messageSearchBatch) seqs(query string, args ...any) ([]int64, error) {
	rows, err := b.tx.QueryContext(b.ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []int64
	for rows.Next() {
		var seq int64
		if err := rows.Scan(&seq); err != nil {
			return nil, err
		}
		out = append(out, seq)
	}
	return out, rows.Err()
}

type messageSearchDoc struct {
	ts           int64
	conv, sender int64
	thread       bool
	body         string
}

// reindex makes the index say what the message with this seq says now.
func (b *messageSearchBatch) reindex(seq int64) error {
	b.done++
	next, live, err := b.current(seq)
	if err != nil {
		return err
	}
	var old messageSearchDoc
	err = b.tx.QueryRowContext(b.ctx, `SELECT ts, conv, sender, thread, body FROM host_search_docs WHERE seq = ?`, seq).
		Scan(&old.ts, &old.conv, &old.sender, &old.thread, &old.body)
	indexed := err == nil
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if indexed && live && old == next || !indexed && !live {
		return nil
	}
	if indexed && (!live || old.body != next.body) {
		// An external-content FTS5 table is told the old text to take it out.
		if err := b.exec(`INSERT INTO host_search_fts(host_search_fts, rowid, body) VALUES('delete', ?, ?)`, seq, old.body); err != nil {
			return err
		}
	}
	if !live {
		return b.exec(`DELETE FROM host_search_docs WHERE seq = ?`, seq)
	}
	if err := b.exec(`INSERT INTO host_search_docs(seq, ts, conv, sender, thread, body) VALUES(?, ?, ?, ?, ?, ?)
		ON CONFLICT(seq) DO UPDATE SET ts = excluded.ts, conv = excluded.conv, sender = excluded.sender, thread = excluded.thread, body = excluded.body`,
		seq, next.ts, next.conv, next.sender, next.thread, next.body); err != nil {
		return err
	}
	if indexed && old.body == next.body {
		return nil
	}
	return b.exec(`INSERT INTO host_search_fts(rowid, body) VALUES(?, ?)`, seq, next.body)
}

// current reads a message as it is now; live is false when it is gone,
// deleted, or has no text.
func (b *messageSearchBatch) current(seq int64) (doc messageSearchDoc, live bool, err error) {
	var conv, sender string
	var data []byte
	err = b.tx.QueryRowContext(b.ctx, `SELECT conv, sender, data FROM messages WHERE seq = ?`, seq).Scan(&conv, &sender, &data)
	if errors.Is(err, sql.ErrNoRows) {
		return doc, false, nil
	}
	if err != nil {
		return doc, false, err
	}
	var msg contract.Message
	if err := json.Unmarshal(data, &msg); err != nil {
		// Unreadable for the SDK too. It must not hold up everything else.
		return doc, false, nil
	}
	body := messageSearchBody(msg)
	if body == "" {
		return doc, false, nil
	}
	doc = messageSearchDoc{ts: msg.CreatedAt.UnixMilli(), thread: msg.RootID != "", body: body}
	if doc.conv, err = b.key(conv); err != nil {
		return doc, false, err
	}
	doc.sender, err = b.key(sender)
	return doc, true, err
}

// messageSearchBody is the text a message is found by: "" when it is deleted.
func messageSearchBody(msg contract.Message) string {
	if msg.DeletedAt != nil {
		return ""
	}
	return foldSearchText(displaySearchText(msg.Body))
}

// key is the small number a conversation or sender ID is stored as.
func (b *messageSearchBatch) key(name string) (int64, error) {
	b.index.mu.Lock()
	id, ok := b.index.keys[name]
	b.index.mu.Unlock()
	if ok {
		return id, nil
	}
	if id, ok := b.added[name]; ok {
		return id, nil
	}
	err := b.tx.QueryRowContext(b.ctx, `INSERT INTO host_search_keys(name) VALUES(?)
		ON CONFLICT(name) DO UPDATE SET name = excluded.name RETURNING id`, name).Scan(&id)
	if err != nil {
		return 0, err
	}
	b.added[name] = id
	return id, nil
}
