/**
 * What more than one place does with a channel (v0.8.6): say why the Host
 * refused, say that it is archived, and take it out of the archive.
 */
import { dismissToast, toast } from '../feedback.js';
import { CHANNEL_FORBIDDEN, CHANNEL_GONE, runUpdateChannel } from '../operations/groups.js';
import { fmt } from '../settings/slack-bridge/copy.js';
import { followSlackAway } from '../settings/slack-bridge/SlackTroubleNote.js';

type Translate = (key: string) => string;

export function channelErrorText(t: Translate, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message === CHANNEL_FORBIDDEN ? t('im.channel.forbidden') : message === CHANNEL_GONE ? t('im.channel.gone') : message;
}

/** The note with Restore, while it may be on the screen. */
let archived: { channelId: string; note: string } | null = null;

export function tellArchived(t: Translate, channelId: string, name: string, restore: () => void): void {
  archived = {
    channelId,
    note: toast({ kind: 'success', message: fmt(t, 'im.channel.archived', { name }), duration: 8_000, action: { label: t('im.channel.restore'), run: restore } }),
  };
}

/** Answers whether it is back. */
export async function restoreChannel(t: Translate, channelId: string, name: string, reload: () => unknown): Promise<boolean> {
  try {
    await runUpdateChannel({ channelId, change: { archived: false } });
  } catch (error) {
    toast({ kind: 'error', message: fmt(t, 'im.channel.restoreFailed', { name, reason: channelErrorText(t, error) }) });
    return false;
  }
  if (archived?.channelId === channelId) { dismissToast(archived.note); archived = null; }
  // It is back also when the list can't be read again right now.
  await Promise.resolve(reload()).catch(() => undefined);
  void followSlackAway(t, 'channel', channelId, name);
  return true;
}
