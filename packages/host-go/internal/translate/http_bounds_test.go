package translate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

type providerTransport func(*http.Request) (*http.Response, error)

func (f providerTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestProviderHTTPDeadline(t *testing.T) {
	client := &http.Client{Transport: providerTransport(func(r *http.Request) (*http.Response, error) {
		if _, ok := r.Context().Deadline(); !ok {
			t.Error("model lookup reached the transport without a deadline")
		}
		return &http.Response{StatusCode: 503, Body: http.NoBody}, nil
	})}
	p := NewOpenAIProvider("", client)
	_, _ = p.ListModels(context.Background(), "test")
	if client.Timeout != 0 {
		t.Error("constructor modified the caller's client")
	}
	client.Timeout = time.Second
	if NewOpenAIProvider("", client).HTTPClient.Timeout != time.Second {
		t.Error("constructor replaced explicit timeout")
	}
}

type cancelOnRead struct{ cancel context.CancelFunc }

func (b cancelOnRead) Read([]byte) (int, error) {
	b.cancel()
	return 0, context.Canceled
}

func TestProviderHTTPBodyCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	p := NewOpenAIProvider("", &http.Client{Transport: providerTransport(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Body: io.NopCloser(cancelOnRead{cancel})}, nil
	})})
	_, err := p.Translate(ctx, ProviderRequest{APIKey: "test", Sources: []string{"hello"}})
	if !errors.Is(err, ErrRequestCanceled) {
		t.Fatalf("response read after cancellation: got %v, want %v", err, ErrRequestCanceled)
	}
}

func TestTranslationUnavailableErrorRedaction(t *testing.T) {
	for _, cause := range []error{ErrProviderUnavail, ErrKeyStoreUnavail} {
		w := httptest.NewRecorder()
		writeTranslateErr(w, fmt.Errorf("open /private/test/credentials: %w", cause))
		var msg struct{ Error string }
		if w.Code != 503 || json.Unmarshal(w.Body.Bytes(), &msg) != nil || msg.Error != cause.Error() {
			t.Errorf("got %d %s, want only %q", w.Code, w.Body, cause)
		}
	}
}
