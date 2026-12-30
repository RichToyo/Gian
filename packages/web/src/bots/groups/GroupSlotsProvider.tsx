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
import { useImDirectoryVersion } from '../../conversations/im-directory.js';
import {
  isSlackMember, MEMBERS_FORBIDDEN, readDirectoryPeople, readGroupHints, readGroupSettings, readGroupVisibility, readPairedDevices, readRemoteBots,
  runAddPerson, runCreateGroup, runDismissGroupHint, runJoinChannel, runLinkRemoteBot, runRemovePerson, runSelectGroupHint, runSetGroupMembership, runSetGroupVisibility,
  type DirectoryPerson, type PairedDevice,
} from '../../operations/groups.js';
import type { RemoteBotSummary } from '@gian/shared';
import { Alert, SideAdd } from '../../ui/index.js';
import { NewAssistantDialog } from '../../assistants/AssistantDialogs.js';
import { putBot, refreshBots } from '../bots-store.js';
import { ChannelBrowserDialog } from './ChannelBrowserDialog.js';
import { channelErrorText, restoreChannel } from '../../conversations/channel-actions.js';
import { fmt } from '../../settings/slack-bridge/copy.js';
import { SlackTroubleNote, tellSlackRefused, useSlackTroubles } from '../../settings/slack-bridge/SlackTroubleNote.js';
import { followSlack } from '../../settings/slack-bridge/slack-watch.js';
import { ChannelCreateButton, ChannelCreateDialog, ExchangePauseBanner, HintChips, type DeviceRow, type MemberRow } from './GroupControls.js';
import { MembersPanel, type PanelMember } from '../../conversations/MembersPanel.js';
import type { PanelCandidate } from '../../conversations/MemberPicker.js';
import { useChannelSlack } from './channel-slack.js';
import { exchangePause, hintMessageIds, memberBots, type MemberCandidate } from './group-model.js';
import { useGroupHints } from './useGroupHints.js';

