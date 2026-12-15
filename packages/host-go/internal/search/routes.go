package search

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
)

// RegisterRoutes mounts the FTS5 search, status, reindex, session find, and session context routes
// matching packages/shared/src/search.ts and packages/web/src/api.ts.
func (s *Service) RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/search", s.handleSearch)
	mux.HandleFunc("GET /api/search/status", s.handleStatus)
	mux.HandleFunc("POST /api/search/reindex", s.handleReindex)
	mux.HandleFunc("GET /api/sessions/{id}/find", s.handleSessionFind)
	mux.HandleFunc("GET /api/sessions/{id}/context", s.handleSessionContext)
}

func parseBoolQueryFlag(raw string) (bool, error) {
	trimmed := strings.TrimSpace(raw)
	switch trimmed {
	case "", "0", "false":
		return false, nil
	case "1", "true":
		return true, nil
	default:
		return false, &ContractError{Code: "invalid_argument", Message: "boolean flag must be 0, 1, true, or false", Status: http.StatusBadRequest}
	}
}

func (s *Service) handleSearch(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	rawTypes := q.Get("types")
	if rawTypes == "" {
		rawTypes = q.Get("kinds")
	}
	var types []string
	if strings.TrimSpace(rawTypes) != "" {
		types = strings.Split(rawTypes, ",")
	}
	includeArchived, err := parseBoolQueryFlag(q.Get("include_archived"))
	if err != nil {
		writeSearchErr(w, err)
		return
	}
	limit := 0
	if rawLimit := strings.TrimSpace(q.Get("limit")); rawLimit != "" {
		parsed, err := strconv.Atoi(rawLimit)
		if err != nil || parsed < 1 || parsed > MaxLimit {
			writeContractError(w, &ContractError{Code: "invalid_argument", Message: "limit must be an integer 1..50", Status: http.StatusBadRequest})
			return
		}
		limit = parsed
	}
	res, err := s.Search(r.Context(), QueryInput{
		Query:           q.Get("q"),
		Types:           types,
		WorkspaceID:     strings.TrimSpace(q.Get("workspace_id")),
		IncludeArchived: includeArchived,
		Limit:           limit,
		Cursor:          strings.TrimSpace(q.Get("cursor")),
	})
	if err != nil {
		writeSearchErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleStatus(w http.ResponseWriter, r *http.Request) {
	res, err := s.Status(r.Context())
	if err != nil {
		writeSearchErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleReindex(w http.ResponseWriter, r *http.Request) {
	report, err := s.ReindexAll(r.Context())
	if err != nil {
		writeSearchErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, report)
}

func (s *Service) handleSessionFind(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit := 0
	if rawLimit := strings.TrimSpace(q.Get("limit")); rawLimit != "" {
		parsed, err := strconv.Atoi(rawLimit)
		if err != nil || parsed < 1 || parsed > MaxLimit {
			writeContractError(w, &ContractError{Code: "invalid_argument", Message: "limit must be an integer 1..50", Status: http.StatusBadRequest})
			return
		}
		limit = parsed
	}
	res, err := s.FindInSession(
		r.Context(),
		r.PathValue("id"),
		q.Get("q"),
		limit,
		strings.TrimSpace(q.Get("cursor")),
	)
	if err != nil {
		writeSearchErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleSessionContext(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	turnNum, err := parseOptionalInt(q.Get("turn"))
	if err != nil {
		writeContractError(w, &ContractError{Code: "invalid_argument", Message: "turn must be a non-negative integer", Status: http.StatusBadRequest})
		return
	}
	before := 1
	if rawBefore := strings.TrimSpace(q.Get("before")); rawBefore != "" {
		v, err := strconv.Atoi(rawBefore)
		if err != nil {
			writeContractError(w, &ContractError{Code: "invalid_argument", Message: "before must be an integer 0..2", Status: http.StatusBadRequest})
			return
		}
		before = v
	}
	after := 1
	if rawAfter := strings.TrimSpace(q.Get("after")); rawAfter != "" {
		v, err := strconv.Atoi(rawAfter)
		if err != nil {
			writeContractError(w, &ContractError{Code: "invalid_argument", Message: "after must be an integer 0..2", Status: http.StatusBadRequest})
			return
		}
		after = v
	}
	res, err := s.ReadContext(r.Context(), ContextRequest{
		SessionID:    r.PathValue("id"),
		DocumentID:   strings.TrimSpace(q.Get("document_id")),
		MessageID:    strings.TrimSpace(q.Get("message_id")),
		TurnID:       strings.TrimSpace(q.Get("turn_id")),
		TurnNumber:   turnNum,
		Before:       before,
		After:        after,
		TextRevision: strings.TrimSpace(q.Get("text_revision")),
	})
	if err != nil {
		writeSearchErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func writeSearchErr(w http.ResponseWriter, err error) {
	var ce *ContractError
	if errors.As(err, &ce) {
		writeContractError(w, ce)
		return
	}
	writeJSON(w, http.StatusInternalServerError, map[string]string{
		"error":   "internal_error",
		"message": "search failed",
	})
}

func writeContractError(w http.ResponseWriter, ce *ContractError) {
	writeJSON(w, ce.Status, map[string]string{
		"error":   ce.Code,
		"message": ce.Message,
	})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
