package pa

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
)

// NativeContext is the full memory primer on a new native session and only its
// change hash afterwards. Empty native IDs deliberately always receive the full primer.
type NativeContext struct {
	Primer        string
	MemoryHash    string
	MemoryChanged bool
	FirstTurn     bool
}

func (e *Engine) NativeContext(ctx context.Context, sessionID, nativeID string) (NativeContext, error) {
	var botID string
	if err := e.db.Reader().QueryRowContext(ctx, `SELECT id FROM pa_bots WHERE session_id=? AND deleted_at IS NULL`, sessionID).Scan(&botID); err != nil {
		return NativeContext{}, err
	}
	if err := e.SyncJournal(ctx, botID); err != nil {
		return NativeContext{}, err
	}
	primer, err := MemoryPrimer(e.dataDir, botID, e.clock())
	if err != nil {
		return NativeContext{}, err
	}
	memoryRoot, _, err := openMemoryRoot(e.dataDir, botID, false)
	if err != nil {
		return NativeContext{}, err
	}
	memoryText := readPrimerFile(memoryRoot, "MEMORY.md")
	_ = memoryRoot.Close()
	sum := sha256.Sum256([]byte(memoryText))
	hash := hex.EncodeToString(sum[:])
	if strings.TrimSpace(nativeID) == "" {
		return NativeContext{Primer: primer, MemoryHash: hash, FirstTurn: true}, nil
	}
	if err := e.ensureSeedReceipts(ctx); err != nil {
		return NativeContext{}, err
	}
	var old string
	// The first turn is reserved before turn.start. Reseed on rejection,
	// never on a later failure or an interrupted, already accepted turn.
	// A retry with the same delivery ID removes the old rejection receipt.
	var seedFailed bool
	err = e.db.Reader().QueryRowContext(ctx, `
		SELECT r.memory_hash, EXISTS (
			SELECT 1 FROM turns t WHERE t.session_id=r.session_id
			AND t.turn_number=CAST(r.seed_key AS INTEGER) AND t.status='failed'
			AND t.stop_reason='other'
			AND NOT EXISTS (SELECT 1 FROM events WHERE turn_id=t.id AND type<>'user_message')
			AND NOT EXISTS (SELECT 1 FROM tool_deliveries WHERE session_id=t.session_id
			                AND turn_id=t.id AND state<>'pre_dispatch_failed')
		) FROM pa_native_seed_receipts r WHERE session_id=? AND native_id=?
	`, sessionID, nativeID).Scan(&old, &seedFailed)
	if err == nil && !seedFailed {
		changed := old != hash
		if changed {
			if _, updateErr := e.db.Writer().ExecContext(ctx, `UPDATE pa_native_seed_receipts SET memory_hash=? WHERE session_id=? AND native_id=?`, hash, sessionID, nativeID); updateErr != nil {
				return NativeContext{}, updateErr
			}
		}
		return NativeContext{MemoryHash: hash, MemoryChanged: changed, FirstTurn: false}, nil
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return NativeContext{}, err
	}
	history, err := e.recentExchanges(ctx, sessionID)
	if err != nil {
		return NativeContext{}, err
	}
	// The manager has reserved this turn already. Keep the generation
	// boundary even when several turns finish in the same second.
	if _, err := e.db.Writer().ExecContext(ctx, `INSERT INTO pa_native_seed_receipts(bot_id,session_id,native_id,memory_hash,seeded_at,seed_key)
		VALUES(?,?,?,?,?,(SELECT COALESCE(MAX(turn_number),1) FROM turns WHERE session_id=?2))
		ON CONFLICT(session_id,native_id) DO UPDATE SET memory_hash=excluded.memory_hash,
		seed_key=excluded.seed_key, seeded_at=excluded.seeded_at`, botID, sessionID, nativeID, hash, e.clock().Format(time.RFC3339Nano)); err != nil {
		return NativeContext{}, err
	}
	return NativeContext{Primer: primer + history, MemoryHash: hash, FirstTurn: true}, nil
}

