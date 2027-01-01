package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/systemproxy"
)

var forbiddenProxyLeakTokens = []string{
	"secretuser",
	"secretpass",
	"proxy.internal",
	"8080",
	"socksuser",
	"sockspass",
	"10.99.88.77",
	"1080",
	"pac.corp.internal",
	"8443",
	"proxy.pac",
	"topsecret",
	"http://",
	"https://",
	"socks5://",
	"@",
}

func assertZeroProxyLeakage(t *testing.T, rawBody string) {
	t.Helper()
	lower := strings.ToLower(rawBody)
	for _, token := range forbiddenProxyLeakTokens {
		if strings.Contains(lower, strings.ToLower(token)) {
			t.Fatalf("proxy status response leaked sensitive token %q in body: %s", token, rawBody)
		}
	}

	// Verify exact top-level and nested JSON schema keys.
	var top map[string]any
	if err := json.Unmarshal([]byte(rawBody), &top); err != nil {
		t.Fatalf("decode proxy status JSON: %v (body=%s)", err, rawBody)
	}
	if len(top) != 3 {
		t.Fatalf("expected exactly 3 top-level fields, got %d: %v", len(top), top)
	}
	kindsRaw, ok := top["kinds"].(map[string]any)
	if !ok || len(kindsRaw) != 4 {
		t.Fatalf("expected kinds object with 4 boolean fields, got %v", top["kinds"])
	}
	for _, k := range []string{"http", "https", "socks", "pac"} {
		if _, ok := kindsRaw[k].(bool); !ok {
			t.Fatalf("expected boolean kinds.%s, got %T (%v)", k, kindsRaw[k], kindsRaw[k])
		}
	}
}

func TestProxyStatusAuthEnforcement(t *testing.T) {
	srv, _, _, _ := newTestServer(t, func(c *config.Config) {
		c.DesktopToken = "desktop-tok-proxy-status"
		c.AuthRequired = true
	})

	// 1. Missing Desktop token -> 401 desktop_client_required.
	resp, err := http.Get(srv.URL + "/api/settings/proxy-status")
	if err != nil {
		t.Fatalf("GET unauth: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without desktop token, got %d", resp.StatusCode)
	}

	// 2. Desktop token only (no Web Auth session) -> 401 unauthorized.
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/settings/proxy-status", nil)
	req.Header.Set(httpapi.DesktopTokenHeader, "desktop-tok-proxy-status")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET without web session: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without web session, got %d", resp.StatusCode)
	}

	// 3. Authenticated with Desktop token + Web Auth session -> 200 + Cache-Control: no-store.
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}

	loginReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/auth/login", bytes.NewBufferString(`{"username":"owner","password":"secret-pass"}`))
	loginReq.Header.Set("Content-Type", "application/json")
	loginReq.Header.Set(httpapi.DesktopTokenHeader, "desktop-tok-proxy-status")
	loginResp, err := client.Do(loginReq)
	if err != nil || loginResp.StatusCode != http.StatusOK {
		t.Fatalf("login failed: resp=%v err=%v", loginResp, err)
	}
	loginResp.Body.Close()

	authReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/settings/proxy-status", nil)
	authReq.Header.Set(httpapi.DesktopTokenHeader, "desktop-tok-proxy-status")
	authResp, err := client.Do(authReq)
	if err != nil {
		t.Fatalf("GET authenticated: %v", err)
	}
	bodyBytes, _ := io.ReadAll(authResp.Body)
	authResp.Body.Close()
	if authResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 authenticated, got %d body=%s", authResp.StatusCode, string(bodyBytes))
	}
	if authResp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("expected Cache-Control: no-store, got %q", authResp.Header.Get("Cache-Control"))
	}
	assertZeroProxyLeakage(t, string(bodyBytes))
}

