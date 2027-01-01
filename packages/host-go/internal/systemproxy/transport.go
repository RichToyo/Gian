package systemproxy

import (
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

var platformLookup proxyLookup

// NewTransport keeps explicit environment proxy precedence and applies both
// NO_PROXY variants to manual macOS settings. Each caller owns its pool.
func NewTransport() *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.Proxy = resolveProxy(platformLookup)
	return t
}

type proxyLookup func(origin string) *url.URL

func resolveProxy(lookup proxyLookup) func(*http.Request) (*url.URL, error) {
	env := environmentMap(os.Environ())
	explicit := hasExplicitProxy(env)
	exceptions := mergeExceptions(env["NO_PROXY"], env["no_proxy"])
	type result struct {
		proxy *url.URL
		until time.Time
	}
	cache := map[string]result{}
	var mu sync.Mutex
	// At most one platform call may remain pending if the OS does not return.
	slot := make(chan struct{}, 1)
	return func(req *http.Request) (*url.URL, error) {
		if bypassProxy(req.URL, exceptions) {
			return nil, nil
		}
		if explicit {
			key := "HTTP_PROXY"
			if req.URL.Scheme == "https" {
				key = "HTTPS_PROXY"
			}
			value := env[key]
			if value == "" {
				value = env[strings.ToLower(key)]
			}
			if value == "" {
				value = env["ALL_PROXY"]
			}
			if value == "" {
				value = env["all_proxy"]
			}
			if value == "" {
				return nil, nil
			}
			if !strings.Contains(value, "://") {
				value = "http://" + value
			}
			parsed, err := url.Parse(value)
			if err != nil || parsed.Hostname() == "" {
				return nil, nil
			}
			return parsed, nil
		}
		if lookup == nil {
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
		var proxy *url.URL
		select {
		case slot <- struct{}{}:
			done := make(chan *url.URL, 1)
			go func() { defer func() { <-slot }(); done <- lookup(origin) }()
			timer := time.NewTimer(discoveryTimeout)
			defer timer.Stop()
			select {
			case proxy = <-done:
			case <-timer.C:
			case <-req.Context().Done():
			}
		default:
		}
		cache[origin] = result{proxy, time.Now().Add(time.Minute)}
		return proxy, nil
	}
}
