/**
 * Dev-only screenshot harness: the real App mounted against a fake local
 * Host. `?host=channels` serves the 0.7.4 conversation routes from the
 * contract fixtures (test/fixtures/conversation-host.ts, followed threads
 * included); `?host=today` answers them 404 like today's Host. The socket
 * signs in and sends one state sync; nothing leaves the browser.
 * `&theme=warm|dark|light`; `&paged=1` gives Build's history an older page
 * ("Show earlier messages"); `&fail=1` refuses every channel send;
 * `&decision=1` puts the Worker's approval on the thread's first reply
 * (answered by occurrence through the owner route); `&decision=inputs`
 * makes it a structured question with typed fields; `&answerfail=1` has
 * the Host refuse the answer; `&activity=paged` serves Status › Tasks
 * activity two lines a page, `&activity=fail` also refuses the first page read;
 * `&botsession=1` gives Inbox its bot session (IM composer uploads go to
 * its attachment store; Bot Settings lists Claude's models and modes);
 * `&desktop=1` plays the desktop app's `gianDesktop.files` (dropped and
 * picked files have paths under /Users/owner/Coding/acme-web, and what is
 * called `assets` or `*.app` is a folder there, `was-here` is gone; "+" answers
 * with two files and a folder), `&desktop=slow` says so after 1.2 seconds;
 * `&reactions=1` serves Inbox's DM rows with reactions (0.7.6 reactions);
 * `&longthread=N` gives every thread N replies (a long thread to scroll);
 * `&longhistory=N` gives every channel's history N posts;
 * `&filter=needs` starts the sidebar on Needs you; `&files=1` attaches two
 * files to the Build root. Two bots (Inbox, Review).
 * `&remotelabel=company-im` makes the remote members of
 * `&receipts=` and `&im=rich` carry the Host's placeholder label
 * "Company IM" (what an install enrolled before still reports);
 * `&slackbot=1` adds a Slack Bridge peer, Deploy Bot @ Slack with an
 * avatar, to #Build's members, its history (a post from it and an owner
 * post that @mentions it) and the remote bot directory.
 * `&automations=1` (0.8 M6/M7) serves schedules with runs and connectors
 * (harness/acceptance/connectors-seed.ts, which has `&connectors=`); with
 * `&schedules=none` (v0.8.2 WS-3c) it serves no schedules. On its own
 * it plays today's Host for schedules: Create and Delete are gated.
 * `&caps=mock` swaps in the fixture adapter that can do them (S02): New
 * creates into the served list, Delete removes from it. `&slow=1` answers
 * the writes of a connector after four seconds.
 * `&folders=1` (0.8 S12) seeds Settings › General's Default Workspace and a
 * Pinned folder, a Recent folder and a second Gian Workspace for the
 * folder switcher.
 * `&files=` plays another Host for Files (harness/local-files.ts): `old` has
 * no local folders, `browser` is not the desktop app, `denied` lets nobody
 * read Documents, `big` has a folder with 10,000 files.
 * `&im=rich` (0.8 lane B): remote and offline DMs, presence, an owner
 * mention and a draft for the local IM sidebar and Home (see below).
 * 0.8.2 acceptance (WS-0, harness/acceptance/): `&agents=seed` serves three
 * fictional Agents, the Proxy catalog and quota (`&agents=empty`: no Agents);
 * `&auth=signedout` answers /api/auth/me 401 (the Login view); `&guide=1`
 * leaves the Getting Started guide visible; `&toast=1` raises three sticky
 * sample toasts (success, warning, error) through feedback.ts once mounted.
 * v0.8.2 WS-5b: `&grouped=1` gives #Build today's times and the mockup's
 * shape (two messages from you a minute apart, two from Review, an also-sent
 * reply, then Inbox after the "New" line) and its thread a continuation
 * reply, so the timeline shows 5-minute grouping (im.md §6).
 * v0.8.2 WS-5c: `&draft=0` leaves #Build's composer empty (no seeded draft);
 * `&fail=hang` refuses the first channel send and never answers the next
 * ones (a failed send, then one still sending: im.md §10).
 * `&unreadsession=1` (v0.8.5): "Refactor the cart store" has an answer nobody
 * has read, and the Host says which (`first_unread_event_id`).
 * v0.8.4 WS-B1: `&groups=1` serves the group settings (the group controls,
 * e.g. the composer's @ picker, show).
 * v0.8.4 WS-B1: `&mentions=1` (with `&grouped=1`) writes @mentions into #Build
 * (display name, handle, in a list, in code, and @You).
 * v0.8.4 WS-B2: with `&mentions=1` the @mentions also reach #Build's thread,
 * Followed threads and Saved; `&b2=1` adds a Slack member (Dana, with an
 * avatar URL) to #Build.
 * v0.8.6: `&answers=<state>` puts a message in that state into Inbox's DM, and
 * `&firstreply=<case>` plays the quick first replies (acceptance/answers-seed.ts).
 * v0.8.4: `&history=full|empty|fail|slow|building|old` answers the Search
 * panel's five tabs and Cmd+K's messages (acceptance/history-demo.ts).
 * v0.8.4 chat size: `&richthread=1` (with `&grouped=1`) gives #Build's thread a
 * code block, a table and a long link, the widest things a reply can hold.
 * v0.8.2 WS-6b: `&bots6=work|full|sessions|empty|loading` seeds Inbox's work, Workers and
 * Task drawer (acceptance/bots-seed.ts); `&botpane=<px>` starts the bot
 * sidebar that wide; `&sidebarw=<px>` starts the app sidebar that wide.
 * v0.8.4 UI polish: `&nativebrowser=1` opens the Browser beside IM with a
 * stand-in for its native view and a screenshot error to raise;
 * `&members=<n>` / `&longtitle=1` fill #Build's head
 * (acceptance/native-browser-seed.ts); `&browseragents=` puts agents to work in it
 * (acceptance/browser-agents-seed.ts).
 * v0.8.8: `&botwork=<scene>` gives Inbox's Tasks a Host that counts its work, and
 * Settings its Bot activity (acceptance/bot-work-seed.ts).
 * v0.8.5: `&talk=all|long` gives the session "Refactor the cart store" one of
 * everything a session shows, twenty times with `long` (acceptance/session-seed.ts).
 * v0.8.6: `&workers=none|running|needs|done` says how the Workers of #Build and
 * of Inbox's DM are doing (acceptance/workers-seed.ts).
 * v0.8.5: `&agentgone=1` gives the session "Refactor the cart store" an agent
 * that has been deleted, so it asks for another one.
 * v0.8.8: `&facts=1|none` (with `&bots6=full`) plays a Host that keeps a bot's
 * facts, on the bot's tab Memory (acceptance/facts-seed.ts).
 */
import './clock.js';
import { StrictMode } from 'react';
import { DEFAULT_CHAT_FONT_SIZE, DEFAULT_TRANSLATION_PREFERENCES } from '@gian/shared';
import { createRoot } from 'react-dom/client';
import { GianIconProvider } from '@gian/chat-ui';
import { App } from '../src/App.js';
import { fixtureHost, fixtureReactions } from '../test/fixtures/conversation-host.js';
import { sessionContractFixture, stateSyncFixture } from '../test/fixtures/ws-contract.js';
import { upsertPendingApproval } from '../src/controllers/pending-approvals.js';
import { storeBotLook } from '../src/identity/looks.js';
import { updateV08Prefs } from '../src/settings/prefs-adapter.js';
import { configureLocalImExtras } from '../src/conversations/local-im-extras.js';
import { createMockLocalImExtras, fixtureLater, fixtureMentions, fixturePhases } from './fixtures/local-im-extras-mock.js';
import { IM_TRANSLATE_TIMEOUT } from '../src/conversations/ImTranslation.js';
import { scopeKey, writeDraft } from '../src/conversations/scope-memory.js';
import { NO_PARTS } from '../src/im-composer/model.js';
import { configureAutomationsApi } from '../src/automations8/automations-adapter.js';
import { createMockAutomationsApi } from './fixtures/automations-mock.js';
import { seedConnectors } from './acceptance/connectors-seed.js';
import { workersSeed } from './acceptance/workers-seed.js';
import type { Schedule } from '@gian/shared';
import { OWNER_HOME, fakeLocalFiles, fakeText } from './local-files.js';
import { agentsSeedResponse } from './acceptance/agents-seed.js';
import { setUpDelegationSeed } from './acceptance/delegation-seed.js';
import { nineRefusal, nineTerminal, setUpNineSeed } from './acceptance/nine-seed.js';
import { applyBotsSeed, botsSeedResponse, botsSeedScenario } from './acceptance/bots-seed.js';
import { agentsOf } from './acceptance/connector-agents-seed.js';
import { setUpFactsSeed } from './acceptance/facts-seed.js';
import { setUpMembersSeed } from './acceptance/members-seed.js';
import { setUpChannelSlackSeed } from './acceptance/channel-slack-seed.js';
import { createSlackBridgeFakeHost } from './acceptance/slack-bridge-seed.js';
import { setUpHistorySeed } from './acceptance/history-demo.js';
import { headSeed, setUpNativeBrowserSeed } from './acceptance/native-browser-seed.js';
import { setUpBrowserAgentsSeed } from './acceptance/browser-agents-seed.js';
import { setUpBotWorkSeed } from './acceptance/bot-work-seed.js';
import { setUpProxiesSeed } from './acceptance/proxies-seed.js';
import { bubbleEvents, TALK_NEW, sideTalk, talkEvents } from './acceptance/session-seed.js';
import { seedSkins } from './acceptance/skins-seed.js';
import { patchSettings } from './acceptance/settings-host.js';
import { setUpAnswersSeed } from './acceptance/answers-seed.js';
import { toast } from '../src/feedback.js';
import '../src/styles/index.css';

