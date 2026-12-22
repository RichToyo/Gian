package catalog

import (
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

// Both metadata and verified artifact downloads share the same connection pool.
var catalogTransport = http.DefaultTransport.(*http.Transport).Clone()

type proxyLookup func(origin string) *url.URL

func catalogProxy(lookup proxyLookup) func(*http.Request) (*url.URL, error) {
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
		if strings.EqualFold(host, "localhost") || net.ParseIP(host).IsLoopback() {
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
