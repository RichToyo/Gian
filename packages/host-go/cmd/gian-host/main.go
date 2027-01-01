package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/agentlaunch"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/auth"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/importer"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/lifecycle"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/search"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

type runtimeOptions struct {
	Config    config.Config
	Stdin     io.Reader
	Stdout    io.Writer
	Stderr    io.Writer
	PID       int
	ReadyAddr chan<- string
	// OnHubReady is an optional test seam to observe the live Hub (e.g. for attention frame checks).
	OnHubReady func(*ws.Hub)
}

// validateRawPathEnv rejects any set GIAN_DATA_DIR or GIAN_DB_PATH environment variable
// that is empty, whitespace-only, or contains leading/trailing whitespace BEFORE
// config.LoadFromEnv can trim it and silently select a sibling directory/file (R9-01).
func validateRawPathEnv(lookup func(string) (string, bool)) error {
	for _, key := range []string{"GIAN_DATA_DIR", "GIAN_DB_PATH"} {
		raw, ok := lookup(key)
		if !ok {
			continue
		}
		if raw == "" || strings.TrimSpace(raw) == "" {
			return fmt.Errorf("%w: %s must not be empty or whitespace-only", importer.ErrInvalidOptions, key)
		}
		if raw != strings.TrimSpace(raw) {
			return fmt.Errorf("%w: %s (%q) must not have leading or trailing whitespace", importer.ErrInvalidOptions, key, raw)
		}
	}
	return nil
}

// hasEdgeWhitespacePathOrBase reports whether path p or its leaf basename has leading or
// trailing whitespace, so CLI preflight rejects symlinks targeting e.g. "gian.db ", " gian.db",
// "data ", or " data" strictly BEFORE sqlite.Open initializes any target DB (R13-03).
func hasEdgeWhitespacePathOrBase(p string) bool {
	if p != strings.TrimSpace(p) {
		return true
	}
	base := filepath.Base(p)
	return base != strings.TrimSpace(base)
}

func loadConfigStrict(lookup func(string) (string, bool)) (config.Config, error) {
	if err := validateRawPathEnv(lookup); err != nil {
		return config.Config{}, err
	}
	cfg, err := config.LoadFromEnv(lookup)
	if err != nil {
		return config.Config{}, err
	}
	// R10-01 & R11-01 & R13-03: Resolve POSIX symlink/.. components (rejecting non-directory
	// traversal like base/foo/.., canonical edge whitespace, and trailing separators on file paths)
	// BEFORE any filepath.Join or cfg.DBPath() call can lexically collapse ".."!
	if cfg.DataDir != "" {
		canonDataDir, err := sqlite.CanonicalizePath(cfg.DataDir)
		if err != nil {
			return config.Config{}, fmt.Errorf("%w: resolve GIAN_DATA_DIR %q: %w", importer.ErrInvalidOptions, cfg.DataDir, err)
		}
		if hasEdgeWhitespacePathOrBase(canonDataDir) {
			return config.Config{}, fmt.Errorf("%w: canonical GIAN_DATA_DIR %q must not have leading or trailing whitespace", importer.ErrInvalidOptions, canonDataDir)
		}
		if info, statErr := os.Stat(canonDataDir); statErr == nil && !info.IsDir() {
			return config.Config{}, fmt.Errorf("%w: GIAN_DATA_DIR %q is not a directory", importer.ErrInvalidOptions, cfg.DataDir)
		}
		cfg.DataDir = canonDataDir
	}
	if cfg.DBPathOverride != "" {
		if strings.HasSuffix(cfg.DBPathOverride, "/") || strings.HasSuffix(cfg.DBPathOverride, string(filepath.Separator)) {
			return config.Config{}, fmt.Errorf("%w: GIAN_DB_PATH %q must not end with a directory separator", importer.ErrInvalidOptions, cfg.DBPathOverride)
		}
		if sqlite.IsUnsupportedDatabasePath(cfg.DBPathOverride) {
			return config.Config{}, fmt.Errorf("%w: unsupported GIAN_DB_PATH %q", importer.ErrInvalidOptions, cfg.DBPathOverride)
		}
		// R12-02: Reject directory-only targets (including dangling symlinks ending in '/')!
		canonDB, err := sqlite.CanonicalizeFilePath(cfg.DBPathOverride)
		if err != nil {
			return config.Config{}, fmt.Errorf("%w: resolve GIAN_DB_PATH %q: %w", importer.ErrInvalidOptions, cfg.DBPathOverride, err)
		}
		if hasEdgeWhitespacePathOrBase(canonDB) {
			return config.Config{}, fmt.Errorf("%w: canonical GIAN_DB_PATH %q must not have leading or trailing whitespace", importer.ErrInvalidOptions, canonDB)
		}
		if sqlite.IsUnsupportedDatabasePath(canonDB) {
			return config.Config{}, fmt.Errorf("%w: unsupported canonical GIAN_DB_PATH %q", importer.ErrInvalidOptions, canonDB)
		}
		cfg.DBPathOverride = canonDB
	}
	return cfg, nil
}

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case agentlaunch.RuntimeLaunchMode:
			if len(os.Args) > 2 {
				_ = agentlaunch.ExecRuntime(os.Args[2], os.Args[3:])
			}
			_, _ = fmt.Fprintln(os.Stderr, "Agent runtime launch failed")
			os.Exit(1)
		case "-h", "--help", "help":
			_, _ = fmt.Fprintln(os.Stdout, "Usage: gian-host [--pa-request-path=false] | gian-host import-legacy [flags]")
			_, _ = fmt.Fprintln(os.Stdout, "Configuration is loaded from GIAN_* environment variables (e.g. GIAN_DATA_DIR, GIAN_HOST, GIAN_PORT).")
			return
		case "--version", "-v":
			ver := strings.TrimSpace(os.Getenv(config.EnvReleaseVersion))
			if ver == "" {
				ver = "0.8.8"
			}
			_, _ = fmt.Fprintln(os.Stdout, ver)
			return
		}
	}

	cfg, err := loadConfigStrict(os.LookupEnv)
	if err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "[gian] fatal config error: %v\n", err)
		os.Exit(1)
	}
	// Immediately strip Desktop-only UDS broker socket paths and host secrets
	// from process env so no future child process can inherit them.
	config.UnsetDesktopBrokerEnv()

	ctx, stopSignals := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stopSignals()

	if len(os.Args) > 1 && os.Args[1] == "import-legacy" {
		if err := runImportLegacy(ctx, cfg, os.Args[2:], os.Stdout); err != nil {
			_, _ = fmt.Fprintf(os.Stderr, "[gian] legacy import error: %v\n", err)
			os.Exit(1)
		}
		return
	}

	flags := flag.NewFlagSet("gian-host", flag.ExitOnError)
	requestPath := flags.Bool("pa-request-path", true, "use the PA request store unless disabled by environment or database")
	flags.Parse(os.Args[1:])
	cfg.PARequestPathDisabled = cfg.PARequestPathDisabled || !*requestPath

	err = run(ctx, runtimeOptions{
		Config: cfg,
		Stdin:  os.Stdin,
		Stdout: os.Stdout,
		Stderr: os.Stderr,
		PID:    os.Getpid(),
	})
	if err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "[gian] fatal host error: %v\n", err)
		os.Exit(1)
	}
}

