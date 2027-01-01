package systemproxy

import (
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestZonedLoopbackBypassesSystemProxy(t *testing.T) {
	for _, key := range []string{"HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"} {
		t.Setenv(key, "")
	}
	resolve := resolveProxy(func(origin string) *url.URL {
		t.Fatalf("loopback sent to system proxy lookup: %s", origin)
		return nil
	})
	req := httptest.NewRequest("GET", "http://[::1%25lo0]:8990/", nil)
	if proxy, err := resolve(req); proxy != nil || err != nil {
		t.Fatalf("expected direct connection: %v, %v", proxy, err)
	}
}

func TestSystemProxy(t *testing.T) {
	for _, key := range []string{"HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"} {
		t.Setenv(key, "")
	}
	want := &url.URL{Scheme: "http", Host: "proxy.example:8080"}
	calls := 0
	lookup := func(origin string) *url.URL {
		calls++
		if origin == "https://excluded.example" {
			return nil
		}
		return want
	}
	resolve := resolveProxy(lookup)
	for _, host := range []string{"localhost", "127.0.0.2", "[::1]", "excluded.example", "excluded.example"} {
		if got, err := resolve(httptest.NewRequest("GET", "https://"+host, nil)); got != nil || err != nil {
			t.Fatalf("expected direct connection for %s", host)
		}
	}
	for _, path := range []string{"/one", "/two"} {
		if got, _ := resolve(httptest.NewRequest("GET", "https://github.com"+path, nil)); got != want {
			t.Fatal("system proxy was ignored")
		}
	}
	if calls != 2 {
		t.Fatalf("expected cached decisions and loopback bypass, got %d lookups", calls)
	}
	t.Setenv("https_proxy", "http://env.example:8080")
	req := httptest.NewRequest("GET", "https://github.com", nil)
	_, _ = resolveProxy(lookup)(req)
	if calls != 2 {
		t.Fatal("explicit environment must bypass system lookup")
	}
}
