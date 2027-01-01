package systemproxy

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func clearProxyEnv(t *testing.T) {
	t.Helper()
	for _, key := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"} {
		t.Setenv(key, "")
	}
}
func TestEnvironmentProxyPrecedenceAndExceptions(t *testing.T) {
	clearProxyEnv(t)
	t.Setenv("HTTP_PROXY", "http://user:fixture-password@explicit.test:8181")
	t.Setenv("ALL_PROXY", "socks5://fallback.test:1080")
	t.Setenv("NO_PROXY", "excluded.test,.internal.test,*.wild.test,10.0.0.0/8,service.test:8443")
	t.Setenv("no_proxy", "lower.test")
	var logs bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	defer slog.SetDefault(old)
	resolve := resolveProxy(func(string) *url.URL { t.Fatal("system lookup overrode explicit env"); return nil })
	for _, target := range []string{"http://excluded.test", "https://sub.internal.test", "http://10.1.2.3", "https://service.test:8443", "http://lower.test", "https://sub.wild.test", "http://[::1%25lo0]:80"} {
		if proxy, err := resolve(httptest.NewRequest("GET", target, nil)); err != nil || proxy != nil {
			t.Fatalf("exception ignored for %s", target)
		}
	}
	httpProxy, _ := resolve(httptest.NewRequest("GET", "http://other.test", nil))
	httpsProxy, _ := resolve(httptest.NewRequest("GET", "https://other.test", nil))
	baseDomain, _ := resolve(httptest.NewRequest("GET", "https://wild.test", nil))
	if baseDomain == nil {
		t.Fatal("subdomain wildcard incorrectly bypassed the base domain")
	}
	if httpProxy.Host != "explicit.test:8181" || httpProxy.User == nil || httpsProxy.Host != "fallback.test:1080" {
		t.Fatal("explicit precedence lost")
	}
	if strings.Contains(logs.String(), "fixture-password") {
		t.Fatal("proxy password logged")
	}
	t.Setenv("NO_PROXY", "*")
	if p, _ := resolveProxy(nil)(httptest.NewRequest("GET", "https://other.test", nil)); p != nil {
		t.Fatal("wildcard ignored")
	}
}
func TestSystemProxyNoProxyAndTimeout(t *testing.T) {
	clearProxyEnv(t)
	t.Setenv("NO_PROXY", "excluded.test")
	calls := 0
	resolve := resolveProxy(func(string) *url.URL { calls++; return &url.URL{Scheme: "http", Host: "system.test:8080"} })
	if p, _ := resolve(httptest.NewRequest("GET", "https://excluded.test", nil)); p != nil || calls != 0 {
		t.Fatal("NO_PROXY was ignored")
	}
	if p, _ := resolve(httptest.NewRequest("GET", "https://other.test", nil)); p == nil || calls != 1 {
		t.Fatal("system discovery not used")
	}
	blocked := make(chan struct{})
	defer close(blocked)
	resolve = resolveProxy(func(string) *url.URL { <-blocked; return nil })
	start := time.Now()
	resolve(httptest.NewRequest("GET", "https://one.test", nil))
	resolve(httptest.NewRequest("GET", "https://two.test", nil))
	if time.Since(start) > time.Second {
		t.Fatal("platform lookup blocked requests")
	}
}
func TestScutilEnvironmentAndBoundedDiscovery(t *testing.T) {
	raw := `<dictionary> {
 HTTPEnable : 1
 HTTPProxy : 127.0.0.1
 HTTPPort : 6152
 HTTPSEnable : 1
 HTTPSProxy : proxy.test
 HTTPSPort : 8080
 SOCKSEnable : 1
 SOCKSProxy : ::1
 SOCKSPort : 1080
 ExceptionsList : <array> {
  0 : *.internal.test
  1 : localhost
  2 : 10.0.0.0/8
 }
 __SCOPED__ : <dictionary> {
  en0 : <dictionary> {
   HTTPEnable : 1
   HTTPProxy : scoped.test
   HTTPPort : 9999
  }
 }
 ProxyAutoConfigEnable : 1
 ProxyAutoConfigURLString : https://ignored.test/proxy.pac
}`
	env := parseSystemEnvironment(raw)
	if env["HTTP_PROXY"] != "http://127.0.0.1:6152" || env["HTTPS_PROXY"] != "http://proxy.test:8080" || env["ALL_PROXY"] != "socks5://[::1]:1080" || env["NO_PROXY"] != ".internal.test,localhost,10.0.0.0/8" {
		t.Fatalf("incorrect discovery: %v", env)
	}
	if got := parseSystemEnvironment(strings.Replace(raw, "proxy.test", "user:fixture-password@proxy.test", 1)); got["HTTPS_PROXY"] != "" {
		t.Fatal("credential-bearing host accepted")
	}
	start := time.Now()
	env = discoverEnvironment(t.Context(), func(ctx context.Context) ([]byte, error) { <-ctx.Done(); return nil, ctx.Err() })
	if env != nil || time.Since(start) > time.Second {
		t.Fatal("scutil timeout was not bounded")
	}
	env = discoverEnvironment(t.Context(), func(context.Context) ([]byte, error) { return nil, errors.New("fixture-password") })
	if env != nil {
		t.Fatal("failed discovery must use direct connections")
	}
	old := platformEnvironment
	platformEnvironment = func() map[string]string {
		return map[string]string{"HTTP_PROXY": "http://system.test:8080", "NO_PROXY": ".internal.test"}
	}
	defer func() { platformEnvironment = old }()
	merged := Environment([]string{"NO_PROXY=one.test", "no_proxy=two.test"})
	if merged["NO_PROXY"] != "one.test,two.test,.internal.test" || merged["no_proxy"] != merged["NO_PROXY"] {
		t.Fatal("exception merge failed")
	}
	for _, key := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"} {
		if Environment([]string{key + "=http://explicit.test"}) != nil {
			t.Fatal("explicit child proxy ignored")
		}
	}
}
