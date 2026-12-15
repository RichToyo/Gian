package schedule

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
)

const maxScheduleBodyBytes = 1 << 20

// RegisterRoutes mounts all /api/schedules/*, /api/schedule-runs/*, and
// /api/schedule-confirmations/* routes (01-ui-desktop-contract.md A7 & PR #24).
func (e *Engine) RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/schedules", e.handleListSchedules)
	mux.HandleFunc("POST /api/schedules", e.handleCreateSchedule)
	mux.HandleFunc("GET /api/schedules/{id}", e.handleGetSchedule)
	mux.HandleFunc("PATCH /api/schedules/{id}", e.handleUpdateSchedule)
	mux.HandleFunc("DELETE /api/schedules/{id}", e.handleDeleteSchedule)
	mux.HandleFunc("GET /api/schedules/{id}/runs", e.handleListRuns)
	mux.HandleFunc("POST /api/schedules/{id}/run", e.handleRunNow)
	mux.HandleFunc("POST /api/schedules/{id}/pause", e.handlePause)
	mux.HandleFunc("POST /api/schedules/{id}/resume", e.handleResume)
	mux.HandleFunc("POST /api/schedules/{id}/archive", e.handleArchive)

	mux.HandleFunc("GET /api/schedule-runs/{id}", e.handleGetRun)

	mux.HandleFunc("GET /api/schedule-confirmations", e.handleListConfirmations)
	mux.HandleFunc("GET /api/schedule-confirmations/{id}", e.handleGetConfirmation)
	mux.HandleFunc("POST /api/schedule-confirmations/{id}/resolve", e.handleResolveConfirmation)
}

func (e *Engine) handleListSchedules(w http.ResponseWriter, r *http.Request) {
	var statuses []string
	if raw := strings.TrimSpace(r.URL.Query().Get("status")); raw != "" {
		for _, part := range strings.Split(raw, ",") {
			if p := strings.TrimSpace(part); p != "" {
				statuses = append(statuses, p)
			}
		}
	}
	list, nextCursor, err := e.List(r.Context(), ListFilter{
		Statuses:         statuses,
		ControlSessionID: strings.TrimSpace(r.URL.Query().Get("control_session_id")),
		Limit:            parseIntQ(r, "limit", 200),
		Cursor:           r.URL.Query().Get("cursor"),
	})
	if err != nil {
		writeErr(w, err)
		return
	}
	var nc any
	if nextCursor != "" {
		nc = nextCursor
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"schedules":   list,
		"next_cursor": nc,
	})
}

func (e *Engine) handleCreateSchedule(w http.ResponseWriter, r *http.Request) {
	var req CreateScheduleRequest
	if err := readJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	idemKey := extractIdempotencyKey(r, req.IdempotencyKey)
	status, payload := e.runRestIdempotent(r.Context(), idemKey, "POST /api/schedules", req, func() (int, any) {
		created, err := e.Create(r.Context(), req)
		if err != nil {
			return errToHTTPStatus(err), scheduleErrorBody(err)
		}
		return http.StatusCreated, created
	})
	writeJSON(w, status, payload)
}

func (e *Engine) handleGetSchedule(w http.ResponseWriter, r *http.Request) {
	sched, err := e.Get(r.Context(), r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, sched)
}

func (e *Engine) handleUpdateSchedule(w http.ResponseWriter, r *http.Request) {
	var req UpdateScheduleRequest
	if err := readJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	id := r.PathValue("id")
	idemKey := extractIdempotencyKey(r, req.IdempotencyKey)
	status, payload := e.runRestIdempotent(r.Context(), idemKey, "PATCH /api/schedules/"+id, req, func() (int, any) {
		updated, err := e.Update(r.Context(), id, req)
		if err != nil {
			return errToHTTPStatus(err), scheduleErrorBody(err)
		}
		return http.StatusOK, updated
	})
	writeJSON(w, status, payload)
}

