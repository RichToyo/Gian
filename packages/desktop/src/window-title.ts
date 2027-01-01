/**
 * What macOS calls a window of Gian (v0.8.7): in the Window menu, the Dock's
 * menu, Mission Control and to VoiceOver. Its page says what it shows. That
 * name may come from anybody who can open a channel or send a file, so it is
 * made one short line here, whatever it holds.
 */

const LONGEST = 80;

/** Null: nothing in it can be read. */
function oneLine(name: string): string | null {
  const line = name.replace(/[\p{Cc}\p{Cs}]/gu, ' ')
    // What can't be seen, or turns the line around. An emoji and some scripts need the two joiners.
    .replace(/(?![\u200C\u200D])\p{Cf}/gu, '')
    .replace(/\s+/g, ' ').trim();
  if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(line)) return null;
  if (line.length <= LONGEST) return line;
  // A letter with its marks, or an emoji, stays whole.
  let end = 0;
  for (const { index, segment } of new Intl.Segmenter().segment(line)) {
    if (index + segment.length >= LONGEST) break;
    end = index + segment.length;
  }
  return end ? `${line.slice(0, end).trimEnd()}…` : null;
}

/** @param app what the app calls itself: a window without a name, and beside every name when it isn't the ordinary Gian. */
export function windowTitle(name: unknown, app: string): string {
  const line = typeof name === 'string' ? oneLine(name) : null;
  if (!line) return app;
  return app === 'Gian' ? line : `${line} · ${app}`;
}
