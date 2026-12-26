package session

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// InterruptedTurnMessage is the error of a turn that a Host start found still running.
const InterruptedTurnMessage = "host restarted while turn was running"

const interruptedTurnsKey = "session.interrupted_turns"

// InterruptedTurn is a turn that was cut off when the Host stopped.
type InterruptedTurn struct {
	SessionID string `json:"session_id"`
	TurnID    string `json:"turn_id"`
}

// recordInterruptedTurnsTx notes the turns that are about to be marked as cut off by this
// restart. That is the only moment they can be told apart from turns an earlier restart cut
// off. The note stays until ForgetInterruptedTurns, so a start that fails halfway loses nothing.
func recordInterruptedTurnsTx(ctx context.Context, tx *sql.Tx) error {
	turns, err := readInterruptedTurns(ctx, tx)
	if err != nil {
		return err
	}
	before := len(turns)
	rows, err := tx.QueryContext(ctx, `SELECT session_id, id FROM turns WHERE status IN ('running', 'waiting_interaction') ORDER BY rowid`)
	if err != nil {
		return err
	}
	for rows.Next() {
		var turn InterruptedTurn
		if err := rows.Scan(&turn.SessionID, &turn.TurnID); err != nil {
			_ = rows.Close()
			return err
		}
		turns = append(turns, turn)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return err
	}
	if len(turns) == before {
		return nil
	}
	raw, err := json.Marshal(turns)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
	`, interruptedTurnsKey, string(raw))
	return err
}

func readInterruptedTurns(ctx context.Context, q interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}) ([]InterruptedTurn, error) {
	var raw string
	err := q.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, interruptedTurnsKey).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var turns []InterruptedTurn
	_ = json.Unmarshal([]byte(raw), &turns) // unreadable: nothing is known to be cut off
	return turns, nil
}

// InterruptedTurns lists the turns cut off by the last restart that nobody dealt with yet.
func InterruptedTurns(ctx context.Context, db *sqlite.DB) ([]InterruptedTurn, error) {
	return readInterruptedTurns(ctx, db.Writer())
}

// ForgetInterruptedTurns drops the list once every turn on it was dealt with.
func ForgetInterruptedTurns(ctx context.Context, db *sqlite.DB) error {
	_, err := db.Writer().ExecContext(ctx, `DELETE FROM config WHERE key = ?`, interruptedTurnsKey)
	return err
}
