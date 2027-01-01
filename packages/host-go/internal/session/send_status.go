package session

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

const sendStatusLimit = 4096
const sendStatusTTL = 24 * time.Hour

// Queue snapshots already retain send_id through promotion and Host restart.
const queueSendIDSQL = `COALESCE((SELECT json_extract(d.config_snapshot_json, '$.send_id')
 FROM tool_deliveries d WHERE d.session_id=queue_entries.session_id
 AND d.queue_id=queue_entries.id AND json_extract(d.config_snapshot_json, '$.send_id') IS NOT NULL LIMIT 1), '')`

// SendStatus deliberately contains no message content, origin, paths or diagnostics.
// Unknown means no retained evidence, never permission to resend automatically.
type SendStatus struct {
	SendID     string `json:"send_id"`
	SessionID  string `json:"session_id"`
	Status     string `json:"status"`
	Held       bool   `json:"held"`
	DeliveryID string `json:"delivery_id,omitempty"`
	QueueID    string `json:"queue_id,omitempty"`
	TurnID     string `json:"turn_id,omitempty"`
	TurnNumber int    `json:"turn_number,omitempty"`
	UpdatedAt  string `json:"updated_at,omitempty"`
	Code       string `json:"code,omitempty"`
}

type sendKey struct{ sessionID, sendID string }
type sendRecord struct {
	status  SendStatus
	at      time.Time
	attempt *struct{ id byte }
}

type sendTracker struct {
	mu      sync.Mutex
	records map[sendKey]sendRecord
}

func (s *sendTracker) prune(now time.Time) {
	for key, rec := range s.records {
		if now.Sub(rec.at) >= sendStatusTTL {
			delete(s.records, key)
		}
	}
	for len(s.records) > sendStatusLimit {
		var oldest sendKey
		var at time.Time
		for key, rec := range s.records {
			if at.IsZero() || rec.at.Before(at) {
				oldest, at = key, rec.at
			}
		}
		delete(s.records, oldest)
	}
}

func validSendID(id string) bool {
	return id != "" && len(id) <= 200 && strings.TrimSpace(id) == id && !strings.ContainsAny(id, "\x00\r\n")
}

func (s *sendTracker) begin(in SendMessageInput) func(DeliveryReceipt, error) {
	if !validSendID(in.SendID) || (in.SessionID == "" || len(in.SessionID) > 200) {
		return func(DeliveryReceipt, error) {}
	}
	key := sendKey{in.SessionID, in.SendID}
	attempt := &struct{ id byte }{}
	now := time.Now()
	status := SendStatus{SendID: in.SendID, SessionID: in.SessionID, Status: "dispatching", DeliveryID: in.DeliveryID, QueueID: in.QueueID, UpdatedAt: now.UTC().Format(time.RFC3339Nano)}
	s.mu.Lock()
	if s.records == nil {
		s.records = make(map[sendKey]sendRecord)
	}
	s.records[key] = sendRecord{status, now, attempt}
	s.prune(now)
	s.mu.Unlock()
	return func(receipt DeliveryReceipt, err error) {
		now := time.Now()
		status.UpdatedAt = now.UTC().Format(time.RFC3339Nano)
		if receipt.DeliveryID != "" {
			status.DeliveryID = receipt.DeliveryID
		}
		if receipt.QueueID != "" {
			status.QueueID = receipt.QueueID
		}
		status.TurnID, status.TurnNumber = receipt.TurnID, receipt.TurnNumber
		switch {
		case receipt.State == "steered" || err == nil && receipt.State == "started":
			status.Status = "delivered"
		case err == nil && receipt.State == "queued" || errors.Is(err, errSteerMissedTurn):
			status.Status = "queued"
		case err != nil && isDefinitePreAckError(err):
			status.Status = "rejected"
		default:
			status.Status = "ambiguous"
		}
		if err != nil {
			status.Code = mapWSError(err).Code
		}
		s.mu.Lock()
		// Promotion may already have advanced the same send_id before the enqueuer
		// returns. A later attempt owns the record and cannot be overwritten here.
		if current, ok := s.records[key]; ok && current.attempt == attempt {
			s.records[key] = sendRecord{status, now, attempt}
		}
		s.prune(now)
		s.mu.Unlock()
	}
}

func (s *sendTracker) get(sessionID, sendID string) SendStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.prune(time.Now())
	if rec, ok := s.records[sendKey{sessionID, sendID}]; ok {
		return rec.status
	}
	return SendStatus{SendID: sendID, SessionID: sessionID, Status: "unknown"}
}

// GetSendStatus is read-only. Live queue evidence survives tracker eviction and
// restart; completed/rejected attempt metadata is retained only in this Host's
// bounded tracker. After expiry or restart it honestly reports unknown.
func (m *Manager) GetSendStatus(ctx context.Context, sessionID, sendID string) (SendStatus, error) {
	if !validSendID(sendID) {
		return SendStatus{}, fmt.Errorf("%w: send_id must be 1 to 200 bytes without surrounding whitespace or control separators", ErrInvalidArgument)
	}
	if _, err := m.GetSession(ctx, sessionID); err != nil {
		return SendStatus{}, err
	}
	status := m.sends.get(sessionID, sendID)
	if status.Status == "delivered" {
		return status, nil
	}
	// Read metadata only, without hydrating the queue's prompts or attachments.
	var queueID, updatedAt, holdReason string
	err := m.db.Reader().QueryRowContext(ctx, `SELECT id, updated_at, `+queueHoldReasonSQL+`
	 FROM queue_entries WHERE session_id=? AND `+queueSendIDSQL+`=?
	 ORDER BY `+QueueOrderSQL+` LIMIT 1`, sessionID, sendID).Scan(&queueID, &updatedAt, &holdReason)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return SendStatus{}, err
	}
	if err == nil {
		status.QueueID = queueID
		if status.UpdatedAt == "" {
			status.UpdatedAt = updatedAt
		}
		status.Held = holdReason != ""
		switch {
		case status.Status == "ambiguous":
			status.Held = true
		case status.Status == "dispatching", status.Status == "rejected":
		case status.Held:
			status.Status = "held"
		default:
			status.Status = "queued"
		}
		return status, nil
	}
	if status.Status == "queued" || status.Status == "held" {
		status.Status = "unknown"
	}
	return status, nil
}

func (m *Manager) handleSendStatus(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.RawQuery != "" {
		writeDomainError(w, ErrInvalidArgument)
		return
	}
	status, err := m.GetSendStatus(r.Context(), r.PathValue("id"), r.PathValue("sendId"))
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, status)
}
