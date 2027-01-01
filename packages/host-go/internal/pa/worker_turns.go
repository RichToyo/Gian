package pa

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
)

// Assignments and turns.
//
// Every message an assistant sends a Worker has its own assignment, linked to that message
// through delivery_id. Which turn carried the message is only known later: a message can start
// a turn, be steered into the running one, or wait in the queue for the next. An assignment
// ends with the turn that carried its message, and the assistant gets one report per turn,
// however many assignments ended with it.

// workerRow is an unfinished assignment and what became of its message.
type workerRow struct {
	id, botID, sessionID string
	deliveryID           string // "" for rows from before the link existed
	state                string // of the delivery; "" if there is no record of it
	turnID               string // the turn that carried the message, if any
	turnStatus           string
	queued               bool // the message still waits in the Worker's queue
	createdAt            string
}

func (r workerRow) turnOver() bool {
	return r.turnID != "" && r.turnStatus != "running" && r.turnStatus != "waiting_interaction"
}

// withdrawn: the message was taken out of the queue before any turn carried it.
func (r workerRow) withdrawn() bool {
	return r.turnID == "" && (r.state == "cancelled" || r.state == "stopped")
}

// A queued message is sent under a new delivery ID with the same queue ID. The first record
// is brought up to date only after the agent confirmed, so look at the attempt as well.
const workerRowSQL = `
	SELECT r.id, r.bot_id, r.session_id, r.delivery_id, r.state, r.turn_id, COALESCE(t.status, ''), r.queued, r.created_at
	FROM (
		SELECT a.rowid AS n, a.id, a.bot_id, a.session_id, COALESCE(a.delivery_id, '') AS delivery_id,
			COALESCE(d.state, '') AS state, a.created_at,
			CASE WHEN d.state = 'pre_dispatch_failed' THEN '' ELSE COALESCE(d.turn_id, (
				SELECT attempt.turn_id FROM tool_deliveries attempt
				WHERE attempt.session_id = d.session_id AND attempt.queue_id = d.queue_id AND attempt.id <> d.id
				  AND attempt.turn_id IS NOT NULL AND attempt.state <> 'pre_dispatch_failed'
				ORDER BY attempt.rowid DESC LIMIT 1
			), '') END AS turn_id,
			COALESCE(d.state = 'queued' AND EXISTS (SELECT 1 FROM queue_entries q WHERE q.id = d.queue_id), 0) AS queued
		FROM pa_assignments a LEFT JOIN tool_deliveries d ON d.id = a.delivery_id
		WHERE a.status IN ('active', 'running')
	) r LEFT JOIN turns t ON t.id = r.turn_id
	ORDER BY r.n
`

