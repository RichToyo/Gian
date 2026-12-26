package pa

import (
	"context"
	"fmt"
	"strings"
)

// Messages to a Worker that Gian set aside.
//
// Gian sends a waiting message by itself only for an hour across a restart, and it sets aside a
// message that the agent keeps refusing. Such a message stays in the Worker's queue, and its
// assignment stays open, until somebody decides: taking the message out ends the assignment, and
// sending it links the assignment to the turn that carries it. The assistant learns about it with
// the next message it gets, whatever that is. Nothing is sent or started for it.

// setAsideReasonSQL is why the message of assignment a was set aside, or NULL.
const setAsideReasonSQL = `(
	SELECT held.reason FROM tool_deliveries sent JOIN queue_entry_holds held ON held.queue_id = sent.queue_id
	WHERE sent.id = a.delivery_id AND sent.state = 'queued' AND a.status IN ('active', 'running')
)`

// paSetAsideToldPrefix + assignment ID names the delivery that told the assistant.
const paSetAsideToldPrefix = "pa.set_aside_told."

// maxSetAsideListed bounds how many messages the note describes one by one.
const maxSetAsideListed = 10

type setAsideMessage struct {
	assignmentID, sessionID, title, queueID, text, reason, toldWith string
}

func (e *Engine) setAsideMessages(ctx context.Context, botID string) ([]setAsideMessage, error) {
	rows, err := e.db.Reader().QueryContext(ctx, `
		SELECT a.id, a.session_id, a.title, q.id, q.text, h.reason, COALESCE(told.value, '')
		FROM pa_assignments a
		JOIN sessions s ON s.id = a.session_id AND s.archived = 0
		JOIN tool_deliveries d ON d.id = a.delivery_id AND d.state = 'queued'
		JOIN queue_entries q ON q.id = d.queue_id
		JOIN queue_entry_holds h ON h.queue_id = q.id
		LEFT JOIN config told ON told.key = ? || a.id
		WHERE a.bot_id = ? AND a.status IN ('active', 'running')
		ORDER BY a.rowid
	`, paSetAsideToldPrefix, botID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []setAsideMessage
	for rows.Next() {
		var m setAsideMessage
		if err := rows.Scan(&m.assignmentID, &m.sessionID, &m.title, &m.queueID, &m.text, &m.reason, &m.toldWith); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// SetAsideNote is what the assistant in botSessionID should know about its set-aside messages
// together with the message deliveryID, or "". It names each of them once: with another message
// only if the one that carried the note surely never arrived.
func (e *Engine) SetAsideNote(ctx context.Context, botSessionID, deliveryID string) string {
	if deliveryID == "" {
		return ""
	}
	bot, err := e.GetBotBySessionID(ctx, botSessionID)
	if err != nil {
		return ""
	}
	messages, err := e.setAsideMessages(ctx, bot.ID)
	if err != nil {
		return ""
	}
	var lines []string
	count := 0
	for _, m := range messages {
		if m.toldWith != "" && m.toldWith != deliveryID {
			if arrived, err := e.deliveryArrived(ctx, m.toldWith); err != nil || arrived != arrivedNo {
				continue
			}
		}
		// Not recorded: better said a second time later than never.
		_ = e.db.Settings().SetRaw(context.WithoutCancel(ctx), paSetAsideToldPrefix+m.assignmentID, deliveryID)
		if count++; count <= maxSetAsideListed {
			lines = append(lines, fmt.Sprintf("- Worker %q (session_id: %s, queue_id: %s): %q. %s",
				oneLine(m.title, 80), m.sessionID, m.queueID, oneLine(m.text, 200), m.reason))
		}
	}
	if count == 0 {
		return ""
	}
	if more := count - len(lines); more > 0 {
		lines = append(lines, fmt.Sprintf("- and %d more; session.get shows the queue of a Worker", more))
	}
	return "[Gian note] Messages you sent to Workers were set aside. Gian doesn't send them by itself any more:\n" +
		strings.Join(lines, "\n") + "\n" +
		"Each one waits in its Worker's queue for a decision, and its assignment stays open until then. " +
		"If it is no longer wanted, queue.remove ends the assignment. If it still is, take it out with queue.remove and send it again with session.send. " +
		"This is for your information: it may be old, so don't start anything only because of this note.\n[End Gian note]"
}

// working: the assignment is open and not waiting for a decision.
func (a Assignment) working() bool {
	return (a.Status == "running" || a.Status == "active") && a.WaitingForDecision == ""
}

func oneLine(text string, limit int) string {
	runes := []rune(strings.Join(strings.Fields(text), " "))
	if len(runes) > limit {
		return string(runes[:limit]) + "..."
	}
	return string(runes)
}
