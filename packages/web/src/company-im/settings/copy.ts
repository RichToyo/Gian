/** Rev 6 copy for Settings › Company IM (design-v1 `7-settings--im*`). */

export const WHO_CAN_SEE_WHAT: Array<{ icon: string; lead: string; rest: string }> = [
  { icon: 'building', lead: 'Optional, off by default.', rest: ' One server is one company. Local IM, your bots and Remote & Devices keep working as they are.' },
  { icon: 'users', lead: 'Everyone on the server sees you', rest: ' in the company directory, with the display name and @handle the server holds.' },
  { icon: 'bot', lead: 'Existing bots publish only when you choose.', rest: ' They stay local until you select them. While enrolled, new bots publish automatically. Everyone on the server can find a published bot.' },
  { icon: 'eye', lead: 'You see only conversations you’re in', rest: ', in IM, search, notifications and Bots & Sessions. A colleague’s private DM with your bot reaches this Mac so the bot can reply, but it stays hidden from you.' },
  { icon: 'lock', lead: 'Bots send only their replies.', rest: ' Instructions, memory and local files stay on this Mac.' },
  { icon: 'lock', lead: 'Private bot DMs stay local until enabled.', rest: ' Enabling DM sync uploads only IM text, threads, and timestamps -- never PA events, instructions, drafts, sessions, or local file paths. Removing this Mac keeps your local DM history intact.' },
  { icon: 'history', lead: 'Old messages never wake a bot.', rest: ' Only new messages after you join can start a turn.' },
  { icon: 'message', lead: 'Company rooms support', rest: ' text, @mentions, threads and read state. Reactions, edits, files, cards, approvals and forwarding stay local.' },
  { icon: 'key', lead: 'The code works once.', rest: ' This Mac’s key stays on this Mac, and Gian never shows or logs it.' },
];

export const CODE_ERRORS: Record<string, string> = {
  ENROLLMENT_CODE_EXPIRED: 'This code has expired. Ask your server admin for a fresh one and paste it here. The address and label are kept.',
  ENROLLMENT_CODE_INVALID: 'This code isn’t valid. Check it with your server admin, or ask for a fresh one. The address and label are kept.',
  ENROLLMENT_CODE_CONSUMED: 'This code was already used. Ask your server admin for a fresh one and paste it here. The address and label are kept.',
};

/** A bot's company handle as the server will see it (S5 derives it; the UI only previews it). */
export function proposedHandle(name: string, fallbackId?: string): string {
  const handle = name.trim().toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/g, '');
  if (handle.length >= 2 && handle !== 'bot') return handle;
  const shortId = (fallbackId ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 8);
  return shortId ? `bot-${shortId}` : 'bot';
}

export function hostOf(serverUrl: string): string {
  try { return new URL(serverUrl).host; } catch { return serverUrl; }
}
