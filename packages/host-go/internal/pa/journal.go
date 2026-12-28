package pa

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	primerMemoryChars  = 16000
	primerJournalChars = 8000
	journalLineChars   = 400
)

func journalOneLine(text string) string {
	text = strings.Join(strings.Fields(text), " ")
	runes := []rune(text)
	if len(runes) > journalLineChars {
		return string(runes[:journalLineChars]) + "…"
	}
	return text
}

func promptTail(text string, max int) string {
	runes := []rune(strings.TrimSpace(text))
	if len(runes) <= max {
		return string(runes)
	}
	return "[earlier part omitted]\n" + string(runes[len(runes)-max:])
}

// AppendJournal adds one concise line using only descriptor-confined os.Root operations.
func AppendJournal(dataDir, botID, line string, at time.Time) error {
	if !utf8.ValidString(line) {
		return fmt.Errorf("%w: journal must be UTF-8", ErrInvalidArgument)
	}
	mu := &locksForBot(botID).write
	mu.Lock()
	defer mu.Unlock()
	root, _, err := openMemoryRoot(dataDir, botID, true)
	if err != nil {
		return err
	}
	defer root.Close()
	if err := ensureMemoryLayout(root); err != nil {
		return err
	}
	day := at.Format("2006-01-02")
	journal, name, err := openParentRoot(root, "journal/"+day+".md", false)
	if err != nil {
		return err
	}
	defer journal.Close()
	if info, err := journal.Lstat(name); err == nil {
		if !info.Mode().IsRegular() {
			return fmt.Errorf("%w: invalid journal file", ErrPathOutsideJail)
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	f, err := journal.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_APPEND|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0o600)
	if err != nil {
		return err
	}
	if info, err := f.Stat(); err != nil || !info.Mode().IsRegular() {
		f.Close()
		return fmt.Errorf("%w: invalid journal file", ErrPathOutsideJail)
	} else if info.Size() == 0 {
		if _, err = f.WriteString("# Journal " + day + "\n\n"); err != nil {
			f.Close()
			return err
		}
	}
	_, err = f.WriteString(fmt.Sprintf("- %s %s\n", at.Format("15:04"), journalOneLine(line)))
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	return err
}

func readPrimerFile(root *os.Root, rel string) string {
	parent, base, err := openParentRoot(root, rel, false)
	if err != nil {
		return ""
	}
	defer parent.Close()
	raw, err := readRootRegularFile(parent, base, PAMemoryFileMaxBytes, true)
	if err != nil || !utf8.Valid(raw) {
		return ""
	}
	return string(raw)
}

// MemoryPrimer is the 0.7 first-turn memory and two-day journal seed.
func MemoryPrimer(dataDir, botID string, at time.Time) (string, error) {
	root, abs, err := openMemoryRoot(dataDir, botID, false)
	if err != nil {
		return "", err
	}
	defer root.Close()
	memory := strings.TrimSpace(readPrimerFile(root, "MEMORY.md"))
	if memory == "" {
		memory = "(empty)"
	} else {
		memory = promptTail(memory, primerMemoryChars)
	}
	parts := []string{
		"Your memory directory is " + abs + " (MEMORY.md, journal/YYYY-MM-DD.md, notes/). Edit it with your own file tools; keep MEMORY.md small and current. Gian adds journal lines for what it records.",
		"MEMORY.md:\n\n" + memory,
	}
	for _, day := range []string{at.AddDate(0, 0, -1).Format("2006-01-02"), at.Format("2006-01-02")} {
		if text := strings.TrimSpace(readPrimerFile(root, "journal/"+day+".md")); text != "" {
			parts = append(parts, "Journal "+day+":\n\n"+promptTail(text, primerJournalChars))
		}
	}
	return strings.Join(parts, "\n\n"), nil
}

func journalEventLine(kind string, payload json.RawMessage) string {
	var p map[string]any
	_ = json.Unmarshal(payload, &p)
	str := func(keys ...string) string {
		for _, key := range keys {
			if value, ok := p[key].(string); ok {
				return value
			}
		}
		return ""
	}
	worker := str("worker_title", "workerTitle", "title")
	switch kind {
	case "message", "owner.message", "user.message", "bot.message":
		return "Owner: " + str("text")
	case "work.created", "work.opened":
		return fmt.Sprintf("Owner opened work item %q: %s", str("title"), str("goal"))
	case "work.finished", "work.closed":
		return fmt.Sprintf("Work item %q finished: %s", str("title"), str("summary", "outcome"))
	case "worker.delegated", "worker.created", "worker.started":
		return "Worker delegated: " + worker
	case "worker.completed":
		return "Worker completed: " + worker + " " + str("report", "evidence", "summary")
	case "worker.failed":
		return "Worker failed: " + worker + " " + str("error", "report", "evidence")
	case "approval.granted", "interaction.approved":
		return "Approval granted: " + str("text", "title")
	case "approval.denied", "interaction.denied":
		return "Approval denied: " + str("text", "title")
	case "ask.opened", "ask.created":
		return "Question opened: " + str("question", "text")
	case "ask.answered":
		return "Question answered: " + str("answer", "text")
	default:
		return ""
	}
}

// SyncJournal serializes receipt lookup through publication within this Host.
// A crash between the file append and receipt commit can still replay a line.
func (e *Engine) SyncJournal(ctx context.Context, botID string) error {
	mu := &locksForBot(botID).journalSync
	mu.Lock()
	defer mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if _, err := e.db.Writer().ExecContext(ctx, `CREATE TABLE IF NOT EXISTS pa_journal_receipts(event_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, created_at TEXT NOT NULL)`); err != nil {
		return err
	}
	// A fresh agent's primer must not include the current switch delivery
	// or later messages still waiting for their own turn.
	rows, err := e.db.Reader().QueryContext(ctx, `SELECT id, kind, payload_json, created_at FROM pa_events
		WHERE bot_id=? AND id NOT IN (SELECT event_id FROM pa_journal_receipts WHERE bot_id=?)
		AND NOT (kind='bot.message' AND COALESCE(json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.wait_for_idle'),0)=1
			AND `+eventStateSQL+` IN (?, ?))
		ORDER BY created_at, rowid LIMIT 200`, botID, botID, deliveryHeldRetry, deliverySending)
	if err != nil {
		return err
	}
	type event struct{ id, kind, payload, at string }
	var events []event
	for rows.Next() {
		var ev event
		if err := rows.Scan(&ev.id, &ev.kind, &ev.payload, &ev.at); err != nil {
			rows.Close()
			return err
		}
		events = append(events, ev)
	}
	rows.Close()
	for _, ev := range events {
		line := journalEventLine(ev.kind, json.RawMessage(ev.payload))
		if line != "" {
			at := e.clock()
			if parsed, err := time.Parse(time.RFC3339Nano, ev.at); err == nil {
				at = parsed.Local()
			}
			if err := AppendJournal(e.dataDir, botID, line, at); err != nil {
				return err
			}
		}
		if _, err := e.db.Writer().ExecContext(ctx, `INSERT OR IGNORE INTO pa_journal_receipts(event_id,bot_id,created_at) VALUES(?,?,datetime('now'))`, ev.id, botID); err != nil {
			return err
		}
	}
	return nil
}