const params = new URLSearchParams(window.location.search);
const theme = (params.get('theme') ?? 'warm') as 'warm' | 'dark' | 'light';
const paged = params.get('paged') === '1';
const talkAll = params.get('talk');
const failSends = params.get('fail') === '1';
const hangSends = params.get('fail') === 'hang';
let hangSeen = 0;
const decision = params.get('decision') === '1' || params.get('decision') === 'inputs';
const withInputs = params.get('decision') === 'inputs';
const answerFails = params.get('answerfail') === '1';
const files = params.get('files') === '1';
const longThread = Number(params.get('longthread') ?? 0);
const lengthen = (page: { items: Array<Record<string, unknown>>; root: { summary: { replyCount: number } } }) => {
  const sample = page.items.find(item => item.kind === 'reply') ?? page.items[0];
  if (!sample) return page;
  const lastSeq = Math.max(...page.items.map(item => Number(item.seq) || 0));
  const extra = Array.from({ length: Math.max(0, longThread - page.items.length) }, (_, i) => ({
    ...sample, id: `long-${i}`, seq: lastSeq + i + 1, createdAt: Number(sample.createdAt ?? 0) + i + 1, alsoSend: false,
    text: i % 5 === 4 ? `Reply ${i + 1}: a longer note that wraps over more than one line, to show the list grows and scrolls while the box stays put.` : `Reply ${i + 1}`,
  }));
  return { ...page, items: [...page.items, ...extra], root: { ...page.root, summary: { ...page.root.summary, replyCount: page.items.length + extra.length } } };
};
// v0.8.2 WS-5b: `&grouped=1` (im.md §6, the mockup's #Build at 15:58–16:04 today).
const grouped = params.get('grouped') === '1';
const at = (hour: number, minute: number, second = 0) => { const day = new Date(); day.setHours(hour, minute, second, 0); return day.getTime(); };
const groupHistory = (page: { items: Array<Record<string, unknown>>; readThrough?: number }) => {
  const sample = page.items.find(item => item.id === 'question');
  const review = page.items.find(item => item.id === 'public');
  if (!sample || !review) return page;
  const author = (id: string, name: string) => ({ id, kind: 'bot', name });
  const post = (id: string, seq: number, createdAt: number, from: unknown, text: string) => ({
    ...sample, id, seq, createdAt, author: from, text, deliveries: undefined, summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
  });
  const items = [
    post('g-first', 1, at(15, 58), sample.author, 'Can we check the build before tonight’s release?'),
    { ...sample, seq: 2, createdAt: at(15, 59), text: 'Also the Windows runner, please. It was slow yesterday.',
      summary: { ...(sample.summary as object), latestReply: { id: 'public', at: at(16, 0), author: author('review', 'Review') } } },
    post('g-review', 3, at(16, 0), author('review', 'Review'), 'Reviewed. Two flaky tests in checkout; both pass on retry.'),
    post('g-review-2', 4, at(16, 0, 30), author('review', 'Review'), 'I opened a Worker to pin the Windows runner to the previous image.'),
    { ...review, seq: 5, createdAt: at(16, 1) },
    post('g-inbox', 6, at(16, 4), author('inbox', 'Inbox'), 'Build passed on all three runners. Ready when you are.'),
  ];
  return { ...page, items, readThrough: 5, deliveredThrough: 6, revision: 6 };
};
const groupThread = (page: { items: Array<Record<string, unknown>>; root: Record<string, unknown> }) => {
  const first = page.items.find(item => item.id === 'private-thread');
  const second = page.items.find(item => item.id === 'public');
  if (!first || !second) return page;
  const items = [
    { ...first, createdAt: at(15, 59, 30), text: 'Running it now on all runners.', decision: undefined },
    { ...first, id: 'g-thread-cont', seq: 3, createdAt: at(16, 0), text: 'Build passed. Windows took 14 min.', decision: undefined },
    { ...second, seq: 4, createdAt: at(16, 0, 30), text: 'Two flaky tests; both pass on retry.' },
  ];
  return { ...page, items, readThrough: 4, deliveredThrough: 4,
    root: { ...page.root, createdAt: at(15, 59), text: 'Also the Windows runner, please. It was slow yesterday.',
      summary: { ...(page.root.summary as object), replyCount: 3, hasUnreadReplies: false } } };
};
// v0.8.4 WS-B1: `&mentions=1` (with `&grouped=1`) puts @mentions in #Build's
// words: a display name (@Review), a handle (@inbox), a bot's @Review on its
// own line in a list, one in code (`@Inbox`, stays code) and a mention of you
// (@You), so the timeline shows the pills. Words only: mentionedBotIds as served.
const mentionWords: Record<string, string> = {
  'g-first': '@Review can we check the build before tonight’s release?',
  question: 'Also the Windows runner, please. @inbox can you pin it?',
  'g-review': '@Inbox reviewed. Two flaky tests in checkout; both pass on retry.',
  'g-review-2': 'I opened a Worker to pin the runner:\n- image `@Inbox/windows-2025` stays\n- @Inbox rebuilds the cache',
  'g-inbox': '@You build passed on all three runners. Ready when you are.',
};
const mentionHistory = (page: { items: Array<Record<string, unknown>> }) =>
  ({ ...page, items: page.items.map(item => (typeof item.id === 'string' && mentionWords[item.id] ? { ...item, text: mentionWords[item.id] } : item)) });
// v0.8.4 WS-B2: the same mentions in #Build's thread, Followed threads and Saved.
const mentionReplies: Record<string, string> = {
  'private-thread': 'Running it now on all runners, @Review.',
  'g-thread-cont': '@You build passed. Windows took 14 min.',
  public: 'Two flaky tests; both pass on retry. @inbox can you rerun them?',
};
const mentionThread = (page: { items: Array<Record<string, unknown>>; root: Record<string, unknown> }) => ({
  ...page, root: { ...page.root, text: mentionWords.question },
  items: page.items.map(item => (typeof item.id === 'string' && mentionReplies[item.id] ? { ...item, text: mentionReplies[item.id] } : item)),
});
const richReply = 'Build passed, see https://ci.example.test/acme/web/runs/20261214/windows-2025/summary\n\n```sh\npnpm --filter @acme/web test -- --reporter=dot --retry=2 --shard=1/3\n```\n\n| Runner | Minutes | Result |\n| --- | ---: | --- |\n| windows-2025 | 14 | passed on retry |\n| ubuntu-24.04 | 6 | passed |';
const richThread = (page: { items: Array<Record<string, unknown>> }) => ({ ...page, items: page.items.map(item => (item.id === 'g-thread-cont' ? { ...item, text: richReply } : item)) });
const mentionFollowed = (page: { items?: Array<{ channelId: string; root: { id: string; text: string; summary: { latestReply: { excerpt: string } | null } } }> }) => ({
  ...page, items: (page.items ?? []).map(row => (row.channelId === 'build' && row.root.id === 'question' ? { ...row, root: { ...row.root, text: mentionWords.question!,
    summary: { ...row.root.summary, latestReply: row.root.summary.latestReply && { ...row.root.summary.latestReply, excerpt: mentionReplies.public! } } } } : row)),
});
const mentionLater: Record<string, string> = {
  'later-build-question': '@Review can you check the build before tonight’s release?',
  'later-build-public': '@Inbox reviewed. Keep `@Inbox/windows-2025` pinned until Friday.',
};
// v0.8.4 WS-B2: `&b2=1`.
const b2 = params.get('b2') === '1';
const slackDana = { kind: 'human', id: 'slack-dana', name: 'Dana Whitfield', avatarUrl: 'https://avatars.example.test/dana.png',
  remote: { environmentId: 'env-slack', environmentName: 'Slack', remoteBotId: 'U-DANA', connected: true } };
