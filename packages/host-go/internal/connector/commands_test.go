package connector_test

import (
	"context"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type listedConnectors struct {
	Bindings []struct {
		connector.Binding
		SendCommand string `json:"send_command"`
		CurlCommand string `json:"curl_command"`
	} `json:"bindings"`
	Limits map[string]int `json:"limits"`
	Usage  map[string]int `json:"usage"`
}

// The commands of the list run as pasted, from a folder and a socket with
// spaces and quotes in their names, and none of them carries the token.
func TestListedCommandsRunAsPasted(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "Gian's data folder")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	socket := filepath.Join("/tmp", "it's a socket "+uuid.NewString()[:8])
	db, err := sqlite.Open(t.Context(), sqlite.Options{Path: filepath.Join(dir, "gian.db"), LogWriter: t.Output()})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Writer().Exec(`INSERT INTO pa_bots (id, name) VALUES ('bot-1', 'Ops')`); err != nil {
		t.Fatal(err)
	}
	waker := &recordingWaker{}
	svc, err := connector.NewService(connector.ServiceOptions{DB: db, DataDir: dir, SocketPath: socket, BotWaker: waker})
	if err != nil {
		t.Fatal(err)
	}
	uds, err := connector.NewUDSServer(svc)
	if err != nil {
		t.Fatal(err)
	}
	if err := uds.Start(); err != nil {
		t.Fatal(err)
	}
	defer uds.Close(context.Background())
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	var p connector.ProvisionResult
	managementJSON(t, mux, "POST", "/api/bots/bot-1/connectors", `{"name":"Builds"}`, 201, &p)
	list := func() (listedConnectors, string) {
		var got listedConnectors
		raw := managementJSON(t, mux, "GET", "/api/bots/bot-1/connectors", "", 200, &got)
		if strings.Contains(raw, "pa1_") {
			t.Fatal("a token in the list")
		}
		return got, raw
	}
	run := func(id, command string) error {
		out, err := exec.Command("/bin/sh", "-c", `printf '{"id":"%s","kind":"build.done","data":{"summary":"Done"}}' '`+id+`' | `+command).CombinedOutput()
		if err != nil {
			t.Logf("%s: %v: %s", id, err, out)
		}
		return err
	}
	got, _ := list()
	send, curl := got.Bindings[0].SendCommand, got.Bindings[0].CurlCommand
	if send == "" || curl == "" || send != p.SendCommand || curl != p.CurlCommand {
		t.Fatalf("send %q, curl %q, new %+v", send, curl, p)
	}
	if run("e-1", send) != nil || run("e-2", curl) != nil {
		t.Fatal("a listed command failed")
	}
	if events := waker.Events(); len(events) != 2 || events[0].EventID != "e-1" || events[1].Data["summary"] != "Done" {
		t.Fatalf("events: %+v", events)
	}
	got, _ = list()
	if got.Usage["events_last_minute"] != 2 || got.Usage["connectors"] != 1 || got.Limits["events_per_minute"] != 12 ||
		got.Limits["connectors"] != 64 || got.Limits["connectors_per_bot"] != 8 || got.Limits["event_bytes"] != 16384 || got.Limits["data_bytes"] != 12000 {
		t.Fatalf("limits %v, usage %v", got.Limits, got.Usage)
	}

	// A new token: the send script goes on, a copied curl command needs copying again.
	managementJSON(t, mux, "POST", "/api/bots/bot-1/connectors/"+p.Binding.ID+"/rotate", "", 200, nil)
	if run("e-3", send) != nil {
		t.Fatal("the send script stopped with the new token")
	}
	if run("e-4", curl) == nil {
		t.Fatal("the old token still works")
	}
	got, _ = list()
	if run("e-5", got.Bindings[0].CurlCommand) != nil {
		t.Fatal("the new curl command failed")
	}

	// Without the files there is nothing to show: no folder, or no token in it.
	files := filepath.Join(dir, "bots", "bot-1", "connectors")
	for _, gone := range []string{filepath.Join(files, p.Binding.ID, got.Bindings[0].CredentialVersion), files} {
		if err := os.RemoveAll(gone); err != nil {
			t.Fatal(err)
		}
		if got, raw := list(); got.Bindings[0].SendCommand != "" || got.Bindings[0].CurlCommand != "" || strings.Contains(raw, "_command") {
			t.Fatalf("commands without files: %s", raw)
		}
	}
}

// Unbinding a bot in the app keeps the bot from binding the name again by
// itself. The owner can.
func TestTheOwnerCanBindAgain(t *testing.T) {
	svc, _, _, _, _, botID, _ := setupConnectorEnv(t)
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)
	path := "/api/pa/bots/" + botID + "/connectors"
	var p connector.ProvisionResult
	managementJSON(t, mux, "POST", path, `{"name":"Builds"}`, 201, &p)
	managementJSON(t, mux, "POST", path+"/"+p.Binding.ID+"/revoke", "", 200, nil)
	if _, err := svc.CreateBinding(t.Context(), botID, connector.CreateBindingRequest{Name: "builds"}); !errors.Is(err, connector.ErrForbidden) {
		t.Fatalf("the bot itself: %v", err)
	}
	managementJSON(t, mux, "POST", path, `{"name":"Builds"}`, 201, &p)
	if b := onlyBinding(t, svc, botID); b.ID != p.Binding.ID {
		t.Fatalf("list: %+v", b)
	}
}
