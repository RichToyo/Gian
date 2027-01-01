package session

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"os"
	"slices"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/agentlaunch"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type agentLaunchEnvPatchEntry struct {
	Key          string  `json:"key"`
	Value        *string `json:"value,omitempty"`
	Secret       bool    `json:"secret"`
	KeepExisting bool    `json:"keepExisting,omitempty"`
	Unset        bool    `json:"unset,omitempty"`
}

type agentLaunchPatchRequest struct {
	CustomArgs          *[]string                  `json:"customArgs,omitempty"`
	CustomArgsText      *string                    `json:"customArgsText,omitempty"`
	CustomEnv           map[string]*string         `json:"customEnv,omitempty"`
	SecretEnv           map[string]*string         `json:"secretEnv,omitempty"`
	RemoveSecretEnvKeys []string                   `json:"removeSecretEnvKeys,omitempty"`
	Env                 []agentLaunchEnvPatchEntry `json:"env,omitempty"`
	HasEnvField         bool                       `json:"-"`
}

func (p *agentLaunchPatchRequest) UnmarshalJSON(data []byte) error {
	type alias agentLaunchPatchRequest
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	var decoded alias
	if err := json.Unmarshal(data, &decoded); err != nil {
		return err
	}
	*p = agentLaunchPatchRequest(decoded)
	if _, ok := raw["env"]; ok {
		p.HasEnvField = true
	}
	return nil
}

func (p *agentLaunchPatchRequest) isEmpty() bool {
	if p == nil {
		return true
	}
	return p.CustomArgs == nil && p.CustomArgsText == nil &&
		p.CustomEnv == nil && p.SecretEnv == nil &&
		len(p.RemoveSecretEnvKeys) == 0 && !p.HasEnvField
}

type preparedLaunchMutation struct {
	nextConfig    agentlaunch.PersistedLaunchConfig
	secretSets    map[string]string
	secretDeletes []string
	validation    agentlaunch.ValidationResult
	changed       bool
}