// v0.8.4: `&many=30` adds that many channels (each with #Build's messages),
// sessions and Markdown files (`~/Weekly`, with `&files=mac`), for many tabs.
const many = Number(params.get('many') ?? 0);
const MANY = ['design review', 'on-call', 'cart', 'checkout', 'search ranking', 'mobile', 'docs', 'billing', 'accessibility', 'performance'];
const manyNames = Array.from({ length: many }, (_, index) => `${MANY[index % MANY.length]}${index < MANY.length ? '' : ` ${Math.floor(index / MANY.length) + 1}`}`);
// A Host serves at most 100 channels at a time, so more of them come in pages.
let manyFrom: Record<string, unknown> = {};
const manyPage = (from: number, before: Array<Record<string, unknown>> = []) => ({
  nextCursor: from + 80 < many ? `many-${from + 80}` : null,
  items: [...before, ...manyNames.slice(from, from + 80).map((title, at) => ({ ...manyFrom, channelId: `many-${from + at}`, epoch: `many-${from + at}-epoch`, title, unread: (from + at) % 9 === 4 ? 3 : 0, needsYou: 0 }))],
});
const manyChannel = /\/api\/pa\/channels\/(many-\d+)\//;
// v0.8.4: `&members=<scenario>`, who can join #Build: see acceptance/members-seed.ts.
const membersSeed = setUpMembersSeed(params.get('members'));
// v0.8.4: `&history=<scenario>`, what search finds: see acceptance/history-demo.ts.
const historySeed = setUpHistorySeed(params.get('history'));
const longHistory = Number(params.get('longhistory') ?? 0);
// v0.8.5: `&composer=1`, what the box in the session "Refactor the cart store" needs:
// its commands, files that arrive ("slow…" stays on its way, "broken…" is
// refused); `&composer=running`, its agent also works.
const composerState = params.get('composer');
const cartCommands = [
  { name: '/compact', description: 'Shorten the conversation so far', source: 'builtin', argHints: [{ kind: 'free', placeholder: 'what to keep' }] },
  { name: '/review', description: 'Look at the changes and say what is wrong', source: 'builtin' },
  { name: '/release-notes', description: 'Draft the release notes from the merged changes', source: 'project' },
  { name: '/tidy', description: 'Tidy up the files you name', source: 'user', argHints: [{ kind: 'path', placeholder: 'path' }] },
];
const lengthenHistory = (page: { items: Array<Record<string, unknown>>; readThrough?: number }) => {
  const sample = page.items.find(item => item.kind === 'post');
  if (!sample) return page;
  const count = Math.max(0, longHistory - page.items.length);
  // Older posts take seq 1…count; the real rows move up behind them.
  const older = Array.from({ length: count }, (_, i) => ({
    ...sample, id: `old-${i}`, seq: i + 1, createdAt: i + 1,
    text: `Earlier post ${i + 1}`, summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
  }));
  const shifted = page.items.map(item => ({ ...item, seq: Number(item.seq) + count }));
  return { ...page, items: [...older, ...shifted], ...(typeof page.readThrough === 'number' ? { readThrough: page.readThrough + count } : {}) };
};
// 0.8 local IM (lane B): `&im=rich` adds remote DMs (Review @ Mac mini working,
// Ops @ Studio offline), a second channel with an unread count, bot presence
// (Review working, Scribe paused), the local IM extras fixture (an owner
// mention in #Build) and an unsent draft in #Build. `&im=gated` installs no
// extras (the production state: nothing the Host does not serve).
const imScene = params.get('im');
const imRich = imScene === 'rich';
// `&remotelabel=company-im`: the Host's placeholder label for a remote member without a host label.
const remoteLabel = (environmentName: string) => (params.get('remotelabel') === 'company-im' ? 'Company IM' : environmentName);
const remoteDm = (channelId: string, id: string, name: string, environmentName: string, connected: boolean, extra: Record<string, unknown> = {}) => ({
  channelId, epoch: `${channelId}-epoch`, revision: 1, title: name, kind: 'dm', busy: false, unread: 0, needsYou: 0,
  members: [{ kind: 'owner', id: 'owner', name: 'You' }, { kind: 'bot', id, name, remote: { environmentId: `env-${environmentName}`, environmentName: remoteLabel(environmentName), remoteBotId: id, connected } }],
  ...extra,
});
// S04 receipts: `&receipts=full` puts three bot chips on #Build's root (Inbox
// 🔨 → 🤖 delegating from the phases fixture, Review ✅, and the same-name
// Review @ Mac mini 👀) and an Ops @ Studio Offline · Retry line;
// `&receipts=failed` a ❌ with its reason; `&receipts=pending` a just-sent
// message (nothing shows before pickup).
const receipts = params.get('receipts');
const remoteMember = (id: string, name: string, environmentName: string, connected: boolean) =>
  ({ kind: 'bot', id, name, remote: { environmentId: `env-${environmentName}`, environmentName: remoteLabel(environmentName), remoteBotId: id, connected } });
// `&slackbot=1`: a Slack Bridge peer. The Host labels Slack members "Slack";
// the avatar comes from the remote bot directory (a data URL here, since the
// channel actor schema only takes https avatars).
const slackBot = params.get('slackbot') === '1';
const SLACK_BOT_ID = 'slack_U_DEPLOY';
const SLACK_AVATAR = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#4a154b"/><path d="M20 38l10-18 10 18z" fill="#ecb22e"/><circle cx="42" cy="26" r="7" fill="#36c5f0"/><rect x="18" y="42" width="28" height="6" rx="3" fill="#2eb67d"/></svg>')}`;
const slackRemote = { environmentId: 'slack', environmentName: 'Slack', remoteBotId: SLACK_BOT_ID, connected: true };
const slackMember = { kind: 'bot', id: SLACK_BOT_ID, name: 'Deploy Bot', remote: slackRemote };
const slackHistory = (page: { items: Array<Record<string, unknown>>; readThrough?: number; deliveredThrough?: number; revision?: number }) => {
  const sample = page.items.find(item => item.kind === 'post' && (item.author as { kind?: string } | undefined)?.kind === 'owner')
    ?? page.items.find(item => item.kind === 'post');
  if (!sample) return page;
  const top = Math.max(0, ...page.items.map(item => Number(item.seq) || 0));
  const post = (id: string, seq: number, author: unknown, text: string, mentionedBotIds: string[] = []) => ({
    ...sample, id, seq, author, text, mentionedBotIds, deliveries: undefined, decision: undefined,
    summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
  });
  return { ...page, revision: (page.revision ?? top) + 2, items: [...page.items,
    post('slack-ask', top + 1, sample.author, '@Deploy Bot can you post the release notes to #launch?', [SLACK_BOT_ID]),
    post('slack-reply', top + 2, { kind: 'bot', id: SLACK_BOT_ID, name: 'Deploy Bot', remote: slackRemote }, 'Posted the release notes to #launch on Slack.'),
  ] };
};
const tamper = (url: string, body: unknown): unknown => headSeed(params, url, workersSeed(params.get('workers'), url, tamperBody(url, body)));
const tamperBody = (url: string, body: unknown): unknown => {
  if (slackBot && url === '/api/pa/channels') {
    const page = body as { items: Array<{ channelId: string; members: unknown[] }> };
    body = { ...page, items: page.items.map(entry => (entry.channelId === 'build' ? { ...entry, members: [...entry.members, slackMember] } : entry)) };
  }
  if (slackBot && url.endsWith('/build/history')) body = slackHistory(body as Parameters<typeof slackHistory>[0]);
  if (receipts && url === '/api/pa/channels') {
    const page = body as { items: Array<{ channelId: string; members: unknown[] }> };
    body = { ...page, items: page.items.map(entry => (entry.channelId === 'build'
      ? { ...entry, members: [...entry.members, remoteMember('review-remote', 'Review', 'Mac mini', true), remoteMember('ops', 'Ops', 'Studio', false)] } : entry)) };
  }
  if (receipts && url.endsWith('/build/history')) {
    const page = body as { items: Array<Record<string, unknown>> };
    const deliveries = receipts === 'pending' ? [{ botId: 'inbox', state: 'pending' }, { botId: 'review', state: 'pending' }]
      : receipts === 'failed' ? [{ botId: 'inbox', state: 'failed', dispatchId: 'dp-f', error: 'Codex exited with code 1 before replying.' }, { botId: 'review', state: 'done' }]
        : [{ botId: 'inbox', state: 'working' }, { botId: 'review', state: 'done' }, { botId: 'review-remote', state: 'accepted' },
          { botId: 'ops', state: 'offline', dispatchId: 'dp-o' }];
    body = { ...page, items: page.items.map(item => (item.id === 'question' ? { ...item, deliveries } : item)) };
  }
  if (b2 && url === '/api/pa/channels') {
    const page = body as { items: Array<{ channelId: string; members: unknown[] }> };
    body = { ...page, items: page.items.map(entry => (entry.channelId === 'build' ? { ...entry, members: [...entry.members, slackDana] } : entry)) };
  }
  if (membersSeed && url === '/api/pa/channels') body = membersSeed.directory(body);
  if (channelSlack && url === '/api/pa/followed-threads') body = channelSlack.threads(body);
  if (many && url === '/api/pa/channels') {
    const page = body as { items: Array<Record<string, unknown>> };
    manyFrom = page.items[0]!;
    body = { ...page, ...manyPage(0, page.items) };
  }
  if (imRich && url === '/api/pa/channels') {
    const page = body as { items: Array<Record<string, unknown>> };
    body = { ...page, items: [...page.items,
      { channelId: 'release', epoch: 'release-epoch', revision: 1, title: 'release', kind: 'group', busy: true, unread: 3, needsYou: 0,
        members: [{ kind: 'owner', id: 'owner', name: 'You' }, { kind: 'bot', id: 'inbox', name: 'Inbox' }, { kind: 'bot', id: 'review', name: 'Review' }] },
      remoteDm('review-remote-dm', 'review-remote', 'Review', 'Mac mini', true, { busy: true, unread: 1 }),
      remoteDm('ops-dm', 'ops', 'Ops', 'Studio', false),
    ] };
    return channelSlack ? channelSlack.directory(body) : body;
  }
  if (grouped && url.endsWith('/build/history')) body = groupHistory(body as Parameters<typeof groupHistory>[0]);
  if (grouped && url.endsWith('/build/threads/question')) body = groupThread(body as Parameters<typeof groupThread>[0]);
  if (grouped && params.get('mentions') === '1' && url.endsWith('/build/history')) body = mentionHistory(body as Parameters<typeof mentionHistory>[0]);
  if (grouped && params.get('mentions') === '1' && url.endsWith('/build/threads/question')) body = mentionThread(body as Parameters<typeof mentionThread>[0]);
  if (grouped && params.get('richthread') === '1' && url.endsWith('/build/threads/question')) body = richThread(body as Parameters<typeof richThread>[0]);
  if (params.get('mentions') === '1' && url.startsWith('/api/pa/followed-threads')) body = mentionFollowed(body as Parameters<typeof mentionFollowed>[0]);

  if (longThread > 0 && url.includes('/threads/')) body = lengthen(body as Parameters<typeof lengthen>[0]);
  if (longHistory > 0 && url.endsWith('/history')) body = lengthenHistory(body as Parameters<typeof lengthenHistory>[0]);
  if (files && url.endsWith('/build/history')) {
    const page = body as { items: Array<Record<string, unknown>> };
    return { ...page, items: page.items.map(item => (item.id === 'question'
      ? { ...item, attachments: [{ ref: 'log', name: 'build-1482.log', kind: 'file' }, { ref: 'shot', name: 'failing-step.png', kind: 'image' }] }
      : item)) };
  }
  if (paged && url.endsWith('/build/history')) return { ...(body as object), nextCursor: 'older' };
  if (decision && url.endsWith('/threads/question')) {
    const page = body as { items: Array<Record<string, unknown>> };
    const response = { inputs: withInputs ? [
      { id: 'why', label: 'Why is it safe to run?', type: 'text', required: true },
      { id: 'scope', label: 'Scope', type: 'single_select', required: false,
        choices: [{ value: 'web', displayName: 'Web only' }, { value: 'all', displayName: 'Every package' }] },
      { id: 'checks', label: 'Also run', type: 'multi_select', required: false,
        choices: [{ value: 'lint', displayName: 'Lint' }, { value: 'types', displayName: 'Types' }, { value: 'e2e', displayName: 'E2E' }] },
      { id: 'notify', label: 'Tell me when it finishes', type: 'boolean', required: false },
      { id: 'token', label: 'Deploy token', type: 'text', required: false, sensitive: true },
    ] : [], choices: [
      { kind: 'native', optionId: 'once', label: 'Allow once', decision: 'allow_once' },
      { kind: 'decision', label: 'Decline', decision: 'decline' },
    ] };
    return { ...page, items: page.items.map((item, index) => (index === 0
      ? { ...item, text: 'Running the release check needs your approval.', decision: { occurrenceId: 'occurrence', workerName: 'Verifier', response } }
      : item)) };
  }
  return body;
};
const activity = params.get('activity');
const host = params.get('host') === 'channels'
  ? fixtureHost({ followed: true, tamper, ...(params.get('reactions') === '1' ? { reactions: fixtureReactions() } : {}), ...(activity ? { activityPage: 2, activityFails: activity === 'fail' ? 1 : 0 } : {}) })
  : null;
