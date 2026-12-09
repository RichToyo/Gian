import type { NativeContextSample } from '@gian/proxy-protocol';
import type { BotRotationInput } from '@gian/shared';

export interface ContinuationItem {
  /** Durable lookup key (task, assignment, question, decision or evidence). */
  id: string;
  text: string;
}

/** Core persists the register and this projection before switching native IDs.
 * Give each category its own allowance so tasks cannot crowd out open questions. */
export function continuationSummary(rows: {
  work: ContinuationItem[]; questions: ContinuationItem[]; decisions: ContinuationItem[];
  locks: ContinuationItem[]; deadlines: ContinuationItem[]; evidence: ContinuationItem[];
}): string {
  const sections: string[] = [];
  for (const [category, entries] of Object.entries(rows)) {
    if (!entries.length) continue;
    const lines = [category];
    let used = 0;
    for (const [index, entry] of entries.entries()) {
      const detail = entry.text.length > 320 ? entry.text.slice(0, 319) + '…' : entry.text;
      const line = JSON.stringify([entry.id, detail]);
      if (used + line.length + 1 > 2000) {
        lines.push('Additional records: ' + (entries.length - index) + '. Retrieve from pa.status.');
        break;
      }
      lines.push(line);
      used += line.length + 1;
    }
    sections.push(lines.join('\n'));
  }
  return sections.join('\n\n');
}

/** Use an observation only for this native and after the last context-invalidating
 * event. The fallback counts retained seed, transcript and tools conservatively. */
export function contextOccupancy(nativeId: string, sample: NativeContextSample | null, validSince: number,
  retained: { seedChars: number; transcriptChars: number; toolChars: number }): Pick<BotRotationInput, 'freshContextTokens' | 'estimatedTokens'> {
  const freshContextTokens = sample?.nativeId === nativeId && sample.observedAt >= validSince
    ? sample.inputTokensIncludingCachedPrefix : null;
  return { freshContextTokens, estimatedTokens: Math.ceil((retained.seedChars + retained.transcriptChars + retained.toolChars) / 2) };
}
