package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type botLifecycleProbe struct {
	name, desc string
	deleted    []bool
}

func (p *botLifecycleProbe) NoteBotProfile(id, name string, description *string) {
	p.name = name
	if description != nil {
		p.desc = *description
	}
}
func (p *botLifecycleProbe) BotDeleted(ctx context.Context, id string, confirmed bool) string {
	p.deleted = append(p.deleted, confirmed)
	if confirmed {
		return "missing_scope"
	}
	return ""
}

func TestSlackBotRoutes(t *testing.T) {
	for _, prefix := range []string{"/api/bots/", "/api/pa/bots/"} {
		paMux, mux := http.NewServeMux(), http.NewServeMux()
		p := &botLifecycleProbe{}
		paMux.HandleFunc(prefix+"{id}", func(w http.ResponseWriter, r *http.Request) {
			if r.PathValue("id") != "one" {
				http.NotFound(w, r)
				return
			}
			_, _ = io.Copy(io.Discard, r.Body)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(200)
			if r.Method == "PATCH" {
				fmt.Fprint(w, `{"bot":{"id":"one","name":"Public"},"effective":"next-turn"}`)
				return
			}
			fmt.Fprint(w, `{"ok":true,"deleted":true}`)
		})
		registerSlackBotRoutes(mux, paMux, p)
		call := func(method, path, body string) *httptest.ResponseRecorder {
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, httptest.NewRequest(method, prefix+path, strings.NewReader(body)))
			return rec
		}
		result := call("PATCH", "one", `{"description":"Summary","instructions":"private"}`)
		if p.desc != "Summary" || p.name != "Public" || !strings.Contains(result.Body.String(), "next-turn") {
			t.Fatal("lost public metadata or changed PA response")
		}
		if call("DELETE", "unknown?delete_slack_app=true", "").Code != 404 || len(p.deleted) > 0 {
			t.Fatal("failed local delete reached Slack")
		}
		if call("DELETE", "one?delete_slack_app=true&delete_slack_app=false", "").Code != 400 {
			t.Fatal("ambiguous consent")
		}
		if call("DELETE", "one", "").Code != 200 || len(p.deleted) != 1 || p.deleted[0] {
			t.Fatal("default delete")
		}
		result = call("DELETE", "one?delete_slack_app=true", "")
		if len(p.deleted) != 2 || !p.deleted[1] || !strings.Contains(result.Body.String(), `"slackWarning":"missing_scope"`) {
			t.Fatal("lost opt-in or warning")
		}
	}
}
