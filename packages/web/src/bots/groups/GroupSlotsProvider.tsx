/**
 * The 0.7.7 channel controls in the app (SPEC v3 §7): mounted above the
 * Workbench and Sidebar in App.tsx. It fills the conversation views' group
 * slots (conversations/group-slots.tsx) once the Host answers the group
 * settings read (`GET /api/pa/group-settings`, served only while groups are
 * on). Before that, without the Host's conversations, or on a Host without
 * groups, every slot stays inert and the 0.7.6 views render as they did.
 *
 * Every write is a registered operation (operations/groups.ts); after one,
 * the directory and the scope it touched are read again.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { BotView } from '../bots-client.js';
import type { ConversationStore } from '../../conversations/conversation-store.js';
import { GroupSlotsContext, INERT_GROUP_SLOTS, type GroupSlots } from '../../conversations/group-slots.js';
import { nextClientKey } from '../../conversations/scope-memory.js';
import type { ConversationMessage } from '../../conversations/shared-types.js';
import { useT } from '../../i18n/index.js';
import {
  readGroupHints, readGroupSettings, readGroupVisibility, readPairedDevices, readRemoteBots,
  runCreateGroup, runDismissGroupHint, runLinkRemoteBot, runSelectGroupHint, runSetGroupMembership, runSetGroupVisibility,
  type PairedDevice,
} from '../../operations/groups.js';
import type { RemoteBotSummary } from '@gian/shared';
import { ChannelCreateButton, ChannelCreateDialog, ExchangePauseBanner, HintChips, MembersPopover, MentionPicker, type DeviceRow, type MemberRow } from './GroupControls.js';
import { exchangePause, hintMessageIds, memberBots, type MemberCandidate } from './group-model.js';
import { useGroupHints } from './useGroupHints.js';

export interface GroupRuntime {
  store: ConversationStore;
  /** This Gian's bots. */
  bots: readonly BotView[];
  openChannel(channelId: string): void;
}

interface GroupEnv extends GroupRuntime {
  cap: number;
  /** Bumps after a hint write: hint pages are read again. */
  hintVersion: number;
  bumpHints(): void;
  loadHints: Parameters<typeof useGroupHints>[2];
}