export interface GroupRuntime {
  store: ConversationStore;
  /** This Gian's bots. */
  bots: readonly BotView[];
  /** Where a new bot can have its home. */
  workspaces?: ReadonlyArray<{ id: string; name: string }>;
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

/** The member ID a candidate joins with (remote bots already carry memberId; legacy paired bots link first). */
async function memberIdOf(candidate: MemberCandidate): Promise<string> {
  if (candidate.memberId) return candidate.memberId;
  if (!candidate.remote) throw new Error('Unknown bot');
  const linked = await runLinkRemoteBot({ environmentId: candidate.remote.environmentId, remoteBotId: candidate.remote.remoteBotId });
  return linked.memberId;
}

/**
 * Loads the remote bots while `active`, coalescing directory-only WS
 * invalidations without aborting an in-flight read and preserving last-good
 * results alongside an explicit error message on failure.
 */
function useRemoteBots(active: boolean): { remote: readonly RemoteBotSummary[]; error: string | null; loading: boolean } {
  const [remote, setRemote] = useState<readonly RemoteBotSummary[] | null>(null);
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

  return { remote: remote ?? NO_REMOTE, error, loading: remote === null && error === null };
}
const NO_REMOTE: readonly RemoteBotSummary[] = [];

/** The people of the Host's directory, with those of Slack for a channel that
 *  is there; null until it has answered, nobody when it can't. */
function useDirectoryPeople(slack: boolean): readonly DirectoryPerson[] | null {
  const [people, setPeople] = useState<readonly DirectoryPerson[] | null>(null);
  const directoryVersion = useImDirectoryVersion();
  useEffect(() => {
    const controller = new AbortController();
    void readDirectoryPeople(controller.signal, slack).then(next => { if (!controller.signal.aborted) setPeople(next); },
      () => { if (!controller.signal.aborted) setPeople(last => last ?? []); });
    return () => controller.abort();
  }, [directoryVersion, slack]);
  return people;
}

// ── Slots ──────────────────────────────────────────────────────────────────

function CreateSlot({ asRow }: { asRow?: boolean }) {
  const env = useEnv();
  const t = useT();
  return asRow ? <SideAdd name={t('side.add.channels')} data-testid="channel-create-row" onClick={env.openCreateChannel} />
    : <ChannelCreateButton onOpen={env.openCreateChannel} />;
}

function CreateChannelHost({ open, onClose }: { open: boolean; onClose: () => void }) {
  const env = useEnv();
  const [busy, setBusy] = useState(false);
  const t = useT();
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
      const { conversation, slackWarning } = await runJoinChannel({ channelId });
      if (slackWarning) tellSlackRefused(t, fmt(t, 'im.channel.joinedNotSlack', { name: conversation?.name ?? channelId }), slackWarning, t('im.channel.joinedNotSlack.todo'));
      await env.store.loadDirectory().catch(() => null);
      onClose();
      env.openChannel(channelId);
    } catch (err) {
      setError(channelErrorText(t, err));
    } finally {
      setBusy(false);
    }
  };
  const restore = async (channelId: string, name: string) => {
    setBusy(true);
    setError(null);
    const back = await restoreChannel(t, channelId, name, () => env.store.loadDirectory());
    setBusy(false);
    if (!back) return;
    onClose();
    env.openChannel(channelId);
  };
  if (mode === 'browse') {
    return <ChannelBrowserDialog busy={busy} joinError={error} onClose={onClose} onCreate={() => setMode('create')}
      onJoin={channelId => { void join(channelId); }} onRestore={(channelId, name) => { void restore(channelId, name); }} />;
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
  const { remote, error: remoteError, loading } = useRemoteBots(true);
  const slack = useChannelSlack(channelId);
  const inSlack = typeof slack === 'object' && slack !== null ? slack : null;
  const people = useDirectoryPeople(!!inSlack?.person);
  const troubles = useSlackTroubles('channel', channelId, entry?.title);
  const [paired, setPaired] = useState<readonly PairedDevice[]>([]);
  const [visible, setVisible] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The Host refused a change here: only the channel's owner or an admin may. */
  const [locked, setLocked] = useState(false);
  const [newBot, setNewBot] = useState(false);
  const [made, setMade] = useState<string | null>(null);
  const memberIds = useMemo(() => new Set(members.map(member => member.id)), [members]);
  const choices = useMemo(() => candidates(env.bots, remote, memberIds), [env.bots, remote, memberIds]);
  // In a channel that is in Slack too, people join there, unless this Host can
  // invite them: adding one here would change nothing for them. So nobody is
  // offered while that isn't known either.
  const takesPeople = slack === null || !!inSlack?.person;
  const offered = useMemo<PanelCandidate[]>(() => {
    const inside = new Set((entry?.members ?? []).map(member => member.id));
    return [
      ...choices.map((bot): PanelCandidate => ({
        key: bot.key, name: bot.name, kind: 'bot', color: bot.color ?? null, look: bot.look ?? null, avatarUrl: bot.avatarUrl ?? null,
        remote: bot.remote && { environmentName: bot.remote.environmentName, connected: bot.remote.connected },
        slack: inSlack?.bot(bot) ?? null,
      })),
      ...(takesPeople ? people ?? [] : []).filter(person => !inside.has(person.id) && !choices.some(bot => bot.memberId === person.id)).map((person): PanelCandidate => ({
        key: person.id, name: person.name, kind: person.bot ? 'bot' : 'human', remote: person.environmentName ? { environmentName: person.environmentName, connected: true } : null,
        slack: inSlack?.person?.(person.id) ?? null,
      })),
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `inSlack` comes from `slack`
  }, [choices, entry, people, slack, takesPeople]);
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
    const known = new Set(takesPeople ? (people ?? []).map(person => person.id) : []);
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
        // Whoever can be added again.
        removable: member.kind === 'bot' || known.has(member.id),
      };
    });
  }, [entry, memberRows, people, takesPeople, t]);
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
  /** Null when it went well, else why not; a refusal goes for the whole channel. */
  const attempt = async (write: () => Promise<unknown>): Promise<string | null> => {
    try { await write(); return null; } catch (err) {
      if (message(err) === MEMBERS_FORBIDDEN) setLocked(true);
      return message(err);
    }
  };
  /** The list is read again after every change, also after one that failed. */
  const change = async <T,>(work: () => Promise<T>): Promise<T> => {
    setBusy(true);
    setError(null);
    try { return await work(); }
    finally {
      await env.store.loadDirectory().catch(() => null);
      setBusy(false);
    }
  };
  const run = (write: () => Promise<unknown>) => change(async () => {
    const why = await attempt(write);
    if (why !== null && why !== MEMBERS_FORBIDDEN) setError(why);
    return why === null;
  });
  const add = (keys: readonly string[]) => change(async () => {
    const added: string[] = [];
    const failed: Array<{ key: string; reason: string }> = [];
    for (const key of keys) {
      const bot = choices.find(item => item.key === key);
      const why = await attempt(async () => (bot && !isSlackMember(bot.memberId ?? '') ? runSetGroupMembership({ channelId, epoch: epoch!, botId: await memberIdOf(bot), action: 'add', clientKey: nextClientKey() })
        : runAddPerson({ channelId, memberId: bot?.memberId ?? key })));
      if (why === MEMBERS_FORBIDDEN) break;
      if (why === null) added.push(key); else failed.push({ key, reason: why });
    }
    if (added.length > 0) void followSlack();
    return { added, failed };
  });
  const devices: DeviceRow[] = paired.map(device => ({ id: device.id, name: device.name, visible: visible.get(device.id) ?? null }));
  if (!entry || !epoch) return null;
  return (
    <>
      <MembersPanel members={rows} busy={busy} error={error} devices={devices} readOnlyNote={locked ? t('im.members.forbidden') : null}
        adding={locked ? null : {
          candidates: offered, add, made, newBot: () => setNewBot(true),
          loading: loading || people === null || slack === undefined,
          notes: [...(slack ? [t(slack === 'unreadable' ? 'im.members.slack.unreadable' : slack.person ? 'im.members.slack.private' : 'im.members.slack.people')] : []), ...(remoteError ? [t('im.members.elsewhereFailed')] : [])],
        }}
        note={troubles && <SlackTroubleNote narrow troubles={troubles} testId="members-slack-trouble" />}
        {...(locked ? {} : { onRemove: async (id: string) => {
          const gone = await run(() => (rows.find(row => row.id === id)?.kind === 'human' || isSlackMember(id)
            ? runRemovePerson({ channelId, memberId: id })
            : runSetGroupMembership({ channelId, epoch, botId: id, action: 'remove', clientKey: nextClientKey() })));
          if (gone) void followSlack();
          return gone;
        } })}
        onVisibility={(deviceId, next) => { void run(async () => {
          const result = await runSetGroupVisibility({ channelId, epoch, deviceId, visible: next, clientKey: nextClientKey() });
          setVisible(current => new Map(current).set(deviceId, result.visible));
        }); }} />
      {newBot && (
        <NewAssistantDialog workspaces={env.workspaces ?? []} onClose={() => setNewBot(false)}
          onCreated={bot => { putBot(bot); void refreshBots(); setMade(bot.id); }} />
      )}
    </>
  );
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
      {error && <Alert small tone="danger">{t('groups.hint.failed')}</Alert>}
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
    store: runtime.store, bots: runtime.bots, ...(runtime.workspaces ? { workspaces: runtime.workspaces } : {}), openChannel: channelId => openRef.current?.(channelId),
    cap, hintVersion, bumpHints, loadHints, openCreateChannel,
  } : null), [runtime?.store, runtime?.bots, runtime?.workspaces, cap, hintVersion, bumpHints, loadHints, openCreateChannel]);
  return (
    <Env.Provider value={env}>
      <GroupSlotsContext.Provider value={env ? SLOTS : INERT_GROUP_SLOTS}>
        {children}
        {env && <CreateChannelHost open={createOpen} onClose={() => setCreateOpen(false)} />}
      </GroupSlotsContext.Provider>
    </Env.Provider>
  );
}
