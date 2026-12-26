/**
 * `&history=<scenario>` (v0.8.4): made-up messages, files, links and pictures of
 * #Build, #Release and Inbox for the Search panel and Cmd+K's messages, answered
 * by history-seed.ts. `full`: four months of them. `empty`: nothing was said or
 * shared. `fail`: every search fails. `slow`: no search answers. `building`: the
 * Host still reads older messages into its index. `old`: a Host without the tabs.
 */
import { historyReply, type SeedFile, type SeedHost, type SeedMessage } from './history-seed.js';

const DAY = 86_400_000;
const NAMES = { mem_local_owner: 'You', bot_review: 'Review', bot_inbox: 'Inbox', 'p-lee': 'Lee Park' };
const ROOMS = { build: { kind: 'channel', title: 'Build' }, release: { kind: 'channel', title: 'Release' }, 'inbox-dm': { kind: 'dm', title: 'Inbox' } } as const;

/** Drawn pictures: name, width, height, hue and what it shows. */
const PICTURES: Record<string, [string, number, number, number, 'chart' | 'phone' | 'page']> = {
  'pic-times': ['build-times.png', 1600, 900, 212, 'chart'],
  'pic-phone': ['checkout-phone.png', 780, 1688, 262, 'phone'],
  'pic-cart': ['cart-page.png', 1440, 1200, 24, 'page'],
  'pic-wide': ['release-timeline.png', 2400, 600, 158, 'chart'],
  'pic-square': ['icon-sheet.png', 1000, 1000, 340, 'page'],
  'pic-runner': ['runner-queue.png', 1280, 800, 190, 'chart'],
  'pic-phone-2': ['cart-phone.png', 780, 1688, 140, 'phone'],
  'pic-search': ['search-page.png', 1440, 900, 48, 'page'],
  'pic-memory': ['memory-use.png', 1600, 700, 280, 'chart'],
  'pic-gone': ['old-dashboard.png', 1600, 900, 0, 'page'],
};
const picture = (id: string): SeedFile => ({ id, name: PICTURES[id]![0], type: 'image/png', size: PICTURES[id]![1] * PICTURES[id]![2] / 6, image: true });
const file = (id: string, name: string, type: string, size: number): SeedFile => ({ id, name, type, size });
const NOTES = '# Release notes\n\n- Checkout keeps the cart after a reload.\n- The Windows runner uses a pinned image.\n- Search answers while you type.\n\n| Runner | Minutes |\n| --- | ---: |\n| windows-2025 | 14 |\n| ubuntu-24.04 | 6 |\n';
const TEXTS: Record<string, string> = {
  'f-notes': NOTES,
  'f-log': Array.from({ length: 40 }, (_, line) => `12:0${line % 10}:1${line % 6}  step ${line + 1}: ok`).join('\n'),
  'f-config': '{\n  "runner": "windows-2025",\n  "retries": 2,\n  "shards": 3\n}\n',
};

const draw = (id: string): string => {
  const [, w, h, hue, kind] = PICTURES[id]!;
  const ink = (l: number, s = 55) => `hsl(${hue} ${s}% ${l}%)`;
  const box = (x: number, y: number, bw: number, bh: number, fill: string, r = 0.01) => `<rect x="${x * w}" y="${y * h}" width="${bw * w}" height="${bh * h}" rx="${r * Math.min(w, h)}" fill="${fill}"/>`;
  const parts = kind === 'chart'
    ? [0.42, 0.6, 0.5, 0.72, 0.55, 0.38, 0.3, 0.46, 0.26, 0.2].map((value, i) => box(0.08 + i * 0.085, 0.86 - value, 0.055, value, ink(i > 6 ? 46 : 62)))
    : kind === 'phone'
      ? [box(0.08, 0.05, 0.5, 0.03, ink(35)), ...[0.13, 0.31, 0.49].flatMap(y => [box(0.08, y, 0.84, 0.15, '#fff', 0.04), box(0.13, y + 0.03, 0.2, 0.09, ink(72), 0.03), box(0.4, y + 0.04, 0.42, 0.018, ink(40)), box(0.4, y + 0.08, 0.28, 0.014, ink(75))]), box(0.08, 0.88, 0.84, 0.06, ink(45), 0.05)]
      : [box(0, 0, 1, 0.1, ink(38)), box(0.05, 0.18, 0.4, 0.05, ink(30)), ...[0, 1, 2].map(i => box(0.05 + i * 0.31, 0.32, 0.28, 0.4, ink(70 - i * 8), 0.03)), box(0.05, 0.8, 0.6, 0.03, ink(75)), box(0.05, 0.87, 0.45, 0.03, ink(80))];
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="${ink(95, 40)}"/>${parts.join('')}</svg>`)}`;
};