func prepareLaunchMutation(
	pluginID string,
	current agentlaunch.PersistedLaunchConfig,
	patch *agentLaunchPatchRequest,
) preparedLaunchMutation {
	out := preparedLaunchMutation{
		nextConfig: agentlaunch.PersistedLaunchConfig{
			SchemaVersion:      agentlaunch.CurrentSchemaVer,
			CustomArgs:         slices.Clone(current.CustomArgs),
			CustomEnv:          make(map[string]string, len(current.CustomEnv)),
			SecretEnvKeys:      slices.Clone(current.SecretEnvKeys),
			UnsetSecretEnvKeys: slices.Clone(current.UnsetSecretEnvKeys),
			SecretRevision:     current.SecretRevision,
		},
		secretSets: map[string]string{},
		validation: agentlaunch.ValidationResult{
			Valid:    true,
			Errors:   []agentlaunch.ValidationIssue{},
			Warnings: []agentlaunch.ValidationIssue{},
		},
	}
	if out.nextConfig.CustomArgs == nil {
		out.nextConfig.CustomArgs = []string{}
	}
	if out.nextConfig.SecretEnvKeys == nil {
		out.nextConfig.SecretEnvKeys = []string{}
	}
	for k, v := range current.CustomEnv {
		out.nextConfig.CustomEnv[k] = v
	}

	if patch == nil || patch.isEmpty() {
		out.validation = out.nextConfig.Validate(pluginID)
		return out
	}

	var preErrors []agentlaunch.ValidationIssue

	// 1. Arguments
	if patch.CustomArgsText != nil {
		parsed, issue := agentlaunch.ParseArgsText(*patch.CustomArgsText)
		if issue != nil {
			preErrors = append(preErrors, *issue)
		} else {
			if !slices.Equal(out.nextConfig.CustomArgs, parsed) {
				out.changed = true
			}
			out.nextConfig.CustomArgs = parsed
		}
	} else if patch.CustomArgs != nil {
		nextArgs := slices.Clone(*patch.CustomArgs)
		if nextArgs == nil {
			nextArgs = []string{}
		}
		if !slices.Equal(out.nextConfig.CustomArgs, nextArgs) {
			out.changed = true
		}
		out.nextConfig.CustomArgs = nextArgs
	}

	// A present env array replaces all rows. Map patches only modify named keys.
	stored := map[string]bool{}
	unset := map[string]bool{}
	if !patch.HasEnvField {
		for _, k := range current.SecretEnvKeys {
			stored[k] = true
		}
		for _, k := range current.UnsetSecretEnvKeys {
			unset[k] = true
		}
	}
	setSecret := func(key, value string) {
		delete(out.nextConfig.CustomEnv, key)
		delete(unset, key)
		stored[key] = true
		var msg string
		switch {
		case strings.ContainsRune(value, 0):
			msg = fmt.Sprintf("Value for %s contains a NUL byte.", key)
		case len(value) > agentlaunch.MaxEnvValueBytes:
			msg = fmt.Sprintf("Value for %s exceeds maximum length (%d bytes).", key, agentlaunch.MaxEnvValueBytes)
		default:
			out.secretSets[key] = value
			return
		}
		preErrors = append(preErrors, agentlaunch.ValidationIssue{
			Code: "INVALID_ENV_VALUE", Severity: "error", Field: "env", Key: key, Message: msg,
		})
	}
	if patch.HasEnvField {
		clear(out.nextConfig.CustomEnv)
		seen := map[string]bool{}
		for _, entry := range patch.Env {
			key := strings.TrimSpace(entry.Key)
			if seen[key] {
				preErrors = append(preErrors, agentlaunch.ValidationIssue{
					Code: "DUPLICATE_ENV_KEY", Severity: "error", Field: "env", Key: key,
					Message: fmt.Sprintf("Duplicate environment variable %s.", key),
				})
				continue
			}
			seen[key] = true
			value := ""
			if entry.Value != nil {
				value = *entry.Value
			}
			switch {
			case !entry.Secret:
				out.nextConfig.CustomEnv[key] = value
			case entry.Unset:
				unset[key] = true
			case value != "":
				setSecret(key, value)
			case slices.Contains(current.SecretEnvKeys, key):
				stored[key] = true
			default:
				stored[key] = true // Still validate the key and provider locks.
				preErrors = append(preErrors, agentlaunch.ValidationIssue{
					Code: "INVALID_ENV_VALUE", Severity: "error", Field: "env", Key: key,
					Message: fmt.Sprintf("Secret environment variable %s requires a value.", key),
				})
			}
		}
	} else {
		for k, v := range patch.CustomEnv {
			key := strings.TrimSpace(k)
			if v == nil {
				delete(out.nextConfig.CustomEnv, key)
				continue
			}
			out.nextConfig.CustomEnv[key] = *v
			delete(stored, key)
			delete(unset, key)
		}
		for k, v := range patch.SecretEnv {
			key := strings.TrimSpace(k)
			if v == nil {
				delete(stored, key)
				delete(unset, key)
				continue
			}
			setSecret(key, *v)
		}
	}
	for _, k := range patch.RemoveSecretEnvKeys {
		key := strings.TrimSpace(k)
		delete(unset, key)
		delete(stored, key)
		delete(out.secretSets, key)
	}
	for _, key := range current.SecretEnvKeys {
		if !stored[key] {
			out.secretDeletes = append(out.secretDeletes, key)
		}
	}
	out.nextConfig.SecretEnvKeys = slices.Sorted(maps.Keys(stored))
	out.nextConfig.UnsetSecretEnvKeys = slices.Sorted(maps.Keys(unset))
	out.changed = out.changed || len(out.secretSets) > 0 ||
		!maps.Equal(current.CustomEnv, out.nextConfig.CustomEnv) ||
		!slices.Equal(current.SecretEnvKeys, out.nextConfig.SecretEnvKeys) ||
		!slices.Equal(current.UnsetSecretEnvKeys, out.nextConfig.UnsetSecretEnvKeys)

	valRes := out.nextConfig.Validate(pluginID)
	if len(preErrors) > 0 {
		valRes.Valid = false
		valRes.Errors = append(preErrors, valRes.Errors...)
	}
	out.validation = valRes
	if len(out.secretSets) > 0 || len(out.secretDeletes) > 0 {
		out.nextConfig.SecretRevision++
	}
	return out
}

func (m *Manager) applyLaunchSecretMutation(ctx context.Context, agentID string, prep preparedLaunchMutation) error {
	if len(prep.secretSets) == 0 && len(prep.secretDeletes) == 0 {
		return nil
	}
	if m.secretStore == nil {
		return fmt.Errorf("%w: secret storage is unavailable", ErrInvalidArgument)
	}
	for k, v := range prep.secretSets {
		if err := m.secretStore.Set(ctx, agentID, k, v); err != nil {
			return fmt.Errorf("store secret env %q: %w", k, err)
		}
	}
	for _, k := range prep.secretDeletes {
		if err := m.secretStore.Delete(ctx, agentID, k); err != nil {
			return fmt.Errorf("delete secret env %q: %w", k, err)
		}
	}
	return nil
}

