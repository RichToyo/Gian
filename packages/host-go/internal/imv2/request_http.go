package imv2

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
)

// The public state is about the answer. An ack never ends the S2 turn.
type requestStatus struct {
	ID             string          `json:"id"`
	ConversationID string          `json:"conversation_id"`
	RootID         string          `json:"root_id"`
	MessageID      string          `json:"message_id"`
	BotID          string          `json:"bot_id"`
	Epoch          int             `json:"epoch"`
	State          string          `json:"state"`
	RequestState   parequest.State `json:"request_state"`
	AckState       string          `json:"ack_state"`
	Enforcement    string          `json:"enforcement"`
	Retryable      bool            `json:"retryable"`
	ErrorSummary   string          `json:"error_summary"`
	UpdatedAt      string          `json:"updated_at"`
}

// Read the same snapshot for HTTP and WS, including merged messages whose
// Retry acts on the head. Never expose notice text, turn errors or prompts.
func (q *Requests) statuses(ctx context.Context, filter string, args ...any) ([]requestStatus, error) {
	rows, err := q.opt.DB.Reader().QueryContext(ctx, `
		SELECT r.id, r.conversation_id, r.root_id, r.message_id, r.bot_id,
		       h.epoch, h.state, h.reason, r.ack_state, r.enforcement, max(r.updated_at,h.updated_at) AS changed
		FROM pa_requests r
		JOIN pa_requests h ON h.id = coalesce(r.merged_into,r.id)
		  AND h.bot_id = r.bot_id AND h.conversation_id = r.conversation_id
		JOIN pa_bots b ON b.id = r.bot_id AND b.deleted_at IS NULL
		WHERE r.sender = 'owner' AND `+filter, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []requestStatus{}
	for rows.Next() {
		var s requestStatus
		var reason string
		if err := rows.Scan(&s.ID, &s.ConversationID, &s.RootID, &s.MessageID, &s.BotID,
			&s.Epoch, &s.RequestState, &reason, &s.AckState, &s.Enforcement, &s.UpdatedAt); err != nil {
			return nil, err
		}
		s.State = string(s.RequestState)
		switch s.RequestState {
		case parequest.Queued:
			s.State = "queued"
		case parequest.Running:
			s.State = "running"
		case parequest.Done:
			s.State = "answered"
		case parequest.Failed, parequest.Expired:
			s.Retryable = true
			s.ErrorSummary = whyNot[reason]
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

func (q *Requests) updated(id string, slotOnly bool) {
	if q.rt.wsHub == nil {
		return
	}
	// Do not hold up the S1 grant on a status query for an empty hub.
	// Newly connected clients fetch the durable snapshot over HTTP.
	if hub, ok := q.rt.wsHub.(interface{ ClientCount() int }); ok && hub.ClientCount() == 0 {
		return
	}
	items, err := q.statuses(context.Background(), "(r.id = ? OR r.merged_into = ?)", id, id)
	if err != nil {
		q.warn("request status not read", err)
		return
	}
	for _, item := range items {
		transition := item.State
		if slotOnly {
			transition = "ack_" + item.AckState
		}
		q.rt.broadcast("pa.request.updated", struct {
			Type string `json:"type"`
			requestStatus
			Transition string `json:"transition"`
		}{"pa.request.updated", item, transition})
		q.rt.broadcast("pa:changed", map[string]string{"type": "pa:changed", "bot_id": item.BotID})
	}
}

func (q *Requests) listRequests(w http.ResponseWriter, req *http.Request) {
	query := req.URL.Query()
	limit := 50
	if query.Has("limit") {
		n, err := strconv.Atoi(query.Get("limit"))
		if err != nil || n < 1 || n > im.MaxPageLimit {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid limit"})
			return
		}
		limit = n
	}
	filter := "r.conversation_id = ?"
	args := []any{req.PathValue("id")}
	if query.Has("root_id") {
		filter += " AND r.root_id = ?"
		args = append(args, query.Get("root_id"))
	}
	items, err := q.statuses(req.Context(), filter+" ORDER BY changed DESC, r.rowid DESC LIMIT ?", append(args, limit)...)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not read requests"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"requests": items})
}

func (q *Requests) retryRequest(w http.ResponseWriter, req *http.Request) {
	// The IM guard validates the value when present. Unlike a read, this
	// explicit desktop action also requires exactly one Origin.
	if len(req.Header.Values("Origin")) != 1 || strings.TrimSpace(req.Header.Get("Origin")) == "" {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "desktop_origin_required"})
		return
	}
	var body struct {
		Epoch int `json:"epoch"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil || body.Epoch < 1 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "expected the displayed epoch"})
		return
	}
	q.ReplyToRetry(w, req, body.Epoch)
}

// ReplyToRetry shares authorization, retry and response semantics with the
// original PA endpoint, which also accepts native clients without Origin.
func (q *Requests) ReplyToRetry(w http.ResponseWriter, req *http.Request, epoch int) {
	id := req.PathValue("id")
	r, err := q.Retry(req.Context(), id, epoch)
	switch {
	case errors.Is(err, parequest.ErrNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "request not found"})
	case errors.Is(err, parequest.ErrRefused):
		writeJSON(w, http.StatusConflict, map[string]string{"error": "request cannot be retried"})
	case err != nil:
		q.warn("retry", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not retry request"})
	default:
		writeJSON(w, http.StatusOK, im.RequestInfo{ID: id, Epoch: r.Epoch, State: string(r.State)})
	}
}
