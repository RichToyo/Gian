/**
 * What the app's own state means to the navigation model (v0.8.4): where it
 * is, whether a place can still be opened, how to open it, and what a History
 * row says about it. App.tsx lends the state; nothing here keeps any.
 */
import { useSyncExternalStore, type ReactNode } from 'react';
import { MessagesSquare } from 'lucide-react';
import type { Session, SideChatInfo } from '@gian/shared';
import type { WorkingTree } from '../api.js';
import type { BotView } from '../bots/bots-client.js';
import { botWorker, setBotWorker } from '../botsv8/bot-worker.js';
import type { TabDescription } from '../components/shell/Workbench.js';
import { rootTextOf, type HostConversationsRuntime } from '../conversations/HostConversations.js';
import { readPane } from '../conversations/scope-memory.js';
import { displayPath, homeOf, parentPath } from '../panels8/folder-nav.js';
import { getPreview, previewKey, type PreviewRef } from '../panels8/preview-model.js';
import { SETTINGS_ITEMS, type SettingsItemKey } from '../settings/registry.js';
import { tabKey, type PageRef, type TabRef } from '../workbench/model.js';
import type { ViewId } from '../workbench/views.js';
import type { NavLocation, NavOrigin, NavPlace, OtherRef } from './nav-model.js';
import type { RecentTarget } from './recent-places.js';

/** What Panel 2 › Preview shows, while it is the open mode. */
export function shownFile(rightView: string | null): PreviewRef | null {
  if (rightView !== 'preview') return null;
  const { tabs, activeId } = getPreview();
  return tabs.find(tab => tab.id === activeId)?.ref ?? null;
}

/** The place a tab shows, with what is open in it. */
export function placeOf(ref: TabRef | Exclude<PageRef, { kind: 'settings' }>): NavPlace {
  switch (ref.kind) {
    case 'im': return { kind: 'im', view: ref.view };
    case 'conversation': {
      const pane = readPane(ref.channelId);
      return { kind: 'conversation', channelId: ref.channelId, rootId: pane?.kind === 'thread' ? pane.rootId : null };
    }
    case 'bot': return { kind: 'bot', botId: ref.botId, workerId: botWorker(ref.botId) };
    case 'chat': return { kind: 'session', sessionId: ref.sessionId };
    default: return { kind: 'page', ref };
  }
}

/** Where the app is: the page or the focused pane's tab, what is open in it, and the file beside it. */
export function locationOf({ shown, view, section, rightView }: {
  shown: TabRef | PageRef | null; view: ViewId; section: SettingsItemKey; rightView: string | null;
}): NavLocation {
  const place: NavPlace = !shown ? { kind: 'empty', view } : shown.kind === 'settings' ? { kind: 'settings', section } : placeOf(shown);
  return { place, file: shownFile(rightView) };
}

/** What decides whether a place still exists; null or empty while it loads. */
export interface PlaceFacts {
  conversations: HostConversationsRuntime | null;
  conversationsUnavailable: boolean;
  bots: readonly BotView[] | null;
  trees: readonly WorkingTree[];
  sideChats: readonly SideChatInfo[];
  hasDocument: (docId: string) => boolean;
  isDeleted: (sessionId: string) => boolean;
  /** Whether the tab `id` is open in a view, or any is. */
  hasTab: (view: ViewId, id?: string) => boolean;
}

type Target = { place?: NavPlace; file?: PreviewRef | null };

/** Deleted or left, and known to be: it will not come back. */
export function placeGone(facts: PlaceFacts, { place, file }: Target): boolean {
  const noBot = (botId: string) => !!facts.bots && !facts.bots.some(item => item.id === botId && !item.deletedAt);
  const ref = (target: OtherRef | PreviewRef | undefined | null): boolean => target?.kind === 'memory' ? noBot(target.botId)
    : target?.kind === 'panel' ? facts.isDeleted(target.sessionId)
    : target?.kind === 'sidechat' ? facts.isDeleted(target.parentSessionId) : false;
  if (ref(file)) return true;
  switch (place?.kind) {
    case 'conversation': {
      const snapshot = facts.conversations?.store.getSnapshot();
      return !!snapshot?.directoryLoaded && !snapshot.directory.some(entry => entry.channelId === place.channelId);
    }
    case 'bot': return noBot(place.botId) || (!!place.workerId && facts.isDeleted(place.workerId));
    case 'session': return facts.isDeleted(place.sessionId);
    case 'page': return ref(place.ref);
    default: return false;
  }
}

