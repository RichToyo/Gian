package agentlaunch

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"sort"
	"strings"
	"unicode"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

const (
	MaxCustomArgs     = 128
	MaxCustomArgBytes = 16 * 1024
	MaxCustomEnvCount = 128
	MaxEnvKeyLen      = 128
	MaxEnvValueBytes  = 32 * 1024
	CurrentSchemaVer  = 1
)

var envKeyRegex = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)

// PersistedLaunchConfig is stored in agents.launch_json. It NEVER contains
// plaintext secret values — only secret variable names and a monotonic revision
// used to invalidate cached proxy processes on secret rotation.
type PersistedLaunchConfig struct {
	SchemaVersion      int               `json:"schemaVersion"`
	CustomArgs         []string          `json:"customArgs"`
	CustomEnv          map[string]string `json:"customEnv"`
	SecretEnvKeys      []string          `json:"secretEnvKeys"`
	UnsetSecretEnvKeys []string          `json:"unsetSecretEnvKeys,omitempty"` // Storage only; never resolved at launch.
	SecretRevision     int64             `json:"secretRevision,omitempty"`
}

// ValidationIssue describes a single argument or environment validation finding.
type ValidationIssue struct {
	Code     string `json:"code"`
	Severity string `json:"severity"` // "error" or "warning"
	Field    string `json:"field"`    // "customArgs" or "env"
	Index    *int   `json:"index,omitempty"`
	Key      string `json:"key,omitempty"`
	Token    string `json:"token,omitempty"`
	Message  string `json:"message"`
}

// ValidationResult summarizes validation of an agent's launch configuration.
type ValidationResult struct {
	Valid    bool              `json:"valid"`
	Errors   []ValidationIssue `json:"errors"`
	Warnings []ValidationIssue `json:"warnings"`
}

// ParsePersistedConfig decodes agents.launch_json into a normalized config struct.
func ParsePersistedConfig(raw string) PersistedLaunchConfig {
	var parsed PersistedLaunchConfig
	if raw != "" && json.Unmarshal([]byte(raw), &parsed) != nil {
		parsed = PersistedLaunchConfig{}
	}
	return parsed.normalized()
}

func (c PersistedLaunchConfig) normalized() PersistedLaunchConfig {
	norm := PersistedLaunchConfig{
		SchemaVersion:  CurrentSchemaVer,
		CustomArgs:     append([]string{}, c.CustomArgs...),
		CustomEnv:      map[string]string{},
		SecretRevision: c.SecretRevision,
	}
	// Unset takes precedence over stale stored or plain values.
	seen := map[string]bool{}
	uniqueKeys := func(keys []string) []string {
		out := make([]string, 0, len(keys))
		for _, key := range keys {
			k := strings.TrimSpace(key)
			if k != "" && !seen[k] {
				seen[k] = true
				out = append(out, k)
			}
		}
		sort.Strings(out)
		return out
	}
	norm.UnsetSecretEnvKeys = uniqueKeys(c.UnsetSecretEnvKeys)
	norm.SecretEnvKeys = uniqueKeys(c.SecretEnvKeys)
	for k, v := range c.CustomEnv {
		if !seen[k] {
			norm.CustomEnv[k] = v
		}
	}
	return norm
}

// Validate includes placeholder names in the same locks, duplicate and count checks as stored secrets.
func (c PersistedLaunchConfig) Validate(pluginID string) ValidationResult {
	return ValidateLaunchConfig(pluginID, c.CustomArgs, c.CustomEnv, slices.Concat(c.SecretEnvKeys, c.UnsetSecretEnvKeys))
}