const botView = (id: string, name: string, color: string) => ({
  id, name, instructions: '', agentId: 'claude', modelId: null, effort: null, createdAt: 1, sessionId: null, workspaceId: null, taskId: null,
  conversationError: null, homeWorkspaceId: null, pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0,
  openAsks: 0, openWorkItems: 0, color, icon: null,
});
// `&botcfg=1|switch|waits` (S10): Inbox with its session, finished work over three
// days, a memory folder (MEMORY.md, journal days, notes) and three Agents;
// `switch` is a Host that can change a bot's agent (v0.8.5), `waits` one where
// that waits for the running turn, with a message to the bot behind it.
const botCfg = params.get('botcfg');
// `&turns=1` (S11): Inbox's stream holds one turn from every origin, in
// order, each with the reserved origin metadata (or none: Unknown source).
const botTurns = params.get('turns') === '1';
if (botCfg === 'waits') queueMicrotask(() => Object.assign(bots[0]!, { agentId: 'codex', pendingAgentId: 'codex' }));
const botSession = params.get('botsession') === '1' || !!botCfg || botTurns;
if (params.get('desktop')) {
  const root = '/Users/owner/Coding/acme-web';
  (window as unknown as { gianDesktop: unknown }).gianDesktop = {
    files: {
      // A clipboard screenshot has no place on disk.
      pathForFile: (file: File) => (file.name === 'image.png' ? '' : `${root}/docs/${file.name}`),
      kinds: async (files: File[]) => {
        if (params.get('desktop') === 'slow') await new Promise(done => { setTimeout(done, 1_200); });
        return files.map(({ name }) => (name === 'was-here' ? 'none' : name === 'assets' || name.endsWith('.app') ? 'folder' : 'file'));
      },
      pick: async () => ({ rejected: [], paths: [
        { kind: 'file', path: `${root}/packages/desktop/electron-builder.yml`, name: 'electron-builder.yml', mime: 'application/octet-stream' },
        { kind: 'folder', path: `${root}/build/logs`, name: 'logs', mime: null },
        { kind: 'file', path: `${root}/docs/release-notes.md`, name: 'release-notes.md', mime: 'text/markdown' },
      ] }),
      openPrivacySettings: async () => true,
    },
  };
}
const automations = params.get('automations') === '1';
// `&sidebar=busy` (S08): a full Bots & Sessions list — Inbox with 7 Workers,
// Review asking something, Scout with no conversation, two repos with 14
// chats (unread, pending, set aside for Later).
const busySidebar = params.get('sidebar') === 'busy';
const bots = host ? [
  { ...botView('inbox', 'Inbox', 'green'), ...(botSession || automations || busySidebar ? { sessionId: 'inbox-session' } : {}),
    ...(busySidebar ? { taskId: 't-inbox', activity: 'working', activeWorkers: 2 } : {}),
    ...(imRich ? { instructions: '# Triage the inbox and draft replies\nKeep it short.' } : {}) },
  { ...botView('review', 'Review', 'blue'), ...(automations ? { sessionId: 'review-session' } : {}), ...(busySidebar ? { openAsks: 1 } : {}),
    ...(imRich ? { activity: 'working', instructions: 'Review pull requests before each release.' } : {}) },
  ...(busySidebar ? [{ ...botView('scout', 'Scout', 'amber'), conversationError: 'Pick a home repo before Scout can talk.' }] : []),
  ...(imRich ? [{ ...botView('scribe', 'Scribe', 'plum'), pausedAt: 1 }] : []),
  ...(membersSeed?.here ?? []).map(bot => botView(bot.id, bot.name, bot.color)),
] : [];
if (receipts === 'full') configureLocalImExtras(createMockLocalImExtras({ phases: fixturePhases() }));
if (imRich) {
  configureLocalImExtras(createMockLocalImExtras({ mentions: fixtureMentions(),
    later: params.get('mentions') === '1' ? fixtureLater().map(item => (mentionLater[item.id] ? { ...item, text: mentionLater[item.id]! } : item)) : fixtureLater(),
    ...(receipts === 'full' ? { phases: fixturePhases() } : {}),
    // `&translate=fail` refuses the first translation; `&translate=hang` never answers (the 45 s timeout).
    ...(params.get('translate') === 'fail' ? { translateFails: 1 } : {}), ...(params.get('translate') === 'hang' ? { translateHangs: true } : {}),
    ...(params.get('translate') === 'sent' ? { originals: { build: [{ entryId: 'question', original: 'Vérifier le build', from: 'fr', to: 'en' }] } } : {}) }));
  if (params.get('translate') === 'hang') IM_TRANSLATE_TIMEOUT.ms = 1500;
  if (params.get('draft') !== '0') writeDraft(scopeKey('build', null), { text: 'Can we pin the Windows runner before tonight?', also: false, parts: NO_PARTS, key: null, mentionedBotIds: [] });
  // S07: a thread draft and a DM draft too (Drafts lists every root).
  writeDraft(scopeKey('build', 'question'), { text: 'Also mention that rollback means restoring a backup.', also: false, parts: NO_PARTS, key: null, mentionedBotIds: [] });
  writeDraft(scopeKey('inbox-dm', null), { text: 'Summarise today’s support emails, but skip anything already answered.', also: false, parts: NO_PARTS, key: null, mentionedBotIds: [] });
}
const schedule = (id: string, name: string, extra: Record<string, unknown>) => ({
  id, name, status: 'active', status_reason: null, control_session_id: 'inbox-session', control_session_title: 'Inbox', agent_id: 'claude',
  agent_name: 'Claude Code', workspace_id: 'acme', workspace_name: 'acme-web', prompt: 'Run the full e2e suite. If anything fails, open a Worker to find the cause and post a summary to #release.',
  trigger: { kind: 'cron', expression: '0 2 * * *' }, timezone: 'Europe/Lisbon', overlap_policy: 'skip', misfire_policy: 'run_once',
  next_run_at: new Date(Date.now() + 14 * 3_600_000).toISOString(), last_run_at: new Date(Date.now() - 10 * 3_600_000).toISOString(),
  creator_kind: 'internal_session', creator_actor_id: 'internal:inbox-session', created_at: '2026-12-01T08:00:00.000Z', updated_at: '2026-12-01T08:00:00.000Z',
  archived_at: null, revision: 1, ...extra,
});
const schedules = params.get('schedules') === 'none' ? [] : [
  schedule('nightly', 'Nightly e2e', {}),
  schedule('bump', 'Weekly dependency bump', { control_session_id: 'cart', control_session_title: 'Refactor the cart store', trigger: { kind: 'cron', expression: '0 9 * * 1' }, timezone: 'UTC', prompt: 'Run pnpm audit and open a PR for any patch-level fixes.' }),
  schedule('digest', 'Weekly release digest', { trigger: { kind: 'cron', expression: '0 16 * * 5' }, misfire_policy: 'skip' }),
  schedule('triage', 'Morning triage digest', { control_session_id: 'review-session', trigger: { kind: 'cron', expression: '30 8 * * 1-5' } }),
  schedule('sweep', 'Flaky test sweep', { status: 'paused', status_reason: 'unknown_run', control_session_id: 'playwright', trigger: { kind: 'interval', every_ms: 6 * 3_600_000, anchor_at: '2026-12-01T00:00:00.000Z' } }),
  schedule('notes', 'Release notes draft', { status: 'completed', trigger: { kind: 'once', at: '2026-12-11T15:00:00.000Z' } }),
  schedule('old', 'Stale branch cleanup', { status: 'archived', archived_at: '2026-12-02T00:00:00.000Z' }),
];
if (params.get('caps') === 'mock') {
  configureAutomationsApi(createMockAutomationsApi({ schedules: schedules as unknown as Schedule[] }));
}
const run = (id: string, hoursAgo: number, status: string, summary: string | null, extra: Record<string, unknown> = {}) => ({
  id, schedule_id: 'nightly', trigger_kind: 'scheduled', scheduled_for: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), status,
  execution_mode: 'bound_session', target_session_id: 'inbox-session', fork_anchor: null, turn_id: `turn-${id}`, missed_count: 0, missed_from: null,
  missed_until: null, resolved_config: null, summary, error_code: status === 'failed' ? 'TURN_FAILED' : null, error_message: null,
  created_at: '2026-12-01T00:00:00.000Z', started_at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
  finished_at: new Date(Date.now() - hoursAgo * 3_600_000 + 14 * 60_000).toISOString(), updated_at: '2026-12-01T00:00:00.000Z', revision: 1, ...extra,
});
const runs = [run('r1', 10, 'succeeded', '212 passed'), run('r2', 34, 'succeeded', '212 passed', { trigger_kind: 'manual' }),
  run('r3', 106, 'failed', '1 failed: checkout.spec.ts (WebKit)'), run('r4', 130, 'failed', null, { error_code: null, error_message: 'host_restarted_during_execution' })];
