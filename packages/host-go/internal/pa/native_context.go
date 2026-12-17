package pa

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"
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
	if _, err := e.db.Writer().ExecContext(ctx, `CREATE TABLE IF NOT EXISTS pa_native_seed_receipts(
		bot_id TEXT NOT NULL, session_id TEXT NOT NULL, native_id TEXT NOT NULL,
		rules_version TEXT NOT NULL DEFAULT '0.7.9', seed_key TEXT NOT NULL DEFAULT '',
		memory_hash TEXT NOT NULL DEFAULT '', seeded_at TEXT NOT NULL,
		PRIMARY KEY(session_id,native_id))`); err != nil {
		return NativeContext{}, err
	}
	var old string
	err = e.db.Reader().QueryRowContext(ctx, `SELECT memory_hash FROM pa_native_seed_receipts WHERE session_id=? AND native_id=?`, sessionID, nativeID).Scan(&old)
	if err == nil {
		changed := old != hash
		if changed {
			if _, updateErr := e.db.Writer().ExecContext(ctx, `UPDATE pa_native_seed_receipts SET memory_hash=? WHERE session_id=? AND native_id=?`, hash, sessionID, nativeID); updateErr != nil {
				return NativeContext{}, updateErr
			}
		}
		return NativeContext{MemoryHash: hash, MemoryChanged: changed, FirstTurn: false}, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return NativeContext{}, err
	}
	if _, err := e.db.Writer().ExecContext(ctx, `INSERT INTO pa_native_seed_receipts(bot_id,session_id,native_id,memory_hash,seeded_at) VALUES(?,?,?,?,?)
		ON CONFLICT(session_id,native_id) DO NOTHING`, botID, sessionID, nativeID, hash, e.clock().Format(time.RFC3339Nano)); err != nil {
		return NativeContext{}, err
	}
	return NativeContext{Primer: primer, MemoryHash: hash, FirstTurn: true}, nil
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
