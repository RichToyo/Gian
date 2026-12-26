package connector_test

import (
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
)

func TestABindingCanBeChangedWithoutANewToken(t *testing.T) {
	svc, _, waker, _, _, botID, socket := setupConnectorEnv(t)
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)
	client := newUnixClient(socket)
	defer client.CloseIdleConnections()
	path := "/api/pa/bots/" + botID + "/connectors"
	var p, other, gone connector.ProvisionResult
	managementJSON(t, mux, "POST", path, `{"name":"Builds","description":"Old"}`, 201, &p)
	managementJSON(t, mux, "POST", path, `{"name":"Alerts"}`, 201, &other)
	managementJSON(t, mux, "POST", path, `{"name":"Gone"}`, 201, &gone)
	managementJSON(t, mux, "POST", path+"/"+gone.Binding.ID+"/revoke", "", 200, nil)
	one := path + "/" + p.Binding.ID

	var got struct {
		Binding connector.Binding `json:"binding"`
	}
	raw := managementJSON(t, mux, "PATCH", one, `{"name":" Nightly builds ","description":"What the build server says","icon":"wrench","wake":true}`, 200, &got)
	b := got.Binding
	if b.Name != "Nightly builds" || b.Description != "What the build server says" || b.Icon != "wrench" || !b.Wake ||
		b.ID != p.Binding.ID || b.CredentialVersion != p.Binding.CredentialVersion || strings.Contains(raw, p.Token) || strings.Contains(raw, "token") {
		t.Fatalf("after the change: %s", raw)
	}
	// Only what is given changes, and the alias of the route does the same.
	managementJSON(t, mux, "PATCH", strings.Replace(one, "/api/pa/", "/api/", 1), `{"description":""}`, 200, &got)
	if got.Binding.Name != "Nightly builds" || got.Binding.Description != "" || got.Binding.Icon != "wrench" || !got.Binding.Wake {
		t.Fatalf("a part of it: %+v", got.Binding)
	}
	// Its own name in other letters is no conflict.
	managementJSON(t, mux, "PATCH", one, `{"name":"nightly BUILDS"}`, 200, nil)
	list, err := svc.ListBindings(t.Context(), botID)
	if err != nil || len(list) != 2 || list[0].Name != "nightly BUILDS" || list[1].Name != "Alerts" {
		t.Fatalf("stored: %+v, err %v", list, err)
	}

	for name, tc := range map[string]struct {
		path, body string
		status     int
	}{
		"no name":              {one, `{"name":"  "}`, 400},
		"a long name":          {one, `{"name":"` + strings.Repeat("n", 121) + `"}`, 400},
		"a long description":   {one, `{"description":"` + strings.Repeat("d", 4097) + `"}`, 400},
		"a long icon":          {one, `{"icon":"` + strings.Repeat("i", 129) + `"}`, 400},
		"the wrong type":       {one, `{"wake":"yes"}`, 400},
		"nothing":              {one, ``, 400},
		"another's name":       {one, `{"name":"ALERTS"}`, 409},
		"a revoked one":        {path + "/" + gone.Binding.ID, `{"name":"Back"}`, 409},
		"no such connector":    {path + "/no-such", `{"name":"Back"}`, 404},
		"another bot's prefix": {"/api/pa/bots/other/connectors/" + p.Binding.ID, `{"name":"Mine"}`, 404},
	} {
		if raw := managementJSON(t, mux, "PATCH", tc.path, tc.body, tc.status, nil); !strings.Contains(raw, "error") {
			t.Fatalf("%s: %s", name, raw)
		}
	}
	req := httptest.NewRequest("PATCH", one, strings.NewReader(`{"wake":false}`))
	req.Header.Set("Sec-Fetch-Site", "cross-site")
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, req)
	if w.Code != 403 {
		t.Fatalf("from another site: %d", w.Code)
	}

	// The token of before still works, and the event may wake the bot now.
	if _, err := os.Stat(strings.Trim(p.SendCommand, "'")); err != nil {
		t.Fatal(err)
	}
	if got := postEvent(t, client, p.Token, "application/json", `{"id":"e-1","kind":"build","data":{}}`); got != 202 {
		t.Fatalf("the old token gets %d", got)
	}
	if events := waker.Events(); len(events) != 1 || !events[0].Wake {
		t.Fatalf("wake: %+v", events)
	}
}