func (m *Manager) secretStoreBackend() string {
	if m.secretStore == nil {
		return ""
	}
	return m.secretStore.Backend()
}

func runtimeInstalledAt(ag storage.Agent, active func(string) (*catalog.ManagedRuntimeGeneration, error)) *string {
	if ExtractAgentCustomRuntimePath(ag.RuntimeJSON) != "" {
		return nil
	}
	// ActiveRuntimeForPlugin verifies the generation on disk, including the RFC3339 timestamp.
	gen, err := active(proxy.CanonicalProviderID(ag.PluginID))
	if err != nil || gen == nil || gen.Runtime == nil || gen.Runtime.EntryPath == "" || gen.InstalledAt == "" {
		return nil
	}
	return &gen.InstalledAt
}

func writeLaunchValidationError(w http.ResponseWriter, val agentlaunch.ValidationResult) {
	msg := "invalid launch configuration"
	if len(val.Errors) > 0 {
		msg = val.Errors[0].Message
	}
	writeJSON(w, http.StatusBadRequest, map[string]any{
		"error":      msg,
		"validation": val,
	})
}

func (m *Manager) resolveAgentHomeEffective(ag storage.Agent) (agentHome, userHome string) {
	userHome, _ = os.UserHomeDir()
	agentHome = strings.TrimSpace(ag.HomePath)
	if agentHome == "" && userHome != "" {
		agentHome = proxy.DefaultProviderHomePath(ag.PluginID, userHome)
	}
	return agentHome, userHome
}

func (m *Manager) resolveAgentRuntimeKindAndPath(ctx context.Context, ag storage.Agent, overrideRT *agentRuntimeBindingRequest) (kind, path string) {
	if overrideRT != nil {
		k := strings.TrimSpace(overrideRT.Kind)
		if k == "custom" {
			return "custom", strings.TrimSpace(overrideRT.Path)
		}
		if k == "managed" {
			p, _ := m.pluginRuntimeBin(ctx, ag.PluginID, true)
			return "managed", p
		}
	}
	if custom := ExtractAgentCustomRuntimePath(ag.RuntimeJSON); custom != "" {
		return "custom", custom
	}
	p, _ := m.pluginRuntimeBin(ctx, ag.PluginID, true)
	return "managed", p
}

// ---- HTTP Handlers (BE-1 B1-B7 & BE-2) ----

func (m *Manager) handleListLaunchCatalogs(w http.ResponseWriter, r *http.Request) {
	catalogs := agentlaunch.AllSupportedCatalogs()
	byPlugin := make(map[string]agentlaunch.ProviderLaunchCatalog, len(catalogs))
	for _, c := range catalogs {
		byPlugin[c.PluginID] = c
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"catalogs": catalogs,
		"byPlugin": byPlugin,
	})
}

func (m *Manager) handleGetProxyLaunchCatalog(w http.ResponseWriter, r *http.Request) {
	pluginID := proxy.CanonicalProviderID(r.PathValue("pluginId"))
	if pluginID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "pluginId is required"})
		return
	}
	writeJSON(w, http.StatusOK, agentlaunch.CatalogForProvider(pluginID))
}

func (m *Manager) handleGetAgentImpact(w http.ResponseWriter, r *http.Request) {
	agID := r.PathValue("id")
	if _, err := m.db.Agents().Get(r.Context(), agID); err != nil {
		writeDomainError(w, err)
		return
	}
	ids, err := m.ActiveAgentSessionIDs(r.Context(), agID)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"agentId":             agID,
		"runningSessionCount": len(ids),
		"runningSessionIds":   ids,
	})
}

func (m *Manager) handleGetAgentLaunch(w http.ResponseWriter, r *http.Request) {
	ag, err := m.db.Agents().Get(r.Context(), r.PathValue("id"))
	if err != nil {
		writeDomainError(w, err)
		return
	}
	cfg := agentlaunch.ParsePersistedConfig(ag.LaunchJSON)
	var installedAt *string
	if m.catalogMgr != nil {
		installedAt = runtimeInstalledAt(ag, m.catalogMgr.ActiveRuntimeForPlugin)
	}
	ids, _ := m.ActiveAgentSessionIDs(r.Context(), ag.ID)
	if ids == nil {
		ids = []string{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"agentId":             ag.ID,
		"pluginId":            proxy.CanonicalProviderID(ag.PluginID),
		"launch":              cfg.ToWire(ag.PluginID, m.secretStoreBackend()),
		"runtimeInstalledAt":  installedAt,
		"catalog":             agentlaunch.CatalogForProvider(ag.PluginID),
		"runningSessionCount": len(ids),
		"runningSessionIds":   ids,
	})
}

