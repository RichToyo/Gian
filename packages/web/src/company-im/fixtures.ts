/**
 * Sample company for the mock adapter, the harness and tests. Names, hosts
 * and the server are samples. "You" are Alex Kim (@alex). Includes humans,
 * channels, threads, DMs, hosted Bots, one offboarded user (Sam) and one
 * read-only member (Lena).
 */
import type { ImConversation, ImMember, ImMessage, ImReadCursor } from './types.js';

export const FIXTURE_SERVER = 'https://im.acme.example';
export const FIXTURE_DEVICE = { id: 'dev-studio-01', label: 'Studio MacBook Pro' };
export const ME = 'm-alex';

const human = (id: string, handle: string, display_name: string, extra: Partial<ImMember> = {}): ImMember =>
  ({ id, kind: 'human', status: 'active', handle, display_name, host_label: null, is_local: false, ...extra });
const bot = (id: string, handle: string, display_name: string, host_label: string, is_local: boolean): ImMember =>
  ({ id, kind: 'bot', status: 'active', handle, display_name, host_label, is_local });

export const FIXTURE_MEMBERS: ImMember[] = [
  human(ME, 'alex', 'Alex Kim', { is_local: true }),
  human('m-priya', 'priya', 'Priya Shah'),
  human('m-marco', 'marco', 'Marco Rossi'),
  human('m-jun', 'jun', 'Jun Tanaka'),
  human('m-lena', 'lena', 'Lena Park', { access: 'read_only' }),
  human('m-sam', 'sam', 'Sam Ortiz', { status: 'offboarded' }),
  bot('b-devbot', 'devbot', 'Dev Bot', 'Studio MacBook Pro', true),
  bot('b-review', 'review', 'Review', 'Studio MacBook Pro', true),
  bot('b-triage', 'triage', 'Triage', "Priya's Mac mini", false),
  bot('b-scribe', 'scribe', 'Scribe', "Marco's MacBook Air", false),
];

const T0 = Date.parse('2026-12-12T15:00:00Z');
export const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

const conv = (id: string, kind: 'channel' | 'dm', name: string | null, topic: string | null, member_ids: string[]): ImConversation =>
  ({ id, kind, name, topic, member_ids, created_at: at(-60 * 24 * 30), last_message_at: null, archived_at: null });

export const FIXTURE_CONVERSATIONS: ImConversation[] = [
  conv('c-release', 'channel', 'release', 'Ship 0.8.0 on Thursday', [ME, 'm-priya', 'm-marco', 'm-lena', 'b-devbot', 'b-triage']),
  conv('c-design', 'channel', 'design', 'Rev 6 copy review', [ME, 'm-priya', 'm-marco', 'm-sam']),
  conv('c-general', 'channel', 'general', 'Company-wide notes', [ME, 'm-priya', 'm-marco', 'm-jun', 'm-lena', 'm-sam']),
  conv('c-infra', 'channel', 'infra', 'Build machines and CI', ['m-marco', 'm-jun', 'b-scribe']),
  conv('d-priya', 'dm', null, null, [ME, 'm-priya']),
  conv('d-marco', 'dm', null, null, [ME, 'm-marco']),
  conv('d-devbot', 'dm', null, null, [ME, 'b-devbot']),
  conv('d-triage', 'dm', null, null, [ME, 'b-triage']),
  conv('d-sam', 'dm', null, null, [ME, 'm-sam']),
];

type Seed = [id: string, conversation: string, sender: string, minutes: number, body: string, root?: string, mentions?: string[]];

