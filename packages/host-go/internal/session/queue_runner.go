package session

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"reflect"
	"sync"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/writeguard"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
	"github.com/google/uuid"
)

// QueueAutoStartMaxAge is how long a message may have waited to still start by itself after a
// Host start. Older ones stay in the queue until the owner sends or removes them.
const QueueAutoStartMaxAge = time.Hour

// maxQueueStartFailures is how many starts in a row may fail before the queue stops trying.
const maxQueueStartFailures = 3

// queueRetryDelays is the wait after the first, second, ... failed start or crash in a row.
var queueRetryDelays = []time.Duration{2 * time.Second, 10 * time.Second}

const (
	holdReasonOld      = "Waited since before the last start of Gian. It isn't sent by itself any more."
	holdReasonNoOrigin = "Gian doesn't know which conversation this message came from, so it isn't sent by itself."
)

// A retained claim marks a message whose delivery has an unknown result. It is never sent again.
const queueRetainedSQL = `EXISTS (SELECT 1 FROM queue_entry_claims c JOIN tool_deliveries attempt ON attempt.id = c.delivery_id
	WHERE c.queue_id = queue_entries.id AND attempt.state <> 'pre_dispatch_failed')`

// queueHoldReasonSQL says why an entry isn't sent by itself, or is empty.
const queueHoldReasonSQL = `COALESCE((SELECT h.reason FROM queue_entry_holds h WHERE h.queue_id = queue_entries.id),
	(SELECT 'Gian doesn''t know whether the agent got this message, so it isn''t sent again.' FROM queue_entry_claims c
		JOIN tool_deliveries attempt ON attempt.id = c.delivery_id
		WHERE c.queue_id = queue_entries.id AND attempt.state NOT IN ('pre_dispatch_failed', 'dispatching', 'running')), '')`

const queueHeldSQL = `EXISTS (SELECT 1 FROM queue_entry_holds h WHERE h.queue_id = queue_entries.id)`

// QueueStartableSQL selects the queue_entries rows that may start without the owner.
const QueueStartableSQL = `NOT ` + queueHeldSQL + ` AND NOT ` + queueRetainedSQL

var (
	errQueueHeadClaimed = fmt.Errorf("%w: queue head already claimed", ErrConflict)
	errQueueNoOrigin    = fmt.Errorf("%w: queued message has no origin", errPAOriginReservation)
)

// queueRunner continues the queue of every session. A lane exists while there is something to
// remember about a session's queue.
type queueRunner struct {
	mu    sync.Mutex
	lanes map[string]*queueLane
	after func(time.Duration, func()) *time.Timer
	now   func() time.Time
	off   bool // tests that drive the queue by hand
}

type queueLane struct {
	start    sync.Mutex // held while one entry is claimed and handed over
	users    int        // callers that hold or wait for start
	running  bool
	again    bool
	retryNow bool // news arrived after giving up but before the runner returned
	timer    *time.Timer
	failures int            // failed starts and crashes in a row
	lastTurn string         // the turn of the last failure, so that it counts once
	attempts map[string]int // failed starts per entry
	gaveUp   string         // why the queue stopped trying
}

func (q *queueRunner) laneLocked(sessionID string) *queueLane {
	if q.lanes == nil {
		q.lanes = map[string]*queueLane{}
	}
	lane := q.lanes[sessionID]
	if lane == nil {
		lane = &queueLane{attempts: map[string]int{}}
		q.lanes[sessionID] = lane
	}
	return lane
}

func (q *queueRunner) dropIdleLocked(sessionID string) {
	lane := q.lanes[sessionID]
	if lane != nil && lane.users == 0 && !lane.running && lane.timer == nil && lane.failures == 0 && lane.gaveUp == "" && len(lane.attempts) == 0 {
		delete(q.lanes, sessionID)
	}
}

func (q *queueRunner) clock() time.Time {
	if q.now != nil {
		return q.now()
	}
	return time.Now()
}

// lockQueueStart makes sure that only one entry of a session is being handed over at a time.
func (m *Manager) lockQueueStart(sessionID string) func() {
	q := &m.queue
	q.mu.Lock()
	lane := q.laneLocked(sessionID)
	lane.users++
	q.mu.Unlock()
	lane.start.Lock()
	return func() {
		lane.start.Unlock()
		q.mu.Lock()
		lane.users--
		q.dropIdleLocked(sessionID)
		q.mu.Unlock()
	}
}

// queueTurnEnded continues the queue. Every turn passes here when its end is stored.
func (m *Manager) queueTurnEnded(sessionID, turnID, turnStatus string) {
	q := &m.queue
	q.mu.Lock()
	var delay time.Duration
	if lane := q.lanes[sessionID]; lane != nil {
		switch {
		case lane.lastTurn == turnID:
			delay = lane.delay()
		case turnStatus != "failed":
			lane.failures, lane.gaveUp = 0, ""
			clear(lane.attempts)
		}
	}
	stuck := q.lanes[sessionID] != nil && q.lanes[sessionID].gaveUp != ""
	q.mu.Unlock()
	if stuck {
		m.publishQueue(m.bgCtx, sessionID)
	}
	m.startQueue(sessionID, delay)
}

