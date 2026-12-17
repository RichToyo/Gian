package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/search"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// m4m5Runtime encapsulates all production M4 (PA Bot Orchestration, /internal/mcp
// 70-tool dispatcher, Connector UDS gian-tool-v1.sock, Schedule Engine) and M5-A
// (Unified Local + Company IM Engine) subsystems cleanly wired into cmd/gian-host.
type m4m5Runtime struct {
	PA         *pa.Engine
	Schedule   *schedule.Engine
	Connector  *connector.Service
	UDS        *connector.UDSServer
	Creds      *mcp.CredentialStore
	Dispatcher *mcp.Dispatcher
	Computer   *desktop.ComputerBrokerClient
	MCPServer  *mcp.Server
	IMStore    *im.Store
	IM         *im.Service
	imWakes    *imWakeTracker

	searchMu     sync.RWMutex
	searchSvc    *search.Service
	bgCancel     context.CancelFunc
	bgWG         sync.WaitGroup
	unsubPA      func()
	unsubSched   func()
	unsubSessCr  func()
	unsubSessUp  func()
	unsubTurnFin func()
	unsubIMCh    func()
	logger       *slog.Logger
	expectedOr   string
	bindHost     string
}

func newM4M5Runtime(
	ctx context.Context,
	cfg config.Config,
	expectedOrigin string,
	store *sqlite.DB,
	evBus *bus.Bus,
	wsHub *ws.Hub,
	sessMgr *session.Manager,
	browserBroker *desktop.BrowserBrokerClient,
	logger *slog.Logger,
) (*m4m5Runtime, error) {
	if logger == nil {
		logger = slog.Default()
	}

	var paSessions pa.SessionDriver
	var agentLister func(ctx context.Context) ([]storage.UserAgentStatusWire, error)
	var catalogOptsProvider func(ctx context.Context, agentID, executor string) ([]proxy.ConfigOption, error)
	if sessMgr != nil {
		paSessions = &sessionManagerPADriver{
			sessMgr:  sessMgr,
			fallback: pa.NewSQLiteSessionDriver(store),
		}
		agentLister = sessMgr.ListHydratedAgents
		catalogOptsProvider = sessMgr.CatalogConfigOptionsForAgent
	}
	paEngine, err := pa.NewEngine(pa.EngineOptions{
		DB:                     store,
		DataDir:                cfg.DataDir,
		Bus:                    evBus,
		Sessions:               paSessions,
		AgentLister:            agentLister,
		CatalogOptionsProvider: catalogOptsProvider,
	})
	if err != nil {
		return nil, fmt.Errorf("init pa engine: %w", err)
	}
	if sessMgr != nil {
		sessMgr.SetInteractionRouter(&paInteractionRouterAdapter{pa: paEngine})
		sessMgr.SetPANativeContextProvider(func(pCtx context.Context, sessionID, nativeID string) (session.PANativeContext, error) {
			native, err := paEngine.NativeContext(pCtx, sessionID, nativeID)
			return session.PANativeContext{Primer: native.Primer, MemoryHash: native.MemoryHash, MemoryChanged: native.MemoryChanged, FirstTurn: native.FirstTurn}, err
		})
		paEngine.SetRouteAdvisor(&sessionRouteAdvisor{sessMgr: sessMgr})
		sessMgr.SetPAOpenWorkItemsProvider(func(pCtx context.Context, botID string, origin any) ([]session.PAWorkItemSummary, error) {
			jobs, jErr := paEngine.ListVisibleOpenJobs(pCtx, botID, origin)
			if jErr != nil {
				return nil, jErr
			}
			out := make([]session.PAWorkItemSummary, 0, len(jobs))
			for _, j := range jobs {
				out = append(out, session.PAWorkItemSummary{
					ID:     j.ID,
					Status: j.Status,
					Title:  j.Title,
					Goal:   j.Goal,
				})
			}
			return out, nil
		})
	}

	schedEngine, err := schedule.NewEngine(schedule.EngineOptions{
		DB:         store,
		Bus:        evBus,
		Dispatcher: &scheduleTriggerAdapter{pa: paEngine, sessMgr: sessMgr, store: store},
	})
	if err != nil {
		return nil, fmt.Errorf("init schedule engine: %w", err)
	}
	paEngine.SetDeadlineScheduler(schedEngine)
	paEngine.SetMemoryReviewScheduler(&memoryReviewScheduler{schedules: schedEngine})

	sockPath := filepath.Join(cfg.DataDir, "run", "gian-tool-v1.sock")
	if len(sockPath) >= 100 {
		sum := sha256.Sum256([]byte(sockPath))
		sockPath = filepath.Join(os.TempDir(), "gian-tool-"+hex.EncodeToString(sum[:6])+".sock")
		if len(sockPath) >= 100 {
			sockPath = filepath.Join("/tmp", "gian-tool-"+hex.EncodeToString(sum[:6])+".sock")
		}
	}
	connSvc, err := connector.NewService(connector.ServiceOptions{
		DB:         store,
		DataDir:    cfg.DataDir,
		SocketPath: sockPath,
		Bus:        evBus,
		BotWaker:   &connectorBotWakerAdapter{pa: paEngine},
	})
	if err != nil {
		return nil, fmt.Errorf("init connector service: %w", err)
	}

	credStore := mcp.NewCredentialStore(store, paEngine, nil)
	dispatcher, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:                 store,
		Bus:                evBus,
		PA:                 paEngine,
		Schedule:           schedEngine,
		Connector:          connSvc,
		Credentials:        credStore,
		BrowserClient:      browserBroker,
		InteractionRuntime: &sessionInteractionRuntimeAdapter{sessMgr: sessMgr},
		SessionFork:        &sessionForkRuntimeAdapter{sessMgr: sessMgr},
		HostInstanceID:     cfg.InstanceID,
	})
	if err != nil {
		return nil, fmt.Errorf("init mcp dispatcher: %w", err)
	}
	connSvc.SetRPCHandler(dispatcher)

	udsSrv, err := connector.NewUDSServer(connSvc)
	if err != nil {
		return nil, fmt.Errorf("init connector uds server: %w", err)
	}
	if err := udsSrv.Start(); err != nil {
		return nil, fmt.Errorf("start connector uds server: %w", err)
	}

	mcpSrv, err := mcp.NewServer(mcp.ServerOptions{
		Host:       cfg.Host,
		Port:       cfg.Port,
		Dispatcher: dispatcher,
		Connector:  connSvc,
	})
	if err != nil {
		_ = udsSrv.Close(ctx)
		return nil, fmt.Errorf("init mcp http server: %w", err)
	}
	if sessMgr != nil {
		if endpoint := mcpSrv.EndpointURL(); endpoint != "" {
			sessMgr.SetHostServices(&mcpHostServiceIssuer{
				creds:        credStore,
				db:           store,
				endpoint:     endpoint,
				channelReady: true,
			})
		}
	}

	imStore, err := im.NewStore(ctx, store.Writer(), store.Reader())
	if err != nil {
		_ = udsSrv.Close(ctx)
		return nil, fmt.Errorf("init im store: %w", err)
	}

	wakeTracker := newIMWakeTracker()
	imKeyPath := filepath.Join(cfg.DataDir, "im", "device-key.sealed")
	imSvc, err := im.NewService(ctx, im.ServiceOptions{
		Store: imStore,
		KeyStore: im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
			Path:        imKeyPath,
			ProfileID:   im.DeriveDataDirProfileID(cfg.DataDir),
			Vault:       im.NewMacOSKeychainVault(""),
			TrustedRoot: cfg.DataDir,
		}),
		WSHub:           wsHub,
		Bus:             evBus,
		BotWake:         &imBotWakeAdapter{pa: paEngine, store: store, tracker: wakeTracker, logger: logger},
		Logger:          logger,
		LocalMachineID:  cfg.InstanceID,
		WakeMaxLookback: cfg.IMWakeMaxLookback,
	})
	if err != nil {
		_ = udsSrv.Close(ctx)
		return nil, fmt.Errorf("init im service: %w", err)
	}
	if sessMgr != nil {
		sessMgr.SetOnTurnReserved(func(rCtx context.Context, sessionID, turnID, queueID, deliveryID string) {
			orig, ok := wakeTracker.BindQueuedTurn(rCtx, store, queueID, deliveryID, turnID)
			if !ok || orig == nil || strings.TrimSpace(queueID) == "" {
				return
			}
			phase := im.PhaseWorking
			for _, mid := range orig.MessageIDs {
				if _, err := imSvc.UpdateReceipt(rCtx, orig.ConversationID, im.Receipt{MessageID: mid, BotMemberID: orig.BotMemberID, Phase: &phase}, deliveryID); err != nil && logger != nil {
					logger.Warn("queued IM receipt update failed", "error", err)
				}
			}
			activeOrigin := pa.TurnOrigin{
				Scope:  pa.SearchScopeDM,
				TurnID: turnID,
			}
			if orig.ConversationKind != im.ConversationKindDM && orig.ConversationID != "" {
				activeOrigin = pa.TurnOrigin{
					Scope:     pa.SearchScopeChannel,
					ChannelID: orig.ConversationID,
					Epoch:     "1",
					RootID:    orig.RootID,
					TurnID:    turnID,
				}
			}
			_ = paEngine.SetActiveTurnOrigin(rCtx, orig.BotID, activeOrigin)
		})
	}
	imSvc.RegisterWSCommands(wsHub)
	if wsHub != nil {
		for _, subCmd := range []string{"channels.subscribe", "threads.followed.subscribe", "bot.channel.subscribe"} {
			wsHub.RegisterCommand(subCmd, false, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
				return map[string]bool{"ok": true}, nil
			})
		}
	}

	// Wire PA + MCP pa.channel.* tools directly to Unified IM so agents can read full
	// conversation history (including pre-join/pre-cutoff messages) via pa.channel.read.
	chanDriver := &imPAChannelDriver{imSvc: imSvc, tracker: wakeTracker}
	dispatcher.SetIMRuntime(chanDriver)
	paEngine.SetChannelDriver(chanDriver)
	paEngine.SetUnifiedIMBridge(&imUnifiedPABridge{imSvc: imSvc, paEng: paEngine, logger: logger})
	// Note: mcp.Dispatcher falls back to d.pa.Channel() when opts.Channel is nil, so
	// both PA HTTP routes and MCP pa.channel.* tools now route through imPAChannelDriver!

	// Sync any existing PA bots into Local IM as local bot members so DMs and @mentions work immediately.
	if bots, listErr := paEngine.ListBots(ctx); listErr == nil {
		for _, bot := range bots {
			syncBotToLocalIM(ctx, imSvc, paEngine, bot, logger)
			if _, err := paEngine.EnsureMemoryReviewSchedule(ctx, bot.ID); err != nil {
				logger.Warn("memory review schedule setup failed", "bot_id", bot.ID, "error", err)
			}
		}
	}

	bgCtx, bgCancel := context.WithCancel(ctx)
	rt := &m4m5Runtime{
		PA:         paEngine,
		Schedule:   schedEngine,
		Connector:  connSvc,
		UDS:        udsSrv,
		Creds:      credStore,
		Dispatcher: dispatcher,
		MCPServer:  mcpSrv,
		IMStore:    imStore,
		IM:         imSvc,
		imWakes:    wakeTracker,
		bgCancel:   bgCancel,
		logger:     logger,
		expectedOr: expectedOrigin,
		bindHost:   cfg.Host,
	}

	remoteAsks := newRemoteAskRuntime(paEngine, imSvc, store, logger)
	paEngine.SetAskLifecycleHook(func(hookCtx context.Context, event pa.AskLifecycleEvent) {
		remoteAsks.handleLifecycle(hookCtx, event)
		remoteAsks.trigger(bgCtx, &rt.bgWG)
	})

	// Keep Local IM bot members synchronized whenever a PA bot is created/updated, and broadcast pa:changed to WS.
	if evBus != nil {
		ch, unsub := evBus.Subscribe("pa:changed", 64)
		rt.unsubPA = unsub
		rt.bgWG.Add(1)
		go func() {
			defer rt.bgWG.Done()
			for {
				select {
				case <-bgCtx.Done():
					return
				case ev, ok := <-ch:
					if !ok {
						return
					}
					if wsHub != nil {
						wsHub.Broadcast(ws.OutboundMessage{
							Type:    "pa:changed",
							Payload: ev.Payload,
						})
					}
					m, ok := ev.Payload.(map[string]any)
					if !ok {
						continue
					}
					botID, _ := m["bot_id"].(string)
					if botID == "" {
						continue
					}
					if bot, gErr := paEngine.GetBot(bgCtx, botID); gErr == nil {
						syncBotToLocalIM(bgCtx, imSvc, paEngine, bot, logger)
						if _, err := paEngine.EnsureMemoryReviewSchedule(bgCtx, bot.ID); err != nil && logger != nil {
							logger.Warn("memory review schedule setup failed", "bot_id", bot.ID, "error", err)
						}
					}
				}
			}
		}()

		// Forward schedule:changed events to WebSocket clients so Pause/Resume/Run/Archive converge immediately.
		schedCh, unsubSched := evBus.Subscribe("schedule:changed", 64)
		rt.unsubSched = unsubSched
		rt.bgWG.Add(1)
		go func() {
			defer rt.bgWG.Done()
			for {
				select {
				case <-bgCtx.Done():
					return
				case ev, ok := <-schedCh:
					if !ok {
						return
					}
					if wsHub != nil {
						wsHub.Broadcast(ws.OutboundMessage{
							Type:    "schedule:changed",
							Payload: ev.Payload,
						})
					}
				}
			}
		}()

		// Keep FTS5 search index up-to-date when sessions are created or updated.
		indexFromEvent := func(ev bus.Event) {
			rt.searchMu.RLock()
			svc := rt.searchSvc
			rt.searchMu.RUnlock()
			if svc == nil {
				return
			}
			sid := ev.SessionID
			if sid == "" {
				if m, ok := ev.Payload.(map[string]any); ok {
					sid, _ = m["session_id"].(string)
					if sid == "" {
						if sObj, ok := m["session"].(map[string]any); ok {
							sid, _ = sObj["id"].(string)
						}
					}
				}
			}
			if sid != "" {
				_ = svc.IndexSession(bgCtx, sid)
			}
		}
		scCh, unsubSC := evBus.Subscribe("session:created", 64)
		rt.unsubSessCr = unsubSC
		suCh, unsubSU := evBus.Subscribe("session:updated", 64)
		rt.unsubSessUp = unsubSU
		rt.bgWG.Add(1)
		go func() {
			defer rt.bgWG.Done()
			for {
				select {
				case <-bgCtx.Done():
					return
				case ev, ok := <-scCh:
					if !ok {
						return
					}
					indexFromEvent(ev)
				case ev, ok := <-suCh:
					if !ok {
						return
					}
					indexFromEvent(ev)
				}
			}
		}()

		// Complete supervised PA worker assignments automatically when their real proxy turn finishes,
		// refresh FTS5 search index for the completed turn, and broadcast pa:changed for bot DM sessions.
		turnCh, unsubTurn := evBus.Subscribe("session:turn-finished", 64)
		activity, unsubActivity := evBus.Subscribe("event", 256)
		rt.unsubTurnFin = func() { unsubTurn(); unsubActivity() }
		rt.bgWG.Add(1)
		go func() {
			defer rt.bgWG.Done()
			for {
				select {
				case <-bgCtx.Done():
					return
				case ev, ok := <-activity:
					if !ok {
						return
					}
					payload, _ := ev.Payload.(map[string]any)
					kind, _ := payload["event"].(string)
					turn, _ := payload["turn"].(int)
					wakeTracker.onActivity(bgCtx, store, imSvc, ev.SessionID, turn, kind, logger)
				case ev, ok := <-turnCh:
					if !ok {
						return
					}
					m, ok := ev.Payload.(map[string]any)
					if !ok {
						continue
					}
					sessID, _ := m["session_id"].(string)
					if sessID == "" {
						sessID = ev.SessionID
					}
					if sessID == "" {
						continue
					}
					rt.searchMu.RLock()
					svc := rt.searchSvc
					rt.searchMu.RUnlock()
					if svc != nil {
						_ = svc.IndexSession(bgCtx, sessID)
					}
					// If this session is a PA bot's primary conversation, mirror any local channel reply,
					// complete any Unified IM wake writeback + receipt finalization, and notify UI via
					// both pa:changed and channels.changed so IM DM/Channel views refresh live.
					turnID, _ := m["turn_id"].(string)
					turnStatus, _ := m["status"].(string)
					errMsg, _ := m["error"].(string)
					if bots, bErr := paEngine.ListBots(bgCtx); bErr == nil {
						for _, b := range bots {
							if b.SessionID == sessID {
								completeIMWakeOnTurnFinished(bgCtx, store, paEngine, imSvc, rt.imWakes, b, turnID, turnStatus, errMsg, logger)
								chEv, _ := paEngine.HandleBotTurnFinished(bgCtx, b.ID, turnID)
								if wsHub != nil {
									wsHub.Broadcast(ws.OutboundMessage{
										Type:    "pa:changed",
										Payload: map[string]any{"bot_id": b.ID},
									})
									if chEv != nil && chEv.ChannelID != "" && chEv.Epoch != "" {
										payload := map[string]any{
											"type":      "channels.changed",
											"version":   1,
											"channelId": chEv.ChannelID,
											"epoch":     chEv.Epoch,
											"revision":  chEv.Revision,
											"reason":    chEv.Reason,
										}
										if chEv.RootID != "" {
											payload["rootId"] = chEv.RootID
										}
										wsHub.Broadcast(ws.OutboundMessage{
											Type:    "channels.changed",
											Payload: payload,
										})
									}
								}
								break
							}
						}
					}
					assign, aErr := paEngine.GetAssignmentBySessionID(bgCtx, sessID)
					if aErr != nil || assign.Status != "running" {
						continue
					}
					outcome := "completed"
					switch turnStatus {
					case "failed", "error":
						outcome = "failed"
					case "stopped":
						outcome = "stopped"
					case "cancelled":
						outcome = "cancelled"
					}
					evidence := errMsg
					if evidence == "" && outcome == "completed" {
						evidence = paEngine.ExtractAssistantTurnReply(bgCtx, sessID, turnID)
					}
					if evidence == "" {
						evidence = latestAssistantEvidence(bgCtx, store, sessID)
					}
					if evidence == "" {
						evidence = fmt.Sprintf("worker turn %s", outcome)
					}
					if _, _, cErr := paEngine.CompleteAssignment(bgCtx, assign.ID, outcome, evidence); cErr != nil && logger != nil {
						logger.Debug("pa worker auto-completion skipped", "assignment_id", assign.ID, "session_id", sessID, "error", cErr)
					}
				}
			}
		}()

		// Forward Unified IM im:changed events into @gian/shared channels.changed WS frames so
		// Cloud IM sync, remote WS messages, and local IM updates refresh the 0.8 IM UI live.
		imCh, unsubIMCh := evBus.Subscribe("im:changed", 128)
		rt.unsubIMCh = unsubIMCh
		rt.bgWG.Add(1)
		go func() {
			defer rt.bgWG.Done()
			for {
				select {
				case <-bgCtx.Done():
					return
				case ev, ok := <-imCh:
					if !ok {
						return
					}
					changed, ok := ev.Payload.(im.WSChangedEvent)
					if !ok {
						continue
					}
					if changed.Scope == "ask" || changed.Scope == "sync" {
						remoteAsks.trigger(bgCtx, &rt.bgWG)
					}
					if wsHub == nil {
						continue
					}
					if payload, emit := mapIMChangedToChannelsChanged(changed); emit {
						wsHub.Broadcast(ws.OutboundMessage{
							Type:    "channels.changed",
							Payload: payload,
						})
					}
					switch changed.Scope {
					case "message", "read", "conversation", "conversations", "sync":
						wsHub.Broadcast(ws.OutboundMessage{
							Type: "threads.followed.changed",
							Payload: map[string]any{
								"type":     "threads.followed.changed",
								"version":  1,
								"revision": changed.Revision,
							},
						})
					}
				}
			}
		}()
	}

	remoteAsks.start(bgCtx, &rt.bgWG)
	imSvc.Start(bgCtx)
	rt.bgWG.Add(1)
	go func() {
		defer rt.bgWG.Done()
		_ = schedEngine.Run(bgCtx)
	}()

	return rt, nil
}

