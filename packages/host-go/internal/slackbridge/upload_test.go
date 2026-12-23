package slackbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
)

type uploadTransport func(*http.Request) (*http.Response, error)

func (f uploadTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestUploadTransientFailures(t *testing.T) {
	for _, failure := range []error{io.EOF, io.ErrUnexpectedEOF, syscall.ECONNRESET} {
		t.Run(failure.Error(), func(t *testing.T) {
			var allocated, posted, completed int
			const filename = "Screenshot 2026-12-23 at 10.46.05 AM.png"
			data := []byte{0, 255, 10, 32}
			transport := uploadTransport(func(r *http.Request) (*http.Response, error) {
				defer r.Body.Close()
				var body string
				switch r.URL.Path {
				case "/files.getUploadURLExternal":
					allocated++
					if r.PostFormValue("filename") != filename || r.PostFormValue("length") != "4" {
						t.Error("wrong filename or byte length")
					}
					body = `{"ok":true,"file_id":"F_TEST","upload_url":"https://files.slack.com/upload/v1/example"}`
				case "/upload/v1/example":
					posted++
					got, err := io.ReadAll(r.Body)
					if err != nil || !bytes.Equal(got, data) || r.Method != "POST" || r.ContentLength != int64(len(data)) ||
						r.Header.Get("Content-Type") != "application/octet-stream" || r.Header.Get("Authorization") != "" {
						t.Error("invalid raw upload")
					}
					if posted < 3 {
						return nil, failure
					}
				case "/files.completeUploadExternal":
					completed++
					var payload struct{ Files []struct{ ID, Title string } }
					if json.NewDecoder(r.Body).Decode(&payload) != nil || len(payload.Files) != 1 || payload.Files[0].Title != filename || payload.Files[0].ID != "F_TEST" {
						t.Error("unexpected completion")
					}
					body = `{"ok":true}`
				default:
					t.Fatalf("unexpected path %s", r.URL.Path)
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
			})
			client := NewSlackClient("https://slack.test", "fixture", "", "", &http.Client{Transport: transport})
			id, err := client.UploadFile(t.Context(), "C_TEST", "", "Screenshot 2026-12-23 at 10.46.05\u202fAM.png", data)
			if err != nil || id != "F_TEST" || allocated != 1 || posted != 3 || completed != 1 {
				t.Fatalf("upload: %s %v; calls %d/%d/%d", id, err, allocated, posted, completed)
			}
		})
	}
}

func TestUploadHTTP1Fallback(t *testing.T) {
	var posts atomic.Int32
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		if string(data) != "image" {
			t.Error("missing payload")
		}
		switch posts.Add(1) {
		case 1:
			if r.ProtoMajor != 2 {
				t.Error("expected initial HTTP/2 request")
			}
			// A truncated HTTP/2 response must not count as a completed upload.
			w.Header().Set("Content-Length", "20")
			fmt.Fprint(w, "short")
		case 2:
			if r.Proto != "HTTP/1.1" {
				t.Errorf("wrong retry protocol %s", r.Proto)
			}
			w.WriteHeader(http.StatusServiceUnavailable)
		case 3:
			if r.Proto != "HTTP/1.1" {
				t.Error("lost fallback protocol")
			}
		}
	}))
	server.EnableHTTP2 = true
	server.StartTLS()
	defer server.Close()
	client := NewSlackClient(server.URL, "fixture", "", "", server.Client())
	if err := client.postUpload(t.Context(), server.URL+"/upload/v1/example", []byte("image")); err != nil || posts.Load() != 3 {
		t.Fatalf("posts=%d err=%v", posts.Load(), err)
	}
}

func TestUploadRetryLimits(t *testing.T) {
	for _, tc := range []struct{ status, attempts int }{{400, 1}, {503, 4}, {0, 4}, {200, 1}} {
		ctx, cancel := context.WithCancel(t.Context())
		attempts := 0
		client := &SlackClient{http: &http.Client{Transport: uploadTransport(func(r *http.Request) (*http.Response, error) {
			r.Body.Close()
			attempts++
			if tc.status == 200 {
				cancel()
				return nil, io.EOF
			}
			if tc.status == 0 {
				return nil, syscall.ECONNRESET
			}
			return &http.Response{StatusCode: tc.status, Body: http.NoBody}, nil
		})}}
		err := client.postUpload(ctx, "https://files.slack.com/upload/v1/private", []byte("image"))
		cancel()
		if err == nil || strings.Contains(err.Error(), "private") || attempts != tc.attempts || (tc.status == 200 && !errors.Is(err, context.Canceled)) {
			t.Fatalf("status=%d attempts=%d err=%v", tc.status, attempts, err)
		}
	}
}