// queueStartFailed counts a start that failed or a turn that took its agent down.
func (m *Manager) queueStartFailed(sessionID, turnID, reason string) {
	q := &m.queue
	q.mu.Lock()
	defer q.mu.Unlock()
	lane := q.laneLocked(sessionID)
	if turnID != "" && lane.lastTurn == turnID {
		return
	}
	lane.lastTurn = turnID
	lane.failures++
	if lane.failures >= maxQueueStartFailures {
		lane.gaveUp = fmt.Sprintf("Waiting: the agent failed %d times in a row. Last error: %s", lane.failures, proxy.RedactDiagnosticText(reason))
	}
}

func (l *queueLane) delay() time.Duration {
	if l.failures == 0 {
		return 0
	}
	return queueRetryDelays[min(l.failures, len(queueRetryDelays))-1]
}

// queueHasNews gives a queue that stopped trying another chance: a new message arrived (one
// attempt), or the session has its agent back (a fresh start).
func (m *Manager) queueHasNews(sessionID string, agentIsBack bool) {
	q := &m.queue
	q.mu.Lock()
	lane := q.lanes[sessionID]
	running := lane != nil && lane.running
	if lane != nil && (!running || lane.gaveUp != "") {
		if agentIsBack {
			lane.failures, lane.gaveUp = 0, ""
		} else if lane.gaveUp != "" {
			lane.failures, lane.gaveUp = maxQueueStartFailures-1, ""
		}
		// The hold is already observable. Hand the retry to the current
		// runner under the same lock, before it can decide to stop.
		if running {
			lane.retryNow = true
			q.mu.Unlock()
			return
		}
	}
	q.mu.Unlock()
	if !running || !agentIsBack { // a running queue brought its agent back itself
		m.startQueue(sessionID, 0)
	}
}

// ResumeQueue starts what waits in the session of an assistant that is no longer paused. ResumeQueues
// left it out at the start.
func (m *Manager) ResumeQueue(sessionID string) { m.queueHasNews(sessionID, false) }

// queueAgentStopped continues after the owner stopped an agent, which is how new settings reach it.
// If it stays off, the queue gives up and says why.
func (m *Manager) queueAgentStopped(sessionIDs []string) {
	for _, id := range sessionIDs {
		m.queue.mu.Lock()
		if lane := m.queue.lanes[id]; lane != nil && !lane.running {
			lane.failures, lane.gaveUp = 0, ""
		}
		m.queue.mu.Unlock()
		m.startQueue(id, queueRetryDelays[0])
	}
}

// startQueue hands the next waiting message to the agent, now or after delay. It returns at once.
func (m *Manager) startQueue(sessionID string, delay time.Duration) {
	q := &m.queue
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.off {
		return
	}
	lane := q.laneLocked(sessionID)
	switch {
	case lane.running:
		lane.again = true
	case lane.gaveUp != "" || lane.timer != nil:
	case delay > 0:
		after := q.after
		if after == nil {
			after = time.AfterFunc
		}
		lane.timer = after(delay, func() {
			q.mu.Lock()
			lane.timer = nil
			q.mu.Unlock()
			m.startQueue(sessionID, 0)
		})
	default:
		lane.running = m.inBackground(func() { m.runQueue(sessionID, lane) })
	}
	q.dropIdleLocked(sessionID)
}

// inBackground runs fn unless the manager is closing. Close waits for it.
func (m *Manager) inBackground(fn func()) bool {
	m.liveMu.RLock()
	defer m.liveMu.RUnlock()
	if m.closed {
		return false
	}
	m.bgWG.Go(fn)
	return true
}

func (m *Manager) runQueue(sessionID string, lane *queueLane) {
	q := &m.queue
	for {
		more, delay := m.startNextQueued(m.bgCtx, sessionID)
		q.mu.Lock()
		if lane.retryNow {
			more, delay = true, 0
		} else if lane.again { // the turn may already have ended, or taken its agent down
			more, delay = true, max(delay, lane.delay())
		}
		lane.again, lane.retryNow = false, false
		if m.bgCtx.Err() != nil || lane.gaveUp != "" || !more || delay > 0 {
			gaveUp := lane.gaveUp != ""
			lane.running = false
			q.dropIdleLocked(sessionID)
			q.mu.Unlock()
			if gaveUp {
				m.publishQueue(m.bgCtx, sessionID)
			} else if more && delay > 0 && m.bgCtx.Err() == nil {
				m.startQueue(sessionID, delay)
			}
			return
		}
		q.mu.Unlock()
	}
}

