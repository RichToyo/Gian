package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/agentlaunch"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/terminal"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// m2Runtime encapsulates the production M2 subsystems (Proxy v2.x Supervisor,
// Ed25519 Catalog & Managed Runtime Manager, and Session/Turn/Event(v3)/Usage Core)
// cleanly wired into cmd/gian-host (P1-01).
type m2Runtime struct {
	Supervisor *proxy.Supervisor
	Catalog    *catalog.Manager
	Sessions   *session.Manager
	Terminal   *terminal.Manager
}

func newM2Runtime(
	ctx context.Context,
	cfg config.Config,
	store *sqlite.DB,
	evBus *bus.Bus,
	wsHub *ws.Hub,
	ghBroker *desktop.GitHubBrokerClient,
	logger *slog.Logger,
) (*m2Runtime, error) {
	sup := proxy.NewSupervisor()
	bundledEntries, err := loadBundledProxyEntries(cfg, logger)
	if err != nil {
		return nil, fmt.Errorf("init bundled proxy entries: %w", err)
	}
	userLocalEntries, err := loadUserLocalProxyEntries(cfg, logger)
	if err != nil {
		return nil, fmt.Errorf("init user local proxy entries: %w", err)
	}
	fallbackLocal := mergeLocalProxyEntries(bundledEntries, userLocalEntries)
	catMgr := catalog.NewManager(catalog.ManagerOptions{
		DataDir:             cfg.DataDir,
		GitHubBroker:        ghBroker,
		AllowAnonymousSync:  true,
		BundledProxyEntries: fallbackLocal,
	})
	if _, err := catMgr.LoadVerifiedCatalog(); err != nil && logger != nil {
		logger.Debug("no pre-existing verified catalog loaded at startup", "error", err)
	}
	if (ghBroker != nil && ghBroker.Available()) || strings.TrimSpace(os.Getenv("GIAN_CATALOG_AUTO_SYNC")) == "1" {
		go func() {
			if idx, syncErr := catMgr.SyncCatalog(ctx); syncErr != nil {
				if logger != nil && ctx.Err() == nil {
					logger.Warn("background proxy catalog sync failed; continuing with cached/local state", "error", syncErr)
				}
			} else if logger != nil && idx != nil {
				logger.Info("background proxy catalog sync complete", "sourceId", idx.SourceID, "sequence", idx.Sequence, "plugins", len(idx.Plugins))
			}
		}()
	}
	devEntries, err := loadDevProxyEntries(cfg, logger)
	if err != nil {
		return nil, fmt.Errorf("init dev proxy entries: %w", err)
	}
	localProxies := mergeLocalProxyEntries(bundledEntries, userLocalEntries, devEntries)
	devRuntimes, err := loadDevRuntimeBins(cfg, logger)
	if err != nil {
		return nil, fmt.Errorf("init dev runtime bins: %w", err)
	}
	secStore, secErr := agentlaunch.NewDefaultSecretStore(cfg.DataDir)
	if secErr != nil && logger != nil {
		logger.Warn("agent launch secret store unavailable", "error", secErr)
	}
	spawner := makeProductionProxySpawnerWithSecrets(cfg, store, catMgr, fallbackLocal, devEntries, devRuntimes, secStore)
	sessMgr, err := session.NewManager(ctx, session.ManagerOptions{
		DB:                 store,
		Bus:                evBus,
		WSHub:              wsHub,
		Supervisor:         sup,
		Catalog:            catMgr,
		ProxySpawner:       spawner,
		LocalProxies:       localProxies,
		BundledProxies:     bundledEntries,
		DevRuntimeBins:     devRuntimes,
		AutoSpawnOnInspect: true,
		BackgroundQuota:    true,
		DataDir:            cfg.DataDir,
		SecretStore:        secStore,
	})
	if err != nil {
		return nil, fmt.Errorf("init session manager: %w", err)
	}
	sessMgr.RegisterWSCommands(wsHub)
	termMgr := terminal.NewManager(wsHub)
	termMgr.RegisterWSCommands(wsHub)
	return &m2Runtime{
		Supervisor: sup,
		Catalog:    catMgr,
		Sessions:   sessMgr,
		Terminal:   termMgr,
	}, nil
}

