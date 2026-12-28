import type { StatusState } from '../ui/index.js';

/**
 * Work has many words for its state: a chat's, a Worker's, a task's, a run's.
 * These are all of them, each with the one state it is (ui/states.ts). A word
 * that is not here does not compile where the type knows its words. One that
 * another version of the Host sends is `unknown`: it claims nothing.
 */
export const WORK_STATUS = {
  running: 'running', working: 'running', active: 'running', busy: 'running',
  needs: 'needs', needs_you: 'needs', 'needs-you': 'needs', needs_user: 'needs', pending: 'needs', attention: 'needs',
  /** A message was set aside: somebody has to send it or remove it. */
  'set-aside': 'decide',
  /** Open, and nobody works on it now. */
  open: 'waiting', waiting: 'waiting', 'awaiting-reply': 'waiting',
  paused: 'paused',
  failed: 'failed', error: 'failed', denied: 'failed',
  done: 'done', completed: 'done',
  /** Over, and nobody knows how it went. */
  ended: 'ended',
  stopped: 'stopped', cancelled: 'stopped', interrupted: 'stopped',
  idle: 'idle',
} as const satisfies Record<string, StatusState>;

export type WorkWord = keyof typeof WORK_STATUS;

export const workStatus = (word: WorkWord): StatusState => WORK_STATUS[word] ?? 'unknown';