func TestProxyStatusDisabledEnvironmentSystemAndZeroLeakage(t *testing.T) {
	scutilAllWithPAC := `<dictionary> {
 HTTPEnable : 1
 HTTPProxy : proxy.internal
 HTTPPort : 8080
 HTTPSEnable : 1
 HTTPSProxy : proxy.internal
 HTTPSPort : 8080
 SOCKSEnable : 1
 SOCKSProxy : 10.99.88.77
 SOCKSPort : 1080
 ProxyAutoConfigEnable : 1
 ProxyAutoConfigURLString : https://pac.corp.internal:8443/proxy.pac?token=topsecret
 ExceptionsList : <array> {
  0 : proxy.internal
  1 : 10.99.88.77
 }
}`
	scutilDisabled := `<dictionary> {
 HTTPEnable : 0
 HTTPSEnable : 0
 SOCKSEnable : 0
 ProxyAutoConfigEnable : 0
}`

	cases := []struct {
		name     string
		provider func(context.Context) systemproxy.Status
		want     systemproxy.Status
	}{
		{
			name: "disabled",
			provider: func(ctx context.Context) systemproxy.Status {
				return systemproxy.StatusFrom(ctx, nil, func(context.Context) ([]byte, error) {
					return []byte(scutilDisabled), nil
				})
			},
			want: systemproxy.Status{
				Enabled: false,
				Source:  systemproxy.StatusSourceNone,
				Kinds:   systemproxy.StatusKinds{},
			},
		},
		{
			name: "environment overrides with credentials and socks",
			provider: func(ctx context.Context) systemproxy.Status {
				env := []string{
					"HTTP_PROXY=http://secretuser:secretpass@proxy.internal:8080",
					"HTTPS_PROXY=https://secretuser:secretpass@proxy.internal:8080",
					"ALL_PROXY=socks5://socksuser:sockspass@10.99.88.77:1080",
					"NO_PROXY=proxy.internal,10.99.88.77,pac.corp.internal",
				}
				return systemproxy.StatusFrom(ctx, env, func(context.Context) ([]byte, error) {
					return []byte(scutilAllWithPAC), nil
				})
			},
			want: systemproxy.Status{
				Enabled: true,
				Source:  systemproxy.StatusSourceEnvironment,
				Kinds: systemproxy.StatusKinds{
					HTTP:  true,
					HTTPS: true,
					SOCKS: true,
					PAC:   false,
				},
			},
		},
		{
			name: "system discovery with http https socks and pac",
			provider: func(ctx context.Context) systemproxy.Status {
				return systemproxy.StatusFrom(ctx, nil, func(context.Context) ([]byte, error) {
					return []byte(scutilAllWithPAC), nil
				})
			},
			want: systemproxy.Status{
				Enabled: true,
				Source:  systemproxy.StatusSourceSystem,
				Kinds: systemproxy.StatusKinds{
					HTTP:  true,
					HTTPS: true,
					SOCKS: true,
					PAC:   true,
				},
			},
		},
		{
			name: "defensive sanitization clamps unknown source",
			provider: func(context.Context) systemproxy.Status {
				return systemproxy.Status{
					Enabled: true,
					Source:  systemproxy.StatusSource("http://secretuser:secretpass@proxy.internal:8080"),
					Kinds:   systemproxy.StatusKinds{HTTP: true},
				}
			},
			want: systemproxy.Status{
				Enabled: false,
				Source:  systemproxy.StatusSourceNone,
				Kinds:   systemproxy.StatusKinds{},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httpapi.NewHandler(httpapi.ServerDeps{
				Config: config.Config{
					Host:           "127.0.0.1",
					Port:           8990,
					ReleaseVersion: "0.8.8",
				},
				ProxyStatus: tc.provider,
			})
			defer func() { _ = srv.Close() }()

			req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8990/api/settings/proxy-status", nil)
			rec := httptest.NewRecorder()
			srv.ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("GET /api/settings/proxy-status: status=%d body=%s", rec.Code, rec.Body.String())
			}
			if rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("expected Cache-Control: no-store, got %q", rec.Header().Get("Cache-Control"))
			}

			rawBody := rec.Body.String()
			assertZeroProxyLeakage(t, rawBody)

			var got systemproxy.Status
			if err := json.Unmarshal([]byte(rawBody), &got); err != nil {
				t.Fatalf("decode response: %v", err)
			}
			if got != tc.want {
				t.Fatalf("got %+v, want %+v (raw=%s)", got, tc.want, rawBody)
			}
		})
	}
}

func TestProxyStatusDefaultEnvZeroLeakageAndConcurrentRace(t *testing.T) {
	for _, key := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"} {
		t.Setenv(key, "")
	}
	t.Setenv("HTTP_PROXY", "http://secretuser:secretpass@proxy.internal:8080")
	t.Setenv("ALL_PROXY", "socks5://socksuser:sockspass@10.99.88.77:1080")
	t.Setenv("NO_PROXY", "pac.corp.internal:8443")

	srv := httpapi.NewHandler(httpapi.ServerDeps{
		Config: config.Config{
			Host:           "127.0.0.1",
			Port:           8990,
			ReleaseVersion: "0.8.8",
		},
	})
	defer func() { _ = srv.Close() }()

	want := systemproxy.Status{
		Enabled: true,
		Source:  systemproxy.StatusSourceEnvironment,
		Kinds: systemproxy.StatusKinds{
			HTTP:  true,
			HTTPS: false,
			SOCKS: true,
			PAC:   false,
		},
	}

	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8990/api/settings/proxy-status", nil)
			rec := httptest.NewRecorder()
			srv.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Errorf("unexpected status %d: %s", rec.Code, rec.Body.String())
				return
			}
			rawBody := rec.Body.String()
			assertZeroProxyLeakage(t, rawBody)
			var got systemproxy.Status
			if err := json.Unmarshal([]byte(rawBody), &got); err != nil {
				t.Errorf("decode response: %v", err)
				return
			}
			if got != want {
				t.Errorf("got %+v, want %+v", got, want)
			}
		}()
	}
	wg.Wait()
}