let socket: HarnessSocket | null = null;
const connectors = automations || params.has('connectors') || ['full', 'sessions'].includes(params.get('bots6') ?? '') ? seedConnectors(params.get('connectors'), frame => socket?.tell(frame)) : null;
if (connectors?.agents) {
  // The bots run on two of its agents; `agents-old`: somebody had switched servers off for them.
  const was: Record<string, string[]> = params.get('connectors') === 'agents-old' ? { inbox: ['browser-use'], review: ['browser-use', 'notes', 'tracker'] } : {};
  for (const bot of bots) Object.assign(bot, { agentId: bot.id === 'review' ? 'ag-codex' : 'ag-claude', mcpOptOuts: was[bot.id] ?? [] });
}
if (params.get('filter')) localStorage.setItem('gian.conversations.filter', params.get('filter')!);
else localStorage.removeItem('gian.conversations.filter');
const workspace = { id: 'acme', name: 'acme-web', path: '/Users/owner/Code/acme-web', sort_order: 0, hidden: 0, pinned: 0,
  created_at: '2026-12-08T08:00:00.000Z', updated_at: '2026-12-08T08:00:00.000Z' };
const sync = stateSyncFixture();
sync.config.locale = 'en';
(sync.config as { theme: string }).theme = theme;
// The app's own default text size, not the test fixture's: `&chatPx=` picks another.
sync.config.chat_font_size = Number(params.get('chatPx') ?? DEFAULT_CHAT_FONT_SIZE);
// v0.8.2 WS-6a: `&lightskin`, `&darkskin`, `&mode`, `&trans`, `&op`, `&glass=mac` (acceptance/skins-seed.ts).
seedSkins(params, sync.config);
// 0.8 lane B (S06): the rich IM scene has the Settings › Chat language pair set up (I7).
if (imRich) sync.config.translation = { sending_language: 'en', reading_language: 'fr', agent_id: 'gian:openai-translation', model: 'gpt-5-mini' };
const folders = params.get('folders') === '1';
const infraWorkspace = { ...workspace, id: 'infra', name: 'infra', path: '/Users/owner/Code/infra', sort_order: 1 };
sync.workspaces = folders ? [workspace, infraWorkspace] : [workspace];
if (folders) {
  updateV08Prefs(prefs => ({ ...prefs, defaultWorkspace: '/Users/owner/Workspace', pinnedFolders: ['/Users/owner/Design/0.8 mockups'] }));
  localStorage.setItem('gian.v08.recentFolders', JSON.stringify(['/Users/owner/Downloads']));
} else {
  localStorage.removeItem('gian.v08.recentFolders');
}
sync.sessions = [
  sessionContractFixture({ id: 'cart', name: 'Refactor the cart store', workspace_id: 'acme', executor: 'codex', updated_at: '2026-12-08T09:40:00.000Z', ...(composerState === 'running' && { status: 'running' as const }),
    ...((params.get('unreadsession') === '1' || (talkAll && talkAll !== 'bubbles')) && { unread: 1 as const, first_unread_event_id: talkAll ? TALK_NEW : 'cart-a1' }),
    ...(params.get('agentgone') === '1' && { agent_id: 'gone', agent_name: 'Codex (old)' }) }),
  sessionContractFixture({ id: 'playwright', name: 'Upgrade Playwright', workspace_id: 'acme', executor: 'claude', updated_at: '2026-12-08T08:40:00.000Z' }),
];
manyNames.forEach((name, index) => sync.sessions.push(sessionContractFixture({ id: `many-${index}`, name: `Tidy up ${name}`, workspace_id: 'acme', executor: index % 2 ? 'codex' : 'claude', updated_at: '2026-12-08T06:00:00.000Z', ...(index % 9 === 4 ? { unread: 1 } : index === 7 ? { status: 'running' } : {}) })));
if (busySidebar) {
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
  sync.workspaces.push({ ...workspace, id: 'docs', name: 'docs-site', path: '/tmp/docs-site', sort_order: 1 });
  sync.sessions.push(sessionContractFixture({ id: 'inbox-session', name: 'Inbox', workspace_id: 'acme', executor: 'claude', updated_at: minutesAgo(3) }));
  const workerNames = ['Fix flaky checkout test', 'Bisect the cart regression', 'Draft release notes', 'Update the e2e snapshots', 'Check the WebKit run', 'Triage #1190', 'Port the docs search'];
  workerNames.forEach((name, i) => sync.sessions.push(sessionContractFixture({ id: `worker-${i}`, name, workspace_id: 'acme', executor: i % 2 ? 'codex' : 'claude',
    type: 'subtask', task_id: 't-inbox', status: i < 2 ? 'running' : 'done', updated_at: minutesAgo(5 + i * 7) } as Parameters<typeof sessionContractFixture>[0])));
  const chats: Array<[string, string, Record<string, unknown>]> = [
    ['ship', 'Ship the 0.8 beta checklist', { status: 'pending' }],
    ['answer', 'Why is checkout slow on Safari?', { unread: 1 }],
    // Set aside before 0.8.5: they stand in the list like any other.
    ['flags', 'Clean up feature flags', { later_at: minutesAgo(90) }],
    ['bundle', 'Shrink the vendor bundle', { later_at: minutesAgo(30) }],
    ['types', 'Tighten the API types', { status: 'running' }],
    ['ci', 'Speed up CI caching', {}], ['i18n', 'Extract the remaining strings', {}], ['a11y', 'Fix focus rings in dialogs', {}],
    ['logs', 'Quieter server logs', {}],
  ];
  chats.forEach(([id, name, extra], i) => sync.sessions.push(sessionContractFixture({ id, name, workspace_id: 'acme', executor: i % 3 ? 'codex' : 'claude',
    updated_at: minutesAgo(12 + i * 11), ...extra } as Parameters<typeof sessionContractFixture>[0])));
  [['docs-nav', 'Rework the docs nav'], ['docs-search', 'Docs search ranking', { unread: 1 }], ['docs-404', 'Fix broken links']].forEach(([id, name, extra], i) =>
    sync.sessions.push(sessionContractFixture({ id: id as string, name: name as string, workspace_id: 'docs', executor: 'claude', updated_at: minutesAgo(40 + i * 30), ...(extra as object ?? {}) } as Parameters<typeof sessionContractFixture>[0])));
  // The pending approval the Needs you row decides (state_sync carries it).
  const shipApproval = { id: 'apr-ship', session_id: 'ship', turn_id: 'turn-ship', turn_number: 1, category: 'command', title: 'Bash',
    command: 'git push origin release/0.8', reason: null, status: 'pending', native_options: [], resolved_by: null, resolved_at: null, created_at: minutesAgo(2) };
  sync.approvals.push(shipApproval as unknown as (typeof sync.approvals)[number]);
  upsertPendingApproval(shipApproval as unknown as Parameters<typeof upsertPendingApproval>[0]);
}
if (botSession) {
  sync.sessions.push(sessionContractFixture({ id: 'inbox-session', name: 'Inbox', workspace_id: 'acme', executor: 'claude', updated_at: '2026-12-08T07:00:00.000Z',
    model: 'claude-opus', thinking_effort: 'high', approval_mode: 'ask' } as Parameters<typeof sessionContractFixture>[0]));
}
// v0.8.2 WS-6b (acceptance/bots-seed.ts).
const botsSeed = botsSeedScenario(params.get('bots6'));
const factsSeed = setUpFactsSeed(params.get('facts'));
if (botsSeed) applyBotsSeed(botsSeed, bots as unknown as Parameters<typeof applyBotsSeed>[1], sync);
if (params.get('botpane')) localStorage.setItem('gian.pane.width.panel-side-bot', params.get('botpane')!);
if (params.get('sidebarw')) localStorage.setItem('gian.ide.layout.v1', JSON.stringify({ sidebar: { width: Number(params.get('sidebarw')) } }));
setUpNativeBrowserSeed(params);
setUpBrowserAgentsSeed(params);
const botWork = setUpBotWorkSeed(params, bots as unknown as Parameters<typeof setUpBotWorkSeed>[1], sync, frame => socket?.tell(frame));
if (params.get('guide') === '1') localStorage.removeItem('gian.gettingStarted.hidden');
else localStorage.setItem('gian.gettingStarted.hidden', '1');
const agentsSeed = params.get('agents');
// `&slack=<scenario>` (WS-3d): the Slack Bridge fixture adapter; its request log (with each caller's stack) is `window.__slackBridgeNetLog`.
const slackHost = params.get('slack') ? createSlackBridgeFakeHost({ scenario: params.get('slack'), hang: params.get('slackhang'), bind: params.get('slackbind'), onboarding: params.get('slackonboarding'), manage: params.get('slackmanage'), warning: params.get('slackwarning'), left: params.get('slackleft') }) : null;
// v0.8.6: `&slackchannel=<what Slack refuses>`, #Build and Inbox in Slack: see acceptance/channel-slack-seed.ts.
const channelSlack = setUpChannelSlackSeed(params.get('slackchannel'), slackHost, { bots, tell: frame => socket?.tell(frame) });
if (slackHost) (window as unknown as { __slackBridgeNetLog?: unknown }).__slackBridgeNetLog = slackHost.requests;
// `&proxies=<scenario>` / `&agentstate=v3|v6` (0.8.2 WS-4a): see acceptance/proxies-seed.ts.
const proxiesSeed = setUpProxiesSeed(params, agentsSeed);
const signedOut = params.get('auth') === 'signedout';
// `&nine=in|out` (0.8.6): the nine official Agents, as the Host sends them.
const nineSeed = setUpNineSeed(params.get('nine'), sync.sessions);
// `&delegation=<scenario>` (v0.8.8): see acceptance/delegation-seed.ts.
const delegationSeed = setUpDelegationSeed(params.get('delegation'));
// `&looks=1` (S09): an uploaded image for Inbox, a Letter look for Review, and
// the owner's profile (name + Letter colour) — one look on every surface.
if (params.get('looks') === '1') {
  const robot = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffb47c"/><stop offset="1" stop-color="#b8487e"/></linearGradient></defs><rect width="64" height="64" fill="url(#g)"/><rect x="15" y="21" width="34" height="27" rx="10" fill="#fff5ea"/><circle cx="25.5" cy="34" r="3.6" fill="#3a2747"/><circle cx="38.5" cy="34" r="3.6" fill="#3a2747"/><rect x="30" y="12" width="4" height="9" rx="2" fill="#fff5ea"/></svg>')}`;
  storeBotLook('inbox', { kind: 'image', dataUrl: robot, color: 'rose' });
  storeBotLook('review', { kind: 'letter', color: 'citron' });
  updateV08Prefs(prefs => ({ ...prefs, owner: { name: 'Sam Rivera', avatar: { kind: 'letter', color: 'moss' } } }));
}
localStorage.setItem('gian.messages.open', JSON.stringify(['repo:acme']));

