/**
 * The box of one conversation or thread, with its draft (v0.8.5). The draft
 * lives in here, so a letter draws the box and not the messages around it:
 * with a thousand of them on the page that was most of a key's time.
 * Whoever else changes the draft writes it to scope-memory.ts, and the box
 * shows it.
 */
import type { ReactNode } from 'react';
import { useScopeComposer, type ScopeComposer, type ScopeSend } from '../conversations/scope-memory.js';
import { ImComposer, type ImComposerProps } from './ImComposer.js';

export function DraftComposer({ scope, deliver, extra, ...box }: Omit<ImComposerProps, 'composer' | 'extra'> & {
  scope: string;
  deliver: (input: ScopeSend) => Promise<unknown>;
  /** A row of its own over the tools, e.g. "Also send to …". */
  extra?: (composer: ScopeComposer) => ReactNode;
}) {
  const composer = useScopeComposer(scope, deliver);
  return <ImComposer {...box} composer={composer} {...(extra && { extra: extra(composer) })} />;
}
