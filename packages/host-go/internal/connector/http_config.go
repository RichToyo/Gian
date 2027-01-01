package connector

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

var headerName = regexp.MustCompile("^[!#$%&'*+.^_`|~0-9A-Za-z-]+$")
var sensitiveHeader = regexp.MustCompile(`(?i)(authorization|cookie|token|secret|password|api[-_]?key|credential)`)

func validateHTTP(c *ExternalConnector, values map[string]string) error {
	invalid := func() error {
		return fmt.Errorf("%w: invalid HTTP configuration; credentials require secret_headers", ErrInvalidArgument)
	}
	u, err := url.Parse(c.URL)
	if err != nil || u.Hostname() == "" || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return invalid()
	}
	if c.SecretHeaderKeys == nil {
		keys := map[string]bool{}
		for k := range c.secretHeaderRefs {
			keys[k] = true
		}
		for k := range values {
			keys[k] = true
		}
		c.SecretHeaderKeys = slices.Sorted(maps.Keys(keys))
	}
	if len(c.Headers)+len(c.SecretHeaderKeys) > 128 {
		return invalid()
	}
	seen := map[string]bool{}
	valid := func(key, value string) bool {
		k := strings.ToLower(key)
		if len(key) > 128 || !headerName.MatchString(key) || seen[k] || len(value) > 32768 || strings.ContainsAny(value, "\x00\r\n") {
			return false
		}
		switch k {
		case "host", "connection", "content-length", "transfer-encoding", "upgrade", "te", "trailer", "accept", "content-type", "mcp-session-id", "mcp-protocol-version":
			return false
		}
		seen[k] = true
		return true
	}
	for k, v := range c.Headers {
		if !valid(k, v) || sensitiveHeader.MatchString(k) {
			return invalid()
		}
	}
	for _, k := range c.SecretHeaderKeys {
		if !valid(k, values[k]) || (c.secretHeaderRefs[k] == "" && values[k] == "") {
			return invalid()
		}
	}
	for k, v := range values {
		if v == "" || !slices.Contains(c.SecretHeaderKeys, k) {
			return invalid()
		}
	}
	return nil
}

// ResolveHTTPHeaders resolves opaque Keychain references only at the runtime
// boundary. The configuration blob contains public headers and references only.
// Callers must never serialize the returned map into management responses or logs.
func ResolveHTTPHeaders(ctx context.Context, config string, secrets StdioSecrets) (map[string]string, error) {
	var cfg stdioConfig
	if json.Unmarshal([]byte(config), &cfg) != nil {
		return nil, fmt.Errorf("invalid connector configuration")
	}
	headers := maps.Clone(cfg.Headers)
	if headers == nil {
		headers = map[string]string{}
	}
	ctx, cancel := context.WithTimeout(ctx, testTimeout)
	defer cancel()
	for key, ref := range cfg.SecretHeaderRefs {
		if secrets == nil {
			return nil, errKeychain
		}
		value, ok, err := secrets.Get(ctx, ref, key)
		if err != nil || !ok || value == "" || strings.ContainsAny(value, "\x00\r\n") {
			return nil, errKeychain
		}
		headers[http.CanonicalHeaderKey(key)] = value
	}
	return headers, nil
}

// Reject reflected credentials in every public metadata field, including when
// PATCH retains an existing Keychain reference. Never return the offending value.
func (s *Service) validateHeaderSecrecy(ctx context.Context, c ExternalConnector, values map[string]string) error {
	ctx, cancel := context.WithTimeout(ctx, testTimeout)
	defer cancel()
	public := []string{c.ID, c.Name, c.Description, c.Icon, c.Command, c.URL, c.Cwd}
	public = append(public, c.Args...)
	public = append(public, c.EnvKeys...)
	public = append(public, c.SecretHeaderKeys...)
	public = append(public, c.SecretEnvKeys...)
	for k, v := range c.Headers {
		public = append(public, k, v)
	}
	for k, v := range c.Env {
		public = append(public, k, v)
	}
	keys := map[string]bool{}
	for _, key := range c.SecretHeaderKeys {
		keys[key] = true
	}
	for key := range c.secretHeaderRefs {
		keys[key] = true
	}
	for key := range keys {
		value, changed := values[key]
		if !changed {
			if s.stdio.secrets == nil {
				return errKeychain
			}
			var ok bool
			var err error
			value, ok, err = s.stdio.secrets.Get(ctx, c.secretHeaderRefs[key], key)
			if err != nil || !ok {
				return errKeychain
			}
		}
		candidates := []string{value}
		if changed && c.secretHeaderRefs[key] != "" {
			if s.stdio.secrets == nil {
				return errKeychain
			}
			old, ok, err := s.stdio.secrets.Get(ctx, c.secretHeaderRefs[key], key)
			if err != nil {
				return errKeychain
			}
			if ok && old != "" {
				candidates = append(candidates, old)
			}
		}
		if value == "" {
			return errKeychain
		}
		for _, candidate := range candidates {
			for _, field := range public {
				if strings.Contains(field, candidate) {
					return fmt.Errorf("%w: secret headers cannot be copied into public fields", ErrInvalidArgument)
				}
			}
		}
	}
	return nil
}