// `&panels=1` (0.8 M9 / Rev 3–5): the cart Session's tree has files,
// working changes and history, and one Side Chat; Preview starts empty.
// `&nongit=1` makes that tree a plain folder (no branch).
const panels = params.get('panels') === '1';
const nonGit = params.get('nongit') === '1';
const panelTree = {
  id: 'ws:acme', kind: 'workspace', label: 'acme-web', path: '/Users/owner/Code/acme-web', branch: nonGit ? null : 'feat/cart-store',
  workspace_id: 'acme', workspace_name: 'acme-web', session_id: null, session_name: null,
};
const panelDirs: Record<string, Array<{ name: string; type: 'dir' | 'file'; path: string }>> = {
  '': [
    { name: 'src', type: 'dir', path: 'src' },
    { name: 'test', type: 'dir', path: 'test' },
    { name: 'package.json', type: 'file', path: 'package.json' },
    { name: 'README.md', type: 'file', path: 'README.md' },
  ],
  src: [
    { name: 'cart', type: 'dir', path: 'src/cart' },
    { name: 'app.tsx', type: 'file', path: 'src/app.tsx' },
  ],
  'src/cart': [
    { name: 'store.ts', type: 'file', path: 'src/cart/store.ts' },
    { name: 'selectors.ts', type: 'file', path: 'src/cart/selectors.ts' },
  ],
  test: [{ name: 'cart.test.ts', type: 'file', path: 'test/cart.test.ts' }],
};
const panelFiles: Record<string, string> = {
  'src/cart/store.ts': [
    "import { createStore } from '../lib/store';",
    '',
    'export interface CartLine { sku: string; qty: number; price: number }',
    '',
    'export const cart = createStore({ lines: [] as CartLine[] }, {',
    '  add(state, line: CartLine) {',
    '    const existing = state.lines.find(entry => entry.sku === line.sku);',
    '    if (existing) existing.qty += line.qty;',
    '    else state.lines.push(line);',
    '  },',
    '  remove(state, sku: string) {',
    '    state.lines = state.lines.filter(entry => entry.sku !== sku);',
    '  },',
    '});',
    '',
  ].join('\n'),
  'src/cart/selectors.ts': "export const total = (lines: { qty: number; price: number }[]) =>\n  lines.reduce((sum, line) => sum + line.qty * line.price, 0);\n",
  'README.md': '# acme-web\n\nStorefront for Acme.\n',
};
const author = { name: 'Owner', email: 'owner@example.invalid' };
const commit = (sha: string, subject: string, at: string) => ({
  sha, parents: [], author, authoredAt: at, committedAt: at, subject, bodyPreview: '', refs: [], isMerge: false, isRoot: false,
});
const panelHistory = [
  commit('a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', 'Move cart lines into a store', '2026-12-08T09:20:00.000Z'),
  commit('b2c3d4e5f60718293a4b5c6d7e8f901234567890', 'Add cart selectors', '2026-12-07T16:05:00.000Z'),
  commit('c3d4e5f60718293a4b5c6d7e8f90123456789012', 'Upgrade Playwright to 1.49', '2026-12-06T11:42:00.000Z'),
];
if (panels) {
  const preview = params.get('preview');
  if (preview === 'file') {
    localStorage.setItem('gian.v08.preview', JSON.stringify({
      tabs: [
        { id: 'file:ws:acme:README.md', ref: { kind: 'file', workingTreeId: 'ws:acme', path: 'README.md' }, ephemeral: false },
        { id: 'sidechat:sc-panels', ref: { kind: 'sidechat', sideChatId: 'sc-panels', parentSessionId: 'cart' }, ephemeral: false },
        { id: 'file:ws:acme:src/cart/store.ts', ref: { kind: 'file', workingTreeId: 'ws:acme', path: 'src/cart/store.ts' }, ephemeral: true },
      ],
      activeId: 'file:ws:acme:src/cart/store.ts',
    }));
  } else if (preview === 'sidechat') {
    localStorage.setItem('gian.v08.preview', JSON.stringify({
      tabs: [{ id: 'sidechat:sc-panels', ref: { kind: 'sidechat', sideChatId: 'sc-panels', parentSessionId: 'cart' }, ephemeral: false }],
      activeId: 'sidechat:sc-panels',
    }));
  } else {
    localStorage.removeItem('gian.v08.preview');
  }
} else {
  localStorage.removeItem('gian.v08.preview');
}
if (panels) {
  (sync as unknown as { sidechats: unknown[] }).sidechats = [{
    id: 'sc-panels', parent_session_id: 'cart', ordinal: 1, name: 'Why a store?', stream_id: 'stream-sc-panels',
    state: 'idle', status: 'open', anchor: { type: 'empty' }, session_config: {}, last_error: null, uncertain_turn_id: null,
    events: [], user_inputs: [], created_at: '2026-12-08T09:30:00.000Z', updated_at: '2026-12-08T09:30:00.000Z',
    ...(talkAll === 'side' && sideTalk()),
  }];
}

