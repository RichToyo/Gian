// chat-ui i18n: the key set is closed and every key has an English fallback;
// a host-supplied translator overrides the fallback through the context.

import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  CHAT_UI_DEFAULT_EN,
  CHAT_UI_MESSAGE_KEYS,
  ChatUiI18nContext,
  useChatUiT,
} from '../src/i18n.js';

function KeyText({ k }: { k: (typeof CHAT_UI_MESSAGE_KEYS)[number] }) {
  const t = useChatUiT();
  return <span>{t(k)}</span>;
}

describe('chat-ui i18n', () => {
  it('every declared key has an English fallback', () => {
    expect(CHAT_UI_MESSAGE_KEYS.length).toBe(new Set(CHAT_UI_MESSAGE_KEYS).size);
    for (const key of CHAT_UI_MESSAGE_KEYS) {
      const value = CHAT_UI_DEFAULT_EN[key];
      expect(typeof value, key).toBe('string');
      expect(value.length, key).toBeGreaterThan(0);
    }
  });

  it('renders the English fallback without a provider', () => {
    render(<KeyText k="transcript.turnsum.working" />);
    expect(screen.getByText('Working')).toBeInTheDocument();
  });

  it('a host translator overrides the fallback', () => {
    render(
      <ChatUiI18nContext.Provider value={key => (key === 'transcript.turnsum.working' ? 'Still working' : key)}>
        <KeyText k="transcript.turnsum.working" />
      </ChatUiI18nContext.Provider>,
    );
    expect(screen.getByText('Still working')).toBeInTheDocument();
  });
});