func run(parentCtx context.Context, opts runtimeOptions) error {
	stdout := opts.Stdout
	if stdout == nil {
		stdout = os.Stdout
	}
	stderr := opts.Stderr
	if stderr == nil {
		stderr = os.Stderr
	}
	logger := slog.New(slog.NewTextHandler(stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))

	// P0-6: Refuse unauthenticated non-loopback bind before opening DB or socket.
	if err := opts.Config.ValidateBindSecurity(); err != nil {
		return err
	}

	ctx, cancel := context.WithCancel(parentCtx)
	defer cancel()

	// P0-5: Watch stdin EOF when managed by Electron Desktop (stdio: ['pipe', logFd, logFd]).
	// On macOS, Node child_process pipes are Unix domain sockets (os.ModeSocket), while
	// POSIX/Linux pipes are os.ModeNamedPipe. Ignore TTY/char devices (/dev/null) and regular files.
	if opts.Config.ParentManaged && isWatchableStdin(opts.Stdin) {
		lifecycle.WatchStdinEOF(opts.Stdin, func() {
			logger.Info("stdin EOF received from parent; initiating graceful shutdown")
			cancel()
		})
	}

	// P0-1: Automatically migrate legacy 0.7.x gian.db on first launch of 0.8.0 before
	// opening gian-v2.db, using an atomic staging DB promoted only after full commit & verification.
	if err := maybeAutoImportLegacy(ctx, opts.Config, stdout, logger); err != nil {
		return fmt.Errorf("auto legacy import: %w", err)
	}

	// Open clean-slate SQLite storage (performs read-only legacy DB isolation check,
	// WAL/FK/FTS5 trigram self-test, and embedded host_schema_migrations).
	store, err := sqlite.Open(ctx, sqlite.Options{
		Path:        opts.Config.DBPath(),
		DefaultHost: opts.Config.Host,
		HostFromEnv: opts.Config.HostFromEnv,
		DefaultPort: opts.Config.Port,
		PortFromEnv: opts.Config.PortFromEnv,
		LogWriter:   stdout,
	})
	if err != nil {
		return fmt.Errorf("open storage: %w", err)
	}
	if err := sqlite.AdoptChatFontDefault(ctx, store); err != nil {
		_ = store.Close()
		return fmt.Errorf("adopt the default chat text size: %w", err)
	}

	// P1-10 & P2-8: Resolve persisted host and port precedence independently so explicit
	// GIAN_PORT does not suppress loading a persisted host when GIAN_HOST is unset.
	effectiveCfg := opts.Config
	needPersistedHost := !effectiveCfg.HostFromEnv
	needPersistedPort := !effectiveCfg.PortFromEnv && effectiveCfg.Port != 0
	if needPersistedHost || needPersistedPort {
		if persisted, loadErr := store.Settings().Load(ctx); loadErr == nil {
			if needPersistedHost && persisted.Host != "" {
				effectiveCfg.Host = persisted.Host
			}
			if needPersistedPort && persisted.Port >= 1 && persisted.Port <= 65535 {
				effectiveCfg.Port = persisted.Port
			}
			if err := effectiveCfg.ValidateBindSecurity(); err != nil {
				_ = store.Close()
				return err
			}
		}
	}

	// P2-4: Contract format hook for Desktop host-startup-progress.ts log parsing;
	// M2 wires actual catalog/runtime provisioning downloads into this lifecycle hook.
	if effectiveCfg.ProvisionDevRuntimes {
		targetDir := effectiveCfg.DevRuntimeAssetsDir
		if targetDir == "" {
			targetDir = effectiveCfg.DataDir
		}
		lifecycle.LogProvisioning(stdout, "dev-runtimes", effectiveCfg.ReleaseVersion, targetDir)
	}

	// P0-4 & P1-21: Wire shared session authentication manager across both HTTP and WS
	// (never prints plaintext generated passwords to stdout/logs).
	authMgr := auth.NewManager(auth.ManagerOptions{
		Required: effectiveCfg.AuthRequired,
		Store:    store,
		DataDir:  effectiveCfg.DataDir,
	})
	if err := authMgr.EnsureConfigured(ctx, effectiveCfg.AuthUsername, effectiveCfg.AuthPassword, stdout); err != nil {
		_ = store.Close()
		return fmt.Errorf("configure auth: %w", err)
	}

	// Wire Desktop UDS broker clients (return ErrBrokerUnavailable when socket path is empty).
	ghBroker := desktop.NewGitHubBrokerClient(effectiveCfg.GitHubBrokerSocket)
	remoteBroker := desktop.NewRemoteBrokerClient(effectiveCfg.RemoteBrokerSocket)
	browserBroker := desktop.NewBrowserBrokerClient(effectiveCfg.BrowserBrokerSocket)
	computerBroker := desktop.NewComputerBrokerClient(effectiveCfg.ComputerBrokerSocket)
	logger.Info("host subsystems initialized",
		"version", effectiveCfg.ReleaseVersion,
		"data_dir", effectiveCfg.DataDir,
		"db_path", effectiveCfg.DBPath(),
		"github_broker", ghBroker.Available(),
		"remote_broker", remoteBroker.Available(),
		"browser_broker", browserBroker.Available(),
		"computer_broker", computerBroker.Available(),
	)

	// Bind listener first so ephemeral port 0 resolves its actual port for Origin/Host guards.
	ln, err := net.Listen("tcp", effectiveCfg.ListenAddr())
	if err != nil {
		_ = store.Close()
		return fmt.Errorf("listen %s: %w", effectiveCfg.ListenAddr(), err)
	}
	boundAddr := ln.Addr().String()
	if _, portStr, splitErr := net.SplitHostPort(boundAddr); splitErr == nil {
		if p, convErr := strconv.Atoi(portStr); convErr == nil {
			effectiveCfg.Port = p
		}
	}
	expectedOrigin := "http://" + boundAddr

	evBus := bus.New()
	startedAt := time.Now()

	var m2 *m2Runtime
	var m45 *m4m5Runtime
	wsHub := ws.NewHub(ws.HubOptions{
		ValidateToken:  makeWSTokenValidator(effectiveCfg, authMgr),
		AllowedOrigins: effectiveCfg.AllowedOrigins,
		Logger:         logger,
		StateSync: func(reqCtx context.Context) (ws.StateSyncMessage, error) {
			runner, err := buildProductionRunnerInfo(reqCtx, store, startedAt)
			if err != nil {
				return ws.StateSyncMessage{}, err
			}
			msg, err := m2.Sessions.BuildStateSync(reqCtx, runner)
			if err != nil {
				return ws.StateSyncMessage{}, err
			}
			inboxSnap, err := store.Inbox().Snapshot(reqCtx, 50)
			if err != nil {
				return ws.StateSyncMessage{}, err
			}
			msg.Inbox = &inboxSnap
			return msg, nil
		},
		// P2-4: Shared Messages Dock badge count (packages/shared/src/messages-badge.ts).
		BadgeCount: func(reqCtx context.Context) int {
			count, err := store.MessagesBadgeCount(reqCtx)
			if err != nil {
				logger.Warn("failed to compute messages badge count", "error", err)
				return 0
			}
			return count
		},
		// P2-5: Live attention:lookup reconciliation against SQLite inbox_items.
		AttentionLookup: func(reqCtx context.Context, refs []ws.AttentionInboxRef) []ws.AttentionControlItem {
			out, inbox := m45.attention.lookup(reqCtx, m45.IMV2, refs)
			qRefs := make([]storage.AttentionLookupRef, 0, len(inbox))
			for _, r := range inbox {
				qRefs = append(qRefs, storage.AttentionLookupRef{ID: r.ID, Generation: r.Generation})
			}
			items, err := store.Inbox().LookupAttentionControl(reqCtx, qRefs)
			if err != nil {
				logger.Warn("attention:lookup failed", "error", err)
				return out
			}
			for _, it := range items {
				out = append(out, ws.AttentionControlItem{
					ID:         it.ID,
					Generation: it.Generation,
					Revision:   it.Revision,
					Read:       it.Read,
					Terminal:   it.Terminal,
				})
			}
			return out
		},
	})
	m2, err = newM2Runtime(ctx, effectiveCfg, store, evBus, wsHub, ghBroker, logger)
	if err != nil {
		_ = ln.Close()
		_ = store.Close()
		return err
	}
	m2.Terminal.SetAgentLoginResolver(m2.Sessions.ResolveAgentLogin)
	searchSvc := search.NewService(store)
	go func() {
		if err := searchSvc.EnsureBackfillIfNeeded(ctx); err != nil && ctx.Err() == nil {
			logger.Warn("startup search backfill failed", "error", err)
		}
	}()

	m45, err = newM4M5Runtime(ctx, effectiveCfg, expectedOrigin, store, evBus, wsHub, m2.Sessions, browserBroker, logger)
	if err == nil {
		m45.Computer = computerBroker
		m45.Dispatcher.SetComputerClient(computerBroker)
		if enabled, enabledErr := mcp.ComputerUseEnabled(ctx, m45.Dispatcher); enabledErr == nil && enabled {
			if _, configureErr := computerBroker.Call(ctx, "computer.configure", map[string]any{"enabled": true, "restore": true}, desktop.ComputerActor{
				CallerID: "internal-session:settings-computer-use", SessionID: "settings-computer-use",
			}); configureErr != nil {
				logger.Warn("failed to restore Computer Use enablement; disabling it", "error", configureErr)
				_ = mcp.SetComputerUseEnabled(ctx, m45.Dispatcher, false)
			}
		}
	}
	if err != nil {
		_ = m2.Close(ctx)
		_ = ln.Close()
		_ = store.Close()
		return err
	}
	m45.AttachSearch(searchSvc)
	if opts.OnHubReady != nil {
		opts.OnHubReady(wsHub)
	}

	var imScopeChecker func(context.Context, string) bool
	if m45.IMV2Bridge != nil {
		imScopeChecker = m45.IMV2Bridge.HasConversation
	}

	apiSrv := httpapi.NewHandler(httpapi.ServerDeps{
		Config:         effectiveCfg,
		Store:          store,
		Bus:            evBus,
		WSHub:          wsHub,
		Auth:           authMgr,
		Search:         searchSvc,
		Logger:         logger,
		ExpectedOrigin: expectedOrigin,
		RemoteBroker:   remoteBroker,
		IMScopeChecker: imScopeChecker,
		OutOfBandMux:   m45.OutOfBandMux(),
		RegisterSessionRoutes: func(mux *http.ServeMux) {
			m2.Sessions.RegisterRoutes(mux)
			m2.Terminal.RegisterLoginRoute(mux)
		},
		RegisterIMRoutes:      m45.RegisterIMRoutes,
		RegisterExtraRoutes:   m45.RegisterExtraRoutes,
		SlackBridgeCapability: m45.SlackBridgeCapability(),
	})

	// P1-15: Explicit HTTP server deadlines; WS handler clears them per-connection before hijack.
	// Allow 90s write deadline so cold proxy/runtime bring-up (e.g. agy lane launch) and
	// large native-session listing RPCs do not drop active local HTTP connections prematurely.
	httpServer := &http.Server{
		Handler:           apiSrv,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      90 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	serveErrCh := make(chan error, 1)
	go func() {
		err := httpServer.Serve(ln)
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErrCh <- err
			return
		}
		serveErrCh <- nil
	}()

	// Everything that takes part in a turn is wired now.
	m2.Sessions.ResumeQueues()

	_, _ = fmt.Fprintf(stdout, "[gian] listening on http://%s\n", boundAddr)
	if opts.ReadyAddr != nil {
		opts.ReadyAddr <- boundAddr
	}

	var serveErr error
	select {
	case <-ctx.Done():
	case serveErr = <-serveErrCh:
		cancel()
	}

	// Bounded graceful drain inside Desktop's 15s shutdown budget.
	drainStatus := lifecycle.RunShutdown([]lifecycle.ShutdownStep{
		{
			Name:    "http-server",
			Timeout: lifecycle.BudgetHTTP,
			Run: func(stepCtx context.Context) error {
				return httpServer.Shutdown(stepCtx)
			},
		},
		{
			Name:    "m4-m5-subsystems",
			Timeout: lifecycle.BudgetToolRPC,
			Run: func(stepCtx context.Context) error {
				return m45.Stop(stepCtx)
			},
		},
		{
			Name:    "m2-session-proxy",
			Timeout: lifecycle.BudgetToolRPC,
			Run: func(stepCtx context.Context) error {
				return m2.Close(stepCtx)
			},
		},
		{
			Name:    "ws-hub",
			Timeout: lifecycle.BudgetToolRPC,
			Run: func(stepCtx context.Context) error {
				return wsHub.Close(stepCtx)
			},
		},
		{
			Name:    "http-resources",
			Timeout: time.Second,
			Run: func(context.Context) error {
				return apiSrv.Close()
			},
		},
		{
			Name:    "event-bus",
			Timeout: time.Second,
			Run: func(stepCtx context.Context) error {
				err := m45.Close(stepCtx) // posts the last answers
				evBus.Close()
				return err
			},
		},
		{
			Name:    "sqlite-checkpoint",
			Timeout: lifecycle.BudgetStorage,
			Run: func(stepCtx context.Context) error {
				return store.Checkpoint(stepCtx)
			},
		},
		{
			Name:    "sqlite-close",
			Timeout: lifecycle.BudgetStorage,
			Run: func(context.Context) error {
				return store.Close()
			},
		},
	}, stderr)

	if err := lifecycle.WriteDrainedMarker(effectiveCfg.DrainedMarker, opts.PID, drainStatus); err != nil {
		logger.Error("failed to write drained marker", "path", effectiveCfg.DrainedMarker, "error", err)
	}
	return serveErr
}