const at = (daysAgo: number, hour: number, minute = 0) => { const day = new Date(Date.now() - daysAgo * DAY); day.setHours(hour, minute, 0, 0); return day.getTime(); };

function messages(): SeedMessage[] {
  let next = 0;
  const say = (conv: string, from: string, when: number, text: string, more: Partial<SeedMessage> = {}): SeedMessage => ({ id: `h-${next++}`, conv, from, at: when, text, ...more });
  const plan = 'https://docs.example.test/release/plan';
  return [
    say('build', 'bot_inbox', at(0, 0, 9), 'Build passed on all three runners. Ready when you are.', { id: 'g-inbox' }),
    say('build', 'bot_inbox', at(0, 0, 8), 'Build passed. Windows took 14 min.', { id: 'g-thread-cont', root: 'question', files: [file('f-log', 'windows-runner.log', 'text/plain', 48_213)] }),
    say('build', 'bot_review', at(0, 0, 7), 'I opened a Worker to pin the Windows runner to the previous image.', { id: 'g-review-2' }),
    say('build', 'bot_review', at(0, 0, 6), 'Reviewed. Two flaky tests in checkout; both pass on retry.', { id: 'g-review' }),
    say('build', 'mem_local_owner', at(0, 0, 5), 'Also the Windows runner, please. It was slow yesterday.', { id: 'question' }),
    say('build', 'p-lee', at(1, 16, 20), '', { files: [file('f-deck', 'Release review.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 3_412_880), picture('pic-times')] }),
    say('build', 'bot_review', at(1, 15, 2), `The plan for the runner is in [Release plan](${plan}). Please read the part about Windows.`),
    say('build', 'mem_local_owner', at(2, 11, 40), 'How the checkout looks on a phone now', { files: [picture('pic-phone'), picture('pic-phone-2')] }),
    say('build', 'bot_inbox', at(3, 9, 12), 'Notes for the release, with the runner fix in them.', { files: [file('f-notes', 'release-notes.md', 'text/markdown', NOTES.length)] }),
    say('build', 'bot_review', at(4, 14, 5), 'The queue of the runner over the week', { files: [picture('pic-runner')] }),
    say('build', 'p-lee', at(5, 10, 30), `Same page as last time: ${plan} and the dashboard https://status.example.test/runners?range=30d`),
    say('build', 'mem_local_owner', at(9, 17, 45), 'The cart after a reload', { files: [picture('pic-cart'), file('f-cart', 'cart-measurements.csv', 'text/csv', 18_220)] }),
    say('build', 'bot_inbox', at(16, 8, 15), 'The invoice for the build machines came in.', { files: [file('f-invoice', 'invoice-1184.pdf', 'application/pdf', 214_004)] }),
    say('build', 'bot_review', at(24, 13, 0), 'The release over the last four weeks', { files: [picture('pic-wide')] }),
    say('build', 'bot_review', at(29, 9, 50), 'I read [How the runner cache works](https://docs.example.test/runner/cache) again. The cache key misses the image version, so it was rebuilt on every push.'),
    say('build', 'p-lee', at(33, 12, 10), 'The settings we use for the runner', { files: [file('f-config', 'runner.json', 'application/json', 68)] }),
    say('build', 'p-lee', at(38, 15, 35), 'New icons', { files: [picture('pic-square'), file('f-icons', 'icons.zip', 'application/zip', 9_120_440)] }),
    say('build', 'mem_local_owner', at(44, 10, 5), 'What the search page could look like', { files: [picture('pic-search')] }),
    say('build', 'bot_inbox', at(51, 9, 0), 'Memory while a build runs', { files: [picture('pic-memory')] }),
    say('build', 'bot_review', at(58, 16, 25), 'https://issues.example.test/browse/BUILD-482 is the same crash of the runner as in October.'),
    say('build', 'p-lee', at(66, 11, 0), 'The dashboard we had before', { files: [picture('pic-gone'), file('f-gone', 'budget-2026.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 88_400)] }),
    say('build', 'mem_local_owner', at(74, 9, 30), 'A recording of the crash of the runner', { files: [file('f-video', 'runner-crash.mp4', 'video/mp4', 24_880_120)] }),
    ...Array.from({ length: 64 }, (_, i) => say('build', ['bot_inbox', 'bot_review', 'p-lee', 'mem_local_owner'][i % 4]!, at(80 + i, 9 + (i % 8), i % 60),
      ['The nightly build passed on every runner.', 'I moved the slow test to its own shard.', 'Can we keep the Windows runner on the old image for one more week?', 'Yes, until the release is out.'][i % 4]!)),
    say('release', 'bot_inbox', at(0, 0, 4), 'Release notes drafted; the Windows runner fix is in the list.', { id: 'r-1' }),
    say('release', 'bot_review', at(2, 14, 42), 'Flaky checkout tests are tagged for the next release. The runner stays pinned until then.', { id: 'r-2' }),
    say('inbox-dm', 'bot_inbox', at(0, 0, 3), 'Should I pin the runner image before the release?', { id: 'update' }),
    say('inbox-dm', 'mem_local_owner', at(1, 18, 20), 'Yes, and tell #Build when the runner is ready.'),
  ];
}

export function setUpHistorySeed(scenario: string | null) {
  if (!scenario) return null;
  const host: SeedHost = { messages: scenario === 'empty' ? [] : messages(), rooms: ROOMS, names: NAMES };
  const attachment = /^\/api\/pa\/channels\/[^/]+\/attachments\/([^/?]+)/;
  const gone = (id: string) => id === 'pic-gone' || id === 'f-gone';
  // Nothing serves the pictures here, so an <img> gets the drawing itself.
  const drawn = (value: string) => { const id = attachment.exec(value)?.[1]; return id && PICTURES[id] ? (gone(id) ? 'data:image/png,' : draw(id)) : value; };
  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')!;
  Object.defineProperty(HTMLImageElement.prototype, 'src', { ...src, set(value: string) { src.set!.call(this, drawn(value)); } });
  HTMLImageElement.prototype.setAttribute = function setAttribute(name: string, value: string) {
    Element.prototype.setAttribute.call(this, name, name === 'src' ? drawn(value) : value);
  };
  return (url: string, init?: RequestInit): Promise<{ status: number; body: unknown; text?: string }> | null => {
    const id = attachment.exec(url)?.[1];
    if (id) return Promise.resolve(gone(id) ? { status: 404, body: null } : { status: 200, body: null, text: init?.method === 'HEAD' ? '' : TEXTS[id] ?? '' });
    if (url.startsWith('/api/search?')) {
      const q = new URL(url, 'https://gian.example.test').searchParams.get('q') ?? '';
      const title = 'Pin the runner image';
      const start = title.toLowerCase().indexOf(q.toLowerCase());
      return Promise.resolve({ status: 200, body: { results: q && start >= 0 && scenario !== 'empty' ? [{ id: 'doc-runner', kind: 'session', title, ranges: [], title_ranges: [{ start, end: start + q.length }],
        target: { type: 'session', session_id: 's-1', archived: false }, updated_at: new Date(at(1, 12)).toISOString(), archived: false }] : [],
      next_cursor: null, index_revision: 'r', coverage: { state: 'ready', complete: true, indexed: 1, pending: 0 } } });
    }
    const search = /^\/api\/im\/(conversations\/[^/]+\/)?search\?/.test(url);
    if (search && scenario === 'fail') return Promise.resolve({ status: 500, body: { error: 'internal' } });
    if (search && scenario === 'slow') return new Promise(() => {});
    const older = scenario === 'old' ? /^\/api\/pa\/channels\/([^/]+)\/search\?(q=[^&]*)/.exec(url) : null;
    if (older) {
      const found = historyReply(host, `/api/im/conversations/${older[1]}/search?kind=messages&limit=100&${older[2]}`)!.body as { items: Array<{ entryId: string; senderId: string; sender: string; timestamp: string; snippet: string; rootId: string | null }> };
      return Promise.resolve({ status: 200, body: { items: found.items.map(({ entryId, senderId, sender, timestamp, snippet, rootId }) => ({ entryId, senderId, sender, timestamp, snippet, rootId })) } });
    }
    if (scenario === 'old' && search && !url.includes('q=')) return Promise.resolve({ status: 400, body: { error: 'q is required' } });
    if (scenario === 'old' && url.startsWith('/api/im/search?')) return Promise.resolve({ status: 404, body: { error: 'not found' } });
    const reply = historyReply(host, scenario === 'old' ? url.replace(/([?&])kind=[^&]*/, '$1kind=messages') : url);
    if (!reply) return null;
    if (search && scenario === 'old') return Promise.resolve({ status: 200, body: { items: (reply.body as { items: unknown[] }).items } });
    if (scenario === 'building' && url.startsWith('/api/im/search?')) {
      return Promise.resolve({ status: 200, body: { ...(reply.body as object), coverage: { state: 'building', complete: false, indexed: 61_000, pending: 39_000 } } });
    }
    return Promise.resolve(reply);
  };
}