// MarshalPersistedConfig encodes cfg deterministically for SQLite persistence.
func MarshalPersistedConfig(cfg PersistedLaunchConfig) (string, error) {
	norm := cfg.normalized()
	if len(norm.CustomArgs) == 0 && len(norm.CustomEnv) == 0 && len(norm.SecretEnvKeys) == 0 && len(norm.UnsetSecretEnvKeys) == 0 && norm.SecretRevision == 0 {
		return "", nil
	}
	b, err := json.Marshal(norm)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// ToWire builds the redacted public DTO for GET responses. Secret values are
// never included.
func (c PersistedLaunchConfig) ToWire(pluginID, secretBackend string) *storage.AgentLaunchConfigWire {
	c = c.normalized()
	rows := make([]storage.AgentLaunchEnvEntryWire, 0, len(c.CustomEnv)+len(c.SecretEnvKeys)+len(c.UnsetSecretEnvKeys))
	for k, v := range c.CustomEnv {
		rows = append(rows, storage.AgentLaunchEnvEntryWire{Key: k, Value: v})
	}
	for _, k := range c.SecretEnvKeys {
		rows = append(rows, storage.AgentLaunchEnvEntryWire{Key: k, Secret: true, HasValue: new(true)})
	}
	for _, k := range c.UnsetSecretEnvKeys {
		rows = append(rows, storage.AgentLaunchEnvEntryWire{Key: k, Secret: true, HasValue: new(false)})
	}
	slices.SortFunc(rows, func(a, b storage.AgentLaunchEnvEntryWire) int {
		return strings.Compare(a.Key, b.Key)
	})

	return &storage.AgentLaunchConfigWire{
		Supported:     SupportsLaunchCustomization(pluginID),
		CustomArgs:    c.CustomArgs,
		Env:           rows,
		CustomEnv:     c.CustomEnv,
		SecretEnvKeys: c.SecretEnvKeys,
		SecretBackend: secretBackend,
	}
}

// ParseArgsText splits shell-style argument text into an argv slice without
// invoking a shell. Unclosed quotes or trailing backslash escapes return a
// structured ValidationIssue.
func ParseArgsText(raw string) ([]string, *ValidationIssue) {
	var args []string
	var cur strings.Builder
	inToken := false
	var quote rune
	escaped := false

	for _, r := range raw {
		if escaped {
			cur.WriteRune(r)
			escaped = false
			inToken = true
			continue
		}
		if quote != 0 {
			if quote == '\'' {
				if r == '\'' {
					quote = 0
				} else {
					cur.WriteRune(r)
				}
				continue
			}
			// Double quote
			if r == '\\' {
				escaped = true
				continue
			}
			if r == '"' {
				quote = 0
				continue
			}
			cur.WriteRune(r)
			continue
		}
		if r == '\\' {
			escaped = true
			inToken = true
			continue
		}
		if r == '\'' || r == '"' {
			quote = r
			inToken = true
			continue
		}
		if unicode.IsSpace(r) {
			if inToken {
				args = append(args, cur.String())
				cur.Reset()
				inToken = false
			}
			continue
		}
		cur.WriteRune(r)
		inToken = true
	}

	if escaped {
		idx := len(args)
		return nil, &ValidationIssue{
			Code:     "INVALID_ESCAPE",
			Severity: "error",
			Field:    "customArgs",
			Index:    &idx,
			Token:    cur.String(),
			Message:  fmt.Sprintf("Trailing escape character in argument %d.", idx+1),
		}
	}
	if quote != 0 {
		idx := len(args)
		return nil, &ValidationIssue{
			Code:     "UNCLOSED_QUOTE",
			Severity: "error",
			Field:    "customArgs",
			Index:    &idx,
			Token:    cur.String(),
			Message:  fmt.Sprintf("Unclosed quote in argument %d.", idx+1),
		}
	}
	if inToken {
		args = append(args, cur.String())
	}
	if args == nil {
		args = []string{}
	}
	return args, nil
}

// ValidateLaunchConfig validates custom arguments and environment variables
// against the provider's launch catalog and security rules.
func ValidateLaunchConfig(pluginID string, customArgs []string, customEnv map[string]string, secretEnvKeys []string) ValidationResult {
	res := ValidationResult{
		Valid:    true,
		Errors:   []ValidationIssue{},
		Warnings: []ValidationIssue{},
	}
	addErr := func(issue ValidationIssue) {
		issue.Severity = "error"
		res.Valid = false
		res.Errors = append(res.Errors, issue)
	}
	addWarn := func(issue ValidationIssue) {
		issue.Severity = "warning"
		res.Warnings = append(res.Warnings, issue)
	}

	cat := CatalogForProvider(pluginID)
	if cat.PluginID == "io.minimax.code" {
		if _, plain := customEnv["MCODE_PROVIDER_API_KEY"]; plain {
			addErr(ValidationIssue{Code: "SECRET_REQUIRED", Field: "env", Key: "MCODE_PROVIDER_API_KEY",
				Message: "Store the MiniMax API key as a secret."})
		}
		if region, set := customEnv["MCODE_REGION"]; set && region != "cn" && region != "global" {
			addErr(ValidationIssue{Code: "INVALID_ENV_VALUE", Field: "env", Key: "MCODE_REGION",
				Message: "MiniMax account region must be cn or global."})
		}
	}
	hasCustomization := len(customArgs) > 0 || len(customEnv) > 0 || len(secretEnvKeys) > 0
	if !cat.Supported && hasCustomization {
		addErr(ValidationIssue{
			Code:    "UNSUPPORTED_PROVIDER",
			Field:   "customArgs",
			Message: fmt.Sprintf("Custom launch arguments and environment are not supported for provider %q yet.", cat.PluginID),
		})
		return res
	}

	// Build lookup tables for locked and suggested args.
	lockedByFlag := make(map[string]LockedArgSpec)
	for _, la := range cat.LockedArgs {
		lockedByFlag[la.Flag] = la
		for _, alias := range la.Aliases {
			lockedByFlag[alias] = la
		}
	}
	suggestedByFlag := make(map[string]SuggestedArgSpec)
	for _, sa := range cat.SuggestedArgs {
		suggestedByFlag[sa.Flag] = sa
		for _, alias := range sa.Aliases {
			suggestedByFlag[alias] = sa
		}
	}

	if len(customArgs) > MaxCustomArgs {
		addErr(ValidationIssue{
			Code:    "INVALID_ARG",
			Field:   "customArgs",
			Message: fmt.Sprintf("Too many custom arguments (%d); maximum is %d.", len(customArgs), MaxCustomArgs),
		})
	}

	// A value may start with a dash ("- Be brief"): only a flag of this agent
	// in its place says that the value is missing.
	isKnownFlag := func(token string) bool {
		name, _, _ := splitFlagToken(token)
		_, locked := lockedByFlag[name]
		_, suggested := suggestedByFlag[name]
		return locked || suggested
	}

	seenNonRepeatable := map[string]bool{}
	for i := 0; i < len(customArgs); i++ {
		arg := customArgs[i]
		idx := i
		if strings.ContainsRune(arg, 0) {
			addErr(ValidationIssue{
				Code:    "INVALID_ARG",
				Field:   "customArgs",
				Index:   &idx,
				Token:   arg,
				Message: fmt.Sprintf("Argument %d contains a NUL byte.", i+1),
			})
			continue
		}
		if len(arg) > MaxCustomArgBytes {
			addErr(ValidationIssue{
				Code:    "INVALID_ARG",
				Field:   "customArgs",
				Index:   &idx,
				Message: fmt.Sprintf("Argument %d exceeds maximum length (%d bytes).", i+1, MaxCustomArgBytes),
			})
			continue
		}
		if strings.TrimSpace(arg) == "" {
			addErr(ValidationIssue{
				Code:    "INVALID_ARG",
				Field:   "customArgs",
				Index:   &idx,
				Message: fmt.Sprintf("Argument %d cannot be empty.", i+1),
			})
			continue
		}
		if hasUnbalancedInlineQuote(arg) {
			addErr(ValidationIssue{
				Code:    "UNCLOSED_QUOTE",
				Field:   "customArgs",
				Index:   &idx,
				Token:   arg,
				Message: fmt.Sprintf("Unclosed quote in argument %d.", i+1),
			})
			continue
		}

		flagName, inlineVal, hasInlineVal := splitFlagToken(arg)

		// Check locked flags (both bare subcommands/flags and --flag=val forms).
		if locked, isLocked := lockedByFlag[flagName]; isLocked {
			if locked.ValueMatch != "" {
				val := inlineVal
				if !hasInlineVal && i+1 < len(customArgs) {
					val = customArgs[i+1]
				}
				if strings.HasPrefix(val, locked.ValueMatch) {
					addErr(ValidationIssue{
						Code:    "LOCKED_ARG",
						Field:   "customArgs",
						Index:   &idx,
						Token:   arg,
						Message: fmt.Sprintf("%s %s is set by Gian. Remove it.", flagName, val),
					})
					if !hasInlineVal && locked.TakesValue && i+1 < len(customArgs) {
						i++
					}
					continue
				}
			} else {
				addErr(ValidationIssue{
					Code:    "LOCKED_ARG",
					Field:   "customArgs",
					Index:   &idx,
					Token:   arg,
					Message: fmt.Sprintf("%s is set by Gian. Remove it.", flagName),
				})
				if !hasInlineVal && locked.TakesValue && i+1 < len(customArgs) && !strings.HasPrefix(customArgs[i+1], "-") {
					i++
				}
				continue
			}
		}

		// Check known suggested flags for missing value or duplicate non-repeatable use.
		if suggested, isKnown := suggestedByFlag[flagName]; isKnown {
			if !suggested.Repeatable {
				canonFlag := suggested.Flag
				if seenNonRepeatable[canonFlag] {
					addWarn(ValidationIssue{
						Code:    "DUPLICATE_ARG",
						Field:   "customArgs",
						Index:   &idx,
						Token:   arg,
						Message: fmt.Sprintf("%s is specified more than once.", flagName),
					})
				}
				seenNonRepeatable[canonFlag] = true
			}
			if suggested.TakesValue && hasInlineVal && strings.TrimSpace(inlineVal) == "" {
				addErr(ValidationIssue{Code: "MISSING_ARG_VALUE", Field: "customArgs", Index: &idx, Token: arg, Message: fmt.Sprintf("%s requires a nonempty value.", flagName)})
			}
			if suggested.TakesValue && !hasInlineVal {
				if i+1 >= len(customArgs) || strings.TrimSpace(customArgs[i+1]) == "" || isKnownFlag(customArgs[i+1]) {
					addErr(ValidationIssue{
						Code:    "MISSING_ARG_VALUE",
						Field:   "customArgs",
						Index:   &idx,
						Token:   arg,
						Message: fmt.Sprintf("%s requires a value.", flagName),
					})
				} else {
					valIdx := i + 1
					if strings.ContainsRune(customArgs[valIdx], 0) {
						addErr(ValidationIssue{
							Code:    "INVALID_ARG",
							Field:   "customArgs",
							Index:   &valIdx,
							Message: fmt.Sprintf("Argument %d contains a NUL byte.", valIdx+1),
						})
					} else if len(customArgs[valIdx]) > MaxCustomArgBytes {
						addErr(ValidationIssue{
							Code:    "INVALID_ARG",
							Field:   "customArgs",
							Index:   &valIdx,
							Message: fmt.Sprintf("Argument %d exceeds maximum length (%d bytes).", valIdx+1, MaxCustomArgBytes),
						})
					} else if hasUnbalancedInlineQuote(customArgs[valIdx]) {
						addErr(ValidationIssue{
							Code:    "UNCLOSED_QUOTE",
							Field:   "customArgs",
							Index:   &valIdx,
							Token:   customArgs[valIdx],
							Message: fmt.Sprintf("Unclosed quote in argument %d.", valIdx+1),
						})
					}
					i++ // consume value token
				}
			}
			continue
		}

		// Unknown flags produce a non-blocking warning so newer CLI flags remain usable.
		if strings.HasPrefix(arg, "-") {
			addWarn(ValidationIssue{
				Code:    "UNKNOWN_FLAG",
				Field:   "customArgs",
				Index:   &idx,
				Token:   flagName,
				Message: fmt.Sprintf("%s is not in Gian's known flag list for %s.", flagName, cat.DisplayName),
			})
		}
	}

	// Validate environment variables (plain + secret keys).
	allKeys := make([]string, 0, len(customEnv)+len(secretEnvKeys))
	secretSeen := make(map[string]bool, len(secretEnvKeys))
	for _, k := range secretEnvKeys {
		if secretSeen[k] {
			addErr(ValidationIssue{
				Code:    "DUPLICATE_ENV_KEY",
				Field:   "env",
				Key:     k,
				Message: fmt.Sprintf("Duplicate environment variable %s.", k),
			})
			continue
		}
		secretSeen[k] = true
		allKeys = append(allKeys, k)
	}
	for k := range customEnv {
		if secretSeen[k] {
			addErr(ValidationIssue{
				Code:    "DUPLICATE_ENV_KEY",
				Field:   "env",
				Key:     k,
				Message: fmt.Sprintf("Environment variable %s cannot be both plain and secret.", k),
			})
			continue
		}
		allKeys = append(allKeys, k)
	}
	sort.Strings(allKeys)

	if len(allKeys) > MaxCustomEnvCount {
		addErr(ValidationIssue{
			Code:    "INVALID_ENV_KEY",
			Field:   "env",
			Message: fmt.Sprintf("Too many environment variables (%d); maximum is %d.", len(allKeys), MaxCustomEnvCount),
		})
	}

	for _, k := range allKeys {
		if !envKeyRegex.MatchString(k) {
			addErr(ValidationIssue{
				Code:    "INVALID_ENV_KEY",
				Field:   "env",
				Key:     k,
				Message: fmt.Sprintf("Invalid environment variable name %q. Use letters, digits, and underscores starting with a letter or underscore.", k),
			})
			continue
		}
		if reason, locked := isLockedEnvKey(cat, k); locked {
			addErr(ValidationIssue{
				Code:    "LOCKED_ENV",
				Field:   "env",
				Key:     k,
				Message: fmt.Sprintf("%s is managed by Gian. Pick another name. (%s)", k, reason),
			})
			continue
		}
		if val, isPlain := customEnv[k]; isPlain {
			if strings.ContainsRune(val, 0) {
				addErr(ValidationIssue{
					Code:    "INVALID_ENV_VALUE",
					Field:   "env",
					Key:     k,
					Message: fmt.Sprintf("Value for %s contains a NUL byte.", k),
				})
			} else if len(val) > MaxEnvValueBytes {
				addErr(ValidationIssue{
					Code:    "INVALID_ENV_VALUE",
					Field:   "env",
					Key:     k,
					Message: fmt.Sprintf("Value for %s exceeds maximum length (%d bytes).", k, MaxEnvValueBytes),
				})
			}
		}
	}

	return res
}

func splitFlagToken(tok string) (flagName, inlineVal string, hasInlineVal bool) {
	if strings.HasPrefix(tok, "-") {
		if idx := strings.IndexByte(tok, '='); idx > 0 {
			return tok[:idx], tok[idx+1:], true
		}
	}
	return tok, "", false
}

func isLockedEnvKey(cat ProviderLaunchCatalog, key string) (string, bool) {
	upper := strings.ToUpper(key)
	for _, spec := range cat.LockedEnv {
		if spec.Prefix {
			if strings.HasPrefix(upper, strings.ToUpper(spec.Key)) {
				return spec.Reason, true
			}
		} else if key == spec.Key {
			return spec.Reason, true
		}
	}
	return "", false
}

// hasUnbalancedInlineQuote detects when a user pasted an unclosed quoted flag
// expression (e.g. `--note "unfinished`) directly as a single argv chip.
func hasUnbalancedInlineQuote(arg string) bool {
	if !strings.HasPrefix(arg, "-") {
		return false
	}
	var quote rune
	escaped := false
	for _, r := range arg {
		if escaped {
			escaped = false
			continue
		}
		if quote != 0 {
			if quote == '"' && r == '\\' {
				escaped = true
				continue
			}
			if r == quote {
				quote = 0
			}
			continue
		}
		if r == '"' || r == '\'' {
			quote = r
		}
	}
	return quote != 0
}