// isWatchableStdin accepts non-file readers (io.Pipe in tests) and *os.File handles
// backed by either a POSIX FIFO (os.ModeNamedPipe) OR a Unix domain socketpair
// (os.ModeSocket, which Node.js child_process.spawn stdio:'pipe' creates on macOS).
func isWatchableStdin(r io.Reader) bool {
	if r == nil {
		return false
	}
	f, ok := r.(*os.File)
	if !ok {
		return true
	}
	info, err := f.Stat()
	if err != nil {
		return false
	}
	return info.Mode()&(os.ModeNamedPipe|os.ModeSocket) != 0
}

func makeWSTokenValidator(cfg config.Config, authMgr *auth.Manager) ws.TokenValidator {
	return func(token string, mode ws.ClientMode) (string, bool) {
		if token == "" {
			return "", false
		}
		if !cfg.AuthRequired {
			return "dev", true
		}
		if mode == ws.ModeAttention && cfg.DesktopToken != "" &&
			len(token) == len(cfg.DesktopToken) &&
			subtle.ConstantTimeCompare([]byte(token), []byte(cfg.DesktopToken)) == 1 {
			return "desktop", true
		}
		if authMgr != nil {
			return authMgr.ValidateToken(token)
		}
		return "", false
	}
}

func acquireAutoImportLock(lockPath string) (func(), error) {
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open auto-import lock %s: %w", lockPath, err)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("acquire exclusive auto-import lock %s: %w", lockPath, err)
	}
	return func() {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		_ = f.Close()
	}, nil
}