func (m *Manager) handlePutAgentLaunch(w http.ResponseWriter, r *http.Request) {
	agID := r.PathValue("id")
	unlockAgent := m.lockAgentOp(agID)
	defer unlockAgent()

	existing, err := m.db.Agents().Get(r.Context(), agID)
	if err != nil {
		writeDomainError(w, err)
		return
	}

	var rawMap map[string]json.RawMessage
	if err := decodeJSON(r, &rawMap); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	var restartSessions *bool
	if raw, ok := rawMap["restartSessions"]; ok {
		if err := json.Unmarshal(raw, &restartSessions); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
	}
	// Decode the patch separately: embedding it promotes its custom UnmarshalJSON
	// and silently consumes the wrapper's restartSessions and launch fields.
	rawPatch := rawMap["launch"]
	if rawPatch == nil || string(rawPatch) == "null" {
		rawPatch, _ = json.Marshal(rawMap)
	}
	var patch agentLaunchPatchRequest
	if err := json.Unmarshal(rawPatch, &patch); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	curLaunch := agentlaunch.ParsePersistedConfig(existing.LaunchJSON)
	prep := prepareLaunchMutation(existing.PluginID, curLaunch, &patch)
	if !prep.validation.Valid {
		writeLaunchValidationError(w, prep.validation)
		return
	}

	marshaled, err := agentlaunch.MarshalPersistedConfig(prep.nextConfig)
	if err != nil {
		writeDomainError(w, err)
		return
	}

	if err := m.applyLaunchSecretMutation(r.Context(), agID, prep); err != nil {
		writeDomainError(w, err)
		return
	}

	existing.LaunchJSON = marshaled
	shouldRestart := restartSessions == nil || *restartSessions
	stoppedIDs := []string{}
	if prep.changed && shouldRestart {
		ids, sErr := m.StopAgentClientsWithReport(r.Context(), agID)
		if sErr != nil {
			writeDomainError(w, sErr)
			return
		}
		stoppedIDs = ids
	}

	updated, err := m.db.Agents().Update(r.Context(), existing)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	m.isolatedAgentChange()
	status := m.agentToWire(r.Context(), updated)
	writeJSON(w, http.StatusOK, agentMutationResponse{
		UserAgentStatusWire: status,
		Agent:               status,
		StoppedSessions:     len(stoppedIDs),
		StoppedSessionIDs:   stoppedIDs,
	})
}

func (m *Manager) handleLaunchPreview(w http.ResponseWriter, r *http.Request) {
	ag, err := m.db.Agents().Get(r.Context(), r.PathValue("id"))
	if err != nil {
		writeDomainError(w, err)
		return
	}

	var body struct {
		Runtime        *agentRuntimeBindingRequest `json:"runtime,omitempty"`
		Defaults       map[string]any              `json:"defaults,omitempty"`
		Launch         *agentLaunchPatchRequest    `json:"launch,omitempty"`
		CustomArgs     *[]string                   `json:"customArgs,omitempty"`
		CustomArgsText *string                     `json:"customArgsText,omitempty"`
		CustomEnv      map[string]*string          `json:"customEnv,omitempty"`
		SecretEnv      map[string]*string          `json:"secretEnv,omitempty"`
		RemoveSecrets  []string                    `json:"removeSecretEnvKeys,omitempty"`
		Env            []agentLaunchEnvPatchEntry  `json:"env,omitempty"`
	}
	var rawMap map[string]json.RawMessage
	if r.Body != nil {
		var rawBytes []byte
		if err := decodeOptionalJSON(r, &rawMap); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		if len(rawMap) > 0 {
			rawBytes, _ = json.Marshal(rawMap)
			if err := json.Unmarshal(rawBytes, &body); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
				return
			}
		}
	}

	launchPatch := body.Launch
	if launchPatch == nil {
		_, hasEnv := rawMap["env"]
		launchPatch = &agentLaunchPatchRequest{
			CustomArgs:          body.CustomArgs,
			CustomArgsText:      body.CustomArgsText,
			CustomEnv:           body.CustomEnv,
			SecretEnv:           body.SecretEnv,
			RemoveSecretEnvKeys: body.RemoveSecrets,
			Env:                 body.Env,
			HasEnvField:         hasEnv,
		}
	}

	curLaunch := agentlaunch.ParsePersistedConfig(ag.LaunchJSON)
	prep := prepareLaunchMutation(ag.PluginID, curLaunch, launchPatch)

	defaults := parseAgentDefaultsJSON(ag.ConfigJSON)
	if body.Defaults != nil {
		if b, mErr := json.Marshal(body.Defaults); mErr == nil {
			defaults = parseAgentDefaultsJSON(string(b))
		}
	}

	_, binPath := m.resolveAgentRuntimeKindAndPath(r.Context(), ag, body.Runtime)
	agentHome, userHome := m.resolveAgentHomeEffective(ag)

	spec := agentlaunch.BuildLaunchSpec(agentlaunch.LaunchBuildInput{
		PluginID:      ag.PluginID,
		BinaryPath:    binPath,
		AgentHome:     agentHome,
		UserHome:      userHome,
		Defaults:      defaults,
		Launch:        prep.nextConfig,
		RedactSecrets: true,
	})
	// Preserve any parse/pre-validation errors (e.g. UNCLOSED_QUOTE from customArgsText).
	if !prep.validation.Valid {
		spec.Valid = false
		spec.Validation = prep.validation
	}

	ids, _ := m.ActiveAgentSessionIDs(r.Context(), ag.ID)
	if ids == nil {
		ids = []string{}
	}

	writeJSON(w, http.StatusOK, struct {
		agentlaunch.LaunchSpec
		RunningSessionCount int      `json:"runningSessionCount"`
		RunningSessionIDs   []string `json:"runningSessionIds"`
	}{
		LaunchSpec:          spec,
		RunningSessionCount: len(ids),
		RunningSessionIDs:   ids,
	})
}

