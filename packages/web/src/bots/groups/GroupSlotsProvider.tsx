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
import { nextClientKey, sentMentions } from '../../conversations/scope-memory.js';
import type { ConversationMessage } from '../../conversations/shared-types.js';
import { useT } from '../../i18n/index.js';
import { useImDirectoryVersion } from '../../conversations/im-directory.js';
import {
  readGroupHints, readGroupSettings, readGroupVisibility, readPairedDevices, readRemoteBots,
  runCreateGroup, runDismissGroupHint, runLinkRemoteBot, runSelectGroupHint, runSetGroupMembership, runSetGroupVisibility,
  type PairedDevice,
} from '../../operations/groups.js';
import type { RemoteBotSummary } from '@gian/shared';
import { ChannelBrowserDialog } from './ChannelBrowserDialog.js';
import { imRequest } from '../../conversations/host-im-extras.js';
import { ChannelCreateButton, ChannelCreateDialog, ExchangePauseBanner, HintChips, MentionPicker, type DeviceRow, type MemberRow } from './GroupControls.js';
import { MembersPanel, type PanelMember } from '../../conversations/MembersPanel.js';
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
  openCreateChannel(): void;
}

const createChannelListeners = new Set<() => void>();

/** Opens the Create channel dialog from outside the IM sidebar (e.g. Command Palette). */
export function requestCreateChannel(): boolean {
  if (createChannelListeners.size === 0) return false;
  for (const listener of createChannelListeners) listener();
  return true;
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

const INACTIVE_REMOTE_STATUSES = new Set<string>(['offboarded', 'deleted', 'inactive', 'missing']);

/** The member rows of a channel (bots only). */
function useMembers(channelId: string): MemberRow[] {
  const { bots } = useEnv();
  const entry = useEntry(channelId);
  return useMemo(() => {
    const byId = new Map(bots.map(bot => [bot.id, bot]));
    return memberBots(entry).map(member => {
      const local = member.remote ? undefined : (byId.get(member.id) ?? byId.get(member.id.replace(/^bot_/, '')));
      return {
        id: member.id,
        name: member.name,
        color: local?.color ?? null,
        look: local?.look ?? null,
        avatarUrl: member.avatarUrl ?? null,
        remote: member.remote ? { environmentName: member.remote.environmentName, connected: member.remote.connected } : null,
      };
    });
  }, [entry, bots]);
}

/** Bots a channel may take: this Gian's, then opted-in remote ones, deduplicated cleanly. */
export function candidates(bots: readonly BotView[], remote: readonly RemoteBotSummary[], except: ReadonlySet<string>): MemberCandidate[] {
  const localIds = new Set<string>();
  const seenKeys = new Set<string>();
  const seenMemberIds = new Set<string>(except);
  const result: MemberCandidate[] = [];

  for (const bot of bots) {
    if (bot.deletedAt != null) continue;
    const prefixedId = `bot_${bot.id}`;
    localIds.add(bot.id);
    localIds.add(prefixedId);
    if (seenMemberIds.has(bot.id) || seenMemberIds.has(prefixedId) || seenKeys.has(bot.id)) continue;
    seenKeys.add(bot.id);
    seenMemberIds.add(bot.id);
    seenMemberIds.add(prefixedId);
    result.push({
      key: bot.id,
      name: bot.name,
      icon: bot.icon ?? null,
      color: bot.color ?? null,
      look: bot.look ?? null,
      memberId: bot.id,
      remote: null,
    });
  }

  for (const bot of remote) {
    if (!bot.allowExternalChannels || INACTIVE_REMOTE_STATUSES.has(bot.status)) continue;
    const memberId = bot.memberId ?? null;
    const bareMemberId = memberId?.startsWith('bot_') ? memberId.slice(4) : memberId;
    if (memberId && (seenMemberIds.has(memberId) || localIds.has(memberId) || (bareMemberId && localIds.has(bareMemberId)))) {
      continue;
    }
    if (except.has(bot.remoteBotId) || localIds.has(bot.remoteBotId)) continue;
    const key = `remote:${bot.environmentId}:${bot.remoteBotId}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (memberId) seenMemberIds.add(memberId);
    result.push({
      key,
      name: bot.name,
      icon: bot.icon,
      color: bot.color,
      avatarUrl: bot.avatarUrl ?? null,
      memberId,
      remote: {
        environmentId: bot.environmentId,
        environmentName: bot.environmentName,
        remoteBotId: bot.remoteBotId,
        connected: bot.connected,
      },
    });
  }

  return result;
}

/** The member ID a candidate joins with (Company IM remote bots already carry memberId; legacy paired bots link first). */
async function memberIdOf(candidate: MemberCandidate): Promise<string> {
  if (candidate.memberId) return candidate.memberId;
  if (!candidate.remote) throw new Error('Unknown bot');
  const linked = await runLinkRemoteBot({ environmentId: candidate.remote.environmentId, remoteBotId: candidate.remote.remoteBotId });
  return linked.memberId;
}

/**
 * Loads Company IM remote bots while `active`, coalescing directory-only WS
 * invalidations without aborting an in-flight read and preserving last-good
 * results alongside an explicit error message on failure.
 */
function useRemoteBots(active: boolean): { remote: readonly RemoteBotSummary[]; error: string | null } {
  const [remote, setRemote] = useState<readonly RemoteBotSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const directoryVersion = useImDirectoryVersion();
  const inFlightRef = useRef(false);
  const dirtyRef = useRef(false);
  const controllerRef = useRef<AbortController | null>(null);

  const runFetch = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller || controller.signal.aborted) return;
    if (inFlightRef.current) {
      dirtyRef.current = true;
      return;
    }
    inFlightRef.current = true;
    dirtyRef.current = false;
    void readRemoteBots(controller.signal).then(
      items => {
        if (controller.signal.aborted) return;
        setRemote(items);
        setError(null);
      },
      err => {
        if (controller.signal.aborted) return;
        setError(message(err));
      },
    ).finally(() => {
      inFlightRef.current = false;
      if (controllerRef.current !== controller || controller.signal.aborted) return;
      if (dirtyRef.current) {
        dirtyRef.current = false;
        runFetch();
      }
    });
  }, []);

  useEffect(() => {
    if (!active) {
      controllerRef.current?.abort();
      controllerRef.current = null;
      inFlightRef.current = false;
      dirtyRef.current = false;
      return;
    }
    const controller = new AbortController();
    controllerRef.current = controller;
    inFlightRef.current = false;
    dirtyRef.current = false;
    runFetch();
    return () => {
      controller.abort();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
      inFlightRef.current = false;
      dirtyRef.current = false;
    };
  }, [active, runFetch]);

  const prevVersionRef = useRef(directoryVersion);
  useEffect(() => {
    if (prevVersionRef.current === directoryVersion) return;
    prevVersionRef.current = directoryVersion;
    if (active) runFetch();
  }, [active, directoryVersion, runFetch]);

  return { remote, error };
}

// ── Slots ──────────────────────────────────────────────────────────────────

function CreateSlot() {
  const env = useEnv();
  return <ChannelCreateButton onOpen={env.openCreateChannel} />;
}

function CreateChannelHost({ open, onClose }: { open: boolean; onClose: () => void }) {
  const env = useEnv();
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<'create' | 'browse'>('browse');
  const [error, setError] = useState<string | null>(null);
  const { remote, error: remoteError } = useRemoteBots(open);
  const choices = useMemo(() => candidates(env.bots, remote, new Set()), [env.bots, remote]);
  useEffect(() => {
    if (!open) return;
    setMode('browse');
    setError(null);
  }, [open]);
  if (!open) return null;
  const create = async (title: string, keys: string[]) => {
    setBusy(true);
    setError(null);
    try {
      const memberIds: string[] = [];
      const seen = new Set<string>();
      for (const key of keys) {
        const candidate = choices.find(item => item.key === key);
        if (!candidate) continue;
        const botId = await memberIdOf(candidate);
        if (!seen.has(botId)) {
          seen.add(botId);
          memberIds.push(botId);
        }
      }
      const position = await runCreateGroup({
        title,
        clientKey: nextClientKey(),
        ...(memberIds.length > 0 ? { memberIds } : {}),
      });
      onClose();
      env.openChannel(position.channelId);
      void env.store.loadDirectory().catch(() => null);
    } catch (err) {
      setError(message(err));
      void env.store.loadDirectory().catch(() => null);
    } finally {
      setBusy(false);
    }
  };
  const join = async (channelId: string) => {
    setBusy(true);
    setError(null);
    try {
      await imRequest('conversations/' + encodeURIComponent(channelId) + '/join', 'POST', {});
      await env.store.loadDirectory();
      onClose();
      env.openChannel(channelId);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };
  if (mode === 'browse') {
    return <ChannelBrowserDialog busy={busy} joinError={error} onClose={onClose} onCreate={() => setMode('create')}
      onJoin={channelId => { void join(channelId); }} />;
  }
  return (
    <ChannelCreateDialog
      candidates={choices}
      busy={busy}
      error={error ?? remoteError}
      onClose={onClose}
      onBrowse={() => setMode('browse')}
      onCreate={(title, keys) => { void create(title, keys); }}
    />
  );
}

/** The Members panel's rows and writes (v0.8.4 WS-B2: rendered inside the
 *  conversation's Members drawer, which mounts it while it is open). */
function MembershipSlot({ channelId }: { channelId: string }) {
  const env = useEnv();
  const t = useT();
  const entry = useEntry(channelId);
  const members = useMembers(channelId);
  const { remote, error: remoteError } = useRemoteBots(true);
  const [paired, setPaired] = useState<readonly PairedDevice[]>([]);
  const [visible, setVisible] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const memberIds = useMemo(() => new Set(members.map(member => member.id)), [members]);
  const choices = useMemo(() => candidates(env.bots, remote, memberIds), [env.bots, remote, memberIds]);
  const memberRows = useMemo(() => {
    const remoteAvatars = new Map<string, string>();
    for (const bot of remote) {
      if (!bot.avatarUrl) continue;
      if (bot.memberId) remoteAvatars.set(bot.memberId, bot.avatarUrl);
      remoteAvatars.set(bot.remoteBotId, bot.avatarUrl);
    }
    if (remoteAvatars.size === 0) return members;
    return members.map(member => (member.remote
      ? { ...member, avatarUrl: remoteAvatars.get(member.id) ?? member.avatarUrl ?? null }
      : member));
  }, [members, remote]);
  // Everyone in the conversation: you, the bots (with their looks) and people.
  const rows = useMemo<PanelMember[]>(() => {
    const bots = new Map(memberRows.map(row => [row.id, row]));
    return (entry?.members ?? []).map(member => {
      const bot = member.kind === 'bot' ? bots.get(member.id) : undefined;
      return {
        id: member.id,
        name: member.kind === 'owner' ? t('channel.you') : member.name,
        kind: member.kind,
        color: bot?.color ?? null,
        look: bot?.look ?? null,
        avatarUrl: bot?.avatarUrl ?? member.avatarUrl ?? null,
        remote: member.remote ? { environmentName: member.remote.environmentName, connected: member.remote.connected } : null,
        removable: member.kind === 'bot',
      };
    });
  }, [entry, memberRows, t]);
  const epoch = entry?.epoch ?? null;
  useEffect(() => {
    setError(null);
    void readPairedDevices().then(async devices => {
      setPaired(devices);
      if (!epoch) return;
      const read = await Promise.all(devices.map(device => readGroupVisibility({ channelId, epoch, deviceId: device.id })
        .then(result => [device.id, result.visible] as const, () => null)));
      setVisible(new Map(read.filter((row): row is readonly [string, boolean] => row !== null)));
    }, () => setPaired([]));
  }, [channelId, epoch]);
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
    <MembersPanel members={rows} busy={busy} error={error ?? remoteError} devices={devices}
      candidates={choices.map(candidate => ({ key: candidate.key, name: candidate.name, color: candidate.color ?? null, look: candidate.look ?? null,
        avatarUrl: candidate.avatarUrl ?? null, remote: candidate.remote ? { environmentName: candidate.remote.environmentName, connected: candidate.remote.connected } : null }))}
      onAdd={key => {
        const candidate = choices.find(item => item.key === key);
        if (!candidate) return;
        void run(async () => {
          const botId = await memberIdOf(candidate);
          await runSetGroupMembership({ channelId, epoch, botId, action: 'add', clientKey: nextClientKey() });
        });
      }}
      onRemove={botId => { void run(() => runSetGroupMembership({ channelId, epoch, botId, action: 'remove', clientKey: nextClientKey() })); }}
      onVisibility={(deviceId, next) => { void run(async () => {
        const result = await runSetGroupVisibility({ channelId, epoch, deviceId, visible: next, clientKey: nextClientKey() });
        setVisible(current => new Map(current).set(deviceId, result.visible));
      }); }} />
  );
}

function MentionSlot({ channelId, picked, text, onPick }: { channelId: string; rootId: string | null; picked: readonly string[]; text: string;
  onPick: (botId: string, name: string) => void }) {
  const members = useMembers(channelId);
  // Only the picks still named in the words: one whose @Name was deleted can be picked again.
  const named = useMemo(() => sentMentions(text, picked, botId => members.find(member => member.id === botId)?.name ?? null), [text, picked, members]);
  return <MentionPicker members={members} picked={named} onPick={onPick} />;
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
  const [createOpen, setCreateOpen] = useState(false);
  const openCreateChannel = useCallback(() => setCreateOpen(true), []);
  useEffect(() => {
    if (!store || cap === null) return;
    createChannelListeners.add(openCreateChannel);
    return () => { createChannelListeners.delete(openCreateChannel); };
  }, [store, cap === null, openCreateChannel]);
  const [hintVersion, setHintVersion] = useState(0);
  const loadHints = useMemo(() => hintLoader(), [hintVersion]);
  const bumpHints = useCallback(() => setHintVersion(version => version + 1), []);
  const openRef = useRef(runtime?.openChannel);
  openRef.current = runtime?.openChannel;
  const env = useMemo<GroupEnv | null>(() => (runtime && cap !== null ? {
    store: runtime.store, bots: runtime.bots, openChannel: channelId => openRef.current?.(channelId),
    cap, hintVersion, bumpHints, loadHints, openCreateChannel,
  } : null), [runtime?.store, runtime?.bots, cap, hintVersion, bumpHints, loadHints, openCreateChannel]);
  return (
    <Env.Provider value={env}>
      <GroupSlotsContext.Provider value={env ? SLOTS : INERT_GROUP_SLOTS}>
        {children}
        {env && <CreateChannelHost open={createOpen} onClose={() => setCreateOpen(false)} />}
      </GroupSlotsContext.Provider>
    </Env.Provider>
  );
}