func validateOwnedRegularStagingFile(path, expectedDir string) (os.FileInfo, error) {
	if filepath.Dir(path) != expectedDir {
		return nil, fmt.Errorf("%w: staging path %s escaped target directory %s", importer.ErrInvalidOptions, path, expectedDir)
	}
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: staging path %s must be a regular non-symlink file", importer.ErrInvalidOptions, path)
	}
	if st, ok := info.Sys().(*syscall.Stat_t); ok && st.Uid != uint32(os.Geteuid()) {
		return nil, fmt.Errorf("%w: staging path %s is owned by uid %d (expected %d)", importer.ErrInvalidPermissions, path, st.Uid, os.Geteuid())
	}
	return info, nil
}

func removeOwnedRegularStagingFile(path, expectedDir string) error {
	_, err := validateOwnedRegularStagingFile(path, expectedDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("validate staging file %s: %w", path, err)
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove staging file %s: %w", path, err)
	}
	return nil
}

// autoImportBeforePromoteHook is an internal test seam invoked after staging checkpoint/close
// and immediately before pre-promotion source revalidation + promotion (P0-B).
var autoImportBeforePromoteHook func() error

// recoverCrashedPromotionLink finishes recovery if a previous hard-link promotion crashed
// between link(staging, target) and unlink(staging), leaving both names pointing to the same
// inode with Nlink==2 (which sqlite.Open would otherwise reject, P0-A).
func recoverCrashedPromotionLink(stagingDB, targetDB, expectedDir string) error {
	tInfo, tErr := os.Lstat(targetDB)
	if errors.Is(tErr, os.ErrNotExist) {
		return nil
	}
	if tErr != nil {
		return fmt.Errorf("inspect target database %s during crash recovery: %w", targetDB, tErr)
	}
	sInfo, sErr := os.Lstat(stagingDB)
	if errors.Is(sErr, os.ErrNotExist) {
		return nil
	}
	if sErr != nil {
		return fmt.Errorf("inspect staging database %s during crash recovery: %w", stagingDB, sErr)
	}
	if !os.SameFile(tInfo, sInfo) {
		return nil
	}
	if _, err := validateOwnedRegularStagingFile(targetDB, expectedDir); err != nil {
		return fmt.Errorf("validate target during promotion recovery: %w", err)
	}
	if _, err := validateOwnedRegularStagingFile(stagingDB, expectedDir); err != nil {
		return fmt.Errorf("validate staging during promotion recovery: %w", err)
	}
	if st, ok := tInfo.Sys().(*syscall.Stat_t); ok && st.Nlink == 2 {
		if err := os.Remove(stagingDB); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("unlink recovered staging link %s: %w", stagingDB, err)
		}
		for _, suffix := range []string{"-wal", "-shm"} {
			if err := removeOwnedRegularStagingFile(stagingDB+suffix, expectedDir); err != nil {
				return fmt.Errorf("clean recovered staging sidecar: %w", err)
			}
		}
		if err := sqlite.FsyncDir(expectedDir); err != nil {
			return fmt.Errorf("fsync target directory after promotion recovery: %w", err)
		}
	}
	return nil
}

