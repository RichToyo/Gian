package pa

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
)

const cancelStaleOnlyConflictCode = "stale_only_conflict"

// These routes are mounted by RegisterExtraRoutes behind Host desktop and web
// authentication, just like the existing PA activity and task routes.
func (e *Engine) registerLifecycleRoutes(mux *http.ServeMux, prefix string) {
	mux.HandleFunc("GET "+prefix+"/{id}/jobs", func(w http.ResponseWriter, r *http.Request) {
		if _, err := e.GetBot(r.Context(), r.PathValue("id")); err != nil {
			writeError(w, err)
			return
		}
		jobs, err := e.listJobs(r.Context(), r.PathValue("id"), "")
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"jobs": jobs, "stale_after_seconds": int64(e.staleThreshold().Seconds())})
	})
	mux.HandleFunc("GET "+prefix+"/{id}/workers", func(w http.ResponseWriter, r *http.Request) {
		if _, err := e.GetBot(r.Context(), r.PathValue("id")); err != nil {
			writeError(w, err)
			return
		}
		workers, err := e.listAssignments(r.Context(), r.PathValue("id"), "")
		if err != nil {
			writeError(w, err)
			return
		}
		active := []Assignment{}
		sessions := map[string]bool{}
		for _, a := range workers {
			if a.Status == "active" || a.Status == "running" {
				active = append(active, a)
				sessions[a.SessionID] = true
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"workers": active, "activeWorkers": len(sessions)})
	})
	mux.HandleFunc("GET "+prefix+"/{id}/deadlines", e.handleLifecycleDeadlines)
}

func parseCancelJobStaleOnly(r *http.Request) (bool, error) {
	var queryVal bool
	var hasQuery bool
	if values, ok := r.URL.Query()["stale_only"]; ok {
		if len(values) != 1 {
			return false, errors.New("stale_only query parameter must be specified at most once")
		}
		parsed, err := strconv.ParseBool(strings.TrimSpace(values[0]))
		if err != nil {
			return false, errors.New("stale_only query parameter must be a boolean")
		}
		queryVal = parsed
		hasQuery = true
	}

	var bodyVal bool
	var hasBody bool
	if r.Body != nil {
		raw, err := io.ReadAll(io.LimitReader(r.Body, maxHTTPBodyBytes+1))
		if err != nil {
			return false, errors.New("failed to read request body")
		}
		if len(raw) > maxHTTPBodyBytes {
			return false, errors.New("request body too large")
		}
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) > 0 {
			var rawMap map[string]json.RawMessage
			dec := json.NewDecoder(bytes.NewReader(trimmed))
			if err := dec.Decode(&rawMap); err != nil || rawMap == nil {
				return false, errors.New("invalid JSON body")
			}
			var trailing any
			if err := dec.Decode(&trailing); err != io.EOF {
				return false, errors.New("invalid JSON body")
			}
			if rawField, ok := rawMap["stale_only"]; ok {
				var parsed *bool
				if err := json.Unmarshal(rawField, &parsed); err != nil || parsed == nil {
					return false, errors.New("stale_only must be a boolean")
				}
				bodyVal = *parsed
				hasBody = true
			}
		}
	}

	// When both query and JSON body provide stale_only, the explicit JSON body
	// value takes precedence after both inputs pass validation.
	if hasBody {
		return bodyVal, nil
	}
	if hasQuery {
		return queryVal, nil
	}
	return false, nil
}

func (e *Engine) handleCancelJob(w http.ResponseWriter, r *http.Request) {
	staleOnly, err := parseCancelJobStaleOnly(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": err.Error(),
			"code":  "invalid_argument",
		})
		return
	}
	var job Job
	var stopErrors []string
	if staleOnly {
		job, stopErrors, err = e.CancelStaleJob(r.Context(), r.PathValue("id"))
	} else {
		job, stopErrors, err = e.CancelJob(r.Context(), r.PathValue("id"))
	}
	if err != nil {
		if staleOnly && errors.Is(err, ErrConflict) {
			writeJSON(w, http.StatusConflict, map[string]string{
				"error": err.Error(),
				"code":  cancelStaleOnlyConflictCode,
			})
			return
		}
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"job": job, "stopErrors": stopErrors})
}

func (e *Engine) handleLifecycleDeadlines(w http.ResponseWriter, r *http.Request) {
	botID := r.PathValue("id")
	if _, err := e.GetBot(r.Context(), botID); err != nil {
		writeError(w, err)
		return
	}
	if err := e.db.EnsurePALifecycleSchema(r.Context()); err != nil {
		writeError(w, err)
		return
	}
	rows, err := e.db.Reader().QueryContext(r.Context(), `SELECT s.id,s.name,s.status,s.trigger_json,
 COALESCE((SELECT json_extract(ev.payload_json,'$.note') FROM pa_events ev
  WHERE ev.bot_id=s.target_id AND ev.kind='deadline.scheduled'
  AND json_extract(ev.payload_json,'$.timer_id')=s.id
  ORDER BY ev.created_at DESC, ev.rowid DESC LIMIT 1),''),
 COALESCE(l.binding_id,''),COALESCE(l.event_kind,''),COALESCE(l.cancelled_by_event_id,''),COALESCE(l.cancelled_at,'')
 FROM schedules s LEFT JOIN pa_deadline_connector_links l ON l.timer_id=s.id
 WHERE s.target_kind='bot' AND s.target_id=? AND EXISTS(SELECT 1 FROM config c WHERE c.key='schedule.deadline.'||s.id AND c.value='true')
 ORDER BY s.created_at DESC,s.id`, botID)
	if err != nil {
		writeError(w, err)
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	pending := 0
	for rows.Next() {
		var id, name, status, raw, eventNote, binding, kind, event, at string
		if err := rows.Scan(&id, &name, &status, &raw, &eventNote, &binding, &kind, &event, &at); err != nil {
			writeError(w, err)
			return
		}
		var metadata map[string]any
		if err := json.Unmarshal([]byte(raw), &metadata); err != nil {
			writeError(w, err)
			return
		}
		note := strings.TrimSpace(eventNote)
		if note == "" {
			note = strings.TrimSpace(strings.TrimPrefix(name, "Deadline:"))
			if note == "" {
				note = strings.TrimSpace(name)
			}
		}
		out = append(out, map[string]any{
			"timer_id":                       id,
			"note":                           note,
			"status":                         status,
			"metadata":                       metadata,
			"cancel_on_connector_binding_id": binding,
			"cancel_on_event_kind":           kind,
			"cancelled_by_event_id":          event,
			"cancelled_at":                   at,
		})
		if status == "active" || status == "paused" {
			pending++
		}
	}
	if err := rows.Err(); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deadlines": out, "pendingDeadlines": pending})
}