func (r *m4m5Runtime) AttachSearch(svc *search.Service) {
	if r == nil {
		return
	}
	r.searchMu.Lock()
	r.searchSvc = svc
	r.searchMu.Unlock()
}

func (r *m4m5Runtime) OutOfBandMux() *http.ServeMux {
	mux := http.NewServeMux()
	r.MCPServer.RegisterInternalMCP(mux)
	r.Connector.RegisterIngressRoutes(mux)
	return mux
}

func (r *m4m5Runtime) RegisterExtraRoutes(mux *http.ServeMux) {
	r.PA.RegisterRoutes(mux)
	r.MCPServer.RegisterAPIRoutes(mux)
	r.Connector.RegisterRoutes(mux)
	mux.HandleFunc("GET /api/connectors/computer-use", r.handleComputerUse)
	mux.HandleFunc("PUT /api/connectors/computer-use", r.handleComputerUse)
	r.Schedule.RegisterRoutes(mux)
}

func (r *m4m5Runtime) RegisterIMRoutes(mux *http.ServeMux) {
	// Desktop/Web auth is already enforced by httpapi.NewHandler's outer middleware;
	// pass BindHost + ExpectedOrigin for IM's Host/Origin/Cache-Control/query guards.
	r.IM.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       r.bindHost,
		ExpectedOrigin: r.expectedOr,
	})
}

