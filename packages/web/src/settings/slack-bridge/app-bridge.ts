/**
 * What Settings › Slack Bridge borrows from the app shell (v0.8.2 WS-3d):
 * the app socket's messages and state (for `slack_bridge:status`), and a
 * way to open Bots. The page never opens its own socket.
 *
 * The app connects it once, next to the socket (a one-line patch for the
 * App.tsx owner, see the PR):
 *
 *   useEffect(() => connectSlackBridgeApp({ events: ws, openBots: () => ide.showView('bots') }), [ws]);
 *
 * Until it is connected the page behaves as if the socket were down: it
 * reads the status every 15 s while it is visible (slack-bridge.md §8), and
 * Open Bots uses the rail's Bots button.
 */
import { useSyncExternalStore } from 'react';
import type { SlackBridgeStatusEvent, SlackConnectionState } from '../../api.js';
import { keepState } from '../../workbench/kept-state.js';

export type SlackBridgeSocketState = 'connecting' | 'open' | 'closed';

/** The part of the app socket (`GianWs`) the page reads. */
export interface SlackBridgeEventSource {
  onMessage(listener: (message: unknown) => void): () => void;
  onState?(listener: (state: SlackBridgeSocketState, attempt: number) => void): () => void;
}

export interface SlackBridgeAppBridge {
  events?: SlackBridgeEventSource | null;
  openBots?: (() => void) | null;
  /** Opens a conversation of this Mac in its tab. */
  openConversation?: ((channelId: string) => void) | null;
  /** Opens Settings at the Workspace setup card (v0.8.6). */
  openSetup?: (() => void) | null;
}

let current: SlackBridgeAppBridge = {};
const listeners = new Set<() => void>();

/** Lends the page the app socket and navigation; returns the disconnect. */
export function connectSlackBridgeApp(bridge: SlackBridgeAppBridge): () => void {
  const mine = { ...bridge };
  current = mine;
  listeners.forEach(listener => listener());
  return () => {
    if (current !== mine) return;
    current = {};
    listeners.forEach(listener => listener());
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useSlackBridgeApp(): SlackBridgeAppBridge {
  return useSyncExternalStore(subscribe, () => current, () => current);
}

/** The same for who isn't a component: a toast's button. */
export const slackBridgeApp = (): SlackBridgeAppBridge => current;

/** Opens Bots: the app's handler, else the rail's Bots button. */
export function openBots(bridge: SlackBridgeAppBridge): void {
  if (bridge.openBots) { bridge.openBots(); return; }
  // Not while Bots is open: there the button hides the sidebar.
  document.querySelector<HTMLElement>('[data-testid="topbar-scope-bots"]:not([aria-expanded="true"])')?.click();
}

/** The parts of the page, one open at a time. */
export type BridgePart = 'overview' | 'bots' | 'channels';
export const BRIDGE_PART = 'slack-bridge:part';

const PART_OF: Record<string, BridgePart> = {
  'settings-control-slackBridge.workspace': 'bots',
  'settings-control-slackBridge.ownerToken': 'bots',
  'settings-control-slackBridge.appManagement': 'bots',
  'settings-control-slackBridge.member': 'bots',
  'settings-control-slackBridge.autoChannels': 'bots',
  'settings-control-slackBridge.channels': 'channels',
};

/** Opens the part a setting stands in, for who comes for it by search. */
export function showBridgeSetting(anchor: string): void {
  const part = PART_OF[anchor];
  if (part) keepState(BRIDGE_PART, part);
}

const STATES = new Set<SlackConnectionState>(['unconfigured', 'stopped', 'connecting', 'connected', 'error']);
const TARGETS = new Set(['bot', 'primary', 'bridge']);

/** A `slack_bridge:status` frame, or null for anything else. */
export function parseSlackBridgeEvent(raw: unknown): SlackBridgeStatusEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const frame = raw as Record<string, unknown>;
  if (frame.type !== 'slack_bridge:status' || !TARGETS.has(frame.target as string)) return null;
  if (frame.target === 'bot' && typeof frame.botId !== 'string') return null;
  const state = frame.connectionState;
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
  return {
    type: 'slack_bridge:status',
    target: frame.target as SlackBridgeStatusEvent['target'],
    ...(typeof frame.botId === 'string' ? { botId: frame.botId } : {}),
    ...(typeof state === 'string' && STATES.has(state as SlackConnectionState) ? { connectionState: state as SlackConnectionState } : {}),
    ...(text(frame.connectedAt) !== undefined ? { connectedAt: text(frame.connectedAt) } : {}),
    ...(text(frame.lastError) !== undefined ? { lastError: text(frame.lastError) } : {}),
    ...(text(frame.errorCode) !== undefined ? { errorCode: text(frame.errorCode) } : {}),
    running: frame.running === true,
    enabled: frame.enabled === true,
  };
}
