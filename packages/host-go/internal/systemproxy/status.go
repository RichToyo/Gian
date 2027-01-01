package systemproxy

import (
	"context"
	"os"
	"runtime"
	"strings"
)

// StatusSource identifies where the effective proxy configuration originates.
type StatusSource string

const (
	StatusSourceNone        StatusSource = "none"
	StatusSourceEnvironment StatusSource = "environment"
	StatusSourceSystem      StatusSource = "system"
)

// StatusKinds reports which proxy protocol kinds are active without exposing
// proxy URLs, addresses, ports, credentials, PAC URLs, or exception lists.
type StatusKinds struct {
	HTTP  bool `json:"http"`
	HTTPS bool `json:"https"`
	SOCKS bool `json:"socks"`
	PAC   bool `json:"pac"`
}

// Status is a zero-secret summary of the effective Host proxy configuration.
type Status struct {
	Enabled bool         `json:"enabled"`
	Source  StatusSource `json:"source"`
	Kinds   StatusKinds  `json:"kinds"`
}

// CurrentStatus returns a zero-secret summary of the effective Host proxy
// configuration, honoring explicit environment precedence and bounded macOS
// system proxy discovery.
func CurrentStatus(ctx context.Context) Status {
	return StatusFrom(ctx, os.Environ(), nil)
}

// StatusFrom computes the zero-secret proxy status from base environment entries
// and an optional bounded discovery command (defaults to macOS scutil --proxy).
func StatusFrom(ctx context.Context, base []string, discover func(context.Context) ([]byte, error)) Status {
	env := environmentMap(base)
	if hasExplicitProxy(env) {
		return environmentStatus(env)
	}
	if discover != nil {
		return discoverStatus(ctx, discover)
	}
	if runtime.GOOS != "darwin" {
		return Status{Source: StatusSourceNone}
	}
	return discoverStatus(ctx, runScutil)
}

func discoverStatus(ctx context.Context, run proxyCommand) Status {
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, cancel := context.WithTimeout(ctx, discoveryTimeout)
	defer cancel()
	raw, err := run(ctx)
	if err != nil || ctx.Err() != nil || len(raw) > 64*1024 {
		return Status{Source: StatusSourceNone}
	}
	return parseSystemStatus(string(raw))
}

func environmentStatus(env map[string]string) Status {
	httpVal := firstNonEmpty(env["HTTP_PROXY"], env["http_proxy"])
	httpsVal := firstNonEmpty(env["HTTPS_PROXY"], env["https_proxy"])
	allVal := firstNonEmpty(env["ALL_PROXY"], env["all_proxy"])
	if httpVal == "" && httpsVal == "" && allVal == "" {
		return Status{Source: StatusSourceNone}
	}
	var kinds StatusKinds
	if httpVal != "" {
		kinds.HTTP = true
		if isSocksScheme(httpVal) {
			kinds.SOCKS = true
		}
	}
	if httpsVal != "" {
		kinds.HTTPS = true
		if isSocksScheme(httpsVal) {
			kinds.SOCKS = true
		}
	}
	if allVal != "" {
		if isSocksScheme(allVal) {
			kinds.SOCKS = true
		} else {
			kinds.HTTP = true
			kinds.HTTPS = true
		}
	}
	return Status{
		Enabled: true,
		Source:  StatusSourceEnvironment,
		Kinds:   kinds,
	}
}

func parseSystemStatus(raw string) Status {
	settings, _ := parseScutilOutput(raw)
	var kinds StatusKinds
	if _, _, ok := validScutilProxy(settings, "HTTP"); ok {
		kinds.HTTP = true
	}
	if _, _, ok := validScutilProxy(settings, "HTTPS"); ok {
		kinds.HTTPS = true
	}
	if _, _, ok := validScutilProxy(settings, "SOCKS"); ok {
		kinds.SOCKS = true
	}
	if settings["ProxyAutoConfigEnable"] == "1" &&
		(settings["ProxyAutoConfigURLString"] != "" || settings["ProxyAutoConfigJavaScript"] != "") {
		kinds.PAC = true
	}
	if !kinds.HTTP && !kinds.HTTPS && !kinds.SOCKS && !kinds.PAC {
		return Status{Source: StatusSourceNone}
	}
	return Status{
		Enabled: true,
		Source:  StatusSourceSystem,
		Kinds:   kinds,
	}
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

func isSocksScheme(raw string) bool {
	scheme, _, ok := strings.Cut(strings.TrimSpace(raw), "://")
	if !ok {
		return false
	}
	return strings.HasPrefix(strings.ToLower(scheme), "socks")
}
