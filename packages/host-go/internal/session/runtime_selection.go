package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/agentlaunch"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

const runtimeSelectionConfigPrefix = "runtime_selection:"

// ExtractAgentCustomRuntimePath parses a saved custom runtime binary path from
// agents.runtime_json (accepting {"kind":"custom","path":"..."} or {"path":"..."}
// or {"cliPath":"..."}).
func ExtractAgentCustomRuntimePath(runtimeJSON string) string {
	path, _ := agentRuntimeBinding(runtimeJSON)
	return path
}

// Login must distinguish a managed binding from an invalid custom override.
func agentRuntimeBinding(runtimeJSON string) (path string, valid bool) {
	trimmed := strings.TrimSpace(runtimeJSON)
	if trimmed == "" || trimmed == "{}" || trimmed == "null" {
		return "", true
	}
	var parsed struct {
		Kind    string `json:"kind"`
		Path    string `json:"path"`
		CLIPath string `json:"cliPath"`
	}
	if json.Unmarshal([]byte(trimmed), &parsed) != nil {
		return "", false
	}
	if parsed.Kind == "managed" {
		return "", parsed.Path == "" && parsed.CLIPath == ""
	}
	custom := parsed.Kind == "" || parsed.Kind == "custom"
	if p := strings.TrimSpace(parsed.Path); p != "" && filepath.IsAbs(p) {
		return p, custom
	}
	if p := strings.TrimSpace(parsed.CLIPath); p != "" && filepath.IsAbs(p) {
		return p, custom
	}
	return "", parsed.Kind == "" && parsed.Path == "" && parsed.CLIPath == ""
}

// LoadPersistedRuntimeSelection reads a user-selected runtime binary path for
// pluginID from SQLite's config table.
func LoadPersistedRuntimeSelection(ctx context.Context, db *sqlite.DB, pluginID string) string {
	if db == nil {
		return ""
	}
	canon := proxy.CanonicalProviderID(pluginID)
	if canon == "" {
		return ""
	}
	var val string
	err := db.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, runtimeSelectionConfigPrefix+canon).Scan(&val)
	if err != nil {
		return ""
	}
	val = strings.TrimSpace(val)
	if val == "" || !filepath.IsAbs(val) {
		return ""
	}
	return val
}

