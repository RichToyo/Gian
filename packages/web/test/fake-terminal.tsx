// xterm.js doesn't run in jsdom: this stands in for the Terminal component.
import { useEffect } from 'react';
import type { TerminalProps } from '../src/components/Terminal.js';

/** Starts its shell or asks for what was said, as the real one does. */
export function Terminal({ wire, instanceKey }: TerminalProps) {
  useEffect(() => {
    const off = wire.subscribe({ onChunk: () => {}, onReplay: () => {} });
    if (wire.spawn) wire.spawn(80, 24); else wire.requestReplay();
    return off;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instanceKey]);
  return <div data-testid="terminal" />;
}
