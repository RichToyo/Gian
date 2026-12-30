import { createContext, useCallback, useContext } from 'react';
import type { ReactNode } from 'react';
import { ChatUiI18nContext, useClock } from '@gian/chat-ui';
import type { Locale, MessageKey } from './messages.js';
import { EN } from './en.js';

interface LocaleCtx {
  t: (key: MessageKey) => string;
}

const Ctx = createContext<LocaleCtx>({
  t: (k) => EN[k] ?? k,
});

export function LocaleProvider({
  locale: _legacyLocale,
  children,
}: {
  /** Legacy callers may still pass zh-CN. The product context is always English. */
  locale?: Locale;
  children: ReactNode;
}) {
  void _legacyLocale;
  // A time is part of what a component says: with another clock (12 or 24
  // hours) everything that takes its words from here is drawn again, as the
  // value below is a new one, while `t` itself stays the same for effects.
  useClock();
  const t = useCallback((k: MessageKey) => EN[k] ?? k, []);
  // Chat-ui reads copy through its own context. Web's MessageKey union is a
  // superset of the chat-ui keys, and both stay on the English table.
  return (
    <Ctx.Provider value={{ t }}>
      <ChatUiI18nContext.Provider value={t}>{children}</ChatUiI18nContext.Provider>
    </Ctx.Provider>
  );
}

export function useT(): (key: MessageKey) => string {
  return useContext(Ctx).t;
}

export type { Locale, MessageKey };
