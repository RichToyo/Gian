/**
 * Workspace setup and Slack's refusals as a real Host says them (v0.8.6,
 * fixtures/slack-manage-host.json): the card's state for each thing, what is
 * missing, the check, and an update that isn't finished; and for a refusal what
 * it belongs to, why, and what helps.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { SlackBridgePrimaryTestResult, SlackBridgeStatus } from '../src/api.js';
import { EN as en } from '../src/i18n/en.js';
import type { Translate } from '../src/settings/slack-bridge/copy.js';
import { keepAppUpdate, readAppUpdate, tokensBehind, workspaceSetup } from '../src/settings/slack-bridge/setup-model.js';
import { isSettled, slackTrouble, slackWhy } from '../src/settings/slack-bridge/slack-words.js';
import { canManageApps, isLeftOver, managesSlack, ownSlackApp } from '../src/settings/slack-bridge/status-model.js';
import { answer, olderStatus, statusOf, warningIn } from './fixtures/slack-manage.js';

const words = en as Record<string, string>;
const t: Translate = key => { if (!(key in words)) throw new Error(`no words for ${key}`); return words[key]!; };
const later = new Date('2027-01-05T12:00:00Z');

beforeEach(() => { localStorage.clear(); });

describe('Workspace setup, from the Host’s status', () => {
  it('a first run: nothing is there, and the check waits for the pair', () => {
    const setup = workspaceSetup(statusOf('fresh'));
    expect(setup).toMatchObject({ manages: true, phase: 'first', missing: ['bot', 'app', 'user', 'pair', 'member'], check: { kind: 'blocked', by: 'app' } });
  });

  it('half done: only what the Host still misses is named', () => {
    expect(workspaceSetup(statusOf('half'))).toMatchObject({ phase: 'half', missing: ['bot', 'app', 'user'], things: { pair: 'saved', member: 'saved' } });
  });

  it('every token is there and the app is an old one: an update, whatever else is right', () => {
    const setup = workspaceSetup(statusOf('lacks'));
    expect(setup).toMatchObject({ phase: 'update', missing: [], check: { kind: 'lacks', appId: 'A0EXAMPLE1' } });
  });

  it('is done only with all five things and a check that found nothing', () => {
    expect(workspaceSetup(statusOf('running'))).toMatchObject({ phase: 'done', missing: [], check: { kind: 'complete' } });
    // Nobody has looked: that isn't "up to date".
    const unchecked = statusOf('running');
    unchecked.primaryManifestAudit = { appId: 'A0EXAMPLE1', missingCredentials: [], upgradeNeeded: false };
    expect(workspaceSetup(unchecked)).toMatchObject({ phase: 'unchecked', check: { kind: 'unchecked' } });
    // The Host counts no member ID.
    expect(workspaceSetup(statusOf('running', { ownerSlackUserId: '' }))).toMatchObject({ phase: 'half', missing: ['member'] });
  });

  it('a refused pair is a wrong token, one that ran out is renewed by Gian', () => {
    expect(workspaceSetup(statusOf('badPair'))).toMatchObject({ phase: 'broken', things: { pair: 'rejected' }, check: { kind: 'failed', code: 'invalid_auth' } });
    const pair = { configured: true, expires_at: Date.parse('2027-01-05T11:59:59Z') / 1000, last_rotated_at: 0 };
    expect(workspaceSetup(statusOf('running'), { pair, now: later })).toMatchObject({ phase: 'done', things: { pair: 'expired' } });
    expect(workspaceSetup(statusOf('running'), { pair: { ...pair, expires_at: pair.expires_at + 60 }, now: later }).things.pair).toBe('saved');
  });

  it('a test that finds one wrong token marks that one', () => {
    const setup = workspaceSetup(statusOf('running'), { test: answer('test.badUser') });
    expect(setup).toMatchObject({ phase: 'broken', things: { bot: 'saved', app: 'saved', user: 'rejected' } });
    expect(workspaceSetup(statusOf('running'), { test: answer('test.good') }).phase).toBe('done');
  });

  it('an update waits for somebody to install the app again, although the Host calls it right at once', () => {
    const update = { appId: 'A0EXAMPLE1', oauthUrl: 'https://api.slack.com/apps/A0EXAMPLE1/oauth' };
    expect(workspaceSetup(statusOf('afterUpdate')).check?.kind).toBe('complete');
    expect(workspaceSetup(statusOf('afterUpdate'), { update })).toMatchObject({ phase: 'waiting', check: { kind: 'waiting' } });
    // Another app by now: its update is of no interest.
    expect(workspaceSetup(statusOf('afterUpdate'), { update: { ...update, appId: 'A0EXAMPLE9' } }).phase).toBe('done');
    keepAppUpdate(update);
    expect(readAppUpdate()).toEqual(update);
    keepAppUpdate(null);
    expect(readAppUpdate()).toBeNull();
  });

  it('a Host that remembers it is believed, and what the app lacks by now comes first', () => {
    const waiting = { kind: 'waiting', appId: 'A0EXAMPLE1', oauthUrl: 'https://api.slack.com/apps/A0EXAMPLE1/oauth' };
    expect(workspaceSetup(statusOf('reinstall'))).toMatchObject({ phase: 'waiting', check: waiting });
    expect(workspaceSetup(statusOf('reinstalled')).phase).toBe('done');
    // Its own link, when it gave one for this app.
    const oauthUrl = 'https://api.slack.com/apps/A0EXAMPLE1/oauth?';
    expect(workspaceSetup(statusOf('reinstall'), { link: { appId: 'A0EXAMPLE1', oauthUrl } }).check).toEqual({ ...waiting, oauthUrl });
    expect(workspaceSetup(statusOf('reinstall'), { link: { appId: 'A0EXAMPLE9', oauthUrl } }).check).toEqual(waiting);
    // The page's own note counts only where the Host says nothing.
    const no = statusOf('reinstalled');
    no.primaryManifestAudit!.reinstallPending = false;
    expect(workspaceSetup(no, { update: { appId: 'A0EXAMPLE1' } }).phase).toBe('done');
    const lacks = statusOf('lacks');
    lacks.primaryManifestAudit!.reinstallPending = true;
    expect(workspaceSetup(lacks)).toMatchObject({ phase: 'update', check: { kind: 'lacks' } });
  });

  it('knows a token without the new permissions from one that is wrong', () => {
    expect(tokensBehind(answer('reinstall.testOld'))).toEqual(['bot', 'user']);
    expect(tokensBehind(answer('reinstall.testHalf'))).toEqual(['user']);
    expect(tokensBehind(answer('reinstall.testNew'))).toEqual([]);
    expect(tokensBehind(answer('test.badUser'))).toEqual([]);
    const app = answer<SlackBridgePrimaryTestResult>('reinstall.testHalf');
    app.socketMode = { ok: false, errorCode: 'missing_scope', error: '' };
    expect(tokensBehind(app)).toEqual([]);
  });

  it('an older Host has no check, and its app is optional', () => {
    expect(workspaceSetup(olderStatus())).toMatchObject({ manages: false, phase: 'done', check: null });
    const none = olderStatus({ primaryApp: statusOf('fresh').primaryApp, hasUserToken: false });
    expect(workspaceSetup(none)).toMatchObject({ manages: false, phase: 'optional', check: null });
    expect(workspaceSetup({ ...none, primaryApp: { ...none.primaryApp, botTokenSet: true } }).phase).toBe('half');
  });
});

describe('what a bot’s own app in Slack allows', () => {
  it('is only offered for an app that is the bot’s own, on a Host that manages Slack', () => {
    expect(managesSlack(statusOf('running'))).toBe(true);
    expect(managesSlack(olderStatus())).toBe(false);
    expect(ownSlackApp(statusOf('running'), 'bot-01')).toBe('A0EXAMPLE31');
    expect(ownSlackApp(statusOf('fresh'), 'bot-01')).toBeNull();
    // The workspace's app isn't a bot's to delete.
    const shared = statusOf('running');
    shared.bots[0]!.slackAppId = 'A0EXAMPLE1';
    expect(ownSlackApp(shared, 'bot-01')).toBeNull();
  });

  it('needs the app configuration tokens', () => {
    expect(canManageApps(statusOf('running'))).toBe(true);
    expect(canManageApps(statusOf('running', { hasRefreshToken: false }))).toBe(false);
  });

  it('is left over when its bot is gone and Slack refused to delete it', () => {
    const status = statusOf('botDeleteWarning');
    const left = status.bots.find(bot => bot.botId === 'bot-03')!;
    expect(isLeftOver(status, left, [])).toBe(true);
    // The bot is here: its page has the app.
    expect(isLeftOver(status, left, [{ id: 'bot-03' }])).toBe(false);
    expect(isLeftOver(statusOf('running'), statusOf('running').bots[2]!, null)).toBe(false);
  });
});

describe('a change that didn’t reach Slack, in words', () => {
  const trouble = (name: Parameters<typeof warningIn>[0], called?: string) => slackTrouble(t, statusOf(name), warningIn(name), called);

  it('stands at its channel, says what differs and how to send it again', () => {
    expect(trouble('renameWarning')).toMatchObject({
      at: { kind: 'channel', id: 'conv-06' }, title: 'design-talk still has its old name in Slack', why: 'Gian’s Slack app lacks a permission for it.', retry: 'channel', setup: true, todo: null,
    });
    expect(trouble('inviteWarning', 'Design')).toMatchObject({ at: { kind: 'channel' }, title: 'Not everybody in Design could be invited in Slack', retry: 'members' });
    expect(trouble('joinWarning')).toMatchObject({ at: { kind: 'channel' }, retry: 'join', todo: 'If it is private in Slack, somebody in it has to invite you.' });
  });

  it('stands at its bot, where only the description sends it again', () => {
    expect(trouble('profileWarning')).toMatchObject({ at: { kind: 'bot', id: 'bot-01' }, retry: null, todo: 'Save its public description again to send both once more.' });
    expect(trouble('botDeleteWarning')).toMatchObject({ at: { kind: 'bot', id: 'bot-03' }, retry: null });
  });

  it('a deleted channel has no place and no name left, and nothing to send again', () => {
    expect(trouble('deleteWarning')).toMatchObject({ at: { kind: 'nowhere' }, title: 'A channel you deleted in Gian is still open in Slack', retry: null });
  });

  it('finds the channel by Slack’s own ID as well', () => {
    const status = statusOf('running');
    const { slackChannelId } = status.localChannelMappings.find(item => item.gianConvId === 'conv-06')!;
    expect(slackTrouble(t, status, { operation: 'conversations.invite', target: slackChannelId, code: 'user_not_found', at: '' })).toMatchObject({ at: { kind: 'channel', id: 'conv-06' }, setup: false, why: 'Slack doesn’t know that person.' });
  });

  it('has words for every change and every reason, also for one it doesn’t know', () => {
    const at = '2026-12-29T10:00:00Z';
    for (const operation of ['conversations.rename', 'conversations.setTopic', 'conversations.archive', 'conversations.unarchive', 'conversations.invite', 'conversations.kick', 'conversations.leave',
      'conversations.join', 'conversations.create', 'channel.delete', 'membership', 'member.added', 'bot.profile', 'apps.manifest.update', 'bot.delete', 'something.new']) {
      for (const target of ['conv-06', 'nobody']) {
        const said = slackTrouble(t, statusOf('running'), { operation, target, code: 'missing_scope', at });
        expect(said.title, operation).not.toMatch(/[{}]|slackSync|undefined/);
        expect(said.title.includes('design-review'), operation).toBe(target === 'conv-06');
      }
    }
    for (const code of ['missing_scope', 'invalid_auth', 'auth_failed', 'missing_token', 'rate_limited', 'network', 'http_error', 'user_not_found', 'channel_not_found', 'bridge_unavailable']) expect(slackWhy(t, code), code).not.toBe(slackWhy(t, 'never_heard_of'));
    expect(slackWhy(t, undefined)).toBe('Slack returned an error.');
  });

  it('is over once nothing is left of it, and stays for a channel that is only gone here', () => {
    const settled = (status: SlackBridgeStatus, name: Parameters<typeof warningIn>[0]) => isSettled(status, warningIn(name));
    expect(settled(statusOf('renameWarning'), 'renameWarning')).toBe(false);
    expect(settled(statusOf('deleteWarning'), 'deleteWarning')).toBe(false);
    // The app went with a later try: the Host keeps the old refusal.
    expect(statusOf('end').managementWarning).toEqual(warningIn('botDeleteWarning'));
    expect(settled(statusOf('end'), 'end')).toBe(true);
    const made = { operation: 'conversations.create', target: 'conv-06', code: 'network', at: '' };
    expect(isSettled(statusOf('running'), made)).toBe(true);
    expect(isSettled(statusOf('fresh'), { ...made, target: 'conv-01' })).toBe(false);
  });
});
