package main

import (
	"cmp"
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
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/agentlaunch"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imwake"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/search"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/slackbridge"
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
	IMStore     *im.Store
	IM          *im.Service
	IMV2        *imv2.Runtime
	IMV2Bridge  *imv2.PABridge
	SlackBridge *slackbridge.Manager
	imWakes     *imWakeTracker
	imReplies   *imReplies
	stopOnce    sync.Once
	computerMu  sync.Mutex

	searchMu     sync.RWMutex
	searchSvc    *search.Service
	bgCancel     context.CancelFunc
	bgWG         sync.WaitGroup
	unsubPA      func()
	unsubSched   func()
	unsubConn    func()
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
	var approvals pa.ApprovalResponder
	var agentLister func(ctx context.Context) ([]storage.UserAgentStatusWire, error)
	var hydrateAgent func(context.Context, storage.Agent) storage.UserAgentStatusWire
	var catalogOptsProvider func(ctx context.Context, agentID, executor string) ([]proxy.ConfigOption, error)
	if sessMgr != nil {
		approvals = sessMgr
		paSessions = &sessionManagerPADriver{
			sessMgr:  sessMgr,
			fallback: pa.NewSQLiteSessionDriver(store),
		}
		agentLister = sessMgr.ListHydratedAgents
		hydrateAgent = sessMgr.HydrateAgent
		catalogOptsProvider = sessMgr.CatalogConfigOptionsForAgent
	}
	paEngine, err := pa.NewEngine(pa.EngineOptions{
		DB:                     store,
		DataDir:                cfg.DataDir,
		Bus:                    evBus,
		Sessions:               paSessions,
		Approvals:              approvals,
		AgentLister:            agentLister,
		CatalogOptionsProvider: catalogOptsProvider,
	})
	if err != nil {
		return nil, fmt.Errorf("init pa engine: %w", err)
	}
	if sessMgr != nil {
		sessMgr.SetInteractionRouter(&paInteractionRouterAdapter{pa: paEngine})
		sessMgr.SetOnSessionRecovered(paEngine.AgentReady)
		paEngine.SetOnUndelivered(func(pCtx context.Context, sessionID string) {
			unread := true
			_, _ = sessMgr.PatchSession(pCtx, sessionID, session.SessionPatch{Unread: &unread})
		})
		sessMgr.SetPANativeContextProvider(func(pCtx context.Context, sessionID, nativeID string) (session.PANativeContext, error) {
			native, err := paEngine.NativeContext(pCtx, sessionID, nativeID)
			return session.PANativeContext{Primer: native.Primer, MemoryHash: native.MemoryHash, MemoryChanged: native.MemoryChanged, FirstTurn: native.FirstTurn}, err
		})
		paEngine.SetRouteAdvisor(&sessionRouteAdvisor{sessMgr: sessMgr})
		sessMgr.SetPATurnNoteProvider(paEngine.SetAsideNote)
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
	if _, rErr := paEngine.ReconcileDeletedBotOrphans(ctx, logger); rErr != nil && logger != nil {
		logger.Warn("reconcile deleted bot orphans failed", "error", rErr)
	}
	// Before anything can start a Worker. The reports go out once everything is wired.
	if found, rErr := paEngine.RecoverAfterStart(ctx); rErr != nil {
		logger.Warn("recover worker assignments failed", "error", rErr)
	} else if found != (pa.StartRecovery{}) {
		logger.Info("recovered worker assignments", "interrupted", found.Interrupted, "reported", found.Reported,
			"queued", found.Queued, "set_aside", found.SetAside, "closed_old", found.ClosedOld, "held_events", found.HeldEvents,
			"expired_held_events", found.ExpiredHeld, "bots", found.AffectedBots)
	}

	sockPath := filepath.Join(cfg.DataDir, "run", "gian-tool-v1.sock")
	if len(sockPath) >= 100 {
		sum := sha256.Sum256([]byte(sockPath))
		sockPath = filepath.Join(os.TempDir(), "gian-tool-"+hex.EncodeToString(sum[:6])+".sock")
		if len(sockPath) >= 100 {
			sockPath = filepath.Join("/tmp", "gian-tool-"+hex.EncodeToString(sum[:6])+".sock")
		}
	}
	connSvc, err := connector.NewService(connector.ServiceOptions{
		StdioSecrets: agentlaunch.NewKeychainSecretStore(cfg.DataDir),
		DB:           store,
		DataDir:      cfg.DataDir,
		SocketPath:   sockPath,
		Bus:          evBus,
		BotWaker:     &connectorBotWakerAdapter{pa: paEngine},
	})
	if err != nil {
		return nil, fmt.Errorf("init connector service: %w", err)
	}

	credStore := mcp.NewCredentialStore(store, paEngine, nil)
	dispatcher, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		HydrateAgent:       hydrateAgent,
		DB:                 store,
		Bus:                evBus,
		PA:                 paEngine,
		Schedule:           schedEngine,
		Connector:          connSvc,
		Credentials:        credStore,
		BrowserClient:      browserBroker,
		InteractionRuntime: &sessionInteractionRuntimeAdapter{sessMgr: sessMgr},
		SessionFork:        &sessionForkRuntimeAdapter{sessMgr: sessMgr},
		Logger:             logger,
		HostInstanceID:     cfg.InstanceID,
	})
	if err != nil {
		return nil, fmt.Errorf("init mcp dispatcher: %w", err)
	}
	paEngine.SetOnAssignmentEnded(func(_ context.Context, _, sessionID, _ string) {
		dispatcher.StopComputerUseForSession(sessionID)
	})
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
	wakeTracker.wakes = imwake.New(store)
	imKeyPath := filepath.Join(cfg.DataDir, "im", "device-key.sealed")
	keyStore := im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
		Path:        imKeyPath,
		ProfileID:   im.DeriveDataDirProfileID(cfg.DataDir),
		Vault:       im.NewMacOSKeychainVault(""),
		TrustedRoot: cfg.DataDir,
	})
	wakeAdapter := &imBotWakeAdapter{pa: paEngine, store: store, tracker: wakeTracker, logger: logger}

	var imSvc *im.Service
	var imv2Rt *imv2.Runtime
	var imv2Bridge *imv2.PABridge
	if cfg.IMV2Enabled {
		account, _ := imStore.GetAccount(ctx)
		standaloneHostID := im.DeriveDataDirProfileID(cfg.DataDir)
		var v2WS im.WSBroadcaster
		if wsHub != nil {
			v2WS = wsHub
		}
		var v2Bus im.EventPublisher
		if evBus != nil {
			v2Bus = evBus
		}
		imv2Rt, err = imv2.NewRuntime(ctx, imv2.Options{
			DataDir:          cfg.DataDir,
			V1DBPath:         cfg.DBPath(),
			LocalHostID:      standaloneHostID,
			StandaloneHostID: standaloneHostID,
			Account:          account,
			IMStore:          imStore,
			PAEngine:         paEngine,
			KeyStore:         keyStore,
			WSHub:            v2WS,
			Bus:              v2Bus,
			WakeFunc:         wakeAdapter.WakeBot,
			Wakes:            wakeTracker.wakes,
			WakeMaxAge:       session.QueueAutoStartMaxAge,
			OnExplicitPost: func(botID, convID, rootID string) {
				wakeTracker.MarkExplicitPostedForRoot(botID, convID, rootID)
			},
			OnOwnerReaction: func(rCtx context.Context, messageID, emoji string, added bool) {
				if err := store.RecordMessageReactionFeedback(context.WithoutCancel(rCtx), messageID, emoji, added, "owner"); err != nil && logger != nil {
					logger.Debug("imv2: failed to record reaction feedback", "message_id", messageID, "error", err)
				}
			},
			Logger: logger,
		})
		if err != nil {
			_ = udsSrv.Close(ctx)
			return nil, fmt.Errorf("init im v2 runtime: %w", err)
		}
		imv2Bridge = imv2Rt.NewPABridge()
		logger.Info("IM V2 runtime enabled", "mode", imv2Rt.Mode(), "local_host_id", imv2Rt.LocalHostID(), "company_id", imv2Rt.CompanyID())
	} else {
		imSvc, err = im.NewService(ctx, im.ServiceOptions{
			Store:    imStore,
			KeyStore: keyStore,
			WSHub:    wsHub,
			Bus:      evBus,
			BusyWakeWindow: func(ctx context.Context, botID string) time.Duration {
				if queryBotRunningTurn(ctx, store, botID) != "" {
					return 1200 * time.Millisecond
				}
				return 0
			},
			BotWake:         wakeAdapter,
			Logger:          logger,
			LocalMachineID:  cfg.InstanceID,
			WakeMaxLookback: cfg.IMWakeMaxLookback,
			OnOwnerReaction: func(rCtx context.Context, messageID, emoji string, added bool) {
				if err := store.RecordMessageReactionFeedback(context.WithoutCancel(rCtx), messageID, emoji, added, "owner"); err != nil && logger != nil {
					logger.Debug("im: failed to record reaction feedback", "message_id", messageID, "error", err)
				}
			},
		})
		if err != nil {
			_ = udsSrv.Close(ctx)
			return nil, fmt.Errorf("init im service: %w", err)
		}
	}
	if sessMgr != nil {
		sessMgr.SetPAOriginBinder(pa.BindReservedTurnOrigin)
		paEngine.OnBotResumed(func(botID string) {
			if bot, err := paEngine.GetBot(context.Background(), botID); err == nil && bot.SessionID != "" {
				sessMgr.ResumeQueue(bot.SessionID)
			}
		})
		sessMgr.SetOnTurnReserved(func(rCtx context.Context, sessionID, turnID, queueID, deliveryID string) {
			orig, ok := wakeTracker.BindQueuedTurn(rCtx, store, queueID, deliveryID, turnID)
			if !ok || orig == nil || strings.TrimSpace(queueID) == "" {
				return
			}
			phase := im.PhaseWorking
			if imv2Rt != nil {
				for _, mid := range orig.MessageIDs {
					imv2Rt.UpdateReceipt(orig.ConversationID, im.Receipt{MessageID: mid, BotMemberID: orig.BotMemberID, Phase: &phase}, deliveryID)
				}
				return
			}
			if imSvc == nil {
				return
			}
			for _, mid := range orig.MessageIDs {
				if _, err := imSvc.UpdateReceipt(rCtx, orig.ConversationID, im.Receipt{MessageID: mid, BotMemberID: orig.BotMemberID, Phase: &phase}, deliveryID); err != nil && logger != nil {
					logger.Warn("queued IM receipt update failed", "error", err)
				}
			}
		})
	}
	if imv2Rt != nil {
		imv2Rt.RegisterWSCommands(wsHub)
	} else {
		imSvc.RegisterWSCommands(wsHub)
	}
	if wsHub != nil {
		for _, subCmd := range []string{"channels.subscribe", "threads.followed.subscribe", "bot.channel.subscribe"} {
			wsHub.RegisterCommand(subCmd, false, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
				return map[string]bool{"ok": true}, nil
			})
		}
	}

	if imv2Rt != nil {
		v2Driver := imv2Rt.NewChannelDriver()
		dispatcher.SetIMRuntime(v2Driver)
		paEngine.SetChannelDriver(v2Driver)
		paEngine.SetUnifiedIMBridge(imv2Bridge)
	} else {
		// Wire PA + MCP pa.channel.* tools directly to Unified IM so agents can read full
		// conversation history (including pre-join/pre-cutoff messages) via pa.channel.read.
		chanDriver := &imPAChannelDriver{imSvc: imSvc, tracker: wakeTracker}
		dispatcher.SetIMRuntime(chanDriver)
		paEngine.SetChannelDriver(chanDriver)
		paEngine.SetUnifiedIMBridge(&imUnifiedPABridge{imSvc: imSvc, paEng: paEngine, logger: logger})
		// Note: mcp.Dispatcher falls back to d.pa.Channel() when opts.Channel is nil, so
		// both PA HTTP routes and MCP pa.channel.* tools now route through imPAChannelDriver!
	}

	// Sync any existing PA bots into Local IM as local bot members so DMs and @mentions work immediately.
	if bots, listErr := paEngine.ListBots(ctx); listErr == nil {
		for _, bot := range bots {
			if imv2Rt != nil {
				imv2Rt.RegisterLocalBot(imv2.LocalBot{
					ID:          bot.ID,
					MemberID:    "bot_" + bot.ID,
					Handle:      sanitizeLocalBotHandle(bot.Name, bot.ID),
					DisplayName: bot.Name,
					AvatarURL:   localBotAvatarURLFromLook(bot.Look),
				})
			} else {
				syncBotToLocalIM(ctx, imSvc, paEngine, bot, logger)
			}
			if _, err := paEngine.EnsureMemoryReviewSchedule(ctx, bot.ID); err != nil {
				logger.Warn("memory review schedule setup failed", "bot_id", bot.ID, "error", err)
			}
		}
	}

	var slackMgr *slackbridge.Manager
	if imv2Rt != nil {
		slackMgr, err = slackbridge.NewManager(slackbridge.ManagerOptions{
			DataDir: cfg.DataDir,
			Host: &imv2SlackBridgeAdapter{
				rt:    imv2Rt,
				evBus: evBus,
			},
			OnStatusChange: func(ev slackbridge.StatusChangeEvent) {
				if evBus != nil {
					evBus.Publish(bus.Event{
						Topic:   slackbridge.EventTopicStatus,
						Payload: ev,
					})
				}
				if wsHub != nil {
					wsHub.Broadcast(ws.OutboundMessage{
						Type:    slackbridge.EventTopicStatus,
						Payload: ev,
					})
				}
			},
			OnOwnerReaction: func(rCtx context.Context, messageID, emoji string, added bool) {
				if err := store.RecordMessageReactionFeedback(context.WithoutCancel(rCtx), messageID, emoji, added, "owner"); err != nil && logger != nil {
					logger.Debug("slackbridge: failed to record reaction feedback", "message_id", messageID, "error", err)
				}
			},
			Logger: logger,
		})
		if err != nil {
			_ = imv2Rt.Close(ctx)
			_ = udsSrv.Close(ctx)
			return nil, fmt.Errorf("init local slack bridge: %w", err)
		}
		imv2Rt.SetSlackSoloResolver(slackMgr.SoloTarget)
		dispatcher.SetSlackBridge(slackMgr)
	}

	bgCtx, bgCancel := context.WithCancel(ctx)
	rt := &m4m5Runtime{
		PA:          paEngine,
		Schedule:    schedEngine,
		Connector:   connSvc,
		UDS:         udsSrv,
		Creds:       credStore,
		Dispatcher:  dispatcher,
		MCPServer:   mcpSrv,
		IMStore:     imStore,
		IM:          imSvc,
		IMV2:        imv2Rt,
		IMV2Bridge:  imv2Bridge,
		SlackBridge: slackMgr,
		imWakes:     wakeTracker,
		bgCancel:    bgCancel,
		logger:      logger,
		expectedOr:  expectedOrigin,
		bindHost:    cfg.Host,
	}

	var remoteAsks *remoteAskRuntime
	var v2Asks *imv2AskRuntime
	if imSvc != nil {
		remoteAsks = newRemoteAskRuntime(paEngine, imSvc, store, logger)
		paEngine.SetAskLifecycleHook(func(hookCtx context.Context, event pa.AskLifecycleEvent) {
			remoteAsks.handleLifecycle(hookCtx, event)
			remoteAsks.trigger(bgCtx, &rt.bgWG)
		})
	} else if imv2Rt != nil {
		v2Asks = newIMV2AskRuntime(paEngine, imv2Rt, store, logger)
		paEngine.SetAskLifecycleHook(func(hookCtx context.Context, event pa.AskLifecycleEvent) {
			v2Asks.handleLifecycle(hookCtx, event)
			v2Asks.trigger(bgCtx, &rt.bgWG)
		})
	}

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
						if imv2Rt != nil {
							imv2Rt.NoteLocalBotLook(bgCtx, bot.ID, bot.Look)
							localBot := imv2.LocalBot{
								ID:          bot.ID,
								MemberID:    "bot_" + bot.ID,
								Handle:      sanitizeLocalBotHandle(bot.Name, bot.ID),
								DisplayName: bot.Name,
								AvatarURL:   localBotAvatarURLFromLook(bot.Look),
							}
							imv2Rt.RegisterLocalBot(localBot)
							rt.bgWG.Add(1)
							go func(lb imv2.LocalBot) {
								defer rt.bgWG.Done()
								syncCtx, cancel := context.WithTimeout(bgCtx, 15*time.Second)
								defer cancel()
								imv2Rt.SyncLocalBot(syncCtx, lb)
							}(localBot)
						} else {
							syncBotToLocalIM(bgCtx, imSvc, paEngine, bot, logger)
						}
						if _, err := paEngine.EnsureMemoryReviewSchedule(bgCtx, bot.ID); err != nil && logger != nil {
							logger.Warn("memory review schedule setup failed", "bot_id", bot.ID, "error", err)
						}
					} else if errors.Is(gErr, pa.ErrNotFound) && imv2Rt != nil {
						rt.bgWG.Add(1)
						go func(id string) {
							defer rt.bgWG.Done()
							syncCtx, cancel := context.WithTimeout(bgCtx, 15*time.Second)
							defer cancel()
							imv2Rt.RemoveLocalBot(syncCtx, id)
						}(botID)
					}
				}
			}
		}()

		// Forward schedule:changed events to WebSocket clients so Pause/Resume/Run/Archive converge immediately,
		// and connectors:changed, so an open connector shows an event as it arrives.
		schedCh, unsubSched := evBus.Subscribe("schedule:changed", 64)
		rt.unsubSched = unsubSched
		connCh, unsubConn := evBus.Subscribe("connectors:changed", 64)
		rt.unsubConn = unsubConn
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
				case ev, ok := <-connCh:
					if !ok {
						return
					}
					if wsHub != nil {
						wsHub.Broadcast(ws.OutboundMessage{
							Type:    "connectors:changed",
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
					if sid := strings.TrimSpace(ev.SessionID); sid != "" {
						if s, sErr := store.Sessions().Get(bgCtx, sid); sErr == nil && s.Archived {
							dispatcher.StopComputerUseForSession(sid)
						}
					}
				}
			}
		}()

		// Complete supervised PA worker assignments automatically when their real proxy turn finishes,
		// refresh FTS5 search index for the completed turn, and broadcast pa:changed for bot DM sessions.
		turnCh, unsubTurn := evBus.Subscribe("session:turn-finished", 64)
		activity, unsubActivity := evBus.Subscribe("event", 256)
		queueCh, unsubQueue := evBus.Subscribe("queue:updated", 64)
		approvalCh, unsubApproval := evBus.Subscribe("approval:updated", 64)
		createdCh, unsubCreated := evBus.Subscribe("approval:created", 64)
		handoffCh, unsubHandoff := evBus.Subscribe("approval:handoff", 64)
		proxyCh, unsubProxy := evBus.Subscribe("proxy:status", 64)
		rt.unsubTurnFin = func() {
			unsubTurn()
			unsubActivity()
			unsubQueue()
			unsubApproval()
			unsubProxy()
			unsubCreated()
			unsubHandoff()
		}
		approvalChanged := func(ev bus.Event) {
			if id, ok := ev.Payload.(string); ok {
				paEngine.ApprovalChanged(bgCtx, ev.SessionID, id)
				return
			}
			payload, _ := ev.Payload.(map[string]any)
			approval, _ := payload["approval"].(session.ApprovalWire)
			paEngine.ApprovalChanged(bgCtx, ev.SessionID, approval.ID)
		}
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
					if imSvc != nil {
						wakeTracker.onActivity(bgCtx, store, imSvc, ev.SessionID, turn, kind, logger)
					} else if imv2Rt != nil {
						onIMV2Activity(bgCtx, store, imv2Rt, wakeTracker, ev.SessionID, turn, kind)
					}
				case ev, ok := <-queueCh:
					if !ok {
						return
					}
					_ = paEngine.SettleWorkerTurns(bgCtx, ev.SessionID, "") // a queued message was removed
				case ev, ok := <-createdCh:
					if !ok {
						return
					}
					approvalChanged(ev)
				case ev, ok := <-handoffCh:
					if !ok {
						return
					}
					id, _ := ev.Payload.(string)
					paEngine.ApprovalChanged(bgCtx, ev.SessionID, id)
				case ev, ok := <-approvalCh:
					if !ok {
						return
					}
					approvalChanged(ev)
					if sessMgr != nil {
						sessMgr.CloseSettledRequests(bgCtx)
					}
					paEngine.CloseAnsweredRequests(bgCtx)
				case ev, ok := <-proxyCh:
					if !ok {
						return
					}
					payload, _ := ev.Payload.(map[string]any)
					if payload["status"] == "installed" {
						paEngine.AgentReady(bgCtx, "")
					}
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
								if imSvc != nil {
									completeIMWakeOnTurnFinished(bgCtx, store, paEngine, imSvc, rt.imWakes, b, turnID, turnStatus, errMsg, logger)
								}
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
					if sErr := paEngine.SettleWorkerTurns(bgCtx, sessID, turnID); sErr != nil && logger != nil {
						logger.Warn("worker turn not settled", "session_id", sessID, "turn_id", turnID, "error", sErr)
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
					if remoteAsks != nil && (changed.Scope == "ask" || changed.Scope == "sync") {
						remoteAsks.trigger(bgCtx, &rt.bgWG)
					}
					if v2Asks != nil && (changed.Scope == "ask" || changed.Scope == "sync") {
						v2Asks.trigger(bgCtx, &rt.bgWG)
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
					case "message", "read", "conversation", "conversations", "bots", "sync":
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

	if remoteAsks != nil {
		remoteAsks.start(bgCtx, &rt.bgWG)
	}
	if v2Asks != nil {
		v2Asks.start(bgCtx, &rt.bgWG)
	}
	if imv2Rt != nil {
		rt.imReplies = newIMReplies(store, paEngine, imv2Rt, wakeTracker, wakeTracker.wakes, logger)
		rt.imReplies.start(ctx, evBus)
		imv2Rt.Start(bgCtx)
	} else {
		imSvc.Start(bgCtx)
	}
	if slackMgr != nil {
		slackMgr.Start(bgCtx)
	}
	rt.bgWG.Add(2)
	go func() {
		defer rt.bgWG.Done()
		_ = schedEngine.Run(bgCtx)
	}()
	go func() {
		defer rt.bgWG.Done()
		paEngine.CloseAnsweredRequests(bgCtx) // those that ended with the last run
		paEngine.RunEventDelivery(bgCtx)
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

// SlackBridgeCapability returns the capability status of the embedded Local Slack Bridge
// for /health and /api/capabilities, distinguishing local-IM-unavailable from unsupported hosts.
func (r *m4m5Runtime) SlackBridgeCapability() *httpapi.SlackBridgeCapability {
	if r == nil {
		return &httpapi.SlackBridgeCapability{Available: false, Reason: "unsupported"}
	}
	if r.SlackBridge != nil {
		return &httpapi.SlackBridgeCapability{Available: true}
	}
	if r.IMV2 == nil {
		return &httpapi.SlackBridgeCapability{Available: false, Reason: "im_unavailable"}
	}
	return &httpapi.SlackBridgeCapability{Available: false, Reason: "unsupported"}
}

func (r *m4m5Runtime) RegisterExtraRoutes(mux *http.ServeMux) {
	if r.IMV2 != nil && r.IMV2Bridge != nil {
		paMux := http.NewServeMux()
		r.PA.RegisterRoutes(paMux)
		mux.Handle("/api/pa/", paMux)
		mux.Handle("/api/bots/", paMux)
		mux.Handle("/api/bots", paMux)
		mux.HandleFunc("POST /api/pa/channels/{channelId}/attachments", func(w http.ResponseWriter, req *http.Request) {
			r.IMV2Bridge.HandleUploadAttachment(w, req, paMux)
		})
		mux.HandleFunc("GET /api/pa/channels/{channelId}/attachments/{ref}", func(w http.ResponseWriter, req *http.Request) {
			r.IMV2Bridge.HandleDownloadAttachment(w, req, paMux)
		})
		mux.HandleFunc("GET /api/pa/channels/{channelId}/entries/{entryId}/attachments/{ref}", func(w http.ResponseWriter, req *http.Request) {
			r.IMV2Bridge.HandleDownloadAttachment(w, req, paMux)
		})
		mux.HandleFunc("GET /api/pa/channels/{channelId}/search", func(w http.ResponseWriter, req *http.Request) {
			r.IMV2Bridge.HandleSearchChannel(w, req, paMux)
		})
		mux.HandleFunc("PATCH /api/pa/channels/{channelId}", func(w http.ResponseWriter, req *http.Request) {
			r.IMV2Bridge.HandleUpdateChannel(w, req, paMux)
		})
		mux.HandleFunc("PUT /api/pa/followed-threads", func(w http.ResponseWriter, req *http.Request) {
			r.IMV2Bridge.HandleSetFollowedThread(w, req, paMux)
		})
	} else {
		r.PA.RegisterRoutes(mux)
	}
	r.MCPServer.RegisterAPIRoutes(mux)
	r.Connector.RegisterRoutes(mux)
	mux.HandleFunc("GET /api/connectors/computer-use", r.handleComputerUse)
	mux.HandleFunc("PUT /api/connectors/computer-use", r.handleComputerUse)
	mux.HandleFunc("GET /api/computer-use", r.handleComputerUse)
	mux.HandleFunc("POST /api/computer-use/install", r.handleComputerUse)
	mux.HandleFunc("DELETE /api/computer-use/install", r.handleComputerUse)
	r.Schedule.RegisterRoutes(mux)
	if r.SlackBridge != nil {
		r.SlackBridge.RegisterRoutes(mux)
	}
}

func (r *m4m5Runtime) RegisterIMRoutes(mux *http.ServeMux) {
	// Desktop/Web auth is already enforced by httpapi.NewHandler's outer middleware;
	// pass BindHost + ExpectedOrigin for IM's Host/Origin/Cache-Control/query guards.
	opts := im.HTTPOptions{
		BindHost:       r.bindHost,
		ExpectedOrigin: r.expectedOr,
	}
	if r.IMV2 != nil {
		r.IMV2.RegisterRoutesWithOptions(mux, opts)
		return
	}
	r.IM.RegisterRoutesWithOptions(mux, opts)
}

// Close ends what Stop left: posting the answers, and the messenger they go to. The sessions
// close before it, so that a turn that ends with them still has somebody who listens.
func (r *m4m5Runtime) Close(ctx context.Context) error {
	if r == nil {
		return nil
	}
	err := r.Stop(ctx)
	if r.IMV2 != nil {
		err = errors.Join(err, r.imReplies.close(ctx), r.IMV2.Close(ctx))
	}
	return err
}

// Stop ends everything that starts work.
func (r *m4m5Runtime) Stop(ctx context.Context) (err error) {
	if r != nil {
		r.stopOnce.Do(func() { err = r.stop(ctx) })
	}
	return err
}

func (r *m4m5Runtime) stop(ctx context.Context) error {
	r.imReplies.stopping()
	if r.Connector != nil {
		r.Connector.CloseStdio()
	}
	if r.Dispatcher != nil {
		r.Dispatcher.StopComputerUse()
	}
	if r.unsubPA != nil {
		r.unsubPA()
	}
	if r.unsubSched != nil {
		r.unsubSched()
	}
	if r.unsubConn != nil {
		r.unsubConn()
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
	if r.SlackBridge != nil {
		if err := r.SlackBridge.Close(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if r.IMV2 != nil {
		if err := r.IMV2.StopEvents(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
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
	if i.db == nil {
		return nil, errors.New("host service issuer requires session storage")
	}
	if _, err := i.creds.RevokeSessionCredentials(ctx, sessionID); err != nil {
		return nil, err
	}
	opts, err := i.creds.HostSessionOptions(ctx, sessionID)
	if provisional && errors.Is(err, storage.ErrNotFound) {
		// Fork prepares host services before inserting the child session.
		// Decline the lease without preventing the fork itself.
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	opts.ChannelEpochReady = opts.Role == mcp.RolePABot && i.channelReady
	var issued mcp.IssuedCredential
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
			if err := i.creds.RevokeCredential(revCtx, credID); err != nil {
				return err
			}
			state = "revoked"
			return nil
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

func localBotAvatarURLFromLook(look *pa.BotLook) string {
	if look == nil || !strings.EqualFold(strings.TrimSpace(look.Kind), "image") {
		return ""
	}
	if u := strings.TrimSpace(look.DataURL); u != "" {
		return u
	}
	return strings.TrimSpace(look.Image)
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
		QuietCompletion: true,
		Text:            text,
		TurnSource:      "connector",
		SourceLabel:     ev.Kind,
		TriggerKind:     "connector",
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
	trigKind := "schedule"
	if a.store != nil && strings.TrimSpace(sched.ID) != "" {
		var isDeadline string
		if a.store.Reader().QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, "schedule.deadline."+sched.ID).Scan(&isDeadline) == nil && isDeadline == "true" {
			trigKind = "deadline"
		}
	}
	if botID != "" {
		if a.pa == nil {
			return "", fmt.Errorf("pa engine unavailable")
		}
		ctx = pa.WithBotWakeDisplay(ctx, botID, scheduleDisplayText(sched, trigKind))
		deliv, err := a.pa.SendBotMessage(ctx, botID, pa.BotMessageRequest{
			QuietCompletion: true,
			Text:            sched.Prompt,
			TurnSource:      "dm",
			DeliveryID:      run.DeliveryID,
			TriggerKind:     trigKind,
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
			SessionID:   targetSessionID,
			Text:        sched.Prompt,
			Busy:        "queue",
			DeliveryID:  strings.TrimSpace(run.DeliveryID),
			TriggerKind: trigKind,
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
			SessionID:   targetSessionID,
			Text:        sched.Prompt,
			Busy:        "queue",
			DeliveryID:  strings.TrimSpace(run.DeliveryID),
			TriggerKind: trigKind,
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
	deliveryID := cmp.Or(req.DeliveryID, uuid.NewString())
	ownerSender := isSelfMemberID(req.Message.SenderMemberID, req.SelfMemberID)
	wakeTok, busyPolicy := a.tracker.BeginWakeWithPolicy(botID, botMemberID, req.Conversation.ID, req.Conversation.Kind, rootID, msgIDs, deliveryID, ownerSender)

	items := fields.Items
	if len(req.Items) > 0 {
		if req.Conversation.ID == req.Message.ConversationID {
			ctx = session.WithIMAttachments(ctx, deliveryID, req.Conversation.ID, req.Items)
		}
		items = append(items, req.Items...)
	}
	triggerMsgID := strings.TrimSpace(req.Message.ID)
	if triggerMsgID == "" && len(msgIDs) > 0 {
		triggerMsgID = msgIDs[0]
	}
	msgReq := pa.BotMessageRequest{
		IMWake:           true,
		Text:             text,
		Busy:             busyPolicy,
		Items:            items,
		ContextItems:     fields.ContextItems,
		ComposerDocument: fields.ComposerDocument,
		DeliveryID:       deliveryID,
		OwnerIM:          ownerSender,
		TriggerMsgID:     triggerMsgID,
		MaySteer: func(ctx context.Context, turnID string) bool {
			return a.tracker.inThread(ctx, a.store, botID, turnID, imWritebackTarget{convID: req.Conversation.ID, rootID: rootID})
		},
	}
	if req.Conversation.Kind == im.ConversationKindDM {
		msgReq.TurnSource = "dm"
		msgReq.TriggerKind = "dm"
	} else {
		msgReq.TurnSource = "channel"
		msgReq.TriggerKind = "channel"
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

	ctx = pa.WithBotWakeDisplay(ctx, botID, imDisplayText(req))
	deliv, err := a.pa.SendBotMessage(ctx, botID, msgReq)
	if err != nil {
		a.tracker.CancelWake(wakeTok)
		if a.logger != nil {
			a.logger.Warn("im bot wake dispatch failed", "bot_id", botID, "intent_id", req.IntentID, "error", err)
		}
		return im.BotWakeResult{}, err
	}
	a.tracker.BindDelivery(wakeTok, deliv)

	return wakeReceipt(deliv), nil
}

func wakeReceipt(deliv pa.DeliveryResult) im.BotWakeResult {
	phase := im.PhaseWorking
	var dispatch *im.DispatchState
	if deliv.State == "queued" || deliv.State == "pending" {
		phase = im.PhasePickedUp
	}
	if deliv.State == "queued" {
		q := im.DispatchQueued
		dispatch = &q
	}
	return im.BotWakeResult{
		Phase:        &phase,
		Dispatch:     dispatch,
		StatusDetail: deliv.DeliveryID,
	}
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
	if strings.TrimSpace(req.Around) != "" {
		return nil, fmt.Errorf("%w: around is not available with this IM runtime; use cursor", pa.ErrInvalidArgument)
	}
	out, err := d.imSvc.ReadChannelHistoryForBot(ctx, req.BotID, channelID, req.RootID, req.Cursor, req.Limit)
	return out, mapIMErrorToPA(err)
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
		TriggerKind:      req.TriggerKind,
		TriggerMsgID:     req.TriggerMsgID,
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
		OriginBound: receipt.OriginBound,
		DeliveryID:  receipt.DeliveryID,
		State:       receipt.State,
		SessionID:   receipt.SessionID,
		TurnID:      receipt.TurnID,
		TurnNumber:  receipt.TurnNumber,
		QueueID:     receipt.QueueID,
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

// --- IM V2 Ask Bridge & Wake Receipt Finalization Helpers ---

type imv2AskRuntime struct {
	paEngine   *pa.Engine
	imv2Rt     *imv2.Runtime
	store      *sqlite.DB
	logger     *slog.Logger
	poll       chan struct{}
	once       sync.Once
	fromRemote sync.Map

	bridgeMu     sync.Mutex
	bridgeClient *im.CompanyClient
	bridge       *im.AsksBridge
}

func newIMV2AskRuntime(paEngine *pa.Engine, imv2Rt *imv2.Runtime, store *sqlite.DB, logger *slog.Logger) *imv2AskRuntime {
	return &imv2AskRuntime{
		paEngine: paEngine,
		imv2Rt:   imv2Rt,
		store:    store,
		logger:   logger,
		poll:     make(chan struct{}, 1),
	}
}

func (r *imv2AskRuntime) currentBridge() (*im.AsksBridge, *im.CompanyClient) {
	if r == nil || r.imv2Rt == nil || r.imv2Rt.Mode() != imv2.ModeRemote {
		return nil, nil
	}
	client := r.imv2Rt.CompanyClient()
	if client == nil || client.BaseURL() == "" {
		return nil, nil
	}
	if _, _, ready := client.Credentials(); !ready {
		return nil, nil
	}
	r.bridgeMu.Lock()
	defer r.bridgeMu.Unlock()
	if r.bridge != nil && r.bridgeClient == client {
		return r.bridge, client
	}
	r.bridgeClient = client
	r.bridge = im.NewAsksBridge(im.AsksBridgeOptions{
		Client: client,
		AnswerAsk: func(ctx context.Context, _ string, askID, answer, optionID string) error {
			if r.paEngine == nil || r.store == nil {
				return fmt.Errorf("local ask engine unavailable")
			}
			var botID, optionsJSON string
			if err := r.store.Reader().QueryRowContext(ctx,
				`SELECT bot_id, COALESCE(options_json, '') FROM pa_asks WHERE id = ?`, askID,
			).Scan(&botID, &optionsJSON); err != nil {
				return err
			}
			if index, ok := remoteAskOptionIndex(optionID); ok && optionsJSON != "" {
				var options []string
				if err := json.Unmarshal([]byte(optionsJSON), &options); err == nil && index < len(options) {
					optionID = options[index]
				}
			}
			r.fromRemote.Store(askID, struct{}{})
			defer r.fromRemote.Delete(askID)
			_, err := r.paEngine.AnswerAsk(ctx, botID, askID, answer, optionID)
			return err
		},
		IsAlreadyAnswered: func(err error) bool { return errors.Is(err, pa.ErrConflict) },
		Logger:            r.logger,
	})
	return r.bridge, client
}

func (r *imv2AskRuntime) publishedBotRemoteID(botID string) string {
	if r == nil || r.imv2Rt == nil {
		return ""
	}
	lb, ok := r.imv2Rt.LookupLocalBot(botID)
	if !ok {
		return ""
	}
	mid := strings.TrimSpace(lb.MemberID)
	// Only bots onboarded to the remote server have a non-local remote member ID.
	if mid == "" || mid == "bot_"+lb.ID {
		return ""
	}
	return mid
}

func (r *imv2AskRuntime) handleLifecycle(ctx context.Context, event pa.AskLifecycleEvent) {
	bridge, client := r.currentBridge()
	if bridge == nil || client == nil {
		return
	}
	sourceID := r.publishedBotRemoteID(event.BotID)
	switch event.Action {
	case "created":
		if sourceID == "" {
			return
		}
		_, recipientID, _ := client.Credentials()
		options := make([]im.RemoteAskOption, 0, len(event.Request.Options))
		for index, label := range event.Request.Options {
			options = append(options, im.RemoteAskOption{ID: "option_" + strconv.Itoa(index+1), Label: label})
		}
		if err := bridge.PublishAsk(ctx, im.PublishRemoteAsk{
			AskID:          event.AskID,
			RecipientID:    recipientID,
			SourceMemberID: sourceID,
			Question:       event.Request.Question,
			Options:        options,
			AllowText:      true,
			ExpiresAt:      time.Now().UTC().Add(15 * time.Minute).Format(time.RFC3339Nano),
		}); err != nil && r.logger != nil {
			r.logger.Warn("imv2 remote ask publish failed", "ask_id", event.AskID, "bot_id", event.BotID, "error", err)
		}

	case "answered":
		if _, ok := r.fromRemote.Load(event.AskID); ok || sourceID == "" {
			return
		}
		_, recipientID, _ := client.Credentials()
		var answerText, answeredAt *string
		if r.store != nil {
			var ans, ansAt string
			if qerr := r.store.Reader().QueryRowContext(ctx,
				`SELECT COALESCE(answer, ''), COALESCE(answered_at, '') FROM pa_asks WHERE id = ?`, event.AskID,
			).Scan(&ans, &ansAt); qerr == nil {
				if ans != "" {
					answerText = &ans
				}
				if ansAt != "" {
					answeredAt = &ansAt
				}
			}
		}
		var answeredBy *string
		if recipientID != "" {
			answeredBy = &recipientID
		}
		if err := bridge.AckAsk(ctx, event.AskID, im.AckRemoteAsk{
			Status:     "answered",
			AnswerText: answerText,
			AnsweredBy: answeredBy,
			AnsweredAt: answeredAt,
		}); err != nil {
			if se, ok := im.AsServerError(err); ok && se.Status == http.StatusNotFound {
				return
			}
			if r.logger != nil {
				r.logger.Warn("imv2 remote ask ack failed", "ask_id", event.AskID, "bot_id", event.BotID, "error", err)
			}
		}

	case "cancelled":
		if sourceID == "" {
			return
		}
		if err := bridge.CancelAsk(ctx, event.AskID); err != nil && r.logger != nil {
			r.logger.Warn("imv2 remote ask cancel failed", "ask_id", event.AskID, "bot_id", event.BotID, "error", err)
		}
	}
}

func (r *imv2AskRuntime) start(ctx context.Context, wg *sync.WaitGroup) {
	if r == nil || wg == nil {
		return
	}
	if bridge, _ := r.currentBridge(); bridge == nil {
		return
	}
	r.once.Do(func() {
		wg.Add(1)
		go func() {
			defer wg.Done()
			const (
				minPollInterval = 2 * time.Second
				maxPollInterval = 30 * time.Second
				askPollTimeout  = 6 * time.Second
			)
			interval := minPollInterval
			timer := time.NewTimer(interval)
			defer timer.Stop()
			poll := func() {
				b, _ := r.currentBridge()
				if b == nil {
					return
				}
				pCtx, cancel := context.WithTimeout(ctx, askPollTimeout)
				err := b.PollAndAckPending(pCtx)
				cancel()
				if err != nil {
					if ctx.Err() == nil && r.logger != nil {
						r.logger.Warn("imv2 remote ask poll failed", "error", err)
					}
					interval = min(interval*2, maxPollInterval)
					return
				}
				interval = minPollInterval
			}
			poll()
			timer.Reset(interval)
			for {
				select {
				case <-ctx.Done():
					return
				case <-timer.C:
					poll()
					timer.Reset(interval)
				case <-r.poll:
					if !timer.Stop() {
						select {
						case <-timer.C:
						default:
						}
					}
					poll()
					timer.Reset(interval)
				}
			}
		}()
	})
}

func (r *imv2AskRuntime) trigger(ctx context.Context, wg *sync.WaitGroup) {
	if r == nil {
		return
	}
	if bridge, _ := r.currentBridge(); bridge == nil {
		return
	}
	r.start(ctx, wg)
	select {
	case r.poll <- struct{}{}:
	default:
	}
}

func onIMV2Activity(ctx context.Context, db *sqlite.DB, rt *imv2.Runtime, tracker *imWakeTracker, sid string, turn int, kind string) {
	if rt == nil || tracker == nil || db == nil {
		return
	}
	var phase im.ReceiptPhase
	switch kind {
	case "activity.reasoning":
		phase = im.PhaseThinking
	case "agent":
		phase = im.PhaseDelegating
	case "interaction.question", "interaction.approval":
		phase = im.PhaseNeedsYou
	case "interaction.resolved", "message", "activity.tool", "activity.command", "activity.file-read", "activity.file-change", "activity.web-search", "activity.file-search":
		phase = im.PhaseWorking
	default:
		return
	}
	tracker.mu.Lock()
	needed := false
	for _, o := range tracker.entries {
		if o.TurnID != "" && o.LastPhase != phase {
			needed = true
			break
		}
	}
	tracker.mu.Unlock()
	if !needed {
		return
	}
	var tid string
	if err := db.Reader().QueryRowContext(ctx, "SELECT id FROM turns WHERE session_id=? AND turn_number=?", sid, turn).Scan(&tid); err != nil {
		return
	}
	var origins []imWakeOrigin
	tracker.mu.Lock()
	for _, o := range tracker.entries {
		if o.TurnID == tid && o.LastPhase != phase {
			o.LastPhase = phase
			origins = append(origins, *o)
		}
	}
	tracker.mu.Unlock()
	for _, o := range origins {
		for _, mid := range o.MessageIDs {
			rt.UpdateReceiptUnlessFinal(o.ConversationID, im.Receipt{
				MessageID:   mid,
				BotMemberID: o.BotMemberID,
				Phase:       &phase,
			}, o.DeliveryID)
		}
	}
}

func completeIMV2WakeOnTurnFinished(
	ctx context.Context,
	store *sqlite.DB,
	paEngine *pa.Engine,
	imv2Rt *imv2.Runtime,
	tracker *imWakeTracker,
	wakes *imwake.Store,
	turn finishedTurn,
	logger *slog.Logger,
) {
	if imv2Rt == nil || tracker == nil || ctx.Err() != nil {
		return
	}
	bot, turnID, turnStatus, errMsg := turn.bot, turn.id, turn.status, turn.err
	origins := tracker.ConsumeAllForTurn(ctx, store, bot.ID, turnID)
	if len(origins) == 0 {
		return
	}

	targets := map[imWritebackTarget]bool{}
	hasPrimary, needReplyText := false, false
	for _, orig := range origins {
		if orig != nil && orig.ConversationID != "" {
			targets[imWritebackTarget{convID: orig.ConversationID, rootID: orig.RootID}] = true
			hasPrimary = hasPrimary || orig.Primary || startedTurn(ctx, wakes, orig, turnID)
			orig.ExplicitPosted = orig.ExplicitPosted || answeredItself(ctx, imv2Rt, turn, orig)
			needReplyText = needReplyText || !orig.ExplicitPosted
		}
	}
	var replyText string
	if turn.late && turnStatus != "completed" {
		needReplyText = false // what there is of it isn't an answer
	}
	if needReplyText && paEngine != nil && bot.SessionID != "" {
		replyText = strings.TrimSpace(paEngine.ExtractAssistantTurnReply(ctx, bot.SessionID, turnID))
	}
	// A text that may be about something else isn't posted. Without any text there was nothing to say.
	unanswered := replyText != "" && (len(targets) != 1 || !hasPrimary)
	if unanswered {
		replyText = ""
	}

	sentTargets := map[imWritebackTarget]bool{}
	failedTargets := map[imWritebackTarget]string{}
	unsettled := map[imWritebackTarget]bool{}
	finalizedReceipts := map[imReceiptKey]bool{}

	for _, orig := range origins {
		if orig == nil || orig.ConversationID == "" {
			continue
		}
		botMemberID := orig.BotMemberID
		if botMemberID == "" || (imv2Rt.Mode() == imv2.ModeRemote && botMemberID == "bot_"+bot.ID) {
			if ensured := imv2Rt.EnsureLocalBotPublished(ctx, bot.ID); ensured != "" {
				botMemberID = ensured
			} else if lb, ok := imv2Rt.LookupLocalBot(bot.ID); ok && lb.MemberID != "" {
				botMemberID = lb.MemberID
			} else {
				botMemberID = "bot_" + bot.ID
			}
		}
		target := imWritebackTarget{convID: orig.ConversationID, rootID: orig.RootID}
		if !orig.ExplicitPosted && !sentTargets[target] && failedTargets[target] == "" && replyText != "" {
			actor := contract.Actor{
				Kind:   contract.Bot,
				ID:     botMemberID,
				HostID: imv2Rt.LocalHostID(),
			}
			sentMsg, settled, sendErr := postIMReply(ctx, imv2Rt, contract.SendMessageCmd{
				ClientMsgID:    imReplyID(turnID, orig.RootID),
				Actor:          actor,
				ConversationID: orig.ConversationID,
				Body:           replyText,
				RootID:         orig.RootID,
			})
			if ctx.Err() != nil && !settled {
				return // Gian is closing; the next start posts it
			}
			unsettled[target] = !settled
			if sendErr != nil {
				failedTargets[target] = sendErr.Error()
				if logger != nil {
					logger.Warn("imv2 bot reply writeback failed",
						"bot_id", bot.ID,
						"conversation_id", orig.ConversationID,
						"error", sendErr)
				}
			} else {
				sentTargets[target] = true
				if store != nil && turnID != "" {
					_ = store.RecordTurnFirstReply(context.WithoutCancel(ctx), turnID, time.Now().UTC())
					if sentMsg.ID != "" {
						_ = store.LinkMessageToTurn(context.WithoutCancel(ctx), sentMsg.ID, orig.ConversationID, turnID, bot.SessionID, bot.ID)
					}
				}
			}
		}

		finalPhase := im.PhaseDone
		detail := ""
		if failedTargets[target] != "" || turnStatus == "failed" || turnStatus == "cancelled" || turnStatus == "stopped" {
			finalPhase = im.PhaseFailed
			detail = strings.TrimSpace(errMsg)
			if detail == "" {
				detail = strings.TrimSpace(failedTargets[target])
			}
			if detail == "" {
				detail = turnStatus
			}
		} else if unanswered && !orig.ExplicitPosted && !reacted(ctx, imv2Rt, orig, botMemberID) {
			finalPhase, detail = im.PhaseFailed, errUnanswered
		}
		if !unsettled[target] {
			state := imwake.Done
			if finalPhase == im.PhaseFailed {
				state = imwake.Failed
			}
			_ = wakes.Finish(ctx, orig.DeliveryID, state)
		}
		for _, mid := range orig.MessageIDs {
			rk := imReceiptKey{convID: orig.ConversationID, messageID: mid, botMemberID: botMemberID}
			if finalizedReceipts[rk] {
				continue
			}
			finalizedReceipts[rk] = true
			imv2Rt.UpdateReceipt(orig.ConversationID, im.Receipt{
				MessageID:   mid,
				BotMemberID: botMemberID,
				Phase:       &finalPhase,
			}, detail)
		}
	}
}
