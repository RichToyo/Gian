package systemproxy

import (
	"context"
	"net"
	"net/netip"
	"net/url"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const discoveryTimeout = 250 * time.Millisecond

var platformEnvironment = func() map[string]string {
	if runtime.GOOS != "darwin" {
		return nil
	}
	return discoverEnvironment(context.Background(), runScutil)
}

type proxyCommand func(context.Context) ([]byte, error)

func runScutil(ctx context.Context) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "/usr/sbin/scutil", "--proxy")
	cmd.WaitDelay = 50 * time.Millisecond
	return cmd.Output()
}

func discoverEnvironment(ctx context.Context, run proxyCommand) map[string]string {
	ctx, cancel := context.WithTimeout(ctx, discoveryTimeout)
	defer cancel()
	raw, err := run(ctx)
	if err != nil || ctx.Err() != nil || len(raw) > 64*1024 {
		return nil
	}
	return parseSystemEnvironment(string(raw))
}

// Environment supplies defaults without mutating the Host process environment.
// Any explicit proxy in either case disables discovery, including ALL_PROXY.
func Environment(base []string) map[string]string {
	env := environmentMap(base)
	if hasExplicitProxy(env) {
		return nil
	}
	out := platformEnvironment()
	if out == nil {
		return nil
	}
	out["NO_PROXY"] = mergeExceptions(env["NO_PROXY"], env["no_proxy"], out["NO_PROXY"])
	out["no_proxy"] = out["NO_PROXY"]
	return out
}

func environmentMap(base []string) map[string]string {
	out := map[string]string{}
	for _, entry := range base {
		if k, v, ok := strings.Cut(entry, "="); ok {
			out[k] = v
		}
	}
	return out
}
func hasExplicitProxy(env map[string]string) bool {
	for _, k := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"} {
		if env[k] != "" {
			return true
		}
	}
	return false
}
func mergeExceptions(values ...string) string {
	var parts []string
	seen := map[string]bool{}
	for _, value := range values {
		for _, v := range strings.Split(value, ",") {
			v = strings.TrimSpace(v)
			if v != "" && !seen[strings.ToLower(v)] {
				seen[strings.ToLower(v)] = true
				parts = append(parts, v)
			}
		}
	}
	return strings.Join(parts, ",")
}

func parseScutilOutput(raw string) (map[string]string, []string) {
	settings := map[string]string{}
	var exceptions []string
	depth := 0
	exceptionDepth := 0
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "}" {
			if depth == exceptionDepth {
				exceptionDepth = 0
			}
			if depth > 0 {
				depth--
			}
			continue
		}
		if strings.HasSuffix(line, "{") {
			if depth == 1 && strings.HasPrefix(line, "ExceptionsList : <array>") {
				exceptionDepth = depth + 1
			}
			depth++
			continue
		}
		key, value, ok := strings.Cut(line, " : ")
		if !ok {
			continue
		}
		if exceptionDepth != 0 && depth == exceptionDepth {
			value = strings.TrimSpace(value)
			if strings.HasPrefix(value, "*.") {
				value = value[1:]
			}
			if !strings.ContainsAny(value, " \t\r\n@") {
				exceptions = append(exceptions, value)
			}
		} else if depth == 1 {
			settings[key] = strings.TrimSpace(value)
		}
	}
	return settings, exceptions
}

func validScutilProxy(settings map[string]string, prefix string) (string, int, bool) {
	if settings[prefix+"Enable"] != "1" {
		return "", 0, false
	}
	host := settings[prefix+"Proxy"]
	port, err := strconv.Atoi(settings[prefix+"Port"])
	if err != nil || port < 1 || port > 65535 || !validProxyHost(host) {
		return "", 0, false
	}
	return host, port, true
}

func parseSystemEnvironment(raw string) map[string]string {
	settings, exceptions := parseScutilOutput(raw)
	out := map[string]string{}
	for _, pair := range []struct{ setting, env, scheme string }{{"HTTP", "HTTP_PROXY", "http"}, {"HTTPS", "HTTPS_PROXY", "http"}, {"SOCKS", "ALL_PROXY", "socks5"}} {
		host, port, ok := validScutilProxy(settings, pair.setting)
		if !ok {
			continue
		}
		out[pair.env] = pair.scheme + "://" + net.JoinHostPort(host, strconv.Itoa(port))
	}
	if len(out) == 0 {
		return nil
	}
	out["NO_PROXY"] = strings.Join(exceptions, ",")
	return out
}
func validProxyHost(host string) bool {
	if host == "" {
		return false
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return true
	}
	for _, c := range host {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '.' || c == '-') {
			return false
		}
	}
	return true
}

// bypassProxy implements environment exceptions for both explicit and system
// settings: wildcard, hostname suffix, optional port, IP literal and CIDR.
func bypassProxy(target *url.URL, exceptions string) bool {
	host := strings.TrimSuffix(strings.ToLower(target.Hostname()), ".")
	ip, _ := netip.ParseAddr(host)
	if host == "localhost" || ip.IsLoopback() {
		return true
	}
	port := target.Port()
	if port == "" {
		if target.Scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	for _, entry := range strings.Split(exceptions, ",") {
		entry = strings.ToLower(strings.TrimSpace(entry))
		if entry == "*" {
			return true
		}
		if prefix, err := netip.ParsePrefix(entry); err == nil && prefix.Contains(ip) {
			return true
		}
		if h, p, err := net.SplitHostPort(entry); err == nil {
			if p != port {
				continue
			}
			entry = h
		}
		entry = strings.TrimSuffix(entry, ".")
		if strings.HasPrefix(entry, "*.") {
			entry = entry[1:]
		}
		if entry == "" {
			continue
		}
		if addr, err := netip.ParseAddr(strings.Trim(entry, "[]")); err == nil {
			if addr == ip {
				return true
			}
			continue
		}
		if strings.HasPrefix(entry, ".") {
			if strings.HasSuffix(host, entry) {
				return true
			}
		} else if host == entry || strings.HasSuffix(host, "."+entry) {
			return true
		}
	}
	return false
}
