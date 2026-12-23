package im_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func TestOwnerProfileHostPersistence(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatal(err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{Store: store})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	saved, err := svc.PutProfile(ctx, im.OwnerProfile{
		DisplayName: "Cross Device Owner",
		Look:        json.RawMessage(`{"kind":"image","color":"teal","dataUrl":"data:image/png;base64,iVBORw0KGgo="}`),
	})
	if err != nil {
		t.Fatalf("PutProfile: %v", err)
	}
	if !saved.Persisted || saved.SyncState != "pending" {
		t.Fatalf("unexpected save state: %+v", saved)
	}

	saved.Look = json.RawMessage(`{"kind":"letter","color":"teal","dataUrl":"data:image/png;base64,iVBORw0KGgo="}`)
	if _, err := svc.PutProfile(ctx, saved); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.PutProfile(ctx, im.OwnerProfile{Look: json.RawMessage(`{"kind":"letter","color":"teal","dataUrl":"invalid"}`)}); err == nil {
		t.Fatal("accepted an invalid retained upload")
	}
	restarted, err := im.NewService(ctx, im.ServiceOptions{Store: store})
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	loaded, err := restarted.GetProfile(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.DisplayName != saved.DisplayName || string(loaded.Look) != string(saved.Look) || !loaded.Persisted {
		t.Fatalf("profile did not survive restart: %+v", loaded)
	}
}

func TestCompanyProfileAndPublicChannelContracts(t *testing.T) {
	var profileCalled, directoryCalled bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPatch && r.URL.Path == "/v1/members/me":
			profileCalled = true
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
			}
			if body["display_name"] != "Synced Name" {
				t.Errorf("display_name = %v", body["display_name"])
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"member":{"id":"mem_owner","kind":"human","handle":"owner","display_name":"Synced Name","avatar_url":null,"status":"active","owner_member_id":null,"host_device_id":null,"host_label":null,"metadata":{"look":{"kind":"letter","color":"plum"}},"created_at":"2026-01-01T00:00:00.000Z","updated_at":"2026-01-01T00:00:00.000Z","offboarded_at":null}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/channels/discoverable":
			directoryCalled = true
			if r.URL.Query().Get("q") != "ops" {
				t.Errorf("q = %q", r.URL.Query().Get("q"))
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"channels":[]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	client, err := im.NewCompanyClient(im.CompanyClientOptions{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	pair, err := im.GenerateIdentityKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	client.SetCredentials("dev_test", "mem_owner", pair.PrivateKey)
	member, err := client.UpdateProfile(context.Background(), "Synced Name", json.RawMessage(`{"kind":"letter","color":"plum"}`))
	if err != nil || member.DisplayName != "Synced Name" {
		t.Fatalf("UpdateProfile: %+v, %v", member, err)
	}
	if _, err := client.ListDiscoverableChannels(context.Background(), "ops"); err != nil {
		t.Fatal(err)
	}
	if !profileCalled || !directoryCalled {
		t.Fatalf("contracts not called: profile=%v directory=%v", profileCalled, directoryCalled)
	}
}