const SEED: Seed[] = [
  ['r1', 'c-release', 'm-priya', -300, 'Morning! Release branch is cut. Checklist is in https://docs.acme.example/release/0.8.0'],
  ['r2', 'c-release', 'm-marco', -290, 'Thanks. I am on the notarization step today.'],
  ['r3', 'c-release', ME, -240, '@devbot can you run the e2e suite on the release branch and post the failures here?', undefined, ['b-devbot']],
  ['r3a', 'c-release', 'b-devbot', -236, 'On it. Running `pnpm test:e2e` against release/0.8.0.', 'r3'],
  ['r3b', 'c-release', 'b-devbot', -200, 'Two failures, both in packages/web/test/composer.test.tsx:118. Looks like a timing issue in the mention picker.', 'r3'],
  ['r3c', 'c-release', 'm-priya', -195, 'I saw that flake last week too.', 'r3'],
  ['r4', 'c-release', 'b-triage', -120, 'New crash report from 0.7.8: 3 users hit it on resume. Details: https://sentry.acme.example/issues/4812'],
  ['r5', 'c-release', 'm-lena', -90, 'Docs for the release notes are ready for review.'],
  ['r6', 'c-release', 'm-priya', -30, '@alex could you sign off on the release notes before 5pm?', undefined, [ME]],
  ['r7', 'c-release', 'm-marco', -12, 'Notarization passed. Uploading the build now.'],
  ['g1', 'c-design', 'm-sam', -60 * 26, 'Handing over the Rev 6 copy doc before I leave. It lives at docs/releases/0.8/design-v1/README.md'],
  ['g2', 'c-design', 'm-priya', -60 * 3, 'Picked it up, thanks Sam.'],
  ['g3', 'c-design', ME, -60 * 2, 'I left comments on the "Who can see what" lines.'],
  ['g3a', 'c-design', 'm-marco', -100, 'Agree with the consent wording. One nit on line 4.', 'g3'],
  ['g3b', 'c-design', 'm-priya', -40, '@alex does line 6 cover bots in old threads?', 'g3', [ME]],
  ['n1', 'c-general', 'm-jun', -60 * 20, 'Office is closed on Friday for the holiday party.'],
  ['n2', 'c-general', 'm-priya', -60 * 5, 'Welcome Lena, who joins us from the docs team!'],
  ['n3', 'c-general', 'm-lena', -60 * 4, 'Thanks everyone!'],
  ['i1', 'c-infra', 'm-jun', -60 * 2, 'Mac mini #3 is back online.'],
  ['p1', 'd-priya', 'm-priya', -60 * 6, 'Do you have 10 minutes for the release notes later?'],
  ['p2', 'd-priya', ME, -60 * 5, 'Sure, after standup.'],
  ['p3', 'd-priya', 'm-priya', -8, 'Sent you the draft. The changelog is in CHANGELOG.md'],
  ['k1', 'd-marco', 'm-marco', -60 * 30, 'Can you check the signing cert expiry? https://ci.acme.example/certs'],
  ['k2', 'd-marco', ME, -60 * 29, 'Expires in March, we are fine.'],
  ['b1', 'd-devbot', ME, -60, 'Summarize the open review comments on the IM adapter PR.'],
  ['b2', 'd-devbot', 'b-devbot', -58, 'Three open threads: paging defaults, error mapping and the README list. Details in packages/web/src/company-im/README.md'],
  ['t1', 'd-triage', 'b-triage', -60 * 7, 'Daily triage: 4 new issues, 1 needs an owner.'],
  ['s1', 'd-sam', 'm-sam', -60 * 30, 'Last day today. It was great working with you!'],
  ['s2', 'd-sam', ME, -60 * 29, 'Good luck Sam, stay in touch.'],
];

export function fixtureMessages(): ImMessage[] {
  const messages: ImMessage[] = SEED.map(([id, conversation_id, sender_member_id, minutes, body, root, mentions]) => ({
    id, conversation_id, sender_member_id, root_id: root ?? null, body, mentions: mentions ?? [],
    reply_count: 0, last_reply_at: null, created_at: at(minutes),
  }));
  for (const message of messages) {
    const replies = messages.filter(reply => reply.root_id === message.id);
    message.reply_count = replies.length;
    message.last_reply_at = replies.at(-1)?.created_at ?? null;
  }
  return messages;
}

/** Where Alex has read up to: unread left in #release, #design, the Priya DM and Triage. */
export const FIXTURE_READ_THROUGH: Record<string, string | null> = {
  'c-release': 'r4', 'c-design': 'g2', 'c-general': 'n3', 'd-priya': 'p2', 'd-marco': 'k2',
  'd-devbot': 'b2', 'd-triage': null, 'd-sam': 's2',
};

export function fixtureReadCursor(conversation_id: string, last_read_message_id: string | null, member_id = ME): ImReadCursor {
  return { conversation_id, member_id, last_read_message_id, last_read_at: last_read_message_id ? at(-5) : null, updated_at: at(-5) };
}

/** Local bots on this Mac, keyed by local bot id (what /api/im/bots reports). */
export const FIXTURE_LOCAL_BOTS = [
  { id: 'dev-bot', name: 'Dev Bot' },
  { id: 'review', name: 'Review' },
  { id: 'scribe-local', name: 'Notes' },
  { id: 'ops', name: 'Ops' },
];