func (m *Manager) savePersistedRuntimeSelection(ctx context.Context, pluginID, binPath string) error {
	canon := proxy.CanonicalProviderID(pluginID)
	if canon == "" || !proxy.ValidatePluginID(canon) {
		return fmt.Errorf("%w: invalid pluginId %q", ErrInvalidArgument, pluginID)
	}
	key := runtimeSelectionConfigPrefix + canon
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	if strings.TrimSpace(binPath) == "" {
		_, err := m.db.Writer().ExecContext(ctx, `DELETE FROM config WHERE key = ?`, key)
		return err
	}
	_, err := m.db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
	`, key, binPath)
	return err
}

func (m *Manager) resolvePluginInstallState(pluginID string) (installed bool, entryPath, version, source string) {
	canon := proxy.CanonicalProviderID(pluginID)
	var bundledEntry string
	if m.localProxies != nil {
		bundledEntry = m.localProxies[canon]
	}
	if m.catalogMgr != nil {
		if active, err := m.catalogMgr.ActivePlugin(canon); err == nil && active != nil && active.EntryPath != "" {
			if preferBundled, _ := catalog.ShouldPreferBundledProxy(active, bundledEntry, canon); !preferBundled {
				return true, active.EntryPath, active.Version, "github-release"
			}
		}
	}
	if bundledEntry != "" {
		ver := catalog.BundledProxyVersion(canon)
		if ver == "" {
			ver = currentHostReleaseVersion()
		}
		return true, bundledEntry, ver, "development"
	}
	return false, "", "", ""
}

func (m *Manager) resolvePluginRuntimeBin(ctx context.Context, pluginID string) (path string, source string) {
	return m.pluginRuntimeBin(ctx, pluginID, false)
}

// Keep the inventory, launch and readiness paths on the same Pi binary.
func PreferredPiRuntime(ctx context.Context, db *sqlite.DB, dev map[string]string) (string, string) {
	const id = "works.earendil.pi"
	for _, path := range []string{LoadPersistedRuntimeSelection(ctx, db, id), dev[id]} {
		if proxy.HealthyPiBinary(path, os.Getenv) {
			return path, "override"
		}
	}
	if path := proxy.ResolveLocalRuntimeBinary(id, os.Getenv); path != "" {
		return path, "path"
	}
	return "", ""
}

func (m *Manager) pluginRuntimeBin(ctx context.Context, pluginID string, deep bool) (path string, source string) {
	canon := proxy.CanonicalProviderID(pluginID)
	if canon == "works.earendil.pi" {
		if path, source := PreferredPiRuntime(ctx, m.db, m.devRuntimeBins); path != "" {
			return path, source
		}
	}
	if m.catalogMgr != nil {
		resolve := m.catalogMgr.ActiveRuntimeForPlugin
		if deep {
			resolve = m.catalogMgr.VerifyActiveRuntimeForPlugin
		}
		if gen, err := resolve(canon); err == nil && gen != nil && gen.Runtime != nil && gen.Runtime.EntryPath != "" {
			if canon == "com.zhipu.zcode" && proxy.ResolveNodeBinary(os.Getenv) == "" {
				return "", ""
			}
			return gen.Runtime.EntryPath, "managed"
		} else if deep && !errors.Is(err, catalog.ErrNoActiveRuntime) {
			// A broken managed generation must not silently select a different CLI.
			return "", ""
		}
	}
	if canon == "works.earendil.pi" {
		return "", ""
	}
	if selected := LoadPersistedRuntimeSelection(ctx, m.db, canon); selected != "" {
		if proxy.IsLocalRuntimeEntry(canon, selected) {
			return selected, "override"
		}
		if deep {
			return "", ""
		}
	}
	if m.devRuntimeBins != nil {
		if devRT, ok := m.devRuntimeBins[canon]; ok && devRT != "" && proxy.IsLocalRuntimeEntry(canon, devRT) {
			return devRT, "override"
		}
	}
	if discovered := proxy.ResolveLocalRuntimeBinary(canon, os.Getenv); discovered != "" {
		return discovered, "path"
	}
	return "", ""
}

func (m *Manager) resolveAgentRuntimeBin(ctx context.Context, ag storage.Agent) (path string, source string) {
	if custom := ExtractAgentCustomRuntimePath(ag.RuntimeJSON); custom != "" {
		if proxy.IsLocalRuntimeEntry(ag.PluginID, custom) {
			if proxy.CanonicalProviderID(ag.PluginID) == "works.earendil.pi" && !proxy.HealthyPiBinary(custom, os.Getenv) {
				return m.resolvePluginRuntimeBin(ctx, ag.PluginID)
			}
			return custom, "override"
		}
		if proxy.CanonicalProviderID(ag.PluginID) == "com.zhipu.zcode" {
			return "", ""
		}
	}
	return m.resolvePluginRuntimeBin(ctx, ag.PluginID)
}

func parseAgentDefaultsJSON(raw string) storage.AgentProxyDefaultsWire {
	defaults := storage.AgentProxyDefaultsWire{
		Model:    "",
		Thinking: "",
		Mode:     "",
		Options:  map[string]any{},
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "{}" || trimmed == "null" {
		return defaults
	}
	var parsed struct {
		Model    string         `json:"model"`
		Thinking string         `json:"thinking"`
		Mode     string         `json:"mode"`
		Options  map[string]any `json:"options"`
		Defaults *struct {
			Model    string         `json:"model"`
			Thinking string         `json:"thinking"`
			Mode     string         `json:"mode"`
			Options  map[string]any `json:"options"`
		} `json:"defaults"`
	}
	if json.Unmarshal([]byte(trimmed), &parsed) != nil {
		return defaults
	}
	if parsed.Defaults != nil {
		defaults.Model = parsed.Defaults.Model
		defaults.Thinking = parsed.Defaults.Thinking
		defaults.Mode = parsed.Defaults.Mode
		if parsed.Defaults.Options != nil {
			defaults.Options = parsed.Defaults.Options
		}
		return defaults
	}
	defaults.Model = parsed.Model
	defaults.Thinking = parsed.Thinking
	defaults.Mode = parsed.Mode
	if parsed.Options != nil {
		defaults.Options = parsed.Options
	}
	return defaults
}

// HydrateAgent projects the same local installation and runtime facts for REST and MCP.
func (m *Manager) HydrateAgent(ctx context.Context, ag storage.Agent) storage.UserAgentStatusWire {
	return m.agentToWire(ctx, ag)
}

func (m *Manager) agentToWire(ctx context.Context, ag storage.Agent) storage.UserAgentStatusWire {
	wire := ag.ToUserAgentStatus()
	wire.Defaults = parseAgentDefaultsJSON(ag.ConfigJSON)
	wire.Plugin.Defaults = wire.Defaults

	if customRT := ExtractAgentCustomRuntimePath(ag.RuntimeJSON); customRT != "" {
		wire.Runtime = &storage.AgentRuntimeBindingWire{Kind: "custom", Path: customRT}
	} else {
		wire.Runtime = &storage.AgentRuntimeBindingWire{Kind: "managed"}
	}
	launchCfg := agentlaunch.ParsePersistedConfig(ag.LaunchJSON)
	wire.Launch = launchCfg.ToWire(ag.PluginID, m.secretStoreBackend())
	if activeIDs, err := m.ActiveAgentSessionIDs(ctx, ag.ID); err == nil {
		wire.RunningSessionCount = len(activeIDs)
	}

	installed, entryPath, version, pluginSource := m.resolvePluginInstallState(ag.PluginID)
	if installed {
		ep := entryPath
		ver := version
		src := pluginSource
		wire.Plugin.State = "ready"
		wire.Plugin.Path = &ep
		wire.Plugin.Version = &ver
		wire.Plugin.Source = &src
	}

	rtPath, rtSource := m.resolveAgentRuntimeBin(ctx, ag)
	if rtPath != "" {
		rp := rtPath
		rs := rtSource
		wire.CLIPath = &rp
		wire.CLI.State = "ready"
		wire.CLI.Path = &rp
		wire.CLI.Source = &rs
	}

	wire.Ready = ag.Enabled && wire.Plugin.State == "ready" && wire.CLI.State == "ready"

	cfgHome := strings.TrimSpace(ag.HomePath)
	homeKind := "custom"
	if cfgHome == "" {
		homeKind = "managed"
		if userHome, err := os.UserHomeDir(); err == nil && userHome != "" {
			cfgHome = proxy.DefaultProviderHomePath(ag.PluginID, userHome)
		}
	} else if strings.EqualFold(strings.TrimSpace(ag.HomeMode), "managed") {
		homeKind = "managed"
	}
	if cfgHome != "" {
		wire.Home = &storage.AgentHomeBindingWire{
			Kind: homeKind,
			Path: cfgHome,
		}
	}

	if wire.Ready {
		var cfgHomePtr *string
		if cfgHome != "" {
			ch := cfgHome
			cfgHomePtr = &ch
		}
		wire.RuntimeProfile = map[string]any{
			"id":           ag.ID + ":live",
			"pluginId":     proxy.CanonicalProviderID(ag.PluginID),
			"path":         rtPath,
			"configHome":   cfgHomePtr,
			"verification": "verified",
		}
	}
	return wire
}

// AgentSupportsHostMCP reads only this agent's handshake, without spawning a
// proxy, calling catalog.list, or borrowing another account's capabilities.
func (m *Manager) AgentSupportsHostMCP(id, pluginID string) (supported, known bool) {
	client, ok := m.lookupAgentBoundClient(storage.Agent{ID: id, PluginID: pluginID, Enabled: true})
	if !ok {
		return false, false
	}
	info, ok := client.ServerInfo()
	return ok && info.Capabilities[proxy.CapIntegrationMCPStreamHTTP] > 0, ok
}

// ListHydratedAgents returns every saved agent hydrated with live CLI, plugin,
// home, defaults, and runtimeProfile status (shared by GET /api/agents and GET /api/pa/bots).
func (m *Manager) ListHydratedAgents(ctx context.Context) ([]storage.UserAgentStatusWire, error) {
	agents, err := m.db.Agents().List(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]storage.UserAgentStatusWire, 0, len(agents))
	for _, ag := range agents {
		out = append(out, m.agentToWire(ctx, ag))
	}
	return out, nil
}

func defaultDisplayNameForPlugin(pluginID string) string {
	canon := proxy.CanonicalProviderID(pluginID)
	for _, meta := range canonicalBundledProxyCatalog {
		if proxy.CanonicalProviderID(meta.PluginID) == canon {
			return meta.DisplayName
		}
	}
	return canon
}

// handleSelectProxyRuntime persists a validated absolute runtime binary path for
// a proxy plugin and recycles stale proxy processes so subsequent turns use it.
func (m *Manager) handleSelectProxyRuntime(w http.ResponseWriter, r *http.Request) {
	pluginID := proxy.CanonicalProviderID(r.PathValue("pluginId"))
	if !proxy.ValidatePluginID(pluginID) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid pluginId"})
		return
	}
	var body struct {
		Path        string `json:"path"`
		RuntimePath string `json:"runtimePath"`
		RuntimeBin  string `json:"runtimeBin"`
		CLIPath     string `json:"cliPath"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	selected := strings.TrimSpace(body.Path)
	if selected == "" {
		selected = strings.TrimSpace(body.RuntimePath)
	}
	if selected == "" {
		selected = strings.TrimSpace(body.RuntimeBin)
	}
	if selected == "" {
		selected = strings.TrimSpace(body.CLIPath)
	}
	if selected != "" {
		if !filepath.IsAbs(selected) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "runtime path must be an absolute path"})
			return
		}
		if !proxy.IsLocalRuntimeEntry(pluginID, selected) {
			message := "runtime path is not an executable file"
			if pluginID == "com.zhipu.zcode" {
				message = "select the complete pinned ZCode CLI Runtime entry"
			}
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": message})
			return
		}
	}
	if err := m.savePersistedRuntimeSelection(r.Context(), pluginID, selected); err != nil {
		writeDomainError(w, err)
		return
	}
	if err := m.StopPluginClients(r.Context(), pluginID); err != nil {
		writeDomainError(w, err)
		return
	}
	resolved, source := m.resolvePluginRuntimeBin(r.Context(), pluginID)
	var rtPath any
	rtState := "setup_required"
	if resolved != "" {
		rtPath = resolved
		rtState = "ready"
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"pluginId": pluginID,
		"path":     rtPath,
		"source":   source,
		"runtime": map[string]any{
			"state":  rtState,
			"path":   rtPath,
			"source": source,
		},
	})
}