/** Whether it can be opened now. Not known yet counts as yes. */
export function placeExists(facts: PlaceFacts, target: Target): boolean {
  const { place, file } = target;
  if (placeGone(facts, target)) return false;
  const ref = (item: OtherRef | PreviewRef | undefined | null): boolean => item?.kind === 'file' ? item.workingTreeId === null || facts.trees.length === 0 || facts.trees.some(tree => tree.id === item.workingTreeId)
    : item?.kind === 'sidechat' ? facts.sideChats.some(chat => chat.id === item.sideChatId)
    : item?.kind === 'doc' ? !!item.docId && facts.hasDocument(item.docId)
    // It became the session, or somebody closed it empty.
    : item?.kind === 'new-chat' ? facts.hasTab('bots', tabKey(item)) : true;
  if (!ref(file)) return false;
  // An empty view is there to go back to while it still is empty.
  if (place?.kind === 'empty') return !facts.hasTab(place.view);
  if (place?.kind === 'im' || place?.kind === 'conversation') return !!facts.conversations || !facts.conversationsUnavailable;
  return place?.kind === 'page' ? ref(place.ref) : true;
}

/** Re-renders when a conversation joins or leaves the directory, or is renamed (its tab says its name). */
export function useConversationIds(runtime: HostConversationsRuntime | null): string {
  return useSyncExternalStore(
    listener => runtime?.store.subscribe(listener) ?? (() => undefined),
    () => runtime?.store.getSnapshot().directory.map(entry => `${entry.channelId} ${entry.title}`).join('\n') ?? '',
  );
}

export interface PlaceActions {
  conversations: HostConversationsRuntime | null;
  rightView: string | null;
  showView: (view: ViewId) => void;
  open: (ref: TabRef | PageRef) => void;
  isArchived: (sessionId: string) => boolean;
  /** Through the app's session navigation: loads it, read-only when archived. */
  openSession: (sessionId: string) => void;
  openSettings: (section: SettingsItemKey) => void;
  openFile: (file: PreviewRef) => void;
  /** Panel 2 goes back to what it showed before a file opened there. */
  closeFile: () => void;
}

/** Brings a location back: the tab or page, what was open in it, the file. */
export function openLocation(app: PlaceActions, { place, file }: { place: NavPlace; file: PreviewRef | null | undefined }): void {
  const show = app.open;
  switch (place.kind) {
    case 'empty': app.showView(place.view); break;
    case 'im': show({ kind: 'im', view: place.view }); break;
    case 'conversation': {
      // Its pane is as it was left; only another thread, or one too many, is not.
      const pane = readPane(place.channelId);
      if (place.rootId !== (pane?.kind === 'thread' ? pane.rootId : null)) app.conversations?.requestPane(place.channelId, place.rootId ? { kind: 'thread', rootId: place.rootId } : null);
      show({ kind: 'conversation', channelId: place.channelId });
      break;
    }
    case 'bot':
      setBotWorker(place.botId, place.workerId);
      show({ kind: 'bot', botId: place.botId });
      break;
    case 'session':
      if (app.isArchived(place.sessionId)) app.openSession(place.sessionId);
      else show({ kind: 'chat', sessionId: place.sessionId });
      break;
    case 'settings': app.openSettings(place.section); break;
    case 'page': show(place.ref); break;
  }
  if (file !== undefined) {
    const shown = shownFile(app.rightView);
    if (file && (!shown || previewKey(shown) !== previewKey(file))) app.openFile(file);
    if (!file && shown) app.closeFile();
  }
}

/** Opens a History row: its place in its own view, or its file beside what is there. */
export function openRecent(app: PlaceActions, target: RecentTarget): void {
  if ('place' in target) openLocation(app, { place: target.place, file: undefined });
  else app.openFile(target.file);
}

export interface PlaceWords {
  conversations: HostConversationsRuntime | null;
  bots: readonly BotView[] | null;
  trees: readonly WorkingTree[];
  session: (sessionId: string) => Session | undefined;
  repoName: (session: Session) => string | null;
  describe: (ref: TabRef | PageRef) => TabDescription;
  t: (key: string) => string;
}
/** What the way back to it says: "#design", "Scout", "Threads". Null while it is not loaded. */
export function originName({ conversations, describe }: PlaceWords, place: NavOrigin): string | null {
  if (place.kind === 'im') return describe({ kind: 'im', view: place.view }).title;
  const entry = conversations?.store.entry(place.channelId);
  const name = entry && describe({ kind: 'conversation', channelId: place.channelId }).title;
  return name ? (entry.kind === 'group' ? `#${name}` : name) : null;
}

