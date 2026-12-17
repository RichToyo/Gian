package im

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

func newSignedAskClient(t *testing.T, handler http.Handler) (*CompanyClient, *httptest.Server) {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	client, err := NewCompanyClient(CompanyClientOptions{BaseURL: server.URL, HTTPClient: server.Client()})
	if err != nil {
		t.Fatal(err)
	}
	_, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	client.SetCredentials("dev", "owner", priv)
	return client, server
}

func TestAsksBridgePublishUsesSignedClient(t *testing.T) {
	var got PublishRemoteAsk
	client, _ := newSignedAskClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/asks" || r.Method != http.MethodPost {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get(HeaderDeviceID) != "dev" || r.Header.Get(HeaderSignature) == "" {
			t.Errorf("request is not signed")
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Error(err)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ask":{"id":"ask-1","status":"pending"}}`))
	}))
	bridge := NewAsksBridge(AsksBridgeOptions{Client: client})
	ask := PublishRemoteAsk{AskID: "ask-1", RecipientID: "owner", SourceMemberID: "bot", Question: "Deploy?", Options: []RemoteAskOption{{ID: "yes", Label: "Yes"}}, ExpiresAt: "2026-12-17T12:00:00Z"}
	if err := bridge.PublishAsk(context.Background(), ask); err != nil {
		t.Fatal(err)
	}
	if got.AskID != ask.AskID || got.Question != ask.Question {
		t.Fatalf("published=%#v", got)
	}
}

func TestAsksBridgePollAnswersAndAcksIncludingLocalRetry(t *testing.T) {
	alreadyAnswered := errors.New("already answered")
	option, text, answeredBy, answeredAt := "yes", "ship it", "owner", "2026-12-17T11:00:00Z"
	var mu sync.Mutex
	var acked []string
	client, _ := newSignedAskClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/asks/pending":
			_, _ = w.Write([]byte(`{"asks":[{"id":"ask-1","status":"awaiting_device","selected_option_id":"yes","answer_text":"ship it","answered_by":"owner","answered_at":"2026-12-17T11:00:00Z"},{"id":"ask-2","status":"awaiting_device","selected_option_id":"no"}]}`))
		case "/v1/asks/ask-1/ack", "/v1/asks/ask-2/ack":
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
			}
			if body["status"] != "answered" {
				t.Errorf("ack body=%v", body)
			}
			mu.Lock()
			acked = append(acked, r.URL.Path)
			mu.Unlock()
			_, _ = w.Write([]byte(`{"ask":{"status":"answered"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	calls := 0
	bridge := NewAsksBridge(AsksBridgeOptions{Client: client, BotID: "local-bot", AnswerAsk: func(_ context.Context, botID, askID, answer, optionID string) error {
		calls++
		if botID != "local-bot" {
			t.Errorf("botID=%q", botID)
		}
		if askID == "ask-1" {
			if answer != text || optionID != option {
				t.Errorf("answer=%q option=%q", answer, optionID)
			}
			return nil
		}
		return alreadyAnswered
	}, IsAlreadyAnswered: func(err error) bool { return errors.Is(err, alreadyAnswered) }})
	if err := bridge.PollAndAckPending(context.Background()); err != nil {
		t.Fatal(err)
	}
	if calls != 2 || len(acked) != 2 {
		t.Fatalf("calls=%d acked=%v", calls, acked)
	}
	if answeredBy == "" || answeredAt == "" {
		t.Fatal("invalid fixture")
	}
}

func TestAsksBridgeStopsBeforeAckOnLocalFailure(t *testing.T) {
	localErr := errors.New("local failure")
	ackCalled := false
	client, _ := newSignedAskClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/v1/asks/pending" {
			_, _ = w.Write([]byte(`{"asks":[{"id":"ask-1","selected_option_id":"yes"}]}`))
			return
		}
		ackCalled = true
		_, _ = w.Write([]byte(`{"ask":{"status":"answered"}}`))
	}))
	bridge := NewAsksBridge(AsksBridgeOptions{Client: client, AnswerAsk: func(context.Context, string, string, string, string) error { return localErr }})
	if err := bridge.PollAndAckPending(context.Background()); !errors.Is(err, localErr) {
		t.Fatalf("err=%v", err)
	}
	if ackCalled {
		t.Fatal("must not ack a failed local answer")
	}
}

func TestAsksBridgeUnconfiguredIsSafeNoOp(t *testing.T) {
	var bridge *AsksBridge
	if err := bridge.PublishAsk(context.Background(), PublishRemoteAsk{}); err != nil {
		t.Fatal(err)
	}
	bridge = NewAsksBridge(AsksBridgeOptions{})
	if err := bridge.PublishAsk(context.Background(), PublishRemoteAsk{}); err != nil {
		t.Fatal(err)
	}
	if err := bridge.PollAndAckPending(context.Background()); err != nil {
		t.Fatal(err)
	}
}