func (e *Engine) unfinishedWorkerRows(ctx context.Context) ([]workerRow, error) {
	rows, err := e.db.Reader().QueryContext(ctx, workerRowSQL)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []workerRow
	for rows.Next() {
		var r workerRow
		if err := rows.Scan(&r.id, &r.botID, &r.sessionID, &r.deliveryID, &r.state, &r.turnID, &r.turnStatus, &r.queued, &r.createdAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// beginWorkerSend and endWorkerSend enclose sending a message to a Worker. Until the send is
// done it is open which turn carries the message, so nothing of that Worker is settled.
func (e *Engine) beginWorkerSend(sessionID string) {
	e.settleMu.Lock()
	defer e.settleMu.Unlock()
	send := e.workerSends[sessionID]
	if send == nil {
		send = &workerSend{}
		e.workerSends[sessionID] = send
	}
	send.count++
}

func (e *Engine) endWorkerSend(ctx context.Context, sessionID string) {
	e.settleMu.Lock()
	missed := []string{""}
	if send := e.workerSends[sessionID]; send != nil {
		if send.count--; send.count > 0 {
			missed = nil // the last send settles
		} else {
			missed = append(missed, send.missed...)
			delete(e.workerSends, sessionID)
		}
	}
	e.settleMu.Unlock()
	for _, turnID := range missed {
		_ = e.SettleWorkerTurns(context.WithoutCancel(ctx), sessionID, turnID)
	}
}

type workerSend struct {
	count  int
	missed []string // turns that ended meanwhile
}

type turnKey struct{ botID, sessionID, turnID string }

// SettleWorkerTurns ends every assignment whose turn is over and reports each turn once to its
// assistant. sessionID and turnID name the turn that just ended; they decide for rows without a
// link. Rows of other Workers are looked at too, in case their event was missed.
func (e *Engine) SettleWorkerTurns(ctx context.Context, sessionID, turnID string) error {
	e.settleMu.Lock()
	ended, err := e.settleLocked(ctx, sessionID, turnID)
	e.settleMu.Unlock()
	for _, end := range ended {
		e.afterAssignmentsEnded(ctx, end)
	}
	return err
}

func (e *Engine) settleLocked(ctx context.Context, sessionID, turnID string) ([]endedAssignments, error) {
	if send := e.workerSends[sessionID]; send != nil && turnID != "" {
		send.missed = append(send.missed, turnID)
	}
	rows, err := e.unfinishedWorkerRows(ctx)
	if err != nil {
		return nil, err
	}
	var order []turnKey
	groups := map[turnKey][]string{}
	var withdrawn []string
	for _, r := range rows {
		if e.workerSends[r.sessionID] != nil {
			continue
		}
		switch {
		case r.withdrawn():
			withdrawn = append(withdrawn, r.id)
			continue
		case r.deliveryID == "" && r.sessionID == sessionID && turnID != "":
			r.turnID = turnID
		case !r.turnOver():
			continue
		}
		key := turnKey{r.botID, r.sessionID, r.turnID}
		if groups[key] == nil {
			order = append(order, key)
		}
		groups[key] = append(groups[key], r.id)
	}
	if err := e.endQuietly(ctx, withdrawn, "cancelled"); err != nil {
		return nil, err
	}
	var out []endedAssignments
	for _, key := range order {
		outcome, evidence := e.turnResult(ctx, key.sessionID, key.turnID)
		end, err := e.endAssignments(ctx, groups[key], outcome, evidence, nil)
		if errors.Is(err, ErrConflict) || errors.Is(err, ErrNotFound) {
			continue // ended by someone else meanwhile
		}
		if err != nil {
			return out, err
		}
		out = append(out, end)
	}
	return out, nil
}

// turnResult is how a Worker's turn ended and what it has to say.
func (e *Engine) turnResult(ctx context.Context, sessionID, turnID string) (outcome, evidence string) {
	var status, errJSON string
	_ = e.db.Reader().QueryRowContext(ctx, `SELECT status, COALESCE(error_json, '') FROM turns WHERE id = ?`, turnID).Scan(&status, &errJSON)
	outcome = "completed"
	switch status {
	case "failed", "error":
		outcome = "failed"
	case "stopped", "cancelled":
		outcome = status
	}
	evidence = turnErrorMessage(errJSON)
	if evidence == "" && outcome == "completed" {
		evidence = e.ExtractAssistantTurnReply(ctx, sessionID, turnID)
	}
	if evidence == "" {
		evidence = e.latestWorkerText(ctx, sessionID)
	}
	if evidence == "" {
		evidence = "worker turn " + outcome
	}
	return outcome, evidence
}

func turnErrorMessage(errJSON string) string {
	var payload struct {
		Message string `json:"message"`
	}
	_ = json.Unmarshal([]byte(errJSON), &payload)
	return payload.Message
}

func (e *Engine) latestWorkerText(ctx context.Context, sessionID string) string {
	var payload string
	err := e.db.Reader().QueryRowContext(ctx, `
		SELECT data FROM events
		WHERE session_id = ? AND type IN ('message', 'content', 'text', 'assistant')
		ORDER BY rowid DESC LIMIT 1
	`, sessionID).Scan(&payload)
	if err != nil {
		return ""
	}
	var obj map[string]any
	if json.Unmarshal([]byte(payload), &obj) == nil {
		for _, k := range []string{"text", "content", "delta"} {
			if s, ok := obj[k].(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}

// endQuietly ends assignments without telling anyone. updated_at becomes the time their Worker
// last finished something, because lists sort by it and show how long the work took.
func (e *Engine) endQuietly(ctx context.Context, ids []string, status string) error {
	if len(ids) == 0 {
		return nil
	}
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	for _, id := range ids {
		if _, err := tx.ExecContext(ctx, `
			UPDATE pa_assignments SET status = ?, updated_at = MAX(updated_at, COALESCE((
				SELECT MAX(completed_at) FROM turns WHERE turns.session_id = pa_assignments.session_id
			), ''))
			WHERE id = ? AND status IN ('active', 'running')
		`, status, id); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	return tx.Commit()
}

// endedAssignments is what still has to happen after the assignments of a turn were ended.
type endedAssignments struct {
	botID, sessionID, outcome, eventID string
	ids                                []string
}

// endAssignments ends the assignments of one turn, given oldest first, and stores the report
// for their assistant in the same transaction. The report belongs to the newest assignment,
// which is the one the "waits for a reply" rule of FinishWork looks at.
func (e *Engine) endAssignments(ctx context.Context, ids []string, outcome, evidence string, extra map[string]any) (endedAssignments, error) {
	now := e.nowISO()
	evID := uuid.NewString()
	assignmentID := ids[len(ids)-1]
	kind := "worker." + outcome
	awaitingReply := outcome == "completed" && AwaitsReply(evidence)

	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return endedAssignments{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var botID, sessionID, title, curStatus string
	var jobID, rootID sql.NullString
	err = tx.QueryRowContext(ctx, `
		SELECT bot_id, job_id, session_id, root_id, title, status FROM pa_assignments WHERE id = ?
	`, assignmentID).Scan(&botID, &jobID, &sessionID, &rootID, &title, &curStatus)
	if errors.Is(err, sql.ErrNoRows) {
		return endedAssignments{}, ErrNotFound
	}
	if err != nil {
		return endedAssignments{}, err
	}
	if curStatus != "running" && curStatus != "active" {
		return endedAssignments{}, fmt.Errorf("%w: assignment %q is already terminal (%s)", ErrConflict, assignmentID, curStatus)
	}
	for _, id := range ids {
		res, err := tx.ExecContext(ctx, `
			UPDATE pa_assignments SET status = ?, updated_at = ? WHERE id = ? AND status IN ('active', 'running')
		`, outcome, now, id)
		if err != nil {
			return endedAssignments{}, err
		}
		if n, raErr := res.RowsAffected(); id == assignmentID && (raErr != nil || n != 1) {
			return endedAssignments{}, fmt.Errorf("%w: assignment %q was concurrently completed", ErrConflict, assignmentID)
		}
	}

	var origin TurnOrigin
	hasOrigin := false
	var rawOrigin string
	if tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, paAssignOriginPrefix+assignmentID).Scan(&rawOrigin) == nil {
		hasOrigin = json.Unmarshal([]byte(rawOrigin), &origin) == nil
	}
	if !hasOrigin {
		origin = TurnOrigin{Scope: SearchScopeDM, RootID: rootID.String}
	}
	turnSource := "dm"
	if rootID.String != "" {
		turnSource = "thread"
	} else if origin.Scope == SearchScopeChannel {
		turnSource = "channel"
	}

	payload := map[string]any{
		"assignment_id": assignmentID,
		"assignmentId":  assignmentID,
		"session_id":    sessionID,
		"sessionId":     sessionID,
		"title":         title,
		"workerTitle":   title,
		"outcome":       outcome,
		"status":        outcome,
		"evidence":      evidence,
		"report":        evidence,
	}
	if awaitingReply {
		payload["awaitingReply"] = true
		payload["awaiting_reply"] = true
	}
	for key, value := range extra {
		payload[key] = value
	}
	var paused int
	var deleted sql.NullString
	err = tx.QueryRowContext(ctx, `SELECT paused, deleted_at FROM pa_bots WHERE id = ?`, botID).Scan(&paused, &deleted)
	alive := err == nil && !deleted.Valid
	if alive {
		payload["quiet_completion"] = true
		payload["delivery_state"] = deliveryHeldRetry
		if paused != 0 {
			payload["delivery_state"] = deliveryHeldPaused
		}
		payload["pending_text"] = formatWorkerCompletionMessage(evID, kind, jobID.String, title, sessionID, assignmentID, outcome, awaitingReply, evidence, origin)
	}
	payloadBytes, _ := json.Marshal(payload)
	res, err := tx.ExecContext(ctx, `
		INSERT INTO pa_events (id, bot_id, job_id, assignment_id, kind, turn_source, payload_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`, evID, botID, jobID, assignmentID, kind, turnSource, string(payloadBytes), now)
	if err != nil {
		return endedAssignments{}, err
	}
	if n, raErr := res.RowsAffected(); raErr != nil || n != 1 {
		return endedAssignments{}, fmt.Errorf("failed to insert assignment completion event (affected=%d)", n)
	}
	if err := e.recordWorkerOutcomesTx(ctx, tx, ids, outcome, evidence, now); err != nil {
		return endedAssignments{}, err
	}
	if err := saveOriginTx(ctx, tx, paEventOriginPrefix+evID, origin); err != nil {
		return endedAssignments{}, err
	}
	if err := tx.Commit(); err != nil {
		return endedAssignments{}, err
	}
	if alive && paused == 0 {
		e.noteOpenEvent(botID, now)
	}
	return endedAssignments{botID: botID, sessionID: sessionID, outcome: outcome, eventID: evID, ids: ids}, nil
}

func (e *Engine) afterAssignmentsEnded(ctx context.Context, end endedAssignments) {
	e.writeMu.Lock()
	fn := e.onAssignmentEnded
	e.writeMu.Unlock()
	if fn != nil {
		for _, id := range end.ids {
			fn(ctx, id, end.sessionID, end.outcome)
		}
	}
	e.CloseAnsweredRequests(ctx)
	e.deliverSoon(ctx, end.botID)
	e.publishChanged(end.botID)
	for _, id := range end.ids {
		e.taskChanged(ctx, end.botID, paAssignOriginPrefix+id)
	}
}

// undoUnsentAssignment removes an assignment whose message surely did not reach the Worker. It
// reports false, and leaves the row to the end of the turn, if the message may have arrived.
func (e *Engine) undoUnsentAssignment(ctx context.Context, assignmentID, deliveryID string) bool {
	ctx = context.WithoutCancel(ctx)
	if arrived, err := e.deliveryArrived(ctx, deliveryID); err != nil || arrived != arrivedNo {
		return false
	}
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	if _, err := e.db.Writer().ExecContext(ctx, `DELETE FROM pa_assignments WHERE id = ?`, assignmentID); err != nil {
		return false
	}
	_, _ = e.db.Writer().ExecContext(ctx, `DELETE FROM config WHERE key IN (?,?)`, paAssignOriginPrefix+assignmentID, externalGroupPrefix+assignmentID)
	return true
}

// CloseAnsweredRequests closes the questions an assistant put to the owner about a Worker's
// request that somebody answered elsewhere, or that ended with its Worker.
func (e *Engine) CloseAnsweredRequests(ctx context.Context) {
	rows, err := e.db.Reader().QueryContext(ctx, `
		SELECT a.id, a.bot_id FROM pa_asks a JOIN proxy_interactions i ON i.id = a.interaction_id
		WHERE a.status = 'pending' AND i.status NOT IN ('pending', 'resolving')
	`)
	if err != nil {
		return
	}
	var asks [][2]string
	for rows.Next() {
		var ask [2]string
		if rows.Scan(&ask[0], &ask[1]) == nil {
			asks = append(asks, ask)
		}
	}
	_ = rows.Close()
	for _, ask := range asks {
		res, err := func() (sql.Result, error) {
			e.writeMu.Lock()
			defer e.writeMu.Unlock()
			return e.db.Writer().ExecContext(ctx, `
			UPDATE pa_asks SET status = 'cancelled', answered_at = ? WHERE id = ? AND status = 'pending'
		`, e.nowISO(), ask[0])
		}()
		if err != nil {
			continue
		}
		if n, _ := res.RowsAffected(); n == 1 {
			e.NotifyAskCancelled(ctx, ask[1], ask[0])
			e.publishChanged(ask[1])
		}
	}
}

// StartRecovery counts what RecoverAfterStart found.
type StartRecovery struct {
	Interrupted  int // Workers cut off by this restart; their assistants get a report
	Reported     int // Workers that ended shortly before the restart without a report
	Queued       int // follow-ups in a Worker's queue that Gian sends by itself
	SetAside     int // follow-ups that waited too long and need a decision
	ClosedOld    int // older leftovers, ended without a word
	HeldEvents   int // recent events an older version failed to deliver
	ExpiredHeld  int // the same, but too old to still send
	AffectedBots int
}

const (
	interruptedReport = "Gian restarted while this Worker was working, so its turn was cut off before it finished. Nothing was started again. " +
		"Its chat and files are as it left them: check what it did, then tell it to go on with session.send if the work is still wanted."
	neverStartedReport = "Gian restarted before this message reached the Worker, so the Worker has not worked on it. " +
		"Send it again with session.send if the work is still wanted."
)

// RecoverAfterStart brings the assignments and stored events of the last run to an end. It only
// writes to the database; RunEventDelivery sends the reports. It must run before anything new
// can start a Worker.
//
// What this restart cut off is reported, one event per Worker and one message per assistant.
// Everything older ends without a word, so an old database wakes nobody.
func (e *Engine) RecoverAfterStart(ctx context.Context) (StartRecovery, error) {
	var sum StartRecovery
	cut, err := session.InterruptedTurns(ctx, e.db)
	if err != nil {
		return sum, err
	}
	rows, err := e.unfinishedWorkerRows(ctx)
	if err != nil {
		return sum, err
	}
	bots := map[string]bool{}

	type group struct {
		ids    []string
		report func() (outcome, evidence string, extra map[string]any)
	}
	var order []turnKey
	groups := map[turnKey]*group{}
	add := func(key turnKey, id string, report func() (string, string, map[string]any)) {
		g := groups[key]
		if g == nil {
			g = &group{report: report}
			groups[key] = g
			order = append(order, key)
		}
		g.ids = append(g.ids, id)
	}
	var waiting []workerRow
	stillQueued := map[string]int{}
	var old, withdrawn []string
	for _, r := range rows {
		queued := r.queued
		if r.deliveryID == "" {
			// Without the link: the turn this start found running in the Worker's chat.
			for _, turn := range cut {
				if turn.SessionID == r.sessionID {
					r.turnID, r.turnStatus = turn.TurnID, "failed"
				}
			}
			if queued, err = e.linkQueuedFollowup(ctx, r.id); err != nil {
				return sum, err
			}
		}
		switch {
		case queued && e.recent(r.createdAt):
			waiting = append(waiting, r)
		case queued:
			old = append(old, r.id)
		case r.withdrawn():
			withdrawn = append(withdrawn, r.id)
		case r.turnOver() && e.recent(e.turnEndedAt(ctx, r.turnID)):
			sessionID, turnID := r.sessionID, r.turnID
			if isInterrupted(cut, turnID) {
				add(turnKey{r.botID, r.sessionID, r.turnID}, r.id, func() (string, string, map[string]any) {
					sum.Interrupted++
					evidence := interruptedReport
					if n := stillQueued[sessionID]; n > 0 {
						evidence += fmt.Sprintf(" Messages still in its queue: %d. Gian sends them by itself, one after the other.", n)
					}
					if last := e.ExtractAssistantTurnReply(ctx, sessionID, turnID); last != "" {
						evidence += "\n\nWhat it wrote before the restart:\n" + lastRunes(last, 2000)
					}
					return "stopped", evidence, map[string]any{"interrupted": true}
				})
			} else if e.reportedSince(ctx, sessionID, turnID) {
				old = append(old, r.id) // by an older version, which ends one assignment per turn
			} else {
				add(turnKey{r.botID, r.sessionID, r.turnID}, r.id, func() (string, string, map[string]any) {
					sum.Reported++
					outcome, evidence := e.turnResult(ctx, sessionID, turnID)
					return outcome, evidence, nil
				})
			}
		case r.deliveryID != "" && r.turnID == "" && e.recent(r.createdAt):
			add(turnKey{r.botID, r.sessionID, r.id}, r.id, func() (string, string, map[string]any) {
				sum.Interrupted++
				return "stopped", neverStartedReport, map[string]any{"interrupted": true}
			})
		default:
			old = append(old, r.id)
		}
	}
	for _, r := range waiting {
		// The session manager has set aside by now what waited too long.
		if a, err := e.GetAssignment(ctx, r.id); err != nil {
			return sum, err
		} else if a.WaitingForDecision != "" {
			sum.SetAside++ // the assistant hears about it with its next message
			continue
		}
		stillQueued[r.sessionID]++
		sum.Queued++
	}
	if err := e.endQuietly(ctx, withdrawn, "cancelled"); err != nil {
		return sum, err
	}
	if err := e.endQuietly(ctx, old, "stopped"); err != nil {
		return sum, err
	}
	sum.ClosedOld = len(old) + len(withdrawn)
	for _, key := range order {
		outcome, evidence, extra := groups[key].report()
		end, err := e.endAssignments(ctx, groups[key].ids, outcome, evidence, extra)
		if err != nil {
			return sum, err
		}
		bots[end.botID] = true
	}
	if err := e.recoverStoredEvents(ctx, &sum, bots); err != nil {
		return sum, err
	}
	sum.AffectedBots = len(bots)
	return sum, session.ForgetInterruptedTurns(ctx, e.db)
}

func isInterrupted(cut []session.InterruptedTurn, turnID string) bool {
	for _, turn := range cut {
		if turn.TurnID == turnID {
			return true
		}
	}
	return false
}

func lastRunes(text string, limit int) string {
	runes := []rune(text)
	if len(runes) <= limit {
		return text
	}
	return "[...] " + string(runes[len(runes)-limit:])
}

func (e *Engine) recent(timestamp string) bool {
	at := parseTimestampMs(timestamp)
	return at != 0 && at >= e.clock().Add(-eventDeliveryLimit).UnixMilli()
}

// reportedSince reports whether the assistant got a report of this Worker after a turn of it
// ended. Turns end on whole seconds.
func (e *Engine) reportedSince(ctx context.Context, sessionID, turnID string) bool {
	var reported bool
	_ = e.db.Reader().QueryRowContext(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM pa_events ev JOIN pa_assignments a ON a.id = ev.assignment_id JOIN turns t ON t.id = ?
			WHERE a.session_id = ? AND ev.kind IN ('worker.completed', 'worker.failed', 'worker.stopped', 'worker.cancelled')
			  AND substr(ev.created_at, 1, 19) >= substr(t.completed_at, 1, 19)
		)
	`, turnID, sessionID).Scan(&reported)
	return reported
}

// turnEndedAt is when a turn ended, or for a turn cut off by the restart, when it last showed
// a sign of life: its own end is only the time of this start.
func (e *Engine) turnEndedAt(ctx context.Context, turnID string) string {
	var at string
	_ = e.db.Reader().QueryRowContext(ctx, `
		SELECT CASE WHEN COALESCE(error_json, '') LIKE ? THEN
			COALESCE((SELECT MAX(created_at) FROM events WHERE events.turn_id = turns.id), started_at)
		ELSE COALESCE(completed_at, started_at) END
		FROM turns WHERE id = ?
	`, "%"+session.InterruptedTurnMessage+"%", turnID).Scan(&at)
	return at
}

// linkQueuedFollowup links a follow-up without a link to its message if that still waits in the
// Worker's queue. The assignment keeps the text that was sent, so the text finds the message.
func (e *Engine) linkQueuedFollowup(ctx context.Context, assignmentID string) (bool, error) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	res, err := e.db.Writer().ExecContext(ctx, `
		UPDATE pa_assignments SET delivery_id = queued.id FROM (
			SELECT d.id FROM pa_assignments a
			JOIN queue_entries q ON q.session_id = a.session_id AND q.text = a.spec
			JOIN tool_deliveries d ON d.queue_id = q.id AND d.session_id = q.session_id AND d.state = 'queued'
			WHERE a.id = ?1 AND NOT EXISTS (SELECT 1 FROM pa_assignments other WHERE other.delivery_id = d.id)
			ORDER BY q.position LIMIT 1
		) AS queued WHERE pa_assignments.id = ?1
	`, assignmentID)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n == 1, err
}

// recoverStoredEvents finds every event that is still open. Events a former version held for a
// paused assistant and then failed to send are sent if they are recent and closed otherwise.
// Messages held for the owner stay as they are: the next resume sends them, as before.
func (e *Engine) recoverStoredEvents(ctx context.Context, sum *StartRecovery, bots map[string]bool) error {
	rows, err := e.db.Reader().QueryContext(ctx, `
		SELECT ev.id, ev.bot_id, ev.kind, ev.created_at, ev.payload_json, `+eventStateSQL+`, b.paused, COALESCE(b.session_id, '')
		FROM pa_events ev JOIN pa_bots b ON b.id = ev.bot_id AND b.deleted_at IS NULL
		WHERE `+eventStateSQL+` IN (?, ?, ?)
		ORDER BY ev.rowid
	`, deliveryHeldPaused, deliveryHeldRetry, deliverySending)
	if err != nil {
		return err
	}
	type stored struct {
		openEvent
		botID, botSessionID string
		paused              bool
	}
	var events []stored
	for rows.Next() {
		var ev stored
		var raw string
		if err := rows.Scan(&ev.id, &ev.botID, &ev.kind, &ev.createdAt, &raw, &ev.state, &ev.paused, &ev.botSessionID); err != nil {
			_ = rows.Close()
			return err
		}
		_ = json.Unmarshal([]byte(raw), &ev.payload)
		events = append(events, ev)
	}
	if err := rows.Close(); err != nil {
		return err
	}
	for _, ev := range events {
		if ev.state != deliveryHeldPaused {
			bots[ev.botID] = true
			e.noteOpenEvent(ev.botID, ev.createdAt)
			continue
		}
		if ev.paused || ev.kind == "bot.message" {
			continue
		}
		one := []openEvent{ev.openEvent}
		switch {
		case e.mentionedInConversation(ctx, ev.botSessionID, ev.openEvent):
			err = e.setEvents(ctx, one, deliveryHeldPaused, deliveryDelivered, map[string]any{"pending_text": nil})
		case e.recent(ev.createdAt):
			if err = e.setEvents(ctx, one, deliveryHeldPaused, deliveryHeldRetry, map[string]any{"retry_since": e.nowISO()}); err == nil {
				sum.HeldEvents++
				bots[ev.botID] = true
				e.noteOpenEvent(ev.botID, ev.createdAt)
			}
		default:
			sum.ExpiredHeld++
			err = e.setEvents(ctx, one, deliveryHeldPaused, deliveryUndeliverable, map[string]any{
				"pending_text": nil, "delivery_error": "it was too old when Gian could send it",
			})
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// mentionedInConversation reports whether an assistant already got an event, for events sent by
// a version that did not record the delivery first. The message names the event or the question.
func (e *Engine) mentionedInConversation(ctx context.Context, botSessionID string, ev openEvent) bool {
	ref := ev.id
	if askID := ev.str("ask_id"); askID != "" {
		ref = askID
	}
	var found bool
	_ = e.db.Reader().QueryRowContext(ctx, `
		SELECT EXISTS(SELECT 1 FROM turns WHERE session_id = ?1 AND instr(input_json, ?2) > 0)
			OR EXISTS(SELECT 1 FROM queue_entries WHERE session_id = ?1 AND instr(text, ?2) > 0)
	`, botSessionID, ref).Scan(&found)
	return found
}

// workerTurnRow is the assignment a Worker's running turn works for: the newest one linked to
// that turn, or the newest unfinished one if none is.
func (e *Engine) workerTurnRow(ctx context.Context, sessionID, turnID string) (Assignment, error) {
	rows, err := e.unfinishedWorkerRows(ctx)
	if err != nil {
		return Assignment{}, err
	}
	id, linked := "", false
	for _, r := range rows {
		if r.sessionID != sessionID {
			continue
		}
		match := turnID != "" && r.turnID == turnID
		if match || !linked {
			id, linked = r.id, linked || match
		}
	}
	if id == "" {
		return Assignment{}, ErrNotFound
	}
	return e.GetAssignment(ctx, id)
}