// startNextQueued tries to start one waiting message. It reports whether to go on with the next
// one right away or after a delay. A message that did start is followed up by the end of its turn.
func (m *Manager) startNextQueued(ctx context.Context, sessionID string) (more bool, delay time.Duration) {
	unlock := m.lockQueueStart(sessionID)
	defer unlock()
	// Let a recovery in progress finish, and a send that saw the last turn as busy store its entry.
	m.lockSessionAttach(sessionID)()
	m.lockSessionOp(sessionID)()

	entryID, err := m.nextStartable(ctx, sessionID)
	if entryID == "" || err != nil || m.hasActiveTurn(sessionID) {
		return false, 0
	}
	var deliveryID, blamed string
	if ls := m.getLiveSession(sessionID); ls == nil || ls.client == nil || ls.client.IsClosed() {
		_, err = m.RecoverSession(ctx, sessionID)
	}
	if err == nil {
		deliveryID, blamed = uuid.NewString(), entryID
		_, _, _, err = m.claimAndDispatchQueue(ctx, sessionID, nil, "fail", deliveryID, false)
	}
	switch {
	case err == nil:
		m.queue.forget(sessionID, entryID)
		return false, 0
	case ctx.Err() != nil, errors.Is(err, ErrSessionBusy), errors.Is(err, errQueueHeadClaimed), errors.Is(err, ErrNotFound) && !m.sessionExists(ctx, sessionID):
		return false, 0
	case errors.Is(err, errStartRecovery), staleStart(err):
		// A fresh stream already got its one chance. Keep the entry available
		// to the owner without generating another turn or user message.
		m.holdQueueEntry(ctx, sessionID, entryID, "The agent could not resume. Recover the session and retry.")
		return true, 0
	case errors.Is(err, errQueueNoOrigin):
		m.holdQueueEntry(ctx, sessionID, entryID, holdReasonNoOrigin)
		return true, 0
	}
	slog.Warn("session: queued message not started", "session_id", sessionID, "error", proxy.RedactDiagnosticText(err.Error()))
	var turnID string
	_ = m.db.Reader().QueryRowContext(ctx, `SELECT COALESCE(turn_id, '') FROM tool_deliveries WHERE id = ?`, deliveryID).Scan(&turnID)
	m.queueStartFailed(sessionID, turnID, err.Error())
	return m.afterFailedStart(ctx, sessionID, blamed, err)
}

// afterFailedStart sets an entry aside that keeps failing although the queue got new chances, so
// that it can't block the ones behind it. Without an entry the agent itself didn't start.
func (m *Manager) afterFailedStart(ctx context.Context, sessionID, entryID string, cause error) (more bool, delay time.Duration) {
	q := &m.queue
	q.mu.Lock()
	lane := q.laneLocked(sessionID)
	if entryID != "" {
		lane.attempts[entryID]++
	}
	delay = lane.delay()
	setAside := lane.attempts[entryID] > maxQueueStartFailures
	if setAside {
		delete(lane.attempts, entryID)
		lane.failures, lane.gaveUp, delay = maxQueueStartFailures-1, "", 0
	}
	q.mu.Unlock()
	if setAside {
		m.holdQueueEntry(ctx, sessionID, entryID, "The agent didn't take this message: "+proxy.RedactDiagnosticText(cause.Error()))
	}
	return true, delay
}

func (q *queueRunner) forget(sessionID, entryID string) {
	q.mu.Lock()
	if lane := q.lanes[sessionID]; lane != nil {
		delete(lane.attempts, entryID)
	}
	q.mu.Unlock()
}

func (q *queueRunner) waitReason(sessionID string) string {
	q.mu.Lock()
	defer q.mu.Unlock()
	if lane := q.lanes[sessionID]; lane != nil {
		return lane.gaveUp
	}
	return ""
}

func (m *Manager) sessionExists(ctx context.Context, sessionID string) bool {
	_, err := m.GetSession(ctx, sessionID)
	return !errors.Is(err, ErrNotFound)
}