const Env = createContext<GroupEnv | null>(null);
function useEnv(): GroupEnv {
  const env = useContext(Env);
  if (!env) throw new Error('Group controls unavailable');
  return env;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function useEntry(channelId: string) {
  const { store } = useEnv();
  return useSyncExternalStore(store.subscribe, () => store.entry(channelId));
}

/** The member rows of a channel (bots only). */
function useMembers(channelId: string): MemberRow[] {
  const entry = useEntry(channelId);
  return useMemo(() => memberBots(entry).map(member => ({
    id: member.id, name: member.name,
    remote: member.remote ? { environmentName: member.remote.environmentName, connected: member.remote.connected } : null,
  })), [entry]);
}

/** Bots a channel may take: this Gian's, then opted-in remote ones. */
function candidates(bots: readonly BotView[], remote: readonly RemoteBotSummary[], except: ReadonlySet<string>): MemberCandidate[] {
  return [
    ...bots.filter(bot => !except.has(bot.id)).map(bot => ({
      key: bot.id, name: bot.name, icon: bot.icon ?? null, color: bot.color ?? null, memberId: bot.id, remote: null,
    })),
    ...remote.filter(bot => bot.allowExternalChannels && !(bot.memberId && except.has(bot.memberId))).map(bot => ({
      key: `remote:${bot.environmentId}:${bot.remoteBotId}`, name: bot.name, icon: bot.icon, color: bot.color, memberId: bot.memberId,
      remote: { environmentId: bot.environmentId, environmentName: bot.environmentName, remoteBotId: bot.remoteBotId, connected: bot.connected },
    })),
  ];
}

/** The member ID a candidate joins with (a remote bot is linked first). */
async function memberIdOf(candidate: MemberCandidate): Promise<string> {
  if (candidate.memberId) return candidate.memberId;
  if (!candidate.remote) throw new Error('Unknown bot');
  const linked = await runLinkRemoteBot({ environmentId: candidate.remote.environmentId, remoteBotId: candidate.remote.remoteBotId });
  return linked.memberId;
}

function useRemoteBots(): [readonly RemoteBotSummary[], () => void] {
  const [remote, setRemote] = useState<readonly RemoteBotSummary[]>([]);
  const refresh = useCallback(() => { void readRemoteBots().then(setRemote, () => setRemote([])); }, []);
  return [remote, refresh];
}

// ── Slots ──────────────────────────────────────────────────────────────────

function CreateSlot() {
  const env = useEnv();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remote, refreshRemote] = useRemoteBots();
  const choices = useMemo(() => candidates(env.bots, remote, new Set()), [env.bots, remote]);
  const create = async (title: string, keys: string[]) => {
    setBusy(true);
    setError(null);
    try {
      const position = await runCreateGroup({ title, clientKey: nextClientKey() });
      for (const key of keys) {
        const candidate = choices.find(item => item.key === key);
        if (!candidate) continue;
        const botId = await memberIdOf(candidate);
        await runSetGroupMembership({ channelId: position.channelId, epoch: position.epoch, botId, action: 'add', clientKey: nextClientKey() });
      }
      await env.store.loadDirectory().catch(() => null);
      setOpen(false);
      env.openChannel(position.channelId);
    } catch (err) {
      setError(message(err));
      void env.store.loadDirectory().catch(() => null);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <ChannelCreateButton onOpen={() => { refreshRemote(); setError(null); setOpen(true); }} />
      {open && <ChannelCreateDialog candidates={choices} busy={busy} error={error} onClose={() => setOpen(false)}
                                    onCreate={(title, keys) => { void create(title, keys); }} />}
    </>
  );
}

function MembershipSlot({ channelId }: { channelId: string }) {
  const env = useEnv();
  const entry = useEntry(channelId);
  const members = useMembers(channelId);
  const [remote, refreshRemote] = useRemoteBots();
  const [paired, setPaired] = useState<readonly PairedDevice[]>([]);
  const [visible, setVisible] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const memberIds = useMemo(() => new Set(members.map(member => member.id)), [members]);
  const choices = useMemo(() => candidates(env.bots, remote, memberIds), [env.bots, remote, memberIds]);
  const epoch = entry?.epoch ?? null;
  const refresh = () => {
    refreshRemote();
    setError(null);
    void readPairedDevices().then(async devices => {
      setPaired(devices);
      if (!epoch) return;
      const read = await Promise.all(devices.map(device => readGroupVisibility({ channelId, epoch, deviceId: device.id })
        .then(result => [device.id, result.visible] as const, () => null)));
      setVisible(new Map(read.filter((row): row is readonly [string, boolean] => row !== null)));
    }, () => setPaired([]));
  };
  const run = async (write: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await write(); } catch (err) { setError(message(err)); }
    finally {
      setBusy(false);
      void env.store.loadDirectory().catch(() => null);
    }
  };
  const devices: DeviceRow[] = paired.map(device => ({ id: device.id, name: device.name, visible: visible.get(device.id) ?? null }));
  if (!entry || !epoch) return null;
  return (
    <MembersPopover members={members} candidates={choices} devices={devices} busy={busy} error={error} onOpen={refresh}
      onAdd={candidate => { void run(async () => {
        const botId = await memberIdOf(candidate);
        await runSetGroupMembership({ channelId, epoch, botId, action: 'add', clientKey: nextClientKey() });
      }); }}
      onRemove={botId => { void run(() => runSetGroupMembership({ channelId, epoch, botId, action: 'remove', clientKey: nextClientKey() })); }}
      onVisibility={(deviceId, next) => { void run(async () => {
        const result = await runSetGroupVisibility({ channelId, epoch, deviceId, visible: next, clientKey: nextClientKey() });
        setVisible(current => new Map(current).set(deviceId, result.visible));
      }); }} />
  );
}

function MentionSlot({ channelId, picked, onPick, onUnpick }: { channelId: string; rootId: string | null; picked: readonly string[];
  onPick: (botId: string, name: string) => void; onUnpick: (botId: string) => void }) {
  const members = useMembers(channelId);
  return <MentionPicker members={members} picked={picked} onPick={onPick} onUnpick={onUnpick} />;
}

/** The messages of one hint scope: the top level, or one thread. */
function useScopeMessages(channelId: string, rootId: string | null) {
  const { store } = useEnv();
  const state = useSyncExternalStore(store.subscribe, () => store.getSnapshot().channels.get(channelId) ?? null);
  return useMemo(() => {
    if (!state) return null;
    if (rootId === null) {
      const history = state.history;
      return history ? { epoch: history.epoch, revision: history.revision,
        messages: history.items.filter(item => item.kind === 'post') as ConversationMessage[] } : null;
    }
    const thread = state.threads.get(rootId);
    return thread ? { epoch: thread.epoch, revision: thread.revision, messages: [thread.root, ...thread.items] as ConversationMessage[] } : null;
  }, [state, rootId]);
}