func (m *m2Runtime) Close(ctx context.Context) error {
	if m == nil {
		return nil
	}
	var firstErr error
	if m.Terminal != nil {
		if err := m.Terminal.Close(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if m.Sessions != nil {
		if err := m.Sessions.Close(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

var devProxyBinaryNames = map[string]string{
	"pi-proxy":          "works.earendil.pi",
	"antigravity-proxy": "io.gian.antigravity",
	"cc-proxy":          "claude",
	"claude-proxy":      "claude",
	"codex-proxy":       "codex",
	"dsh-proxy":         "ai.deepseek.harness",
	"grok-proxy":        "grok",
	"kimi-proxy":        "kimi",
	"zcode-proxy":       "com.zhipu.zcode",
	"minimax-proxy":     "io.minimax.code",
}

func validateDevProxyEntry(rawPath string) (string, error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return "", fmt.Errorf("dev proxy entry %q must be an absolute path", rawPath)
	}
	resolved, err := filepath.EvalSymlinks(trimmed)
	if err != nil {
		return "", fmt.Errorf("resolve dev proxy entry %q: %w", rawPath, err)
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", fmt.Errorf("stat dev proxy entry %q: %w", rawPath, err)
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("dev proxy entry %q must be a regular file", rawPath)
	}
	return resolved, nil
}

func scanProxyDirectory(dir string, envLabel string) (map[string]string, error) {
	entries := make(map[string]string)
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" {
		return entries, nil
	}
	dirEntries, err := os.ReadDir(trimmed)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("read %s %q: %w", envLabel, trimmed, err)
	}
	for _, de := range dirEntries {
		name := de.Name()
		full := filepath.Join(trimmed, name)
		if !de.IsDir() {
			if pluginID, ok := devProxyBinaryNames[name]; ok {
				if valid, vErr := validateDevProxyEntry(full); vErr == nil {
					entries[pluginID] = valid
				}
			}
			continue
		}
		manifestPath := filepath.Join(full, "manifest.json")
		raw, rErr := os.ReadFile(manifestPath)
		if rErr == nil {
			var mf struct {
				ID    string `json:"id"`
				Entry string `json:"entry"`
			}
			if json.Unmarshal(raw, &mf) == nil && mf.ID != "" && mf.Entry != "" {
				canonID := proxy.CanonicalProviderID(mf.ID)
				if proxy.ValidatePluginID(canonID) {
					entryCandidate := filepath.Join(full, mf.Entry)
					if valid, vErr := validateDevProxyEntry(entryCandidate); vErr == nil {
						entries[canonID] = valid
						continue
					}
				}
			}
		}
		// Fallback for <dir>/<pluginId>/<known-proxy-binary> layouts (e.g. ~/.gian/proxies/claude/cc-proxy).
		subEntries, subErr := os.ReadDir(full)
		if subErr != nil {
			continue
		}
		for _, se := range subEntries {
			if se.IsDir() {
				continue
			}
			if pluginID, ok := devProxyBinaryNames[se.Name()]; ok {
				if valid, vErr := validateDevProxyEntry(filepath.Join(full, se.Name())); vErr == nil {
					entries[pluginID] = valid
				}
			}
		}
	}
	return entries, nil
}

func mergeLocalProxyEntries(maps ...map[string]string) map[string]string {
	merged := make(map[string]string)
	for _, m := range maps {
		for k, v := range m {
			if k != "" && v != "" {
				merged[k] = v
			}
		}
	}
	return merged
}

func loadBundledProxyEntries(cfg config.Config, logger *slog.Logger) (map[string]string, error) {
	entries, err := scanProxyDirectory(cfg.BundledProxiesDir, config.EnvBundledProxiesDir)
	if err != nil {
		return nil, err
	}
	if len(entries) > 0 && logger != nil {
		logger.Info("loaded bundled proxy entries", "count", len(entries), "dir", cfg.BundledProxiesDir)
	}
	return entries, nil
}

func loadUserLocalProxyEntries(cfg config.Config, logger *slog.Logger) (map[string]string, error) {
	if strings.TrimSpace(cfg.DataDir) == "" {
		return map[string]string{}, nil
	}
	dir := filepath.Join(cfg.DataDir, "proxies")
	entries, err := scanProxyDirectory(dir, "GIAN_DATA_DIR/proxies")
	if err != nil {
		return nil, err
	}
	if len(entries) > 0 && logger != nil {
		logger.Info("loaded local user proxy entries", "count", len(entries), "dir", dir)
	}
	return entries, nil
}

func loadDevProxyEntries(cfg config.Config, logger *slog.Logger) (map[string]string, error) {
	if cfg.ManagedPlugins {
		return nil, nil
	}
	entries, err := scanProxyDirectory(cfg.DevProxyPackagesDir, config.EnvDevProxyPackagesDir)
	if err != nil {
		return nil, err
	}

	if rawOverrides := strings.TrimSpace(cfg.DevProxyEntries); rawOverrides != "" {
		var parsed map[string]string
		if err := json.Unmarshal([]byte(rawOverrides), &parsed); err != nil {
			return nil, fmt.Errorf("parse GIAN_DEV_PROXY_ENTRIES: %w", err)
		}
		for rawID, rawPath := range parsed {
			canonID := proxy.CanonicalProviderID(rawID)
			if !proxy.ValidatePluginID(canonID) {
				return nil, fmt.Errorf("invalid plugin id %q in GIAN_DEV_PROXY_ENTRIES", rawID)
			}
			validPath, err := validateDevProxyEntry(rawPath)
			if err != nil {
				return nil, fmt.Errorf("GIAN_DEV_PROXY_ENTRIES[%q]: %w", rawID, err)
			}
			entries[canonID] = validPath
		}
	}

	if len(entries) > 0 && logger != nil {
		logger.Info("loaded development proxy entries", "count", len(entries))
	}
	return entries, nil
}

func loadDevRuntimeBins(cfg config.Config, logger *slog.Logger) (map[string]string, error) {
	if cfg.ManagedPlugins {
		return nil, nil
	}
	raw := strings.TrimSpace(cfg.DevRuntimeBins)
	if raw == "" {
		return nil, nil
	}
	var parsed map[string]string
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		return nil, fmt.Errorf("parse GIAN_DEV_RUNTIME_BINS: %w", err)
	}
	out := make(map[string]string, len(parsed))
	for rawID, rawPath := range parsed {
		canonID := proxy.CanonicalProviderID(rawID)
		if !proxy.ValidatePluginID(canonID) {
			return nil, fmt.Errorf("invalid plugin id %q in GIAN_DEV_RUNTIME_BINS", rawID)
		}
		validPath, err := validateDevProxyEntry(rawPath)
		if err != nil {
			return nil, fmt.Errorf("GIAN_DEV_RUNTIME_BINS[%q]: %w", rawID, err)
		}
		out[canonID] = validPath
	}
	if len(out) > 0 && logger != nil {
		logger.Info("loaded development runtime binaries", "count", len(out))
	}
	return out, nil
}

func makeProductionProxySpawner(cfg config.Config, store *sqlite.DB, catMgr *catalog.Manager) session.ProxySpawnResolver {
	bundledEntries, _ := loadBundledProxyEntries(cfg, nil)
	userLocalEntries, _ := loadUserLocalProxyEntries(cfg, nil)
	devEntries, _ := loadDevProxyEntries(cfg, nil)
	devRuntimes, _ := loadDevRuntimeBins(cfg, nil)
	return makeProductionProxySpawnerWithLocal(cfg, store, catMgr, mergeLocalProxyEntries(bundledEntries, userLocalEntries), devEntries, devRuntimes)
}

func makeProductionProxySpawnerWithLocal(cfg config.Config, store *sqlite.DB, catMgr *catalog.Manager, bundledEntries map[string]string, devEntries map[string]string, devRuntimes map[string]string) session.ProxySpawnResolver {
	return makeProductionProxySpawnerWithSecrets(cfg, store, catMgr, bundledEntries, devEntries, devRuntimes, nil)
}

func makeProductionProxySpawnerWithSecrets(cfg config.Config, store *sqlite.DB, catMgr *catalog.Manager, bundledEntries map[string]string, devEntries map[string]string, devRuntimes map[string]string, secStore agentlaunch.SecretStore) session.ProxySpawnResolver {
	return func(ctx context.Context, sess storage.Session, workspacePath string) (proxy.SpawnSpec, error) {
		pluginID := proxy.CanonicalProviderID(sess.Executor)
		var agentID string
		var agentHome string
		var agentRuntimeJSON string
		var agentLaunchJSON string
		if sess.AgentID != nil && *sess.AgentID != "" {
			agentID = *sess.AgentID
			if ag, err := store.Agents().Get(ctx, agentID); err == nil {
				if ag.PluginID != "" {
					pluginID = proxy.CanonicalProviderID(ag.PluginID)
				}
				agentHome = ag.HomePath
				agentRuntimeJSON = ag.RuntimeJSON
				agentLaunchJSON = ag.LaunchJSON
			}
		}
		userHome, _ := os.UserHomeDir()
		if agentHome == "" && userHome != "" {
			agentHome = proxy.DefaultProviderHomePath(pluginID, userHome)
		}

		var command string
		var args []string
		var runtimeBin string
		var entryPath string

		// 1. Resolve verified installed Proxy plugin (P0-01: never fallback to runtime-as-Proxy!).
		// In non-managed dev mode (!cfg.ManagedPlugins), validated GIAN_DEV_PROXY_ENTRIES /
		// GIAN_DEV_PROXY_PACKAGES_DIR entries are allowed when no signed plugin is installed.
		// Guard against stale 0.7 TS (.mjs/.js) catalog installs or lower-version catalog
		// plugins silently downgrading a newer bundled native Go proxy.
		bundledEntry := bundledEntries[pluginID]
		if pl, err := catMgr.VerifyActivePlugin(pluginID); err == nil && pl != nil && pl.EntryPath != "" {
			if preferBundled, reason := catalog.ShouldPreferBundledProxy(pl, bundledEntry, pluginID); preferBundled {
				slog.Warn("preferring bundled Go proxy over active catalog plugin",
					"pluginId", pluginID,
					"catalogVersion", pl.Version,
					"catalogEntry", pl.EntryPath,
					"bundledVersion", catalog.BundledProxyVersion(pluginID),
					"bundledEntry", bundledEntry,
					"reason", reason,
				)
				entryPath = bundledEntry
			} else {
				entryPath = pl.EntryPath
			}
		} else if !cfg.ManagedPlugins {
			if devEntry, ok := devEntries[pluginID]; ok && devEntry != "" {
				entryPath = devEntry
			}
		}
		if entryPath == "" && bundledEntry != "" {
			entryPath = bundledEntry
		}
		if entryPath == "" {
			return proxy.SpawnSpec{}, fmt.Errorf("%w: no verified proxy installed for %q; open Settings > Agents to install it, then retry", session.ErrProxyNotReady, pluginID)
		}
		ext := strings.ToLower(filepath.Ext(entryPath))
		nodeBin := strings.TrimSpace(cfg.NodeBin)
		if nodeBin == "" || !proxy.IsExecutableFile(nodeBin) {
			nodeBin = proxy.ResolveNodeBinary(os.Getenv)
		}
		if ext == ".js" || ext == ".mjs" || ext == ".cjs" {
			if nodeBin == "" {
				return proxy.SpawnSpec{}, fmt.Errorf("proxy node runtime not found for %q", entryPath)
			}
			command = nodeBin
			args = []string{entryPath}
		} else {
			command = entryPath
		}
		// 2. Resolve runtime binary (passed as GIAN_RUNTIME_BIN, NEVER as proxy command!).
		// Per-agent custom runtime binding takes priority over plugin-level managed runtime;
		// when no custom runtime is pinned, fail closed on any corrupted catalog pointer!
		isPi := pluginID == "works.earendil.pi"
		customPath := session.ExtractAgentCustomRuntimePath(agentRuntimeJSON)
		if customPath != "" && proxy.IsLocalRuntimeEntry(pluginID, customPath) && (!isPi || proxy.HealthyPiBinary(customPath, os.Getenv)) {
			runtimeBin = customPath
		} else if customPath != "" && pluginID == "com.zhipu.zcode" {
			return proxy.SpawnSpec{}, fmt.Errorf("%w: select the complete pinned ZCode CLI Runtime entry", session.ErrProxyNotReady)
		} else if isPi {
			runtimeBin, _ = session.PreferredPiRuntime(ctx, store, devRuntimes)
		}
		if runtimeBin == "" {
			gen, rtErr := catMgr.VerifyActiveRuntimeForPlugin(pluginID)
			if rtErr != nil {
				if !errors.Is(rtErr, catalog.ErrNoActiveRuntime) {
					return proxy.SpawnSpec{}, fmt.Errorf("verified managed runtime integrity check failed for %q: %w", pluginID, rtErr)
				}
				if isPi {
					return proxy.SpawnSpec{}, fmt.Errorf("no compatible Pi CLI or managed runtime available")
				}
				// (b) Persisted per-plugin runtime selection in SQLite config table
				if runtimeBin == "" && store != nil {
					if selected := session.LoadPersistedRuntimeSelection(ctx, store, pluginID); selected != "" && proxy.IsLocalRuntimeEntry(pluginID, selected) {
						runtimeBin = selected
					}
				}
				// (c) Explicit GIAN_DEV_RUNTIME_BINS override (dev mode)
				if runtimeBin == "" && !cfg.ManagedPlugins {
					if devRT, ok := devRuntimes[pluginID]; ok && devRT != "" && (pluginID != "com.zhipu.zcode" || proxy.IsLocalRuntimeEntry(pluginID, devRT)) {
						runtimeBin = devRT
					}
				}
				// (d) Automatic local CLI discovery (works under minimal macOS GUI PATH)
				if runtimeBin == "" {
					if discovered := proxy.ResolveLocalRuntimeBinary(pluginID, os.Getenv); discovered != "" {
						runtimeBin = discovered
					}
				}
			} else if gen != nil && gen.Runtime != nil && gen.Runtime.EntryPath != "" {
				runtimeBin = gen.Runtime.EntryPath
			}
		}

		if pluginID == "com.zhipu.zcode" && (runtimeBin == "" || nodeBin == "") {
			return proxy.SpawnSpec{}, fmt.Errorf("%w: ZCode requires Node and the pinned CLI Runtime", session.ErrProxyNotReady)
		}
		extraOverrides := map[string]string{}
		if dshDir := strings.TrimSpace(cfg.DSHBridgePackageDir); dshDir != "" {
			extraOverrides[config.EnvDSHBridgePackageDir] = dshDir
		}
		if nodeBin != "" {
			extraOverrides[config.EnvNodeBin] = nodeBin
		}

		// 3. Apply per-agent launch args & env (including secrets resolved outside SQLite)
		// using the exact same agentlaunch.BuildLaunchSpec builder as POST /api/agents/{id}/launch-preview.
		if strings.TrimSpace(agentLaunchJSON) != "" {
			launchCfg := agentlaunch.ParsePersistedConfig(agentLaunchJSON)
			var secretValues map[string]string
			if len(launchCfg.SecretEnvKeys) > 0 && secStore != nil && agentID != "" {
				resolved, sErr := secStore.GetAll(ctx, agentID, launchCfg.SecretEnvKeys)
				if sErr != nil {
					return proxy.SpawnSpec{}, fmt.Errorf("resolve secret environment for agent %q: %w", agentID, sErr)
				}
				secretValues = resolved
			}
			launchOverrides, _, lErr := agentlaunch.BuildProxySpawnOverrides(agentlaunch.LaunchBuildInput{
				PluginID:     pluginID,
				BinaryPath:   runtimeBin,
				AgentHome:    agentHome,
				UserHome:     userHome,
				Launch:       launchCfg,
				SecretValues: secretValues,
			})
			if lErr != nil {
				return proxy.SpawnSpec{}, fmt.Errorf("build agent launch spec: %w", lErr)
			}
			runtimeBin, nodeBin, lErr = agentlaunch.PrepareRuntimeLauncher(cfg.DataDir, agentID, pluginID, runtimeBin, nodeBin, launchCfg.CustomArgs)
			if lErr != nil {
				return proxy.SpawnSpec{}, lErr
			}
			if nodeBin != "" {
				extraOverrides[config.EnvNodeBin] = nodeBin
			}
			switch pluginID {
			case "kimi", "grok", "ai.deepseek.harness", "com.zhipu.zcode", "works.earendil.pi":
				delete(launchOverrides, agentlaunch.EnvVarCustomArgs)
			}
			for k, v := range launchOverrides {
				extraOverrides[k] = v
			}
		}
		if len(extraOverrides) == 0 {
			extraOverrides = nil
		}

		return proxy.SpawnSpec{
			Command:     command,
			Args:        args,
			WorkDir:     workspacePath,
			HostVersion: cfg.ReleaseVersion,
			EnvOptions: proxy.ProxyEnvOptions{
				PluginID:       pluginID,
				PluginDataDir:  filepath.Join(cfg.DataDir, "plugin-data", pluginID),
				RuntimeBin:     runtimeBin,
				AgentHome:      agentHome,
				ExtraOverrides: extraOverrides,
			},
		}, nil
	}
}

func buildProductionRunnerInfo(ctx context.Context, store *sqlite.DB, startedAt time.Time) (ws.RunnerInfo, error) {
	sysCfg, err := store.Settings().Load(ctx)
	if err != nil {
		return ws.RunnerInfo{}, err
	}
	agents, err := store.Agents().List(ctx)
	if err != nil {
		return ws.RunnerInfo{}, err
	}
	return ws.RunnerInfo{
		Host:         sysCfg.Host,
		Latency:      0,
		StartedAgo:   fmt.Sprintf("%ds", int(time.Since(startedAt).Seconds())),
		Agents:       len(agents),
		Disk:         "?",
		CodexVersion: "?",
		CCVersion:    "?",
		WSRoot:       sysCfg.WorkspaceRoot,
	}, nil
}
