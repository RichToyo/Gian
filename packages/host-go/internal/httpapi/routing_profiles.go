package httpapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func registerRoutingProfileRoutes(mux *http.ServeMux, deps ServerDeps) {
	provider, ok := deps.Store.(interface {
		RoutingProfiles() storage.RoutingProfileRepo
	})
	if !ok {
		return
	}
	repo := provider.RoutingProfiles()
	fail := func(w http.ResponseWriter, err error) {
		switch {
		case errors.Is(err, storage.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "agent not found", "code": "not_found"})
		case errors.Is(err, storage.ErrInvalid):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error(), "code": "invalid_argument"})
		default:
			writeInternalError(w, deps.Logger, "routing profiles", err)
		}
	}
	mux.HandleFunc("GET /api/pa/routing-profiles", func(w http.ResponseWriter, r *http.Request) {
		profiles, err := repo.List(r.Context())
		if err != nil {
			fail(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"profiles": profiles})
	})
	mux.HandleFunc("PUT /api/pa/routing-profiles/{agentId}", func(w http.ResponseWriter, r *http.Request) {
		// Decode a replace request over defaults. Reject nulls and read-only fields.
		var fields map[string]json.RawMessage
		if !readJSONBody(w, r, 32<<10, &fields) {
			return
		}
		invalid := func() {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid routing profile payload", "code": "invalid_argument"})
		}
		if fields == nil {
			invalid()
			return
		}
		allowed := map[string]bool{"planLabel": true, "poolWeight": true, "pacingMode": true, "specialties": true, "allowedDifficulties": true, "maxEffort": true, "paDelegationEnabled": true, "exclusionReason": true, "lowWaterRatio": true}
		for key, value := range fields {
			if !allowed[key] || bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
				invalid()
				return
			}
		}
		raw, err := json.Marshal(fields)
		if err != nil {
			invalid()
			return
		}
		p := storage.DefaultRoutingProfile(r.PathValue("agentId"))
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&p); err != nil {
			invalid()
			return
		}
		if decoder.Decode(new(any)) != io.EOF {
			invalid()
			return
		}
		result, err := repo.Put(r.Context(), p)
		if err != nil {
			fail(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"profile": result})
	})
	mux.HandleFunc("DELETE /api/pa/routing-profiles/{agentId}", func(w http.ResponseWriter, r *http.Request) {
		if err := repo.Delete(r.Context(), r.PathValue("agentId")); err != nil {
			fail(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
}
