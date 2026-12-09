import { botMemoryPathSchema, botMemoryReadParamsSchema, privateMemoryBotId, type GianToolMethodParams } from '@gian/shared';
import { PaMemory, PA_MEMORY_FILE_MAX_BYTES } from '../memory.js';

type Active = Parameters<typeof privateMemoryBotId>[0];

export function readMemoryPage(memory: PaMemory, active: Active, caller: string, params: GianToolMethodParams['pa.memory.read']) {
  const bot = privateMemoryBotId(active, caller);
  const { path, line, column = 0, max_chars = 2048 } = botMemoryReadParamsSchema.parse(params);
  const content = memory.read(bot, path).content;
  const lines = content.split('\n');
  if (line > lines.length || column > lines[line - 1]!.length) throw new Error('Invalid memory position');
  const rest = lines.slice(line - 1).join('\n').slice(column);
  const text = rest.slice(0, max_chars);
  const parts = text.split('\n');
  const next = text.length === rest.length ? null : { line: line + parts.length - 1,
    column: (parts.length === 1 ? column : 0) + parts[parts.length - 1]!.length };
  return { path, line, column, text, next };
}

export function searchMemory(memory: PaMemory, active: Active, caller: string, query: string, limit = 10) {
  const bot = privateMemoryBotId(active, caller);
  if (query.length < 2 || query.length > 200 || !Number.isInteger(limit) || limit < 1 || limit > 50)
    throw new Error('Invalid memory search');
  const needle = query.toLowerCase();
  const results: Array<{ path: string; start_line: number; end_line: number; excerpt: string }> = [];
  let complete = true;
  // Validate the root via the confined file API before listing any metadata.
  memory.read(bot, 'MEMORY.md');
  let bytes = 0;
  for (const file of memory.list(bot)) {
    if (!botMemoryPathSchema.safeParse(file.path).success) continue;
    if (file.size > PA_MEMORY_FILE_MAX_BYTES) { complete = false; continue; }
    bytes += file.size;
    if (bytes > 4 * 1024 * 1024) { complete = false; break; }
    const lines = memory.read(bot, file.path).content.split('\n');
    for (const [index, text] of lines.entries()) {
      const hit = text.toLowerCase().indexOf(needle);
      if (hit < 0) continue;
      if (results.length === limit) return { scope: 'memory' as const, results, complete: false };
      results.push({ path: file.path, start_line: index + 1, end_line: index + 1,
        excerpt: text.slice(Math.max(0, hit - 160), hit + needle.length + 160) });
    }
  }
  return { scope: 'memory' as const, results, complete };
}