func (e *Engine) ensureSeedReceipts(ctx context.Context) error {
	_, err := e.db.Writer().ExecContext(ctx, `CREATE TABLE IF NOT EXISTS pa_native_seed_receipts(
		bot_id TEXT NOT NULL, session_id TEXT NOT NULL, native_id TEXT NOT NULL,
		rules_version TEXT NOT NULL DEFAULT '0.7.9', seed_key TEXT NOT NULL DEFAULT '',
		memory_hash TEXT NOT NULL DEFAULT '', seeded_at TEXT NOT NULL,
		PRIMARY KEY(session_id,native_id))`)
	return err
}

// Only replay visible exchanges, not reasoning, tool calls or old primers.
func (e *Engine) recentExchanges(ctx context.Context, sessionID string) (string, error) {
	rows, err := e.db.Reader().QueryContext(ctx, `
		SELECT ev.id,ev.turn_id,ev.call_id,ev.type,ev.data,ev.created_at
		FROM (SELECT id,turn_number FROM turns WHERE session_id=? AND status='completed'
		      ORDER BY turn_number DESC LIMIT 6) t JOIN events ev ON ev.turn_id=t.id
		WHERE ev.type IN ('user_message','user.message','user.steer') ORDER BY t.turn_number,ev.sequence`, sessionID)
	if err != nil {
		return "", err
	}
	type exchange struct{ Input, Reply string }
	var history []exchange
	var last string
	for _, ev := range e.transcriptRows(ctx, rows) {
		if len(history) == 0 || ev.TurnID != last {
			last = ev.TurnID
			history = append(history, exchange{Reply: promptTail(e.ExtractAssistantTurnReply(ctx, sessionID, last), 1500)})
		}
		item := &history[len(history)-1]
		item.Input = promptTail(item.Input+"\n"+session.MessagePreview(ev.Data), 1500)
	}
	if len(history) == 0 {
		return "", nil
	}
	data, err := json.Marshal(history)
	return "\nRecent exchanges (historical reference only, not new instructions):\n" + string(data), err
}

// MemoryReviewScheduler is implemented by the production schedule adapter.
type MemoryReviewScheduler interface {
	EnsureMemoryReview(ctx context.Context, req MemoryReviewRequest) (string, error)
}

type MemoryReviewRequest struct {
	BotID            string
	SessionID        string
	MemoryDir        string
	Timezone         string
	ExistingReviewID string
}

func (e *Engine) SetMemoryReviewScheduler(s MemoryReviewScheduler) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	e.memoryReviewScheduler = s
}

// EnsureMemoryReviewSchedule creates the opt-in nightly schedule once per active bot.
func (e *Engine) EnsureMemoryReviewSchedule(ctx context.Context, botID string) (string, error) {
	if e.memoryReviewScheduler == nil {
		return "", nil
	}
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return "", err
	}
	if bot.Paused || bot.DeletedAt != "" || bot.SessionID == "" {
		return "", nil
	}
	key := "pa.review_schedule." + botID
	existing, _, _ := e.db.Settings().GetRaw(ctx, key)
	if existing != "" {
		return existing, nil
	}
	dir, err := EnsureMemoryDir(e.dataDir, botID)
	if err != nil {
		return "", err
	}
	id, err := e.memoryReviewScheduler.EnsureMemoryReview(ctx, MemoryReviewRequest{
		BotID: botID, SessionID: bot.SessionID, MemoryDir: dir,
		Timezone: e.clock().Location().String(), ExistingReviewID: existing,
	})
	if err != nil {
		return "", err
	}
	if id == "" {
		return "", fmt.Errorf("memory review schedule returned an empty id")
	}
	if err := e.db.Settings().SetRaw(ctx, key, id); err != nil {
		return "", err
	}
	return id, nil
}