func (m *Manager) handleProbeAgent(w http.ResponseWriter, r *http.Request) {
	ag, err := m.db.Agents().Get(r.Context(), r.PathValue("id"))
	if err != nil {
		writeDomainError(w, err)
		return
	}

	var rawMap map[string]json.RawMessage
	if err := decodeOptionalJSON(r, &rawMap); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	var body struct {
		Runtime        *agentRuntimeBindingRequest `json:"runtime,omitempty"`
		Path           string                      `json:"path,omitempty"`
		Launch         *agentLaunchPatchRequest    `json:"launch,omitempty"`
		CustomArgs     *[]string                   `json:"customArgs,omitempty"`
		CustomArgsText *string                     `json:"customArgsText,omitempty"`
		CustomEnv      map[string]*string          `json:"customEnv,omitempty"`
		SecretEnv      map[string]*string          `json:"secretEnv,omitempty"`
		RemoveSecrets  []string                    `json:"removeSecretEnvKeys,omitempty"`
		Env            []agentLaunchEnvPatchEntry  `json:"env,omitempty"`
	}
	if len(rawMap) > 0 {
		rawBytes, _ := json.Marshal(rawMap)
		if err := json.Unmarshal(rawBytes, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
	}

	rtOverride := body.Runtime
	if rtOverride == nil && strings.TrimSpace(body.Path) != "" {
		rtOverride = &agentRuntimeBindingRequest{Kind: "custom", Path: strings.TrimSpace(body.Path)}
	}
	rtKind, binPath := m.resolveAgentRuntimeKindAndPath(r.Context(), ag, rtOverride)

	launchPatch := body.Launch
	if launchPatch == nil {
		_, hasEnv := rawMap["env"]
		launchPatch = &agentLaunchPatchRequest{
			CustomArgs:          body.CustomArgs,
			CustomArgsText:      body.CustomArgsText,
			CustomEnv:           body.CustomEnv,
			SecretEnv:           body.SecretEnv,
			RemoveSecretEnvKeys: body.RemoveSecrets,
			Env:                 body.Env,
			HasEnvField:         hasEnv,
		}
	}
	curLaunch := agentlaunch.ParsePersistedConfig(ag.LaunchJSON)
	prep := prepareLaunchMutation(ag.PluginID, curLaunch, launchPatch)

	ids, _ := m.ActiveAgentSessionIDs(r.Context(), ag.ID)
	if ids == nil {
		ids = []string{}
	}

	result := agentlaunch.ProbeAgentLaunch(r.Context(), agentlaunch.ProbeInput{
		PluginID:            ag.PluginID,
		RuntimeKind:         rtKind,
		BinaryPath:          binPath,
		Launch:              prep.nextConfig,
		RunningSessionCount: len(ids),
		RunningSessionIDs:   ids,
	})
	if !prep.validation.Valid {
		result.Validation = prep.validation
		result.OK = false
	}
	writeJSON(w, http.StatusOK, result)
}
