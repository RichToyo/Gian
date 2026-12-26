package systemproxy

import (
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

var platformLookup proxyLookup

// NewTransport keeps environment proxy precedence and uses manual macOS
// settings when available. Each caller owns its connection pool.
func NewTransport() *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	if platformLookup != nil {
		t.Proxy = resolveProxy(platformLookup)
	}
	return t
}

type proxyLookup func(origin string) *url.URL

func resolveProxy(lookup proxyLookup) func(*http.Request) (*url.URL, error) {
	for _, name := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"} {
		if os.Getenv(name) != "" {
			return http.ProxyFromEnvironment
		}
	}
	type result struct {
		proxy *url.URL
		until time.Time
	}
	cache := make(map[string]result)
	var mu sync.Mutex
	return func(req *http.Request) (*url.URL, error) {
		host := strings.TrimSuffix(req.URL.Hostname(), ".")
		ip, _ := netip.ParseAddr(host)
		if strings.EqualFold(host, "localhost") || ip.IsLoopback() {
			return nil, nil
		}
		origin := req.URL.Scheme + "://" + req.URL.Host
		mu.Lock()
		defer mu.Unlock()
		if cached, ok := cache[origin]; ok && time.Now().Before(cached.until) {
			return cached.proxy, nil
		}
		if len(cache) >= 32 {
			clear(cache)
		}
		proxy := lookup(origin)
		cache[origin] = result{proxy, time.Now().Add(time.Minute)}
		return proxy, nil
	}
}