func (e *Engine) handleDeleteSchedule(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	idemKey := extractIdempotencyKey(r, "")
	status, payload := e.runRestIdempotent(r.Context(), idemKey, "DELETE /api/schedules/"+id, map[string]string{"id": id}, func() (int, any) {
		if err := e.Delete(r.Context(), id); err != nil {
			return errToHTTPStatus(err), scheduleErrorBody(err)
		}
		return http.StatusOK, map[string]bool{"ok": true}
	})
	writeJSON(w, status, payload)
}

func (e *Engine) handleListRuns(w http.ResponseWriter, r *http.Request) {
	runs, nextCursor, err := e.ListRuns(r.Context(), r.PathValue("id"), r.URL.Query().Get("cursor"), parseIntQ(r, "limit", 50))
	if err != nil {
		writeErr(w, err)
		return
	}
	var nc any
	if nextCursor != "" {
		nc = nextCursor
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"runs":        runs,
		"next_cursor": nc,
	})
}

func (e *Engine) handleGetRun(w http.ResponseWriter, r *http.Request) {
	run, err := e.GetRun(r.Context(), r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, run)
}

type actionBody struct {
	ExpectedRevision *int   `json:"expected_revision"`
	IdempotencyKey   string `json:"idempotency_key"`
}

func parseActionBody(r *http.Request) (actionBody, error) {
	var b actionBody
	if r.Body == nil {
		return b, nil
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 4096))
	if err != nil {
		return b, errors.New("failed to read body")
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return b, nil
	}
	if err := json.Unmarshal(raw, &b); err != nil {
		return b, errors.New("invalid JSON body")
	}
	return b, nil
}