// The home folder of Files and of the folder bar (v0.8.4). `&files=old` plays a
// Host without local folders, `=browser` a browser instead of the desktop app,
// `=denied` a Documents that macOS keeps closed, `=big` a folder of 10,000 files.
const localFiles = fakeLocalFiles(OWNER_HOME());
const filesMode = params.get('files');
if (filesMode === 'old' || filesMode === 'browser') localFiles.mode = filesMode;
if (filesMode === 'denied') localFiles.files.Documents = { denied: true };
if (filesMode === 'big') localFiles.files.Archive = Object.fromEntries(Array.from({ length: 10_000 }, (_, index) => [`scan ${index + 1}.txt`, '']));
if (many) localFiles.files.Weekly = Object.fromEntries(manyNames.map((name, index) => [`${String(index + 1).padStart(2, '0')} ${name}.md`, `# ${name}\n\n${'- One thing we agreed on\n'.repeat(40)}`]));
(window as unknown as { localFiles: typeof localFiles }).localFiles = localFiles;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (slackHost) {
    const answer = slackHost.handle(url, init, new Error().stack);
    if (answer) return answer.then(result => json(result.body, result.status));
  }
  const counted = await botWork?.respond(url, init);
  if (counted) return counted;
  const local = localFiles.respond(url, init?.signal);
  if (local) return local.then(({ status, body }) => json(body, status));
  if (url.startsWith('/api/files/content?')) {
    const content = fakeText(localFiles, new URL(url, location.origin).searchParams.get('path') ?? '');
    return content === null ? json({ error: 'not found' }, 404) : json({ content, size: content.length });
  }
  const delegated = delegationSeed?.respond(url, init);
  if (delegated) return delegated;
  const nine = nineSeed?.respond(url, init, bots);
  if (nine) return nine;
  const proxied = proxiesSeed?.respond(url, init);
  if (proxied) return proxied;
  const facts = factsSeed?.respond(url, init);
  if (facts) return facts;
  // v0.8.4 WS-B1: `&groups=1` plays a Host with group channels (the @ picker
  // and the other group controls show).
  const manyCursor = /^\/api\/pa\/channels\?cursor=many-(\d+)$/.exec(url)?.[1];
  if (many && manyCursor) return json(manyPage(Number(manyCursor)));
  if (params.get('groups') === '1' && url === '/api/pa/group-settings') return json({ botExchangeCap: 3 });
  const history = historySeed?.(url, init);
  if (history) return history.then(({ status, body, text }) => (text === undefined ? json(body, status) : new Response(text, { status })));
  const inSlack = channelSlack?.respond(url, init);
  if (inSlack) return json(inSlack.body, inSlack.status);
  const joining = membersSeed?.respond(url, init);
  if (joining) return json(joining.body, joining.status);
  if (b2 && url === '/api/pa/remote-bots') return json({ items: [] });
  if (b2 && url === '/api/remote/settings') return json({ devices: [] });
  if (agentsSeed) {
    const seeded = agentsSeedResponse(agentsSeed, url, init);
    if (seeded) return typeof seeded.body === 'string'
      ? new Response(seeded.body, { status: seeded.status ?? 200, headers: { 'content-type': 'text/markdown' } })
      : json(seeded.body, seeded.status);
  }
  if (signedOut && url === '/api/auth/me') return json({ error: 'Sign in required' }, 401);
  if (botsSeed) {
    const seeded = botsSeedResponse(botsSeed, url, init, bots as unknown as Parameters<typeof botsSeedResponse>[3], sync.sessions);
    if (seeded) return seeded instanceof Promise ? seeded : json(seeded.body, seeded.status);
  }
  if (slackBot && url === '/api/pa/remote-bots') {
    return json({ items: [{ memberId: SLACK_BOT_ID, environmentId: 'slack', environmentName: 'Slack', remoteBotId: SLACK_BOT_ID, name: 'Deploy Bot',
      icon: 'bot', color: 'plum', connected: true, allowExternalChannels: true, status: 'online', avatarUrl: SLACK_AVATAR, canDm: true }] });
  }
  if (connectors?.agents && /^\/api\/agents(\?|$)/.test(url) && (init?.method ?? 'GET') === 'GET') return json({ agents: agentsOf(connectors) });
  if (url === '/api/pa/bots') return json({ bots, agents: connectors?.agents ? connectors.agents.map(agent => ({ ...agent, canRunBots: 'yes' })) : botCfg ? [
    { id: 'claude', name: 'Claude Code', canRunBots: 'yes' }, { id: 'codex', name: 'Codex', canRunBots: 'yes' },
    { id: 'gemini', name: 'Gemini CLI', canRunBots: 'yes' }, { id: 'plain', name: 'Plain shell agent', canRunBots: 'no' },
  ] : [], enabled: true });
  if (botCfg === 'switch' || botCfg === 'waits') {
    if (url === '/api/capabilities') return json({ features: { agentLaunch: true, themeSkins: true, agentSwitch: true } });
    const inbox = bots[0] as { agentId: string; pendingAgentId?: string };
    if (url === '/api/pa/bots/inbox' && init?.method === 'PATCH') {
      const { agentId } = JSON.parse(String(init.body)) as { agentId: string };
      Object.assign(inbox, { agentId, pendingAgentId: agentId === 'claude' ? undefined : agentId });
      return json({ bot: inbox, agentId, effective: 'next-turn' });
    }
    if (url === '/api/pa/bots/inbox') return json({ bot: inbox, workItems: [], workers: [], asks: [], events: inbox.pendingAgentId ? [
      { id: 'held-1', botId: 'inbox', kind: 'message', source: 'user', turnSource: 'dm', createdAt: Date.now(), key: 'web-held', state: 'held_retry', delivery: 'pending', seenAt: null,
        payload: { state: 'pending', wait_for_idle: true, delivery_state: 'held_retry', client_key: 'web-held', text: 'And check the release notes before you publish.' } },
    ] : [] });
  }
  if (botCfg && url === '/api/pa/bots/inbox/activity') {
    const day = 86_400_000;
    const at = (daysAgo: number, hour: number, minute = 0) => { const d = new Date(Date.now() - daysAgo * day); d.setHours(hour, minute, 0, 0); return d.getTime(); };
    const done = (id: string, title: string, finishedAt: number, extra: Record<string, unknown> = {}) => ({ id, botId: 'inbox', title, goal: '', state: 'done',
      startedAt: finishedAt - 3_600_000, updatedAt: finishedAt, finishedAt, startedBy: 'owner', currentStep: null, workers: { active: 0, total: 0 },
      openAsks: 0, outcome: null, historySessionId: null, ...extra });
    return json({ botId: 'inbox', activity: 'idle', counts: { working: 0, needsYou: 0, watching: 0 }, needsYou: [], working: [], watching: [], done: [
      done('d1', 'Bump Playwright to 1.59', at(0, 10, 14), { workers: { active: 0, total: 1 }, outcome: { summary: '212 e2e tests pass', artifacts: {} } }),
      done('d2', 'Nightly e2e', at(0, 2), { startedBy: 'automation', outcome: { summary: '212 passed', artifacts: {} } }),
      done('d3', 'Release branch audit', at(1, 16, 40), { workers: { active: 0, total: 2 } }),
      done('d4', 'Upgrade Node to 24', at(1, 13, 12), { state: 'failed', outcome: { summary: 'native module build', artifacts: {} } }),
      done('d5', 'Triage flaky WebKit run', at(3, 9, 30), { startedBy: 'connector' }),
    ], memoryUpdatedAt: 1, context: null });
  }
  if (botCfg && url === '/api/pa/bots/inbox/memory') {
    return json({ dir: '/Users/owner/.gian/bots/inbox/memory', files: ['MEMORY.md', 'journal/2026-12-13.md', 'journal/2026-12-12.md', 'journal/2026-12-11.md',
      'notes/release-checklist.md', 'notes/webkit.md'].map(path => ({ path, size: 400, modifiedAt: 1 })) });
  }
  if (botCfg && url.startsWith('/api/pa/bots/inbox/memory/file')) {
    const path = new URL(url, 'http://h').searchParams.get('path') ?? 'MEMORY.md';
    return json({ path, modifiedAt: 1, content: path === 'MEMORY.md'
      ? '# Inbox\n- Owns acme-web releases and the e2e suite.\n- Never change e2e timeouts; fix waits instead.\n- Safari runs need --project=webkit.\n\n## People\n- You prefer short status updates in #release.'
      : `# ${path}\n- Notes for ${path}.` });
  }
  if (url === '/api/mcp/agent-permissions' && params.get('connectors') === 'agents-loading') return new Promise(() => undefined);
  if (url === '/api/mcp/agent-permissions' && params.get('connectors') === 'agents-failed') return json({ error: 'failed to load MCP permissions' }, 500);
  const connected = connectors?.respond(url, init);
  if (connected) {
    // `&slow=1`: long enough to see that something is on its way.
    if (params.get('slow') === '1' && init?.method === 'POST') await new Promise(resolve => setTimeout(resolve, 4000));
    return json(connected.body, connected.status);
  }
  if (automations) {
    if (url.startsWith('/api/schedules?')) return json({ schedules, next_cursor: null });
    const runsMatch = /^\/api\/schedules\/([^/?]+)\/runs/.exec(url);
    if (runsMatch) return json({ runs: runsMatch[1] === 'nightly' ? runs : [], next_cursor: null });
    const one = /^\/api\/schedules\/([^/?]+)$/.exec(url);
    if (one && (init?.method ?? 'GET') === 'GET') return json(schedules.find(entry => entry.id === one[1]) ?? { error: { code: 'NOT_FOUND', message: 'Not found' } }, 200);
  }
  if (url.startsWith('/api/pa/decisions/') && answerFails) return json({ error: 'The Worker went offline before your answer arrived.' }, 409);
  if (composerState && /^\/api\/(sessions\/cart|proxy\/codex)\/slash/.test(url)) return json({ commands: cartCommands });
  if ((botSession || composerState) && /^\/api\/(sessions|pa\/channels)\/[^/]+\/attachments$/.test(url) && init?.method === 'POST') {
    const file = (init.body as FormData).get('file') as File;
    if (file.name.startsWith('slow')) return new Promise<Response>(() => undefined);
    if (file.name.startsWith('broken')) return json({ error: { code: 'TOO_LARGE', message: 'This file is too large.' } }, 413);
    return json({ path: `/Users/owner/Library/Application Support/Gian/attachments/inbox/${file.name}`, name: file.name, size: file.size, mime: file.type });
  }
  if (url.startsWith('/api/pa/channels') || url.startsWith('/api/pa/bots/') || url.startsWith('/api/pa/followed-threads') || url.startsWith('/api/pa/decisions/')) {
    if (failSends && init?.method === 'POST') return json({ error: 'Host unavailable' }, 503);
    if (hangSends && init?.method === 'POST' && url.startsWith('/api/pa/channels/')) {
      hangSeen += 1;
      if (hangSeen === 1) return json({ error: 'Host unavailable' }, 503);
      return new Promise<Response>(() => undefined);
    }
    const room = manyChannel.exec(url)?.[1];
    if (host && room) {
      const answer = await host.fn(url.replace(room, 'build'), init);
      return new Response((await answer.text()).replace(/"build(-epoch)?"/g, `"${room}$1"`), { status: answer.status, headers: answer.headers });
    }
    return host ? host.fn(input, init) : json({ error: 'Not found' }, 404);
  }
  if (talkAll && /^\/api\/sessions\/cart\/events/.test(url)) return json(talkAll === 'bubbles' ? bubbleEvents('cart') : talkEvents('cart', talkAll === 'long' ? 20 : 1));
  if (panels && /^\/api\/sessions\/[^/]+\/events/.test(url)) return json([]);
  if (botTurns && /^\/api\/sessions\/inbox-session\/events/.test(url)) {
    const start = Date.now() - 6 * 3_600_000;
    const turns: Array<[string, Record<string, unknown>, string]> = [
      ['Can you check why checkout fails on Safari?', { origin: { kind: 'dm', eventId: 'ev-1' } }, 'Looking into it — I’ll start a Worker on the WebKit run.'],
      ['@Inbox the release branch is red again', { origin: { kind: 'channel', channelName: 'release', entryId: 'entry-12' } }, 'On it. The failure is in checkout.spec.ts.'],
      ['Is it the same iframe timing issue?', { origin: { kind: 'thread', channelName: 'release', entryId: 'entry-14' } }, 'Yes — same race; the fix waits for the iframe’s ready message.'],
      ['Run the full e2e suite and post a summary to #release.', { scheduled_task: { schedule_id: 'nightly', run_id: 'run-81', schedule_name: 'Nightly e2e' } }, '212 passed, 1 flaky (WebKit) — summary posted.'],
      ['Build failed on main (#4821).', { origin: { kind: 'connector', name: 'CI webhooks', eventId: 'ev-30' } }, 'It’s the Node 24 native module; I opened a fix.'],
      ['Draft the 0.8 release notes from the merged PRs.', { origin: { kind: 'workbench', eventId: 'ev-41' } }, 'Drafted in notes/release-0.8.md.'],
      ['(older message, no origin recorded)', {}, 'Done.'],
    ];
    return json(turns.flatMap(([text, extra, answer], index) => [
      { session_id: 'inbox-session', turn: index + 1, call_id: `u${index}`, event: 'user_message', ts: start + index * 40 * 60_000, data: { text, ...extra } },
      { session_id: 'inbox-session', turn: index + 1, call_id: `a${index}`, event: 'assistant_text', ts: start + index * 40 * 60_000 + 30_000, data: { text: answer, itemId: `a${index}` } },
    ]));
  }
  if ((botSession && url.startsWith('/api/proxy/claude/')) || ((panels || botsSeed) && /^\/api\/proxy\/(claude|codex)\//.test(url))) {
    const models = [
      { id: 'claude-opus', model: 'claude-opus', displayName: 'Claude Opus', description: 'Most capable', hidden: false, isDefault: true, defaultEffort: 'high', supportedEfforts: ['low', 'medium', 'high', 'max'] },
      { id: 'claude-sonnet', model: 'claude-sonnet', displayName: 'Claude Sonnet', description: 'Fast and capable', hidden: false, isDefault: false, defaultEffort: 'medium', supportedEfforts: ['low', 'medium', 'high'] },
    ];
    return url.includes('/models') ? json({ models }) : json({ models, modes: [], slashCommands: [], capabilities: composerState ? { 'turn.steer': {} } : {} });
  }
  if (url === '/api/auth/me') return json({ user: 'owner' });
  if (url === '/api/auth/ws-token') return json({ token: 'harness' });
  if (url === '/api/settings') return json(init?.method === 'PATCH' ? Object.assign(sync, { config: patchSettings(sync.config, JSON.parse(String(init.body))) }).config : sync.config);
  if (url.startsWith('/api/agents')) return json({ agents: [] });
  if (url === '/api/apps') return json({ apps: [] });
  if (url === '/api/workspaces') return json(sync.workspaces);
  if (url === '/api/sessions') return json(sync.sessions);
  if (url === '/api/sessions?archived=true') return json([
    { id: 'old-search', name: 'Search index spike', workspace_id: 'acme', executor: 'claude', updated_at: '2026-12-01T09:20:00.000Z' },
    { id: 'old-icons', name: 'Replace the icon font with single drawings', workspace_id: 'acme', executor: 'codex', updated_at: '2026-11-28T16:05:00.000Z' },
    { id: 'old-typos', name: 'Typos in the first steps', workspace_id: 'docs', executor: 'claude', updated_at: '2026-11-21T11:40:00.000Z' },
  ].map(one => ({ ...sessionContractFixture(one), archived: 1 })));
  if (panels) {
    const path = new URL(url, location.origin);
    if (path.pathname === '/api/working_trees') return json([panelTree]);
    const wt = /^\/api\/working_trees\/([^/]+)\/([a-z]+)(?:\/.*)?$/.exec(path.pathname);
    if (wt && decodeURIComponent(wt[1]!) === 'ws:acme') {
      const op = wt[2];
      const at = path.searchParams.get('path') ?? '';
      if (op === 'tree') return json(panelDirs[at] ?? []);
      if (op === 'files') return json({ files: Object.values(panelDirs).flat().filter(entry => entry.type === 'file').map(entry => entry.path) });
      if (op === 'file' && (init?.method ?? 'GET') === 'GET') {
        const content = panelFiles[at] ?? '';
        return json({ content, size: content.length, sha256: 'harness' });
      }
      if (nonGit) return json({ error: { code: 'not_a_git_repository', message: 'Not a Git repository' } }, 409);
      if (op === 'changed') return json([
        { path: 'src/cart/store.ts', kind: 'update', staged: false, added: 14, removed: 6 },
        { path: 'src/cart/selectors.ts', kind: 'create', staged: false, added: 3, removed: 0 },
        { path: 'src/legacy-cart.ts', kind: 'delete', staged: false, added: 0, removed: 42 },
      ]);
      // A commit's detail, reachability and per-file diff (S13: commits open in Preview).
      const historySha = /\/history\/([0-9a-f]{7,40})(\/[a-z-]+)?$/.exec(path.pathname);
      if (op === 'history' && historySha) {
        const found = panelHistory.find(entry => entry.sha === historySha[1]) ?? panelHistory[0]!;
        if (historySha[2] === '/reachability') return json({ sha: found.sha, reachable: true });
        if (historySha[2]) {
          const file = path.searchParams.get('path') ?? 'src/cart/selectors.ts';
          return json({ sha: found.sha, base: `${found.sha}^`, path: file, truncated: false,
            diff: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,2 +1,4 @@\n export const lines = (s) => s.cart.lines;\n+export const count = (s) => s.cart.lines.length;\n+export const total = (s) => s.cart.lines.reduce((n, l) => n + l.price, 0);\n` });
        }
        return json({ ...found, body: '', base: `${found.sha}^`, files: [
          { path: 'src/cart/selectors.ts', status: 'added', added: 12, removed: 0, binary: false },
          { path: 'src/cart/store.ts', status: 'modified', added: 4, removed: 2, binary: false },
        ] });
      }
      if (op === 'history') return json({
        items: panelHistory, nextCursor: null, snapshot: 'harness', currentRef: 'refs/heads/feat/cart-store',
        headSha: panelHistory[0]!.sha, selectedRef: 'HEAD', availableRefs: [], availableAuthors: [author],
      });
      if (op === 'branches') return json({ current: 'feat/cart-store', branches: ['feat/cart-store', 'main'] });
    }
  }
  if (url === '/api/tasks' || url === '/api/working_trees') return json([]);
  // An open chat reads its translation state (under the transcript) and the
  // bot job list; without them the transcript printed "Error: Not served by
  // the harness" in the panels shots (0.8 M8). Translation off, no jobs.
  if (/^\/api\/sessions\/[^/]+\/translation\/state$/.test(url) && (init?.method ?? 'GET') === 'GET') {
    return json({ enabled: false, revision: 0, configRevision: 0, preferences: { ...DEFAULT_TRANSLATION_PREFERENCES }, results: [], automatic: {} });
  }
  if (url === '/api/pa/jobs') return json({ jobs: [] });
  // A short conversation for every Session without one of its own.
  const talk = /^\/api\/sessions\/([^/]+)\/events/.exec(url)?.[1];
  if (talk) return json(shortTalk(talk));
  return json({ error: 'Not served by the harness' }, 404);
}) as typeof fetch;

const TALKS: Record<string, Array<[string, string]>> = {
  cart: [
    ['Move the cart lines into one store.', 'Done. `store.ts` now holds the lines, and `selectors.ts` the count and the total.'],
    ['Does anything still read the old file?', 'Nothing does, so I deleted `legacy-cart.ts`. All 46 cart tests pass.'],
  ],
  playwright: [
    ['Upgrade Playwright, and keep the snapshots as they are.', 'Upgraded. Two snapshots differ by one pixel in WebKit; I have not touched them.'],
    ['Show me those two first.', 'They are the checkout button and the empty cart. Both moved because of a new default font size.'],
  ],
};
function shortTalk(id: string) {
  const start = Date.parse('2026-12-08T09:00:00.000Z');
  return (TALKS[id] ?? [['Tidy this up, please.', 'Done. No behaviour changed, and the tests pass.']]).flatMap(([ask, answer], index) => [
    { id: `${id}-u${index}`, session_id: id, turn: index + 1, call_id: `u${index}`, event: 'user_message', ts: start + index * 600_000, data: { text: ask } },
    { id: `${id}-a${index}`, session_id: id, turn: index + 1, call_id: `a${index}`, event: 'assistant_text', ts: start + index * 600_000 + 60_000, data: { text: answer, itemId: `a${index}` } },
  ]);
}

/** Signs in and sends the state sync; swallows everything else. */
class HarnessSocket extends EventTarget {
  static readonly CONNECTING = 0; static readonly OPEN = 1; static readonly CLOSING = 2; static readonly CLOSED = 3;
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  constructor(readonly url: string) {
    super();
    socket = this;
    setTimeout(() => { this.readyState = 1; this.fire('open', new Event('open')); }, 10);
  }
  private fire(type: string, ev: Event) {
    (this as unknown as Record<string, ((ev: Event) => void) | null>)[`on${type}`]?.(ev);
    this.dispatchEvent(ev);
  }
  private deliver(payload: unknown) {
    setTimeout(() => this.fire('message', new MessageEvent('message', { data: JSON.stringify(payload) })), 0);
  }
  /** Something the Host says by itself. */
  tell(frame: unknown) { this.deliver(frame); }
  send(data: string) {
    const frame = JSON.parse(data) as { type?: string; request_id?: string };
    if (frame.type === 'auth') { this.deliver({ type: 'auth_ok', user: 'owner' }); this.deliver(sync); }
    if (frame.type === 'sidechat:resume' && talkAll === 'side') this.deliver({ type: 'operation:result', request_id: frame.request_id, ok: true });
    const screen = nineSeed && nineTerminal(frame);
    if (screen) this.deliver(screen);
    if (nineSeed) for (const answer of nineRefusal(frame)) this.deliver(answer);
  }
  close() { this.readyState = 3; }
}
(window as unknown as { WebSocket: unknown }).WebSocket = HarnessSocket;

setUpAnswersSeed(params, frame => socket?.tell(frame), sync.sessions);

if (params.get('toast') === '1') {
  setTimeout(() => {
    toast({ kind: 'success', message: 'Saved. New sessions use these defaults.', duration: 0 });
    toast({ kind: 'warning', message: 'The change may not have been applied. Check again in a moment.', duration: 0 });
    toast({ kind: 'error', title: 'Could not remove the connector', message: 'The Host refused the request (sample error).', duration: 0 });
  }, 1200);
}

if (params.get('controls') === '1') void import('./ui-controls.js').then(m => m.mountControls());
if (params.get('parts') === '1') void import('./ui-parts.js').then(m => m.mountParts());
if (params.get('statuses') === '1') void import('./ui-status.js').then(m => m.mountStatuses());
if (params.get('gallery') === '1') void import('./ui-gallery.js').then(m => m.mountGallery()); else
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <GianIconProvider>
      <App />
    </GianIconProvider>
  </StrictMode>,
);
