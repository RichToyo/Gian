import type { PaInteraction } from './pa-client.js';

/** The exact thing to decide: a command, a path, or the request text. */
export function interactionDetail(interaction: PaInteraction): string {
  const subject = interaction.subject?.trim() ?? '';
  if (subject) {
    const newline = subject.indexOf('\n');
    const body = newline >= 0 ? subject.slice(newline + 1).trim() : subject;
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (typeof parsed.command === 'string') return parsed.command;
      if (typeof parsed.path === 'string') return parsed.path;
      if (typeof parsed.file_path === 'string') return parsed.file_path;
    } catch {
      // Not JSON: the subject itself is the target.
    }
    return body;
  }
  return interaction.description.trim();
}