func (e *Engine) handleRunNow(w http.ResponseWriter, r *http.Request) {
	body, err := parseActionBody(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	id := r.PathValue("id")
	idemKey := extractIdempotencyKey(r, body.IdempotencyKey)
	status, payload := e.runRestIdempotent(r.Context(), idemKey, "POST /api/schedules/"+id+"/run", map[string]string{"id": id}, func() (int, any) {
		run, err := e.RunNow(r.Context(), id)
		if err != nil {
			return errToHTTPStatus(err), map[string]string{"error": err.Error()}
		}
		return http.StatusOK, map[string]any{"run": run}
	})
	writeJSON(w, status, payload)
}

func (e *Engine) handlePause(w http.ResponseWriter, r *http.Request) {
	body, err := parseActionBody(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	id := r.PathValue("id")
	idemKey := extractIdempotencyKey(r, body.IdempotencyKey)
	status, payload := e.runRestIdempotent(r.Context(), idemKey, "POST /api/schedules/"+id+"/pause", body, func() (int, any) {
		updated, err := e.Pause(r.Context(), id, body.ExpectedRevision)
		if err != nil {
			return errToHTTPStatus(err), scheduleErrorBody(err)
		}
		return http.StatusOK, updated
	})
	writeJSON(w, status, payload)
}

func (e *Engine) handleResume(w http.ResponseWriter, r *http.Request) {
	body, err := parseActionBody(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	id := r.PathValue("id")
	idemKey := extractIdempotencyKey(r, body.IdempotencyKey)
	status, payload := e.runRestIdempotent(r.Context(), idemKey, "POST /api/schedules/"+id+"/resume", body, func() (int, any) {
		updated, err := e.Resume(r.Context(), id, body.ExpectedRevision)
		if err != nil {
			return errToHTTPStatus(err), scheduleErrorBody(err)
		}
		return http.StatusOK, updated
	})
	writeJSON(w, status, payload)
}

func (e *Engine) handleArchive(w http.ResponseWriter, r *http.Request) {
	body, err := parseActionBody(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	id := r.PathValue("id")
	idemKey := extractIdempotencyKey(r, body.IdempotencyKey)
	status, payload := e.runRestIdempotent(r.Context(), idemKey, "POST /api/schedules/"+id+"/archive", body, func() (int, any) {
		updated, err := e.Archive(r.Context(), id, body.ExpectedRevision)
		if err != nil {
			return errToHTTPStatus(err), map[string]string{"error": err.Error()}
		}
		return http.StatusOK, updated
	})
	writeJSON(w, status, payload)
}

func (e *Engine) handleListConfirmations(w http.ResponseWriter, r *http.Request) {
	status := strings.TrimSpace(r.URL.Query().Get("status"))
	if status == "" {
		status = ConfirmationPending
	}
	list, err := e.ListConfirmations(r.Context(), status)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"confirmations": list})
}

func (e *Engine) handleGetConfirmation(w http.ResponseWriter, r *http.Request) {
	conf, err := e.GetConfirmation(r.Context(), r.PathValue("id"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, conf)
}

func (e *Engine) handleResolveConfirmation(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Decision       string             `json:"decision"`
		ExpectedInbox  *AttentionInboxRef `json:"expected_inbox,omitempty"`
		IdempotencyKey string             `json:"idempotency_key,omitempty"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	id := r.PathValue("id")
	idemKey := extractIdempotencyKey(r, body.IdempotencyKey)
	status, payload := e.runRestIdempotent(r.Context(), idemKey, "POST /api/schedule-confirmations/"+id+"/resolve", body, func() (int, any) {
		conf, _, err := e.ResolveConfirmation(r.Context(), id, body.Decision, body.ExpectedInbox)
		if err != nil {
			return errToHTTPStatus(err), map[string]string{"error": err.Error()}
		}
		// P1-13: Return resolved ScheduleConfirmation DTO directly matching TS REST contract.
		return http.StatusOK, conf
	})
	writeJSON(w, status, payload)
}

func extractIdempotencyKey(r *http.Request, bodyKey string) string {
	if h := strings.TrimSpace(r.Header.Get("Idempotency-Key")); h != "" {
		return h
	}
	return strings.TrimSpace(bodyKey)
}

func readJSON(r *http.Request, dst any) error {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxScheduleBodyBytes+1))
	if err != nil {
		return errors.New("failed to read request body")
	}
	if len(raw) > maxScheduleBodyBytes {
		return errors.New("request body too large")
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return errors.New("empty request body")
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return errors.New("invalid JSON body")
	}
	return nil
}

func parseIntQ(r *http.Request, key string, fallback int) int {
	n, err := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get(key)))
	if err != nil {
		return fallback
	}
	return n
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func errToHTTPStatus(err error) int {
	switch {
	case errors.Is(err, ErrNotFound):
		return http.StatusNotFound
	case errors.Is(err, ErrInvalidArgument), errors.Is(err, ErrIntervalTooFrequent):
		return http.StatusBadRequest
	case errors.Is(err, ErrPermissionDenied):
		return http.StatusForbidden
	case errors.Is(err, ErrRevisionConflict), errors.Is(err, ErrConflict), errors.Is(err, ErrConfirmationExpired), errors.Is(err, ErrConfirmationRejected):
		return http.StatusConflict
	default:
		return http.StatusInternalServerError
	}
}

func scheduleErrorBody(err error) map[string]any {
	code := "SCHEDULE_INTERNAL_ERROR"
	retryable := false
	switch {
	case errors.Is(err, ErrNotFound):
		code = "SCHEDULE_NOT_FOUND"
	case errors.Is(err, ErrRevisionConflict):
		code = "SCHEDULE_REVISION_CONFLICT"
	case errors.Is(err, ErrIntervalTooFrequent):
		code = "SCHEDULE_INTERVAL_TOO_FREQUENT"
	case errors.Is(err, ErrInvalidArgument):
		code = "SCHEDULE_INVALID_ARGUMENT"
	case errors.Is(err, ErrPermissionDenied):
		code = "SCHEDULE_FORBIDDEN"
	case errors.Is(err, ErrConflict), errors.Is(err, ErrConfirmationExpired), errors.Is(err, ErrConfirmationRejected):
		code = "SCHEDULE_CONFLICT"
	default:
		retryable = true
	}
	return map[string]any{
		"error": map[string]any{
			"code":      code,
			"message":   err.Error(),
			"retryable": retryable,
		},
	}
}

func writeErr(w http.ResponseWriter, err error) {
	writeJSON(w, errToHTTPStatus(err), scheduleErrorBody(err))
}
