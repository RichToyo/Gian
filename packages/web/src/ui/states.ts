/**
 * Every state the app shows, and its one look (v0.8.5): the colour, whether
 * the dot moves, whether it is a ring. Its word is `status.<state>` in the
 * messages. A page says which state something is in and nothing else.
 *
 * Amber means that somebody has to do something. What only waits, rests or is
 * off is grey.
 */
export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info' | 'unread';

export interface StatusLook {
  tone: Tone;
  /** Work is going on: the dot breathes, or a ring turns. */
  moves?: 'breathes' | 'turns';
  /** An empty ring: nothing happens until something else does. */
  ring?: true;
  /** Nothing to do and no news: beside its dot the word has the quiet text. */
  calm?: true;
  /** Somebody is wanted: the word beside its dot is bold. */
  loud?: true;
}

export const STATUS = {
  /** Work, chats, Bots, Workers. */
  running: { tone: 'success', moves: 'breathes' },
  needs: { tone: 'warning', loud: true },
  decide: { tone: 'warning', loud: true },
  waiting: { tone: 'neutral', ring: true },
  paused: { tone: 'neutral' },
  failed: { tone: 'danger' },
  done: { tone: 'info' },
  stopped: { tone: 'neutral' },
  /** Over, without a word on how it went. */
  ended: { tone: 'neutral', ring: true },
  /** A state this version does not know. */
  unknown: { tone: 'neutral', ring: true },
  idle: { tone: 'neutral', ring: true },
  offline: { tone: 'neutral', ring: true },
  unread: { tone: 'unread', loud: true },
  /** Things that are set up: Agents, connectors, bridges, proxies. */
  ready: { tone: 'success', calm: true },
  setup: { tone: 'warning' },
  update: { tone: 'accent', calm: true },
  busy: { tone: 'accent', moves: 'turns', calm: true },
  off: { tone: 'neutral' },
  /** Files that are not saved or not committed yet. */
  changed: { tone: 'accent', calm: true },
} as const satisfies Record<string, StatusLook>;

export type StatusState = keyof typeof STATUS;

/** Who is there, as the dot in an avatar's corner: Slack's green for here, a
 *  ring for away. A Bot that rests is here. */
export const PRESENCE = {
  running: 'here',
  idle: 'here',
  needs: 'needs',
  failed: 'failed',
  waiting: 'here',
  paused: 'away',
  offline: 'away',
} as const satisfies Partial<Record<StatusState, 'here' | 'away' | 'needs' | 'failed'>>;

export type PresenceState = keyof typeof PRESENCE;