func (r *m4m5Runtime) Close(ctx context.Context) error {
	if r == nil {
		return nil
	}
	if r.unsubPA != nil {
		r.unsubPA()
	}
	if r.unsubSched != nil {
		r.unsubSched()
	}
	if r.unsubSessCr != nil {
		r.unsubSessCr()
	}
	if r.unsubSessUp != nil {
		r.unsubSessUp()
	}
	if r.unsubTurnFin != nil {
		r.unsubTurnFin()
	}
	if r.unsubIMCh != nil {
		r.unsubIMCh()
	}
	if r.bgCancel != nil {
		r.bgCancel()
	}
	var firstErr error
	if r.UDS != nil {
		if err := r.UDS.Close(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if r.Creds != nil {
		_, _ = r.Creds.RevokeAllInternalSessionCredentials(ctx)
	}
	if r.IM != nil {
		r.IM.Close()
	}
	done := make(chan struct{})
	go func() {
		r.bgWG.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
		if firstErr == nil {
			firstErr = ctx.Err()
		}
	}
	return firstErr
}

type mcpHostServiceIssuer struct {
	creds        *mcp.CredentialStore
	db           *sqlite.DB
	endpoint     string
	channelReady bool
}

func (i *mcpHostServiceIssuer) Prepare(ctx context.Context, sessionID string, provisional bool) (*session.HostServiceLease, error) {
	if i == nil || i.creds == nil || i.endpoint == "" {
		return nil, nil
	}
	_, _ = i.creds.RevokeSessionCredentials(ctx, sessionID)
	opts := mcp.InternalCredentialOptions{
		SessionID: sessionID,
		Role:      mcp.RoleAdmin,
	}
	if i.db != nil && strings.TrimSpace(sessionID) != "" {
		if sess, err := i.db.Sessions().Get(ctx, sessionID); err == nil {
			actorID := ""
			if sess.CreatedByActorID != nil {
				actorID = strings.TrimSpace(*sess.CreatedByActorID)
			}
			if (sess.SessionType == "manager" || sess.SessionType == "pa_bot") && strings.HasPrefix(actorID, "bot:") {
				botID := strings.TrimSpace(strings.TrimPrefix(actorID, "bot:"))
				if botID != "" {
					opts.Role = mcp.RolePABot
					opts.BotID = botID
					opts.ChannelEpochReady = i.channelReady
				}
			} else if sess.SessionType == "subtask" && actorID != "" {
				var parentBotID string
				if i.db.Reader().QueryRowContext(ctx,
					`SELECT id FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL LIMIT 1`,
					actorID,
				).Scan(&parentBotID) == nil && parentBotID != "" {
					opts.Role = mcp.RolePAWorker
				}
			}
		}
	}
	var issued mcp.IssuedCredential
	var err error
	if provisional {
		issued, err = i.creds.IssueProvisionalInternalCredential(opts)
	} else {
		issued, err = i.creds.IssueInternalSessionCredential(ctx, opts)
	}
	if err != nil {
		return nil, err
	}
	credID := issued.Credential.ID
	var mu sync.Mutex
	state := "active"
	if provisional {
		state = "provisional"
	}
	return &session.HostServiceLease{
		CredentialID: credID,
		Provisional:  provisional,
		Descriptor: proxy.HostServiceDescriptor{
			ID:       "gian",
			Protocol: "mcp",
			Transport: proxy.HostServiceTransport{
				Type: "streamable-http",
				URL:  i.endpoint,
				Headers: map[string]string{
					"Authorization": "Bearer " + issued.Token,
				},
			},
		},
		Activate: func(actCtx context.Context) error {
			mu.Lock()
			defer mu.Unlock()
			if state == "active" {
				return nil
			}
			if state == "revoked" {
				return errors.New("host service lease already revoked")
			}
			if err := i.creds.ActivateProvisionalInternalSession(actCtx, credID); err != nil {
				return err
			}
			state = "active"
			return nil
		},
		Revoke: func(revCtx context.Context) error {
			mu.Lock()
			defer mu.Unlock()
			if state == "revoked" {
				return nil
			}
			state = "revoked"
			return i.creds.RevokeCredential(revCtx, credID)
		},
	}, nil
}

func (i *mcpHostServiceIssuer) RevokeSession(ctx context.Context, sessionID string) error {
	if i == nil || i.creds == nil {
		return nil
	}
	_, err := i.creds.RevokeSessionCredentials(ctx, sessionID)
	return err
}

func sanitizeLocalBotHandle(name, id string) string {
	return im.SanitizeBotHandle(name, id)
}

func syncBotToLocalIM(ctx context.Context, imSvc *im.Service, paEng *pa.Engine, bot pa.Bot, logger *slog.Logger) {
	if imSvc == nil || bot.ID == "" || bot.DeletedAt != "" {
		return
	}
	if paEng != nil {
		_ = paEng.SetChannelEpochReady(ctx, bot.ID, true)
	}
	handle := sanitizeLocalBotHandle(bot.Name, bot.ID)
	display := strings.TrimSpace(bot.Name)
	if display == "" {
		display = bot.ID
	}
	var lookJSON string
	if bot.Look != nil {
		if raw, merr := json.Marshal(bot.Look); merr == nil {
			lookJSON = string(raw)
		}
	}
	if _, err := imSvc.RegisterLocalBot(ctx, bot.ID, handle, display, lookJSON); err != nil && logger != nil {
		logger.Debug("sync pa bot to local im skipped", "bot_id", bot.ID, "error", err)
	}
}

// connectorBotWakerAdapter bridges connector.IngestedEvent -> pa.Engine.
type connectorBotWakerAdapter struct {
	pa *pa.Engine
}

func (a *connectorBotWakerAdapter) HandleConnectorEvent(ctx context.Context, ev connector.IngestedEvent) error {
	if a == nil || a.pa == nil {
		return nil
	}
	if !ev.Wake {
		return nil
	}
	payloadBytes, _ := json.Marshal(ev.Data)
	text := fmt.Sprintf("[connector:%s event:%s] %s", ev.Kind, ev.EventID, string(payloadBytes))
	_, err := a.pa.SendBotMessage(ctx, ev.BotID, pa.BotMessageRequest{
		Text:        text,
		TurnSource:  "connector",
		SourceLabel: ev.Kind,
	})
	return err
}

// scheduleTriggerAdapter bridges schedule.Engine -> pa.Engine (for PA bots) and
// session.Manager (for ordinary coding sessions) when schedules fire (P0-6, P0-7).
type scheduleTriggerAdapter struct {
	pa      *pa.Engine
	sessMgr *session.Manager
	store   *sqlite.DB
}

func (a *scheduleTriggerAdapter) DispatchSchedule(ctx context.Context, sched schedule.Schedule, run schedule.ScheduleRun) (string, error) {
	if a == nil {
		return "", fmt.Errorf("schedule dispatcher unavailable")
	}
	botID := ""
	if sched.TargetKind == "pa_bot" || sched.TargetKind == "bot" {
		botID = strings.TrimSpace(sched.TargetID)
	}
	if botID == "" && sched.ControlSessionID != "" && a.store != nil {
		_ = a.store.Reader().QueryRowContext(ctx,
			`SELECT id FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL`,
			sched.ControlSessionID,
		).Scan(&botID)
	}
	if botID != "" {
		if a.pa == nil {
			return "", fmt.Errorf("pa engine unavailable")
		}
		deliv, err := a.pa.SendBotMessage(ctx, botID, pa.BotMessageRequest{
			Text:       sched.Prompt,
			TurnSource: "dm",
			DeliveryID: run.DeliveryID,
		})
		if err != nil {
			return "", err
		}
		return deliv.DeliveryID, nil
	}

	// P0-6: Ordinary (non-bot) coding session schedule dispatch.
	targetSessionID := strings.TrimSpace(sched.ControlSessionID)
	if targetSessionID == "" && sched.TargetKind == "session" {
		targetSessionID = strings.TrimSpace(sched.TargetID)
	}
	if targetSessionID == "" {
		return "", fmt.Errorf("schedule %q has no target bot or session", sched.ID)
	}
	if a.store != nil {
		sess, sErr := a.store.Sessions().Get(ctx, targetSessionID)
		if sErr != nil {
			return "", fmt.Errorf("schedule %q target session %q not found: %w", sched.ID, targetSessionID, sErr)
		}
		if sess.Archived {
			return "", fmt.Errorf("schedule %q target session %q is archived", sched.ID, targetSessionID)
		}
		if sess.Status == "closed" {
			return "", fmt.Errorf("schedule %q target session %q is closed", sched.ID, targetSessionID)
		}
	}
	if a.sessMgr != nil {
		sendIn := session.SendMessageInput{
			SessionID:  targetSessionID,
			Text:       sched.Prompt,
			Busy:       "queue",
			DeliveryID: strings.TrimSpace(run.DeliveryID),
		}
		receipt, err := a.sessMgr.SendMessage(ctx, sendIn)
		if errors.Is(err, session.ErrProxyNotReady) {
			if _, recErr := a.sessMgr.RecoverSession(ctx, targetSessionID); recErr == nil || errors.Is(recErr, session.ErrSessionBusy) {
				receipt, err = a.sessMgr.SendMessage(ctx, sendIn)
			} else {
				return "", recErr
			}
		}
		if err != nil {
			return "", err
		}
		return receipt.DeliveryID, nil
	}
	if a.store != nil {
		deliv, err := pa.NewSQLiteSessionDriver(a.store).SendMessage(ctx, pa.SendMessageRequest{
			SessionID:  targetSessionID,
			Text:       sched.Prompt,
			Busy:       "queue",
			DeliveryID: strings.TrimSpace(run.DeliveryID),
		})
		if err != nil {
			return "", err
		}
		return deliv.DeliveryID, nil
	}
	return "", fmt.Errorf("schedule %q has no session dispatcher configured", sched.ID)
}

// paInteractionRouterAdapter bridges session.InteractionRouter -> pa.Engine (P0-1).
type paInteractionRouterAdapter struct {
	pa *pa.Engine
}

func (a *paInteractionRouterAdapter) ShouldRouteWorkerInteraction(ctx context.Context, sessionID string) bool {
	if a == nil || a.pa == nil {
		return false
	}
	return a.pa.ShouldRouteWorkerInteraction(ctx, sessionID)
}

func (a *paInteractionRouterAdapter) RouteWorkerInteraction(ctx context.Context, ev session.WorkerInteractionEvent) (bool, error) {
	if a == nil || a.pa == nil {
		return false, nil
	}
	opts := make([]pa.WorkerInteractionOption, 0, len(ev.NativeOptions))
	for _, o := range ev.NativeOptions {
		opts = append(opts, pa.WorkerInteractionOption{
			OptionID: o.OptionID,
			Label:    o.Label,
			Kind:     o.Kind,
		})
	}
	return a.pa.RouteWorkerInteraction(ctx, pa.WorkerInteractionRequest{
		InteractionID: ev.InteractionID,
		SessionID:     ev.SessionID,
		TurnID:        ev.TurnID,
		TurnNumber:    ev.TurnNumber,
		Kind:          ev.Kind,
		Category:      ev.Category,
		Title:         ev.Title,
		Description:   ev.Description,
		Subject:       ev.Subject,
		NativeOptions: opts,
	})
}

// imBotWakeAdapter bridges Local/Company IM bot wakes -> pa.Engine.
type imBotWakeAdapter struct {
	pa      *pa.Engine
	store   *sqlite.DB
	tracker *imWakeTracker
	logger  *slog.Logger
}

func (a *imBotWakeAdapter) WakeBot(ctx context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
	if a == nil || a.pa == nil {
		return im.BotWakeResult{}, fmt.Errorf("pa engine unavailable")
	}
	botID := strings.TrimSpace(req.LocalBotID)
	if botID == "" {
		botID = strings.TrimSpace(req.BotMember.LocalBotID)
	}
	if botID == "" {
		return im.BotWakeResult{}, fmt.Errorf("im bot wake missing local_bot_id")
	}
	_ = a.pa.SetChannelEpochReady(ctx, botID, true)

	text := strings.TrimSpace(req.PromptEnvelope)
	if text == "" {
		msgs := req.Messages
		if len(msgs) == 0 {
			msgs = []im.Message{req.Message}
		}
		text = im.FormatWakeEnvelope(req.Conversation, msgs, req.CoalescedCount, req.TruncatedCount, req.DeliveredAt)
	}
	var rootID string
	if req.Message.RootID != nil && strings.TrimSpace(*req.Message.RootID) != "" {
		rootID = strings.TrimSpace(*req.Message.RootID)
	}
	botMemberID := strings.TrimSpace(req.BotMember.ID)
	if botMemberID == "" {
		botMemberID = "bot_" + botID
	}
	msgIDs := make([]string, 0, len(req.Messages)+1)
	for _, m := range req.Messages {
		if m.ID != "" {
			msgIDs = append(msgIDs, m.ID)
		}
	}
	if req.Message.ID != "" {
		msgIDs = append(msgIDs, req.Message.ID)
	}
	var fields pa.BotMessageRequest
	if a.store != nil && req.Message.ID != "" && !req.IsRemote {
		var payload string
		err := a.store.Reader().QueryRowContext(ctx, "SELECT COALESCE((SELECT payload FROM im_local_composers WHERE message_id=?),'')", req.Message.ID).Scan(&payload)
		if err != nil {
			return im.BotWakeResult{}, err
		}
		if payload != "" {
			if err := json.Unmarshal([]byte(payload), &fields); err != nil {
				return im.BotWakeResult{}, err
			}
		}
	}
	deliveryID := uuid.NewString()
	ownerMainDM := req.Conversation.Kind == im.ConversationKindDM && !req.IsRemote && isSelfMemberID(req.Message.SenderMemberID, "")
	wakeTok, busyPolicy := a.tracker.BeginWakeWithPolicy(ctx, a.store, botID, botMemberID, req.Conversation.ID, req.Conversation.Kind, rootID, msgIDs, deliveryID, ownerMainDM)

	msgReq := pa.BotMessageRequest{
		IMWake:                  true,
		Text:                    text,
		Busy:                    busyPolicy,
		Items:                   fields.Items,
		ContextItems:            fields.ContextItems,
		ComposerDocument:        fields.ComposerDocument,
		DeliveryID:              deliveryID,
		AllowOwnerDMWorkerSteer: ownerMainDM,
	}
	if req.Conversation.Kind == im.ConversationKindDM {
		msgReq.TurnSource = "dm"
		if !ownerMainDM {
			msgReq.Busy = "queue"
		}
	} else {
		msgReq.TurnSource = "channel"
		msgReq.ChannelID = req.Conversation.ID
		if req.Conversation.Name != nil && strings.TrimSpace(*req.Conversation.Name) != "" {
			msgReq.ChannelName = strings.TrimSpace(*req.Conversation.Name)
		}
		msgReq.Epoch = "1"
		if rootID != "" {
			msgReq.TurnSource = "thread"
			msgReq.RootID = rootID
		}
	}

	deliv, err := a.pa.SendBotMessage(ctx, botID, msgReq)
	if err != nil {
		a.tracker.CancelWake(wakeTok)
		if a.logger != nil {
			a.logger.Warn("im bot wake dispatch failed", "bot_id", botID, "intent_id", req.IntentID, "error", err)
		}
		return im.BotWakeResult{}, err
	}
	a.tracker.BindDelivery(wakeTok, deliv)

	phase := im.PhaseWorking
	var dispatch *im.DispatchState
	if deliv.State == "queued" || deliv.State == "pending" {
		phase = im.PhasePickedUp
		q := im.DispatchQueued
		dispatch = &q
	}
	return im.BotWakeResult{
		Phase:        &phase,
		Dispatch:     dispatch,
		StatusDetail: deliv.DeliveryID,
	}, nil
}

// imPAChannelDriver bridges pa.ChannelDriver / mcp.ChannelRuntime to *im.Service so
// agents can invoke pa.channel.read/post/reply/react against unified Local + Cloud IM.
type imPAChannelDriver struct {
	imSvc   *im.Service
	tracker *imWakeTracker
}

func (d *imPAChannelDriver) ReadChannel(ctx context.Context, req pa.ChannelReadRequest) (any, error) {
	if d == nil || d.imSvc == nil {
		return nil, fmt.Errorf("im service unavailable")
	}
	channelID := strings.TrimSpace(req.ChannelID)
	if channelID == "" {
		// Fall back to the bot's local DM conversation if one exists, else empty history.
		if dm, err := d.imSvc.OpenDM(ctx, "bot_"+req.BotID); err == nil && dm.ID != "" {
			channelID = dm.ID
		} else {
			return im.BotChannelHistoryResponse{
				ConversationID: "",
				Messages:       []im.Message{},
			}, nil
		}
	}
	return d.imSvc.ReadChannelHistoryForBot(ctx, req.BotID, channelID, req.RootID, req.Cursor, req.Limit)
}

func (d *imPAChannelDriver) ReactEntry(ctx context.Context, req pa.ChannelReactRequest) (any, error) {
	if d == nil || d.imSvc == nil {
		return nil, fmt.Errorf("im service unavailable")
	}
	msg, err := d.imSvc.Store().GetMessage(ctx, req.EntryID)
	if err != nil || msg == nil {
		return nil, fmt.Errorf("entry %q not found", req.EntryID)
	}
	return d.imSvc.Store().ToggleReaction(ctx, msg.ConversationID, msg.ID, "bot_"+req.BotID, req.Emoji, req.Present)
}

func (d *imPAChannelDriver) ReplyChannel(ctx context.Context, req pa.ChannelReplyRequest) (any, error) {
	if d == nil || d.imSvc == nil {
		return nil, fmt.Errorf("im service unavailable")
	}
	rootMsg, err := d.imSvc.Store().GetMessage(ctx, req.RootID)
	if err != nil || rootMsg == nil {
		return nil, fmt.Errorf("root message %q not found", req.RootID)
	}
	asBot := "bot_" + req.BotID
	mentions := make([]string, 0, len(req.MentionedBotIDs))
	for _, bid := range req.MentionedBotIDs {
		if strings.HasPrefix(bid, "bot_") {
			mentions = append(mentions, bid)
		} else {
			mentions = append(mentions, "bot_"+bid)
		}
	}
	rootID := rootMsg.ID
	res, err := d.imSvc.SendMessage(ctx, rootMsg.ConversationID, im.SendInput{
		Body:              req.Text,
		RootID:            &rootID,
		Mentions:          mentions,
		AlsoSendToChannel: req.AlsoSend,
		AsBotID:           &asBot,
	})
	if err == nil && d.tracker != nil {
		d.tracker.MarkExplicitPostedForRoot(req.BotID, rootMsg.ConversationID, rootID)
	}
	return res, err
}

func (d *imPAChannelDriver) PostChannel(ctx context.Context, req pa.ChannelPostRequest) (any, error) {
	if d == nil || d.imSvc == nil {
		return nil, fmt.Errorf("im service unavailable")
	}
	if strings.TrimSpace(req.ChannelID) == "" {
		dm, err := d.imSvc.OpenDM(ctx, "bot_"+req.BotID)
		if err != nil {
			return nil, err
		}
		req.ChannelID = dm.ID
	}
	asBot := "bot_" + req.BotID
	mentions := make([]string, 0, len(req.MentionedBotIDs))
	for _, bid := range req.MentionedBotIDs {
		if strings.HasPrefix(bid, "bot_") {
			mentions = append(mentions, bid)
		} else {
			mentions = append(mentions, "bot_"+bid)
		}
	}
	res, err := d.imSvc.SendMessage(ctx, req.ChannelID, im.SendInput{
		Body:     req.Text,
		Mentions: mentions,
		AsBotID:  &asBot,
	})
	if err == nil && d.tracker != nil {
		d.tracker.MarkExplicitPosted(req.BotID, req.ChannelID)
	}
	return res, err
}

// sessionManagerPADriver bridges pa.Engine -> M2 session.Manager so PA worker
// delegations execute on real compiled Go proxy sessions instead of SQLite-only stubs.
type sessionManagerPADriver struct {
	sessMgr  *session.Manager
	fallback *pa.SQLiteSessionDriver
}

func optStrPtr(s string) *string {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	return &s
}

func (d *sessionManagerPADriver) CreateSession(ctx context.Context, req pa.CreateSessionRequest) (storage.Session, error) {
	if d.sessMgr == nil {
		return d.fallback.CreateSession(ctx, req)
	}
	actorKind := strings.TrimSpace(req.CreatedByActorKind)
	if actorKind == "" || actorKind == "pa_bot" {
		actorKind = "internal_session"
	}
	sess, err := d.sessMgr.CreateSession(ctx, session.CreateSessionInput{
		WorkspaceID:        optStrPtr(req.WorkspaceID),
		AgentID:            optStrPtr(req.AgentID),
		Executor:           strings.TrimSpace(req.Executor),
		Name:               optStrPtr(req.Name),
		SessionType:        strings.TrimSpace(req.SessionType),
		ApprovalMode:       optStrPtr(req.ApprovalMode),
		Model:              optStrPtr(req.Model),
		ThinkingEffort:     optStrPtr(req.ThinkingEffort),
		SessionConfig:      req.SessionConfig,
		TurnConfig:         req.TurnConfig,
		QuietForOwner:      req.QuietForOwner,
		Origin:             "pa-driver",
		CreatedByActorKind: optStrPtr(actorKind),
		CreatedByActorID:   optStrPtr(req.CreatedByActorID),
	})
	if err != nil {
		// Allow creating a PA bot before any proxy binary is configured; workers always require a live session.
		if req.SessionType == "pa_bot" || req.SessionType == "manager" {
			return d.fallback.CreateSession(ctx, req)
		}
		return storage.Session{}, err
	}
	return sess, nil
}

func (d *sessionManagerPADriver) SendMessage(ctx context.Context, req pa.SendMessageRequest) (pa.DeliveryResult, error) {
	if d.sessMgr == nil {
		return d.fallback.SendMessage(ctx, req)
	}
	busy := strings.TrimSpace(req.Busy)
	if busy == "" {
		busy = "queue"
	}
	ctxItems := make([]any, 0, len(req.ContextItems))
	for _, it := range req.ContextItems {
		ctxItems = append(ctxItems, it)
	}
	var items []proxy.InputItem
	if len(req.Items) > 0 {
		if b, err := json.Marshal(req.Items); err == nil {
			_ = json.Unmarshal(b, &items)
		}
		if strings.TrimSpace(req.Text) != "" {
			hasText := false
			for _, it := range items {
				if it.Type == "text" && strings.TrimSpace(it.Text) != "" {
					hasText = true
					break
				}
			}
			if !hasText {
				items = append([]proxy.InputItem{{Type: "text", Text: req.Text}}, items...)
			}
		}
	}
	sendIn := session.SendMessageInput{
		SessionID:        req.SessionID,
		Text:             req.Text,
		Busy:             busy,
		Items:            items,
		ContextItems:     ctxItems,
		ComposerDocument: req.ComposerDocument,
		DeliveryID:       strings.TrimSpace(req.DeliveryID),
		DisplayOrigin:    req.DisplayOrigin,
	}
	receipt, err := d.sessMgr.SendMessage(ctx, sendIn)
	if errors.Is(err, session.ErrProxyNotReady) {
		// Lazily attach/recover the bot control session proxy client (e.g. after host restart,
		// legacy import, or deferred startup) before retrying delivery.
		if _, recErr := d.sessMgr.RecoverSession(ctx, req.SessionID); recErr == nil || errors.Is(recErr, session.ErrSessionBusy) {
			receipt, err = d.sessMgr.SendMessage(ctx, sendIn)
		} else {
			return pa.DeliveryResult{}, recErr
		}
	}
	if err != nil {
		return pa.DeliveryResult{}, err
	}
	return pa.DeliveryResult{
		DeliveryID: receipt.DeliveryID,
		State:      receipt.State,
		SessionID:  receipt.SessionID,
		TurnID:     receipt.TurnID,
		TurnNumber: receipt.TurnNumber,
		QueueID:    receipt.QueueID,
	}, nil
}

func (d *sessionManagerPADriver) StopSession(ctx context.Context, sessionID string) (bool, error) {
	if d.sessMgr == nil {
		return d.fallback.StopSession(ctx, sessionID)
	}
	return d.sessMgr.StopSession(ctx, sessionID, nil)
}

func (d *sessionManagerPADriver) GetSession(ctx context.Context, sessionID string) (storage.Session, error) {
	if d.sessMgr == nil {
		return d.fallback.GetSession(ctx, sessionID)
	}
	return d.sessMgr.GetSession(ctx, sessionID)
}

func (d *sessionManagerPADriver) MoveSessionWorkspace(ctx context.Context, sessionID, workspaceID string) (storage.Session, error) {
	if d.sessMgr == nil {
		return d.fallback.MoveSessionWorkspace(ctx, sessionID, workspaceID)
	}
	return d.sessMgr.MoveSessionWorkspace(ctx, sessionID, workspaceID)
}

type sessionForkRuntimeAdapter struct {
	sessMgr *session.Manager
}

func (a *sessionForkRuntimeAdapter) ForkSession(ctx context.Context, req mcp.SessionForkRequest) (mcp.SessionForkResult, error) {
	anchor := session.ForkAnchorInput{Type: "head"}
	if req.TurnID != "" {
		anchor = session.ForkAnchorInput{Type: "turn", TurnID: req.TurnID}
	}
	sess, origin, err := a.sessMgr.ForkSession(ctx, session.ForkSessionInput{
		SourceSessionID: req.SessionID,
		Name:            req.Name,
		Anchor:          anchor,
	})
	return mcp.SessionForkResult{Session: sess, Origin: origin}, err
}

type sessionInteractionRuntimeAdapter struct {
	sessMgr *session.Manager
}

func (a *sessionInteractionRuntimeAdapter) RespondInteraction(ctx context.Context, req mcp.InteractionRespondRequest) error {
	if a.sessMgr == nil {
		return &mcp.PreDispatchError{Err: session.ErrProxyNotReady}
	}
	err := a.sessMgr.DispatchInteractionResponse(ctx, session.DispatchInteractionResponseInput{
		SessionID: req.SessionID, InteractionID: req.InteractionID, Decision: req.Decision,
		NativeOptionID: req.NativeOptionID, Answers: req.Answers,
	})
	if errors.Is(err, session.ErrProxyNotReady) || errors.Is(err, session.ErrCapabilityUnsupported) || errors.Is(err, session.ErrInvalidArgument) || errors.Is(err, session.ErrNotFound) {
		return &mcp.PreDispatchError{Err: err}
	}
	return err
}

func latestAssistantEvidence(ctx context.Context, store *sqlite.DB, sessionID string) string {
	if store == nil || sessionID == "" {
		return ""
	}
	var payload string
	err := store.Reader().QueryRowContext(ctx, `
		SELECT data FROM events
		WHERE session_id = ? AND type IN ('message', 'content', 'text', 'assistant')
		ORDER BY id DESC LIMIT 1
	`, sessionID).Scan(&payload)
	if err != nil || strings.TrimSpace(payload) == "" {
		return ""
	}
	var obj map[string]any
	if json.Unmarshal([]byte(payload), &obj) == nil {
		for _, k := range []string{"text", "content", "delta"} {
			if s, ok := obj[k].(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}