function HintSlot({ channelId, rootId, messageId }: { channelId: string; rootId: string | null; messageId: string }) {
  const env = useEnv();
  const t = useT();
  const scope = useScopeMessages(channelId, rootId);
  const ids = useMemo(() => (scope ? hintMessageIds(scope.messages) : []), [scope]);
  const { hints } = useGroupHints(scope ? { channelId, epoch: scope.epoch, rootId, revision: scope.revision } : null, ids, env.loadHints);
  const members = useMembers(channelId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hint = hints.find(item => item.messageId === messageId);
  if (!hint || hint.dismissed || !scope) return null;
  const shown = members.filter(member => hint.candidateBotIds.includes(member.id));
  const run = (write: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    void write().then(() => {
      env.bumpHints();
      void env.store.loadHistory(channelId).catch(() => null);
      if (rootId) void env.store.loadThread(channelId, rootId).catch(() => null);
    }, err => setError(message(err))).finally(() => setBusy(false));
  };
  return (
    <>
      <HintChips candidates={shown} disabled={busy} messageId={messageId}
        onSelect={botId => run(() => runSelectGroupHint({ channelId, epoch: scope.epoch, rootId, messageId, botId, clientKey: nextClientKey() }))}
        onDismiss={() => run(() => runDismissGroupHint({ channelId, epoch: scope.epoch, rootId }))} />
      {error && <p className="cv-fail" role="alert">{t('groups.hint.failed')}</p>}
    </>
  );
}

function ExchangeSlot({ channelId, rootId }: { channelId: string; rootId: string }) {
  const env = useEnv();
  const scope = useScopeMessages(channelId, rootId);
  const pause = useMemo(() => (scope ? exchangePause(scope.messages, env.cap) : null), [scope, env.cap]);
  return pause?.paused ? <ExchangePauseBanner cap={env.cap} /> : null;
}

const SLOTS: GroupSlots = Object.freeze({
  channelCreate: CreateSlot,
  membership: MembershipSlot,
  mentionPicker: MentionSlot,
  hint: HintSlot,
  exchangePause: ExchangeSlot,
});

/** One hint read per page, shared by its rows (they ask with the same key). */
function hintLoader(): GroupEnv['loadHints'] {
  const pending = new Map<string, Promise<unknown>>();
  return (request, signal) => {
    const key = JSON.stringify(request);
    let read = pending.get(key);
    if (!read) {
      read = readGroupHints(request);
      pending.set(key, read);
      if (pending.size > 200) pending.delete(pending.keys().next().value as string);
      read.catch(() => pending.delete(key));
    }
    return signal.aborted ? Promise.reject(new Error('aborted')) : read;
  };
}

/**
 * Group slots for the app. `runtime`: the Host's conversations (null on a
 * Host without them). `probe` reads the group settings (tests replace it).
 */
export function GroupSlotsProvider({ runtime, probe = readGroupSettings, children }: {
  runtime: GroupRuntime | null;
  probe?: (signal?: AbortSignal) => Promise<{ botExchangeCap: number }>;
  children: ReactNode;
}) {
  const [cap, setCap] = useState<number | null>(null);
  const store = runtime?.store ?? null;
  useEffect(() => {
    setCap(null);
    if (!store) return;
    const controller = new AbortController();
    void probe(controller.signal).then(settings => { if (!controller.signal.aborted) setCap(settings.botExchangeCap); }, () => undefined);
    return () => controller.abort();
  }, [store, probe]);
  // The cap may change in Settings › Chat: read again when the window comes back.
  useEffect(() => {
    if (!store || cap === null) return;
    const again = () => { void probe().then(settings => setCap(settings.botExchangeCap), () => undefined); };
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [store, cap === null, probe]);
  const [hintVersion, setHintVersion] = useState(0);
  const loadHints = useMemo(() => hintLoader(), [hintVersion]);
  const bumpHints = useCallback(() => setHintVersion(version => version + 1), []);
  const openRef = useRef(runtime?.openChannel);
  openRef.current = runtime?.openChannel;
  const env = useMemo<GroupEnv | null>(() => (runtime && cap !== null ? {
    store: runtime.store, bots: runtime.bots, openChannel: channelId => openRef.current?.(channelId),
    cap, hintVersion, bumpHints, loadHints,
  } : null), [runtime?.store, runtime?.bots, cap, hintVersion, bumpHints, loadHints]);
  return (
    <Env.Provider value={env}>
      <GroupSlotsContext.Provider value={env ? SLOTS : INERT_GROUP_SLOTS}>
        {children}
      </GroupSlotsContext.Provider>
    </Env.Provider>
  );
}
