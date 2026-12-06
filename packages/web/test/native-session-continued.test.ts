import { describe, expect, it } from 'vitest';
import type { EventEnvelope } from '@gian/shared';
import { isTurnWorkItem } from '@gian/chat-ui';
import { applyEnvelope } from '../src/transcript/apply.js';

function notice(code: string, callId = 'gian:native-continued:native-2'): EventEnvelope {
  return {
    session_id: 'session-1',
    turn: 3,
    call_id: callId,
    event: 'gian.session.native-continued',
    provider: 'claude',
    ts: 10,
    data: { previousNativeSessionId: 'native-1', nativeSessionId: 'native-2' },
    display: {
      type: 'activity.notice',
      data: {
        severity: 'warning',
        code,
        title: 'Continued in a new Agent session',
        message: 'The Agent could not resume its earlier session for this conversation.',
      },
    },
  };
}

describe('native session continuation marker', () => {
  it('renders as a visible status line instead of folded Turn work', () => {
    const items = applyEnvelope([], notice('NATIVE_SESSION_CONTINUED'), 'claude');
    expect(items).toEqual([{
      kind: 'status',
      id: 'gian:native-continued:native-2',
      text: 'Continued in a new Agent session',
      ts: 10,
      turn: 3,
    }]);
    expect(isTurnWorkItem(items[0]!)).toBe(false);
  });

  it('is applied once when history and the live broadcast both deliver it', () => {
    const once = applyEnvelope([], notice('NATIVE_SESSION_CONTINUED'), 'claude');
    expect(applyEnvelope(once, notice('NATIVE_SESSION_CONTINUED'), 'claude')).toHaveLength(1);
  });

  it('leaves other notices as folded Turn work', () => {
    const items = applyEnvelope([], notice('SOMETHING_ELSE', 'notice-1'), 'claude');
    expect(items[0]).toMatchObject({ kind: 'auto-notice', variant: 'notice', code: 'SOMETHING_ELSE' });
  });
});
