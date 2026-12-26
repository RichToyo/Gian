package connector

import (
	"context"
	"fmt"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
)

const (
	// eventsKept bounds the delivered events of a connector, and its heartbeats:
	// neither pushes the other out.
	eventsKept   = 20
	refusalsKept = 10
	// refusalPause is the time between two writes for one connector, however
	// many refused events it sends.
	refusalPause = time.Second
	// repeated is the reason of an event that was taken already.
	repeated = "repeated"
)

// refusedError is an event that is not taken, with the reason the page shows.
// The error itself goes back to the script; only the reason is stored.
type refusedError struct {
	error
	reason string
}

func (e refusedError) Unwrap() error { return e.error }

func refuse(reason string, kind error, format string, args ...any) error {
	return refusedError{error: fmt.Errorf("%w: "+format, append([]any{kind}, args...)...), reason: reason}
}

type refusal struct {
	kind, reason, at string
	count            int
}

// refusalLog holds what one connector sent since the last write.
type refusalLog struct {
	notes   []refusal
	written time.Time
}

// noteRefusal remembers an event that wasn't taken.
func (s *Service) noteRefusal(ctx context.Context, binding Binding, kind, reason string) {
	now := s.nowUTC()
	at := now.Format(fixedUTCFormat)
	s.refusalMu.Lock()
	defer s.refusalMu.Unlock()
	log := s.refusals[binding.ID]
	if log == nil {
		log = &refusalLog{}
		s.refusals[binding.ID] = log
	}
	if n := len(log.notes); n > 0 && log.notes[n-1].kind == kind && log.notes[n-1].reason == reason {
		log.notes[n-1].count++
		log.notes[n-1].at = at
	} else {
		log.notes = append(log.notes, refusal{kind: kind, reason: reason, at: at, count: 1})
		if len(log.notes) > refusalsKept {
			log.notes = log.notes[1:]
		}
	}
	if now.Sub(log.written) >= refusalPause {
		s.writeRefusalsLocked(ctx, binding.ID)
	}
	s.changed(binding.BotID)
}

// flushRefusals writes what is still in memory, for a list that is read now.
func (s *Service) flushRefusals(ctx context.Context) {
	s.refusalMu.Lock()
	defer s.refusalMu.Unlock()
	for id := range s.refusals {
		s.writeRefusalsLocked(ctx, id)
	}
}

func (s *Service) writeRefusalsLocked(ctx context.Context, connectorID string) {
	log := s.refusals[connectorID]
	if len(log.notes) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return
	}
	defer func() { _ = tx.Rollback() }()
	for _, note := range log.notes {
		// The same refusal as the newest one only counts up.
		res, err := tx.ExecContext(ctx, `
			UPDATE pa_connector_refusals SET count = count + ?, time = ?
			WHERE seq = (SELECT MAX(seq) FROM pa_connector_refusals WHERE connector_id = ?) AND kind = ? AND reason = ?
		`, note.count, note.at, connectorID, note.kind, note.reason)
		if err != nil {
			return
		}
		if n, _ := res.RowsAffected(); n > 0 {
			continue
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO pa_connector_refusals (connector_id, time, kind, reason, count) VALUES (?, ?, ?, ?, ?)
		`, connectorID, note.at, note.kind, note.reason, note.count); err != nil {
			return
		}
	}
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM pa_connector_refusals WHERE seq IN (
			SELECT seq FROM pa_connector_refusals WHERE connector_id = ? ORDER BY seq DESC LIMIT -1 OFFSET ?
		)`, connectorID, refusalsKept); err != nil {
		return
	}
	if tx.Commit() == nil {
		log.notes, log.written = nil, s.nowUTC()
	}
}

// changed tells open pages to read the bot's connectors again: a hint without
// content, and at most four in a second however many events arrive.
func (s *Service) changed(botID string) {
	if s.bus == nil {
		return
	}
	s.hintMu.Lock()
	defer s.hintMu.Unlock()
	if s.hinted[botID] {
		return
	}
	s.hinted[botID] = true
	time.AfterFunc(250*time.Millisecond, func() {
		s.hintMu.Lock()
		delete(s.hinted, botID)
		s.hintMu.Unlock()
		s.bus.Publish(bus.Event{
			Topic:     "connectors:changed",
			Payload:   map[string]any{"type": "connectors:changed", "bot_id": botID},
			Timestamp: s.nowUTC(),
		})
	})
}