func promoteStagingNoReplace(stagingDB, targetDB, expectedDir string) error {
	if _, err := validateOwnedRegularStagingFile(stagingDB, expectedDir); err != nil {
		return fmt.Errorf("validate staging database before promotion: %w", err)
	}
	if _, err := os.Lstat(targetDB); err == nil {
		return fmt.Errorf("target database %s already exists; refusing to overwrite during promotion", targetDB)
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("verify target database absence %s: %w", targetDB, err)
	}
	// P0-A: Use atomic no-replace promotion (renamex_np(RENAME_EXCL) on macOS) and NEVER
	// fall back to a clobbering os.Rename.
	if err := sqlite.RenameNoReplace(stagingDB, targetDB); err != nil {
		if errors.Is(err, os.ErrExist) {
			return fmt.Errorf("target database %s already exists; refusing to overwrite during promotion", targetDB)
		}
		return fmt.Errorf("promote migrated database: %w", err)
	}
	return nil
}

// maybeAutoImportLegacy detects a first-launch 0.7.x -> 0.8.0 upgrade under an exclusive
// migration file lock and runs importer.Import atomically via <dbPath>.importing before
// sqlite.Open creates an empty gian-v2.db (P0-1, P0-04, P0-05, P0-A, P0-B, P1-A, P1-06).
func maybeAutoImportLegacy(ctx context.Context, cfg config.Config, stdout io.Writer, logger *slog.Logger) error {
	if strings.TrimSpace(os.Getenv("GIAN_DISABLE_AUTO_LEGACY_IMPORT")) == "1" {
		return nil
	}
	if strings.TrimSpace(cfg.DataDir) == "" {
		return nil
	}
	dbPath := cfg.DBPath()
	if strings.TrimSpace(dbPath) == "" || sqlite.IsUnsupportedDatabasePath(dbPath) {
		return nil
	}
	// If dataDir does not exist yet (brand-new install), there is no legacy DB to migrate.
	if _, err := os.Stat(cfg.DataDir); errors.Is(err, os.ErrNotExist) {
		return nil
	} else if err != nil {
		return fmt.Errorf("inspect data directory %s: %w (fix permissions or set GIAN_DISABLE_AUTO_LEGACY_IMPORT=1 to bypass)", cfg.DataDir, err)
	}

	// Fast pre-lock skip ONLY when target DB is confirmed present AND no leftover .importing
	// file exists (so a crashed Nlink=2 promotion link enters the lock and recovers cleanly, P0-A),
	// or when legacy DB is confirmed absent while target is absent.
	if _, err := os.Lstat(dbPath); err == nil {
		if _, stgErr := os.Lstat(dbPath + ".importing"); errors.Is(stgErr, os.ErrNotExist) {
			return nil
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect target database %s: %w", dbPath, err)
	} else {
		legacyDB := filepath.Join(cfg.DataDir, "gian.db")
		if _, legErr := os.Lstat(legacyDB); errors.Is(legErr, os.ErrNotExist) {
			return nil
		}
	}
	legacyDB := filepath.Join(cfg.DataDir, "gian.db")

	canonDBPath, err := sqlite.CanonicalizeFilePath(dbPath)
	if err != nil {
		return fmt.Errorf("resolve target database path %s: %w", dbPath, err)
	}
	targetDir := filepath.Dir(canonDBPath)

	// P0-04 & P0-A: Acquire an exclusive migration file lock BEFORE crash-link recovery,
	// target absence check, stale staging cleanup, import, and atomic promotion.
	unlock, err := acquireAutoImportLock(canonDBPath + ".import.lock")
	if err != nil {
		return err
	}
	defer unlock()

	stagingDB := canonDBPath + ".importing"
	if err := recoverCrashedPromotionLink(stagingDB, canonDBPath, targetDir); err != nil {
		return err
	}

	// Re-check target DB absence under the exclusive lock (another Host may have just promoted it).
	if _, err := os.Lstat(canonDBPath); err == nil {
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect target database %s under lock: %w", canonDBPath, err)
	}
	for _, suffix := range []string{"-wal", "-shm"} {
		sidecar := canonDBPath + suffix
		if _, err := os.Lstat(sidecar); err == nil {
			return fmt.Errorf("orphaned target sidecar %s exists without %s; remove or repair it before startup (or set GIAN_DISABLE_AUTO_LEGACY_IMPORT=1)", sidecar, canonDBPath)
		} else if !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("inspect target sidecar %s: %w", sidecar, err)
		}
	}

	// P0-05: Fail closed on ANY legacy DB inspection error so startup NEVER silently creates
	// an empty gian-v2.db and permanently suppresses auto-migration.
	if _, err := os.Lstat(legacyDB); errors.Is(err, os.ErrNotExist) {
		return nil
	} else if err != nil {
		return fmt.Errorf("inspect legacy database %s: %w (fix permissions or set GIAN_DISABLE_AUTO_LEGACY_IMPORT=1 to bypass)", legacyDB, err)
	}
	info, err := os.Stat(legacyDB)
	if err != nil {
		return fmt.Errorf("stat legacy database %s: %w (fix permissions/symlink or set GIAN_DISABLE_AUTO_LEGACY_IMPORT=1 to bypass)", legacyDB, err)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%w: legacy database path %s is not a regular file (move/repair it or set GIAN_DISABLE_AUTO_LEGACY_IMPORT=1 to bypass)", importer.ErrInvalidLegacyData, legacyDB)
	}
	if err := importer.CheckDistinctDatabasePaths(legacyDB, canonDBPath); err != nil {
		return fmt.Errorf("validate legacy and target database paths: %w", err)
	}
	isSQLite, appID, err := sqlite.InspectSQLiteHeader(legacyDB)
	if err != nil {
		return fmt.Errorf("inspect legacy database header %s: %w (fix permissions or set GIAN_DISABLE_AUTO_LEGACY_IMPORT=1 to bypass)", legacyDB, err)
	}
	if !isSQLite {
		return fmt.Errorf("%w: legacy database %s is not a valid SQLite database (repair/move it or set GIAN_DISABLE_AUTO_LEGACY_IMPORT=1 to start fresh)", importer.ErrInvalidLegacyData, legacyDB)
	}
	if appID == sqlite.SchemaApplicationID {
		return nil
	}

	retainDays := 30
	if rawDays := strings.TrimSpace(os.Getenv("GIAN_LEGACY_IMPORT_RETAIN_DAYS")); rawDays != "" {
		parsed, pErr := strconv.Atoi(rawDays)
		if pErr != nil || parsed < 0 || parsed > importer.MaxRetainDays {
			return fmt.Errorf("%w: invalid GIAN_LEGACY_IMPORT_RETAIN_DAYS=%q (must be integer between 0 and %d)", importer.ErrInvalidOptions, rawDays, importer.MaxRetainDays)
		}
		retainDays = parsed
	}

	cleanupStaging := func() error {
		for _, suffix := range []string{"", "-wal", "-shm"} {
			if err := removeOwnedRegularStagingFile(stagingDB+suffix, targetDir); err != nil {
				return err
			}
		}
		return nil
	}
	if err := cleanupStaging(); err != nil {
		return fmt.Errorf("clean stale staging files: %w", err)
	}

	promoted := false
	defer func() {
		if !promoted {
			_ = cleanupStaging()
		}
	}()

	var outMu sync.Mutex
	writeProgress := func(stage, detail string) {
		outMu.Lock()
		defer outMu.Unlock()
		_, _ = fmt.Fprintf(stdout, "[gian] legacy-import: %s %s\n", stage, detail)
	}

	writeProgress("starting", fmt.Sprintf("retain_days=%d", retainDays))
	if logger != nil {
		logger.Info("detected legacy 0.7.x database; starting automatic migration",
			"legacy_db", legacyDB,
			"target_db", canonDBPath,
			"retain_days", retainDays,
		)
	}

	stagingStore, err := sqlite.Open(ctx, sqlite.Options{
		Path:        stagingDB,
		DefaultHost: cfg.Host,
		HostFromEnv: cfg.HostFromEnv,
		DefaultPort: cfg.Port,
		PortFromEnv: cfg.PortFromEnv,
		LogWriter:   io.Discard,
	})
	if err != nil {
		return fmt.Errorf("open staging storage: %w", err)
	}

	report, err := importer.Import(ctx, stagingStore, importer.Options{
		LegacyDBPath:             legacyDB,
		LegacyDataDir:            cfg.DataDir,
		TargetDataDir:            cfg.DataDir,
		CopyBotMemory:            true,
		CopyConnectorCredentials: true,
		RetainDays:               retainDays,
		Progress: func(stage, detail string) {
			if stage == "starting" && detail == "" {
				return
			}
			writeProgress(stage, detail)
		},
	})
	if err != nil {
		_ = stagingStore.Close()
		return err
	}

	// P1-A: Emit periodic heartbeat while checkpointing a potentially large staging WAL.
	ckptDone := make(chan struct{})
	ckptStopped := make(chan struct{})
	go func() {
		defer close(ckptStopped)
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ckptDone:
				return
			case <-ticker.C:
				writeProgress("verifying", "finalizing staging database checkpoint")
			}
		}
	}()
	ckptErr := stagingStore.Checkpoint(ctx)
	close(ckptDone)
	<-ckptStopped
	if ckptErr != nil {
		_ = stagingStore.Close()
		return fmt.Errorf("checkpoint staging storage: %w", ckptErr)
	}
	if err := stagingStore.Close(); err != nil {
		return fmt.Errorf("close staging storage: %w", err)
	}
	// Remove checkpointed WAL/SHM sidecars before atomic no-replace promotion of the single DB file.
	for _, suffix := range []string{"-wal", "-shm"} {
		if err := removeOwnedRegularStagingFile(stagingDB+suffix, targetDir); err != nil {
			return fmt.Errorf("clean staging sidecar before promotion: %w", err)
		}
	}

	if autoImportBeforePromoteHook != nil {
		if err := autoImportBeforePromoteHook(); err != nil {
			return err
		}
	}
	// P0-B: Revalidate live legacy DB + -wal consistency immediately after staging checkpoint/close
	// and immediately BEFORE atomic promotion so a concurrent 0.7.x write never publishes stale data!
	if report.VerifySourceUnchanged != nil {
		if err := report.VerifySourceUnchanged(); err != nil {
			return fmt.Errorf("legacy source changed before promotion: %w", err)
		}
	}

	if err := promoteStagingNoReplace(stagingDB, canonDBPath, targetDir); err != nil {
		return err
	}
	promoted = true

	if logger != nil {
		logger.Info("automatic legacy import complete",
			"duration_ms", report.DurationMs,
			"retain_days", report.RetainDays,
			"retained_sessions", report.Counts.Sessions,
			"pruned_sessions", report.Pruned.Sessions,
			"retained_events", report.Counts.Events,
			"pruned_events", report.Pruned.Events,
			"retained_artifacts", report.Counts.EventArtifacts,
			"pruned_artifacts", report.Pruned.EventArtifacts,
			"bots", report.Counts.Bots,
			"schedules", report.Counts.Schedules,
			"workspaces", report.Counts.Workspaces,
		)
	}
	return nil
}