func (m *Manager) handleCheckAgentRuntime(w http.ResponseWriter, r *http.Request) {
	ag, err := m.db.Agents().Get(r.Context(), r.PathValue("id"))
	if err != nil {
		writeDomainError(w, err)
		return
	}
	status := m.agentToWire(r.Context(), ag)
	rtKind, binPath := m.resolveAgentRuntimeKindAndPath(r.Context(), ag, nil)
	ids, _ := m.ActiveAgentSessionIDs(r.Context(), ag.ID)
	probe := agentlaunch.ProbeAgentLaunch(r.Context(), agentlaunch.ProbeInput{
		PluginID:            ag.PluginID,
		RuntimeKind:         rtKind,
		BinaryPath:          binPath,
		Launch:              agentlaunch.ParsePersistedConfig(ag.LaunchJSON),
		RunningSessionCount: len(ids),
		RunningSessionIDs:   ids,
	})
	writeJSON(w, http.StatusOK, struct {
		agentMutationResponse
		Probe agentlaunch.ProbeResult `json:"probe"`
	}{
		agentMutationResponse: agentMutationResponse{
			UserAgentStatusWire: status,
			Agent:               status,
			StoppedSessions:     0,
			StoppedSessionIDs:   []string{},
		},
		Probe: probe,
	})
}
