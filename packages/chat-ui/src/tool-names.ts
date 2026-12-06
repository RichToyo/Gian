/** MCP tools reach the transcript under their wire names,
 *  `mcp__<server>__<tool>` (Claude Code), while Codex reports the same tool
 *  as `<server>.<tool>`. Show the readable form everywhere. */
export function displayToolName(name: string): string {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  return match ? `${match[1]}.${match[2]}` : name;
}

/** The same for a text that starts with a tool name ("Bash {…}",
 *  "mcp__gian__pa_progress {…}"). */
export function displayToolText(text: string): string {
  const match = /^mcp__(.+?)__(\S+)/.exec(text);
  return match ? `${match[1]}.${match[2]}${text.slice(match[0].length)}` : text;
}

/** Every MCP wire name inside a sentence ("Tool mcp__gian__pa_progress
 *  requires permission."), shown the readable way. */
export function displayToolNamesIn(text: string): string {
  return text.replace(/\bmcp__([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*?)__([A-Za-z0-9_.-]+)/g, '$1.$2');
}
