package connector

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/google/uuid"
)

// StdioSecrets is the subset of the Host Keychain store needed at launch.
type StdioSecrets interface {
	Set(context.Context, string, string, string) error
	Get(context.Context, string, string) (string, bool, error)
	Delete(context.Context, string, string) error
}

type stdioConfig struct {
	Cwd              string            `json:"cwd,omitempty"`
	Env              map[string]string `json:"env,omitempty"`
	SecretRefs       map[string]string `json:"secret_refs,omitempty"`
	Headers          map[string]string `json:"headers,omitempty"`
	SecretHeaderRefs map[string]string `json:"secret_header_refs,omitempty"`
}

var sensitiveEnv = regexp.MustCompile(`(?i)(^|_)(token|secret|password|passwd|api_?key|private_?key|credentials?)($|_)`)

func validateStdio(c *ExternalConnector, values map[string]string) error {
	invalid := func(reason string) error { return fmt.Errorf("%w: %s", ErrInvalidArgument, reason) }
	if c.Command == "" || strings.ContainsRune(c.Command, 0) || (!filepath.IsAbs(c.Command) &&
		(strings.ContainsAny(c.Command, "/ \t\n\r") || c.Command == "." || c.Command == "..")) {
		return invalid("stdio connector requires an executable name or absolute path")
	}
	for _, arg := range c.Args {
		if strings.ContainsRune(arg, 0) {
			return invalid("invalid stdio argument")
		}
	}
	if c.Cwd != "" {
		if !filepath.IsAbs(c.Cwd) {
			return invalid("cwd must be absolute")
		}
		if stat, err := os.Stat(c.Cwd); err != nil || !stat.IsDir() {
			return invalid("cwd must be an existing directory")
		}
	}
	if c.SecretEnvKeys == nil {
		keys := map[string]bool{}
		for key := range c.secretRefs {
			keys[key] = true
		}
		for key := range values {
			keys[key] = true
		}
		c.SecretEnvKeys = slices.Sorted(maps.Keys(keys))
	}
	if len(c.EnvKeys)+len(c.Env)+len(c.SecretEnvKeys) > 128 {
		return invalid("too many environment variables")
	}
	seen := map[string]bool{}
	for _, key := range c.EnvKeys {
		seen[key] = true
	}
	for key, value := range c.Env {
		if !envKey.MatchString(key) || seen[key] || sensitiveEnv.MatchString(key) || c.secretRefs[key] != "" || strings.ContainsRune(value, 0) {
			return invalid("invalid or sensitive plain environment entry; use secret_env for secrets")
		}
		seen[key] = true
	}
	for _, key := range c.SecretEnvKeys {
		if !envKey.MatchString(key) || seen[key] {
			return invalid("invalid or duplicate secret environment key")
		}
		if c.secretRefs[key] == "" && values[key] == "" {
			return invalid("new secret keys require secret_env values")
		}
		seen[key] = true
	}
	for key, value := range values {
		if value == "" || strings.ContainsRune(value, 0) || !slices.Contains(c.SecretEnvKeys, key) {
			return invalid("invalid or undeclared secret_env value")
		}
		for _, public := range c.Env {
			if public == value {
				return invalid("secret_env values cannot be copied into env")
			}
		}
	}
	return nil
}

var errKeychain = probeFailure{reason: "secret_unavailable", text: "connector secret unavailable"}

// Rotate by reference, not in place. A failed SQLite write can discard
// the staged items without ever reading the old values into the API.
func (p *stdioPool) stageSecrets(ctx context.Context, c ExternalConnector, values map[string]string) (map[string]string, error) {
	return p.stageSecretValues(ctx, c.SecretEnvKeys, c.secretRefs, values)
}

func (p *stdioPool) stageSecretValues(ctx context.Context, keys []string, old, values map[string]string) (map[string]string, error) {
	ctx, cancel := context.WithTimeout(ctx, testTimeout)
	defer cancel()
	refs := make(map[string]string, len(keys))
	for _, key := range keys {
		value, changed := values[key]
		if !changed {
			refs[key] = old[key]
			continue
		}
		ref := "mcp:" + uuid.NewString()
		if p.secrets == nil || p.secrets.Set(ctx, ref, key, value) != nil {
			p.retireSecrets(refs, old)
			return nil, errKeychain
		}
		refs[key] = ref
	}
	return refs, nil
}

func (p *stdioPool) retireSecrets(old, keep map[string]string) error {
	if len(old) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()
	var err error
	for key, ref := range old {
		if ref != keep[key] && (p.secrets == nil || p.secrets.Delete(ctx, ref, key) != nil) {
			err = errors.New("connector secret cleanup failed")
		}
	}
	return err
}

// baseEnv is sufficient for common package runners without inheriting
// Host credentials. Legacy env_keys explicitly opt individual names in.
var baseEnv = []string{"PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TMPDIR", "LANG"}

func launchEnv(c ExternalConnector) (env, passed, missing, values []string) {
	env = []string{} // nil would inherit the entire Host environment
	for _, key := range baseEnv {
		if value, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+value)
		}
	}
	for _, key := range c.EnvKeys {
		value, ok := os.LookupEnv(key)
		switch {
		case !ok:
			missing = append(missing, key)
		case slices.Contains(baseEnv, key):
			passed = append(passed, key)
		default:
			env, passed = append(env, key+"="+value), append(passed, key)
			if value != "" && (canBeSecret(value) || sensitiveEnv.MatchString(key)) {
				values = append(values, value)
			}
		}
	}
	for _, key := range slices.Sorted(maps.Keys(c.Env)) {
		env, passed = append(env, key+"="+c.Env[key]), append(passed, key)
	}
	return env, passed, missing, values
}