// nextStartable returns the entry that starts next by itself, or "".
func (m *Manager) nextStartable(ctx context.Context, sessionID string) (string, error) {
	var id string
	err := m.db.Writer().QueryRowContext(ctx, `
		SELECT id FROM queue_entries WHERE session_id = ? AND `+QueueStartableSQL+`
		ORDER BY `+QueueOrderSQL+` LIMIT 1
	`, sessionID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return id, err
}

func (m *Manager) holdQueueEntry(ctx context.Context, sessionID, entryID, reason string) {
	_, err := writeguard.Exec(ctx, &m.writeMu, m.db.Writer(), `
		INSERT INTO queue_entry_holds (queue_id, session_id, reason)
		SELECT id, session_id, ? FROM queue_entries WHERE id = ? AND session_id = ?
		ON CONFLICT(queue_id) DO UPDATE SET reason = excluded.reason
	`, reason, entryID, sessionID)
	if err != nil {
		slog.Warn("session: queued message not set aside", "session_id", sessionID, "error", err)
		return
	}
	m.publishQueue(ctx, sessionID)
}

func (m *Manager) publishQueue(ctx context.Context, sessionID string) {
	if queue, rev, err := m.ListQueue(ctx, sessionID); err == nil {
		m.emitQueueUpdated(sessionID, rev, queue)
	}
}

// showQueueTo sends a client the queue of a session it opens. Otherwise it only hears of changes,
// and what was set aside at the last start would stay invisible.
func (m *Manager) showQueueTo(ctx context.Context, client *ws.Client, sessionID string) {
	var sent []QueueEntry
	for try := 0; try < 3; try++ {
		queue, rev, err := m.ListQueue(ctx, sessionID)
		if err != nil || try == 0 && len(queue) == 0 && rev == 0 || try > 0 && reflect.DeepEqual(queue, sent) {
			return
		}
		client.Send(ws.OutboundMessage{Type: "queue:updated", SessionID: sessionID, Payload: queueUpdated(sessionID, rev, queue)})
		sent = queue // read again: a change in between may have overtaken this one
	}
}

// holdOldQueueEntries runs at Host start, before anything can continue a queue.
func (m *Manager) holdOldQueueEntries(ctx context.Context) error {
	cutoff := m.queue.clock().Add(-QueueAutoStartMaxAge).UTC().Format(time.RFC3339)
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	_, err := m.db.Writer().ExecContext(ctx, `
		INSERT INTO queue_entry_holds (queue_id, session_id, reason)
		SELECT id, session_id, ? FROM queue_entries
		WHERE COALESCE(julianday(created_at), 0) < julianday(?)
		ON CONFLICT(queue_id) DO NOTHING
	`, holdReasonOld, cutoff)
	return err
}

// ResumeQueues starts what was waiting when the Host stopped, one session after the other. Call it
// once everything that takes part in a turn is wired.
func (m *Manager) ResumeQueues() {
	m.inBackground(func() {
		rows, err := m.db.Reader().QueryContext(m.bgCtx, `
			SELECT queue_entries.session_id FROM queue_entries JOIN sessions s ON s.id = queue_entries.session_id
			WHERE s.archived = 0 AND `+QueueStartableSQL+`
			  AND NOT EXISTS (SELECT 1 FROM pa_bots b WHERE b.session_id = s.id AND (b.paused <> 0 OR b.deleted_at IS NOT NULL))
			GROUP BY queue_entries.session_id ORDER BY MIN(queue_entries.rowid)
		`)
		if err != nil {
			slog.Warn("session: waiting messages not resumed", "error", err)
			return
		}
		var sessionIDs []string
		for rows.Next() {
			var id string
			if rows.Scan(&id) == nil {
				sessionIDs = append(sessionIDs, id)
			}
		}
		_ = rows.Close()
		for _, id := range sessionIDs {
			q := &m.queue
			q.mu.Lock()
			lane := q.laneLocked(id)
			mine := !lane.running && lane.timer == nil && !q.off
			lane.running = lane.running || mine
			q.mu.Unlock()
			if mine {
				m.runQueue(id, lane)
			}
		}
	})
}

// hasWaitingMessages reports whether a new message has to line up behind older ones.
func (m *Manager) hasWaitingMessages(ctx context.Context, sessionID string) (bool, error) {
	id, err := m.nextStartable(ctx, sessionID)
	return id != "", err
}

type ownerComposerKey struct{}

// WithOwnerComposer marks a request that the owner made, in the app or with the admin credential.
func WithOwnerComposer(ctx context.Context) context.Context {
	return context.WithValue(ctx, ownerComposerKey{}, true)
}

// composerOrigin is the origin of what the owner writes into an assistant's own chat: the direct
// conversation. A queued message without an origin could never start.
func (m *Manager) composerOrigin(ctx context.Context, sessionID string) any {
	if marked, _ := ctx.Value(ownerComposerKey{}).(bool); !marked || !m.isBoundBotSession(ctx, sessionID) {
		return nil
	}
	return map[string]any{"scope": "dm"}
}

func (m *Manager) isBoundBotSession(ctx context.Context, sessionID string) bool {
	var bound bool
	_ = m.db.Reader().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL)`, sessionID).Scan(&bound)
	return bound
}

// needsOrigin reports whether a turn in this session is refused without an origin.
func (m *Manager) needsOrigin(ctx context.Context, sessionID string) bool {
	m.hostServicesMu.RLock()
	bind := m.bindPAOrigin
	m.hostServicesMu.RUnlock()
	return bind != nil && m.isBoundBotSession(ctx, sessionID)
}
