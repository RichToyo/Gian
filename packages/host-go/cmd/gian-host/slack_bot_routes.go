package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
)

// PA owns validation, persistence and response compatibility on both aliases.
// Observe only successful mutations, leaving creation and avatar handling alone.
type slackBotLifecycle interface {
	NoteBotProfile(string, string, *string)
	BotDeleted(context.Context, string, bool) string
}

type botResponse struct {
	http.ResponseWriter
	status int
	bytes.Buffer
}

func (w *botResponse) WriteHeader(status int)      { w.status = status }
func (w *botResponse) Write(b []byte) (int, error) { return w.Buffer.Write(b) }

func registerSlackBotRoutes(mux *http.ServeMux, pa http.Handler, bridge slackBotLifecycle) {
	for _, prefix := range []string{"/api/pa/bots/", "/api/bots/"} {
		mux.HandleFunc("PATCH "+prefix+"{id}", func(w http.ResponseWriter, r *http.Request) {
			var body bytes.Buffer
			r.Body = struct {
				io.Reader
				io.Closer
			}{io.TeeReader(r.Body, &body), r.Body}
			out := &botResponse{ResponseWriter: w, status: http.StatusOK}
			pa.ServeHTTP(out, r)
			if out.status == http.StatusOK {
				var input struct {
					Description *string `json:"description"`
				}
				var result struct{ Bot struct{ ID, Name string } }
				if json.Unmarshal(body.Bytes(), &input) == nil && json.Unmarshal(out.Bytes(), &result) == nil && result.Bot.ID != "" {
					bridge.NoteBotProfile(result.Bot.ID, result.Bot.Name, input.Description)
				}
			}
			w.WriteHeader(out.status)
			_, _ = w.Write(out.Bytes())
		})
		mux.HandleFunc("DELETE "+prefix+"{id}", func(w http.ResponseWriter, r *http.Request) {
			query, err := url.ParseQuery(r.URL.RawQuery)
			opt := query["delete_slack_app"]
			if err != nil || len(opt) > 1 || (len(opt) == 1 && opt[0] != "true" && opt[0] != "false") {
				http.Error(w, "delete_slack_app must be true or false", http.StatusBadRequest)
				return
			}
			out := &botResponse{ResponseWriter: w, status: http.StatusOK}
			pa.ServeHTTP(out, r)
			if out.status == http.StatusOK {
				confirmed := query.Get("delete_slack_app") == "true"
				code := bridge.BotDeleted(r.Context(), r.PathValue("id"), confirmed)
				if code != "" || confirmed {
					result := map[string]any{"ok": true, "deleted": true, "slackAppDeleted": confirmed && code == ""}
					if code != "" {
						result["slackWarning"] = code
					}
					_ = json.NewEncoder(w).Encode(result)
					return
				}
			}
			w.WriteHeader(out.status)
			_, _ = w.Write(out.Bytes())
		})
	}
}
