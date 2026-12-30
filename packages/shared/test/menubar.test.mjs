import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SKIN_IDS, isMenubarAppearance, isMenubarChange, isMenubarNavigation, isMenubarPending, isMenubarPreferences, isOfficialQuotaData, isOfficialQuotaSnapshot, isUsageClearRequest, isUsageSelection, sessionNeedsAttention } from '../dist/index.js';

describe('menubar request contract', () => {
  it('accepts six ranges and rejects unknown keys and modes', () => {
    for (const mode of ['calendar', 'rolling']) for (const period of ['day', 'week', 'month']) {
      assert.equal(isUsageSelection({ mode, period }), true);
    }
    assert.equal(isUsageSelection({ mode: 'calendar', period: 'year' }), false);
    assert.equal(isUsageSelection({ mode: 'calendar', period: 'day', url: 'https://example.com' }), false);
  });
  it('bounds navigation, preferences and confirmed clear parameters', () => {
    assert.equal(isMenubarNavigation({ sessionId: 's-1', revision: 'opaque:1' }), true);
    assert.equal(isMenubarNavigation({ sessionId: '../../secret', revision: '1' }), false);
    assert.equal(isMenubarPreferences({ showTokens: true, showTodoCount: true, selection: { mode: 'rolling', period: 'day' } }), true);
    assert.equal(isUsageClearRequest({ generation: 1, idempotencyKey: 'clear-1' }), true);
    assert.equal(isUsageClearRequest({ generation: Number.MAX_SAFE_INTEGER + 1, idempotencyKey: 'clear-1' }), false);
  });
  it('validates skin-based MenubarAppearance and rejects a skin that was removed', () => {
    for (const skin of SKIN_IDS) {
      for (const glass of [true, false]) {
        const appearance = { skin, glass, opacity: glass ? 65 : 100 };
        assert.equal(isMenubarAppearance(appearance), true);
        assert.equal(isMenubarChange({ type: 'appearance', appearance }), true);
      }
    }
    for (const appearance of [
      { skin: 'unknown-skin', glass: false, opacity: 100 },
      { skin: 'opaline', glass: false, opacity: 100 },
      { skin: 'default-light', glass: 'yes', opacity: 62 },
      { skin: 'default-light', glass: true, opacity: 19 },
      { skin: 'default-light', glass: true, opacity: 101 },
      { skin: 'default-light', glass: true, opacity: 62.5 },
      { skin: 'default-light', glass: true, opacity: 62, token: 'forbidden' },
      { theme: 'dark', accent: 'plum', frameOpacity: 20 },
    ]) {
      assert.equal(isMenubarAppearance(appearance), false);
      assert.equal(isMenubarChange({ type: 'appearance', appearance }), false);
    }
    assert.equal(isMenubarChange({ type: 'opened' }), true);
    assert.equal(isMenubarChange({ type: 'quota', url: 'forbidden' }), false);
  });
  it('carries the stored settings of a Slack theme or the custom theme, strictly', () => {
    const base = { skin: 'default-light', glass: false, opacity: 100 };
    const custom = { colors: ['#112233', '#445566', '#778899', '#AABBCC'], window_gradient: true, darker_sidebar: false };
    const slack = { id: 'slack-mood-indigo', custom: null, windowGradient: null, railScrim: null };
    const accepts = theme => {
      const appearance = { ...base, theme };
      assert.equal(isMenubarChange({ type: 'appearance', appearance }), isMenubarAppearance(appearance));
      return isMenubarAppearance(appearance);
    };
    for (const theme of [
      slack,
      { ...slack, windowGradient: false, railScrim: 'dark' },
      { ...slack, id: 'slack-surprise-jade-60-indigo-gray-rose', railScrim: 'none' },
      { ...slack, id: 'custom', custom, railScrim: 'light' },
    ]) assert.equal(accepts(theme), true, JSON.stringify(theme));
    for (const theme of [
      undefined, null, 'slack-jade', {},
      { ...slack, id: 'jade' }, { ...slack, id: 'slack-' }, { ...slack, id: 'slack-Jade' }, { ...slack, id: 'slack-jade;x' },
      { ...slack, id: `slack-${'a'.repeat(120)}` },
      { ...slack, custom }, { ...slack, id: 'custom' },
      { ...slack, id: 'custom', custom: { ...custom, colors: custom.colors.slice(1) } },
      { ...slack, id: 'custom', custom: { ...custom, colors: ['red', ...custom.colors.slice(1)] } },
      { ...slack, id: 'custom', custom: { ...custom, darker_sidebar: 1 } },
      { ...slack, id: 'custom', custom: { ...custom, note: 'x' } },
      { ...slack, windowGradient: 'on' }, { ...slack, railScrim: 'deep' }, { ...slack, token: 'forbidden' },
    ]) assert.equal(accepts(theme), false, JSON.stringify(theme));
    // These themes have an opaque frame.
    assert.equal(isMenubarAppearance({ ...base, glass: true, opacity: 65, theme: slack }), false);
  });
  it('shares existing attention rules and permits domain interaction facts', () => {
    assert.equal(sessionNeedsAttention({ status: 'pending', unread: 0 }), true);
    assert.equal(sessionNeedsAttention({ status: 'pending', unread: 0 }, false), false);
    assert.equal(sessionNeedsAttention({ status: 'running', unread: 0 }, true), true);
    assert.equal(sessionNeedsAttention({ status: 'done', unread: 1 }, false), true);
    assert.equal(sessionNeedsAttention({ status: 'error', unread: 0 }, false), false);
    assert.equal(sessionNeedsAttention({ status: 'error', unread: 1 }), true);
    for (const [status, unread] of [['done', 0], ['running', 1], ['new', 1]]) assert.equal(sessionNeedsAttention({ status, unread }), false);
  });
  it('rejects secret-bearing responses and does not fabricate missing quota windows', () => {
    assert.equal(isOfficialQuotaData({ windows: [], balances: [] }), true);
    assert.equal(isOfficialQuotaData({ windows: [], balances: [], token: 'forbidden' }), false);
    assert.equal(isMenubarPending({ pendingTotal: 0, pending: [] }), true);
    assert.equal(isMenubarPending({ pendingTotal: 0, pending: [{ sessionId: 's1' }] }), false);
  });
  it('rejects non-string pending reasons without coercion', () => {
    const item = { sessionId: 's1', revision: '1', title: 'Reply', agentId: null, pluginId: null, reason: 'reply' };
    const accepts = reason => isMenubarPending({ pendingTotal: 1, pending: [{ ...item, reason }] });
    assert.equal(accepts(item.reason), true);
    assert.equal(accepts([item.reason]), false);
    assert.equal(accepts({ toString: null }), false);
  });
  for (const field of ['eligibility', 'status', 'freshness', 'error']) {
    it(`rejects non-string quota ${field} without coercion`, () => {
      const account = { accountKey: 'scope', agentIds: ['saved-agent'], pluginId: 'claude', label: 'Claude',
        eligibility: 'eligible', status: 'error', fetchedAt: null, freshness: 'none', error: 'timeout', windows: [], balances: [] };
      const accepts = value => isOfficialQuotaSnapshot({ asOf: 1, accounts: [{ ...account, [field]: value }] });
      assert.equal(accepts(account[field]), true);
      assert.equal(accepts([account[field]]), false);
      assert.equal(accepts({ toString: null }), false);
    });
  }
  it('keeps unimplemented, unsupported and unchecked states empty', () => {
    for (const status of ['unverified', 'not_implemented', 'unsupported', 'auth_required']) {
      const account = { accountKey: 'scope', agentIds: ['saved-agent'], pluginId: 'claude', label: 'Claude',
        eligibility: status, status, fetchedAt: null, freshness: 'none', error: null, windows: [], balances: [] };
      assert.equal(isOfficialQuotaSnapshot({ asOf: 1, accounts: [account] }), true);
      assert.equal(isOfficialQuotaSnapshot({ asOf: 1, accounts: [{ ...account, source: 'cli' }] }), true);
      assert.equal(isOfficialQuotaSnapshot({ asOf: 1, accounts: [{ ...account, source: 'unknown' }] }), false);
      assert.equal(isOfficialQuotaSnapshot({ asOf: 1, accounts: [{ ...account, source: 'cli', email: 'private@example.invalid' }] }), false);
      assert.equal(isOfficialQuotaSnapshot({ asOf: 1, accounts: [{ ...account,
        balances: [{ currency: 'USD', total: '1.00', granted: null, toppedUp: null }] }] }), false);
    }
  });
});