export interface PlaceDescription { name: string; context: string; icon: ReactNode }

/** Name, context and icon of a place as it is now; null while it is not loaded. */
export function describePlace(words: PlaceWords, target: RecentTarget): PlaceDescription | null {
  const { t } = words;
  const say = (key: string, name: string) => t(key).replace('{name}', name);
  const tab = (ref: TabRef | PageRef) => { const { title, icon } = words.describe(ref); return { name: title, icon }; };
  if ('file' in target) {
    const { file } = target;
    if (file.kind === 'sidechat') return describePage({ kind: 'sidechat', sideChatId: file.sideChatId, parentSessionId: file.parentSessionId });
    return describePage({ kind: 'file', workingTreeId: file.workingTreeId, path: file.path });
  }
  const { place } = target;
  switch (place.kind) {
    case 'empty': return null;
    case 'im': return { ...tab({ kind: 'im', view: place.view }), context: t('shell.scope.im') };
    case 'conversation': {
      const entry = words.conversations?.store.entry(place.channelId);
      if (!entry) return null;
      const { name, icon } = tab({ kind: 'conversation', channelId: place.channelId });
      const channel = entry.kind === 'group';
      if (!place.rootId) return { name, icon, context: t(channel ? 'nav.history.channel' : 'nav.history.dm') };
      const first = firstWords(rootTextOf(words.conversations!)(place.channelId, place.rootId));
      return { name: first, icon: <MessagesSquare size={16} aria-hidden />, context: say('nav.history.threadIn', channel ? `#${name}` : name) };
    }
    case 'bot': {
      const bot = words.bots?.find(item => item.id === place.botId);
      if (!bot) return null;
      const { name, icon } = tab({ kind: 'bot', botId: place.botId });
      if (!place.workerId) return { name, icon, context: t('bots8.bot') };
      return { name: words.session(place.workerId)?.name ?? '', icon, context: say('nav.history.workerOf', name) };
    }
    case 'session': {
      const session = words.session(place.sessionId);
      return session ? { ...tab({ kind: 'chat', sessionId: place.sessionId }), context: words.repoName(session) ?? t('nav.history.session') } : null;
    }
    case 'settings': {
      const item = SETTINGS_ITEMS.find(entry => entry.key === place.section);
      if (!item) return null;
      const Icon = item.icon;
      return { name: t(item.labelKey), icon: <Icon size={16} aria-hidden />, context: t('dock.settings') };
    }
    case 'page': return describePage(place.ref);
  }

  function describePage(ref: OtherRef): PlaceDescription | null {
    const { name, icon } = tab(ref);
    switch (ref.kind) {
      case 'automations': return { name, icon, context: ref.scheduleId ? t('ide.view.automations') : '' };
      case 'connectors': return { name, icon, context: ref.connectorId || ref.entryId ? t('ide.view.connectors') : '' };
      case 'memory': return { name, icon, context: words.bots?.find(bot => bot.id === ref.botId)?.name ?? '' };
      case 'file': {
        if (ref.workingTreeId === null) return { name, icon, context: displayPath(parentPath(ref.path), homeOf(ref.path)) };
        const tree = words.trees.find(item => item.id === ref.workingTreeId);
        if (!tree) return null;
        const folder = ref.path.split('/').slice(0, -1).join('/');
        const root = tree.path.split('/').filter(Boolean).at(-1) ?? '';
        return { name, icon, context: folder ? `${root}/${folder}` : root };
      }
      case 'sidechat': return { name, icon, context: words.session(ref.parentSessionId)?.name ?? '' };
      default: return { name, icon, context: '' };
    }
  }
}

/** A message's first line, without its Markdown marks. */
export function firstWords(message: string | null): string {
  const line = (message ?? '').split('\n').map(part => part.trim()).find(part => part && !part.startsWith('```')) ?? '';
  return line.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^(?:#{1,6}|>|[-*+]|\d+\.)\s+/, '').replace(/[*_`~]{1,3}(\S(?:.*?\S)?)[*_`~]{1,3}/g, '$1').slice(0, 80);
}
