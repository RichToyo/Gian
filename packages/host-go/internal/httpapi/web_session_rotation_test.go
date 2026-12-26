package httpapi_test

import (
	"net/http"
	"net/http/cookiejar"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func TestWebSessionRotationDisconnectsSocket(t *testing.T) {
	srv, _, _, _ := newTestServer(t, func(c *config.Config) { c.AuthRequired = true })
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	post := func(route, body string) *http.Cookie {
		t.Helper()
		res, err := client.Post(srv.URL+"/api/auth/"+route, "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatalf("%s: %d", route, res.StatusCode)
		}
		for _, c := range res.Cookies() {
			if c.Name == "gian_session" {
				return c
			}
		}
		return nil
	}
	cookie := post("login", `{"username":"owner","password":"secret-pass"}`)
	if cookie == nil {
		t.Fatal("missing login cookie")
	}
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.WriteJSON(map[string]string{"type": "auth", "token": cookie.Value}); err != nil {
		t.Fatal(err)
	}
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var frame struct{ Type string }
	if err := conn.ReadJSON(&frame); err != nil || frame.Type != "auth_ok" {
		t.Fatalf("auth: %s %v", frame.Type, err)
	}
	expired := post("password", `{"current_password":"secret-pass","new_password":"changed"}`)
	if expired == nil || expired.MaxAge >= 0 {
		t.Error("password change did not clear the cookie")
	}
	req, err := http.NewRequest("GET", srv.URL+"/api/auth/ws-token", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(cookie)
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Errorf("old cookie: HTTP %d", res.StatusCode)
	}
	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	for {
		if _, _, err := conn.ReadMessage(); err != nil {
			if !websocket.IsCloseError(err, ws.CloseAuthRequired) {
				t.Fatalf("expected WS revocation: %v", err)
			}
			break
		}
	}
}
