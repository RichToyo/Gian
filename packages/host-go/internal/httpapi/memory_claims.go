package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pamemory"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

const maxMemoryClaimBodyBytes = 1 << 20

type memoryClaimRecordBody struct {
	Subject           string   `json:"subject"`
	Scope             string   `json:"scope"`
	Kind              string   `json:"kind"`
	Content           string   `json:"content"`
	EffectiveAt       string   `json:"effective_at"`
	KnownAt           string   `json:"known_at"`
	SupersedesClaimID string   `json:"supersedes_claim_id"`
	SourceMsgID       string   `json:"source_msg_id"`
	SourceSessionID   string   `json:"source_session_id"`
	SourcePath        string   `json:"source_path"`
	Confidence        *float64 `json:"confidence"`
}

// registerMemoryClaimRoutes mounts authenticated PA memory claims endpoints
// under both /api/pa/bots/{id}/claims* and /api/bots/{id}/claims*.
func registerMemoryClaimRoutes(mux *http.ServeMux, deps ServerDeps) {
	sqlDB, ok := deps.Store.(*sqlite.DB)
	if !ok || sqlDB == nil {
		return
	}
	store := pamemory.NewStore(sqlDB, pamemory.WithLogger(deps.Logger), pamemory.WithBus(deps.Bus))

	botExists := func(ctx context.Context, botID string) (bool, error) {
		var exists bool
		err := sqlDB.Reader().QueryRowContext(ctx, `
			SELECT EXISTS(SELECT 1 FROM pa_bots WHERE id = ? AND deleted_at IS NULL)
		`, botID).Scan(&exists)
		if errors.Is(err, sql.ErrNoRows) {
			return false, nil
		}
		return exists, err
	}

	handleSearch := func(w http.ResponseWriter, r *http.Request) {
		botID := strings.TrimSpace(r.PathValue("id"))
		if botID == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bot_id is required"})
			return
		}
		exists, err := botExists(r.Context(), botID)
		if err != nil {
			writeInternalError(w, deps.Logger, "pa.claims.check_bot", err)
			return
		}
		if !exists {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "bot not found"})
			return
		}

		q := r.URL.Query()
		limit := 0
		if rawLimit := strings.TrimSpace(q.Get("limit")); rawLimit != "" {
			parsed, pErr := strconv.Atoi(rawLimit)
			if pErr != nil || parsed < 1 || parsed > pamemory.MaxLimit {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "limit must be an integer between 1 and 100"})
				return
			}
			limit = parsed
		}

		includeHistory := false
		if rawHist := strings.TrimSpace(q.Get("include_history")); rawHist != "" {
			parsed, pErr := strconv.ParseBool(rawHist)
			if pErr != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "include_history must be a boolean"})
				return
			}
			includeHistory = parsed
		}

		queryText := q.Get("q")
		if queryText == "" {
			queryText = q.Get("query")
		}

		res, err := store.SearchClaims(r.Context(), pamemory.SearchClaimsInput{
			BotID:          botID,
			Query:          queryText,
			Scope:          q.Get("scope"),
			Kind:           pamemory.ClaimKind(strings.TrimSpace(q.Get("kind"))),
			Subject:        q.Get("subject"),
			Status:         pamemory.ClaimStatus(strings.TrimSpace(q.Get("status"))),
			Limit:          limit,
			IncludeHistory: includeHistory,
			Cursor:         q.Get("cursor"),
		})
		if err != nil {
			writePAMemoryHTTPError(w, deps, "pa.claims.search", err)
			return
		}
		writeJSON(w, http.StatusOK, res)
	}

	handleRecord := func(w http.ResponseWriter, r *http.Request) {
		botID := strings.TrimSpace(r.PathValue("id"))
		if botID == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bot_id is required"})
			return
		}
		exists, err := botExists(r.Context(), botID)
		if err != nil {
			writeInternalError(w, deps.Logger, "pa.claims.check_bot", err)
			return
		}
		if !exists {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "bot not found"})
			return
		}

		var body memoryClaimRecordBody
		if !readJSONBody(w, r, maxMemoryClaimBodyBytes, &body) {
			return
		}
		res, err := store.RecordClaim(r.Context(), pamemory.RecordClaimInput{
			BotID:             botID,
			Subject:           body.Subject,
			Scope:             body.Scope,
			Kind:              pamemory.ClaimKind(strings.TrimSpace(body.Kind)),
			Content:           body.Content,
			EffectiveAt:       body.EffectiveAt,
			KnownAt:           body.KnownAt,
			SupersedesClaimID: body.SupersedesClaimID,
			SourceMsgID:       body.SourceMsgID,
			SourceSessionID:   body.SourceSessionID,
			SourcePath:        body.SourcePath,
			Confidence:        body.Confidence,
		})
		if err != nil {
			writePAMemoryHTTPError(w, deps, "pa.claims.record", err)
			return
		}
		writeJSON(w, http.StatusCreated, res)
	}

	handleForget := func(w http.ResponseWriter, r *http.Request) {
		botID := strings.TrimSpace(r.PathValue("id"))
		claimID := strings.TrimSpace(r.PathValue("claimId"))
		if botID == "" || claimID == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bot_id and claim_id are required"})
			return
		}
		exists, err := botExists(r.Context(), botID)
		if err != nil {
			writeInternalError(w, deps.Logger, "pa.claims.check_bot", err)
			return
		}
		if !exists {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "bot not found"})
			return
		}

		res, err := store.ForgetClaimChain(r.Context(), pamemory.ForgetClaimInput{
			BotID:   botID,
			ClaimID: claimID,
		})
		if err != nil {
			writePAMemoryHTTPError(w, deps, "pa.claims.forget", err)
			return
		}
		writeJSON(w, http.StatusOK, res)
	}

	for _, prefix := range []string{"/api/pa/bots", "/api/bots"} {
		mux.HandleFunc("GET "+prefix+"/{id}/claims", handleSearch)
		mux.HandleFunc("POST "+prefix+"/{id}/claims", handleRecord)
		mux.HandleFunc("POST "+prefix+"/{id}/claims/{claimId}/forget", handleForget)
	}
}

func writePAMemoryHTTPError(w http.ResponseWriter, deps ServerDeps, op string, err error) {
	switch {
	case errors.Is(err, pamemory.ErrInvalidArgument):
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"code":  "invalid_argument",
			"error": strings.TrimPrefix(err.Error(), pamemory.ErrInvalidArgument.Error()+": "),
		})
	case errors.Is(err, pamemory.ErrNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{
			"code":  "not_found",
			"error": strings.TrimPrefix(err.Error(), pamemory.ErrNotFound.Error()+": "),
		})
	case errors.Is(err, pamemory.ErrConflict):
		writeJSON(w, http.StatusConflict, map[string]string{
			"code":  "conflict",
			"error": strings.TrimPrefix(err.Error(), pamemory.ErrConflict.Error()+": "),
		})
	case errors.Is(err, pamemory.ErrPermissionDenied):
		writeJSON(w, http.StatusForbidden, map[string]string{
			"code":  "permission_denied",
			"error": strings.TrimPrefix(err.Error(), pamemory.ErrPermissionDenied.Error()+": "),
		})
	default:
		writeInternalError(w, deps.Logger, op, err)
	}
}