// runImportLegacy executes the strictly read-only 0.7.x -> 0.8.0 importer behind M1's
// gian-v2.db ownership guard (P0-13, P0-2b, P1-4, P2-1, P2-2, R8-05, R9-05, R10-01, R10-03).
func runImportLegacy(ctx context.Context, cfg config.Config, args []string, stdout io.Writer) error {
	// R8-01 & R10-01: Validate whitespace and canonicalize DataDir/DBPathOverride via POSIX
	// symlink/.. resolution BEFORE filepath.Join computes default --legacy-db or gian-v2.db!
	if cfg.DataDir == "" || strings.TrimSpace(cfg.DataDir) == "" || cfg.DataDir != strings.TrimSpace(cfg.DataDir) {
		return fmt.Errorf("%w: invalid target data dir %q (empty or leading/trailing whitespace)", importer.ErrInvalidOptions, cfg.DataDir)
	}
	if cfg.DBPathOverride != strings.TrimSpace(cfg.DBPathOverride) {
		return fmt.Errorf("%w: invalid target database path %q (leading/trailing whitespace)", importer.ErrInvalidOptions, cfg.DBPathOverride)
	}
	canonDataDir, err := sqlite.CanonicalizePath(cfg.DataDir)
	if err != nil {
		return fmt.Errorf("%w: resolve target data dir %q: %w", importer.ErrInvalidOptions, cfg.DataDir, err)
	}
	if hasEdgeWhitespacePathOrBase(canonDataDir) {
		return fmt.Errorf("%w: canonical target data dir %q must not have leading or trailing whitespace", importer.ErrInvalidOptions, canonDataDir)
	}
	if info, statErr := os.Stat(canonDataDir); statErr == nil && !info.IsDir() {
		return fmt.Errorf("%w: target data dir %q is not a directory", importer.ErrInvalidOptions, cfg.DataDir)
	}
	rawTargetDB := cfg.DBPathOverride
	if rawTargetDB == "" {
		rawTargetDB = filepath.Join(canonDataDir, "gian-v2.db")
	} else if strings.HasSuffix(rawTargetDB, "/") || strings.HasSuffix(rawTargetDB, string(filepath.Separator)) {
		return fmt.Errorf("%w: target database path %q must not end with a directory separator", importer.ErrInvalidOptions, rawTargetDB)
	}

	fs := flag.NewFlagSet("import-legacy", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	defaultLegacy := filepath.Join(canonDataDir, "gian.db")
	legacyDB := fs.String("legacy-db", defaultLegacy, "path to legacy 0.7.x gian.db")
	sourceDB := fs.String("source", "", "alias for --legacy-db (path to legacy 0.7.x gian.db)")
	targetDBFlag := fs.String("target", "", "optional override path for target 0.8.0 SQLite DB")
	legacyDir := fs.String("legacy-dir", "", "optional legacy data directory")
	copyMemory := fs.Bool("copy-memory", true, "non-destructively copy bot memory directories")
	copyConns := fs.Bool("copy-connectors", true, "non-destructively copy active managed connector credential files (0600)")
	retainDays := fs.Int("retain-days", 30, "retain sessions updated within the last N days (0 disables age filtering)")
	dryRun := fs.Bool("dry-run", false, "validate and report without mutating target DB")
	force := fs.Bool("force", false, "bypass completion marker (still idempotent)")
	forceReverify := fs.Bool("force-reverify", false, "re-verify committed target DB against legacy source even when completion marker matches")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *retainDays < 0 || *retainDays > importer.MaxRetainDays {
		return fmt.Errorf("%w: --retain-days must be between 0 and %d (got %d)", importer.ErrInvalidOptions, importer.MaxRetainDays, *retainDays)
	}
	// R13-02: Reject unexpected positional arguments strictly BEFORE opening storage so invocations
	// such as "--copy-memory false --dry-run" NEVER silently stop flag parsing and run a real import!
	if fs.NArg() != 0 {
		return fmt.Errorf("%w: unexpected positional arguments %q (use --flag=value for boolean flags such as --copy-memory=false)", importer.ErrInvalidOptions, fs.Args())
	}
	explicitFlags := make(map[string]bool)
	fs.Visit(func(f *flag.Flag) {
		explicitFlags[f.Name] = true
	})
	if explicitFlags["source"] {
		if explicitFlags["legacy-db"] {
			return fmt.Errorf("%w: specify either --legacy-db or --source, not both", importer.ErrInvalidOptions)
		}
		*legacyDB = *sourceDB
	}
	if explicitFlags["target"] {
		if *targetDBFlag == "" || strings.TrimSpace(*targetDBFlag) == "" || *targetDBFlag != strings.TrimSpace(*targetDBFlag) {
			return fmt.Errorf("%w: invalid --target path %q", importer.ErrInvalidOptions, *targetDBFlag)
		}
		if strings.HasSuffix(*targetDBFlag, "/") || strings.HasSuffix(*targetDBFlag, string(filepath.Separator)) {
			return fmt.Errorf("%w: --target path %q must not end with a directory separator", importer.ErrInvalidOptions, *targetDBFlag)
		}
		rawTargetDB = *targetDBFlag
	}

	// R8-01 & R8-05 & R12-03: Validate CLI paths (rejecting empty/leading/trailing whitespace,
	// explicit empty --legacy-dir, and SQLite memory sentinels or file: URIs) STRICTLY BEFORE
	// calling sqlite.Open so --dry-run with invalid legacy input NEVER creates gian-v2.db!
	if *legacyDB == "" || strings.TrimSpace(*legacyDB) == "" || *legacyDB != strings.TrimSpace(*legacyDB) {
		return fmt.Errorf("%w: invalid --legacy-db path %q (empty or leading/trailing whitespace)", importer.ErrInvalidOptions, *legacyDB)
	}
	if strings.HasSuffix(*legacyDB, "/") || strings.HasSuffix(*legacyDB, string(filepath.Separator)) {
		return fmt.Errorf("%w: --legacy-db path %q must not end with a directory separator", importer.ErrInvalidOptions, *legacyDB)
	}
	if explicitFlags["legacy-dir"] && (*legacyDir == "" || strings.TrimSpace(*legacyDir) == "") {
		return fmt.Errorf("%w: --legacy-dir must not be empty or whitespace-only when explicitly specified", importer.ErrInvalidOptions)
	}
	if *legacyDir != strings.TrimSpace(*legacyDir) {
		return fmt.Errorf("%w: invalid --legacy-dir path %q (leading/trailing whitespace)", importer.ErrInvalidOptions, *legacyDir)
	}
	if sqlite.IsUnsupportedDatabasePath(*legacyDB) {
		return fmt.Errorf("%w: unsupported --legacy-db path %q", importer.ErrInvalidOptions, *legacyDB)
	}
	if sqlite.IsUnsupportedDatabasePath(rawTargetDB) {
		return fmt.Errorf("%w: unsupported target database path %q", importer.ErrInvalidOptions, rawTargetDB)
	}
	canonTargetDB, err := sqlite.CanonicalizeFilePath(rawTargetDB)
	if err != nil {
		return fmt.Errorf("%w: resolve target database path %q: %w", importer.ErrInvalidOptions, rawTargetDB, err)
	}
	if hasEdgeWhitespacePathOrBase(canonTargetDB) {
		return fmt.Errorf("%w: canonical target database path %q must not have leading or trailing whitespace", importer.ErrInvalidOptions, canonTargetDB)
	}
	if sqlite.IsUnsupportedDatabasePath(canonTargetDB) {
		return fmt.Errorf("%w: unsupported canonical target database path %q", importer.ErrInvalidOptions, canonTargetDB)
	}

	// R2-01 & R10-01: Refuse same-target database BEFORE calling sqlite.Open (using POSIX
	// symlink/.. canonicalization so WAL-only legacy DBs are never touched even on --dry-run!).
	if err := importer.CheckDistinctDatabasePaths(*legacyDB, canonTargetDB); err != nil {
		return err
	}

	// R8-05 & R9-05 & R10-01 & R12-02 & R13-03: Strictly resolve source path via POSIX symlink/..
	// semantics (rejecting directory-only targets and canonical edge whitespace), requiring the
	// source to exist without loops/dangling targets, be a regular file, pass sentinel/distinct-path
	// checks, AND pass hard-link checks BEFORE sqlite.Open (R10-03)!
	canonLegacy, err := sqlite.CanonicalizeFilePath(*legacyDB)
	if err != nil {
		return fmt.Errorf("%w: resolve --legacy-db source %q: %w", importer.ErrInvalidOptions, *legacyDB, err)
	}
	if _, err := filepath.EvalSymlinks(*legacyDB); err != nil {
		return fmt.Errorf("%w: invalid --legacy-db source %q: %v", importer.ErrInvalidOptions, *legacyDB, err)
	}
	if err := importer.CheckDistinctDatabasePaths(canonLegacy, canonTargetDB); err != nil {
		return err
	}
	if hasEdgeWhitespacePathOrBase(canonLegacy) {
		return fmt.Errorf("%w: canonical --legacy-db path %q must not have leading or trailing whitespace", importer.ErrInvalidOptions, canonLegacy)
	}
	if sqlite.IsUnsupportedDatabasePath(canonLegacy) {
		return fmt.Errorf("%w: unsupported canonical --legacy-db path %q", importer.ErrInvalidOptions, canonLegacy)
	}
	legacyInfo, err := os.Stat(canonLegacy)
	if err != nil {
		return fmt.Errorf("%w: stat --legacy-db source %q: %v", importer.ErrInvalidOptions, *legacyDB, err)
	}
	if !legacyInfo.Mode().IsRegular() {
		return fmt.Errorf("%w: --legacy-db source %q must be a regular file", importer.ErrInvalidOptions, *legacyDB)
	}
	// R10-03: Reject hard-linked source DB, -wal, or -shm strictly BEFORE sqlite.Open!
	if err := importer.CheckSourceHardLinks(canonLegacy); err != nil {
		return err
	}

	canonLegacyDir := ""
	if *legacyDir != "" {
		// R11-01 & R11-04 & R13-03: Validate explicitly supplied --legacy-dir BEFORE sqlite.Open so
		// missing, dangling-symlink, non-directory, canonical-edge-whitespace, or non-directory-traversal
		// --legacy-dir fails identically on BOTH --dry-run and real import without initializing gian-v2.db!
		canonLegacyDir, err = sqlite.CanonicalizePath(*legacyDir)
		if err != nil {
			return fmt.Errorf("%w: resolve --legacy-dir %q: %w", importer.ErrInvalidOptions, *legacyDir, err)
		}
		if _, err := filepath.EvalSymlinks(*legacyDir); err != nil {
			return fmt.Errorf("%w: invalid --legacy-dir %q: %v", importer.ErrInvalidOptions, *legacyDir, err)
		}
		if hasEdgeWhitespacePathOrBase(canonLegacyDir) {
			return fmt.Errorf("%w: canonical --legacy-dir path %q must not have leading or trailing whitespace", importer.ErrInvalidOptions, canonLegacyDir)
		}
		ldInfo, err := os.Stat(canonLegacyDir)
		if err != nil {
			return fmt.Errorf("%w: stat --legacy-dir %q: %v", importer.ErrInvalidOptions, *legacyDir, err)
		}
		if !ldInfo.IsDir() {
			return fmt.Errorf("%w: --legacy-dir %q must be a directory", importer.ErrInvalidOptions, *legacyDir)
		}
	}

	// P2-2 & P1-05: Always run --dry-run against an isolated temporary SQLite DB (cloning any
	// existing target DB + WAL/SHM via APFS CoW CloneOrCopyFile) so --dry-run NEVER creates
	// gian-v2.db in an empty dir AND NEVER opens an existing real target V2 DB writable!
	openDBPath := canonTargetDB
	if *dryRun {
		dryTmpDir, mkErr := os.MkdirTemp("", "gian-import-dryrun-*")
		if mkErr != nil {
			return fmt.Errorf("create dry-run temp dir: %w", mkErr)
		}
		defer os.RemoveAll(dryTmpDir)
		openDBPath = filepath.Join(dryTmpDir, "dryrun-v2.db")

		for _, suffix := range []string{"", "-wal", "-shm"} {
			srcPath := canonTargetDB + suffix
			if _, lErr := os.Lstat(srcPath); errors.Is(lErr, os.ErrNotExist) {
				continue
			} else if lErr != nil {
				return fmt.Errorf("inspect target database %s for dry-run: %w", srcPath, lErr)
			}
			sInfo, sErr := os.Stat(srcPath)
			if sErr != nil {
				return fmt.Errorf("stat target database %s for dry-run: %w", srcPath, sErr)
			}
			if !sInfo.Mode().IsRegular() {
				return fmt.Errorf("%w: target database %s is not a regular file", importer.ErrInvalidOptions, srcPath)
			}
			dstPath := openDBPath + suffix
			if err := sqlite.CloneOrCopyFile(srcPath, dstPath); err != nil {
				return fmt.Errorf("stage target database %s for dry-run: %w", srcPath, err)
			}
			_ = os.Chmod(dstPath, 0o600)
		}
	}

	store, err := sqlite.Open(ctx, sqlite.Options{
		Path:        openDBPath,
		DefaultHost: cfg.Host,
		HostFromEnv: cfg.HostFromEnv,
		DefaultPort: cfg.Port,
		PortFromEnv: cfg.PortFromEnv,
		LogWriter:   io.Discard,
	})
	if err != nil {
		return fmt.Errorf("open 0.8.0 target storage: %w", err)
	}
	defer store.Close()

	// R10-01: Pass the EXACT validated canonical paths into importer.Import so validated DB
	// and imported DB are guaranteed identical!
	report, err := importer.Import(ctx, store, importer.Options{
		LegacyDBPath:             canonLegacy,
		LegacyDataDir:            canonLegacyDir,
		TargetDataDir:            canonDataDir,
		CopyBotMemory:            *copyMemory,
		CopyConnectorCredentials: *copyConns,
		RetainDays:               *retainDays,
		DryRun:                   *dryRun,
		Force:                    *force,
		ForceReverify:            *forceReverify,
	})
	if err != nil {
		return err
	}
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(report)
}
