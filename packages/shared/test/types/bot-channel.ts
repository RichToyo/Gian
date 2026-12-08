import type { PaTaskSummary } from '../../src/bots.js';
import type { ChannelPage, MessageDestination, ThreadPage, ThreadReply } from '../../src/bot-channel.js';

type Assert<T extends true> = T;
type Excerpt = Extract<ChannelPage['items'][number], { kind: 'excerpt' }>;
type Result = Extract<ThreadPage['items'][number], { kind: 'result' }>;
type TerminalAttention = Assert<Excerpt['countsAsUnread'] | Result['countsAsUnread'] extends false ? true : false>;
type OwnerRoot = Assert<'owner' extends Extract<ChannelPage['items'][number], { kind: 'message' }>['author'] ? true : false>;
type NoNestedRoot = Assert<'summary' extends keyof ThreadReply ? false : true>;
type RequiredOrigin = Assert<ThreadReply['destination'] extends { scope: 'thread'; rootId: string } ? true : false>;
// @ts-expect-error A thread address always identifies its canonical root.
const incomplete: MessageDestination = { scope: 'thread', botId: 'release' };
// @ts-expect-error A terminal excerpt always links to the canonical result.
const missingLink: Pick<Excerpt, 'originEntryId' | 'originRootId'> = { originRootId: 'job' };

type QuestionRoot = Assert<Extract<ThreadPage['root'], { kind: 'question' }> extends { summary: { replyCount: number } } ? true : false>;
type JobFocus = NonNullable<PaTaskSummary['focus']>;
type JobStatusLink = Assert<JobFocus extends { kind: 'job'; rootId: string } ? true : false>;
