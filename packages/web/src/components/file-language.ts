const LANGUAGE_BY_EXT: Record<string, string> = {
  ts: 'TypeScript', tsx: 'TypeScript JSX', js: 'JavaScript', jsx: 'JavaScript JSX', mjs: 'JavaScript',
  cjs: 'JavaScript', json: 'JSON', md: 'Markdown', css: 'CSS', scss: 'SCSS', html: 'HTML', htm: 'HTML',
  svg: 'SVG', py: 'Python', rs: 'Rust', go: 'Go', rb: 'Ruby', java: 'Java', kt: 'Kotlin', swift: 'Swift',
  sh: 'Shell', zsh: 'Shell', bash: 'Shell', yml: 'YAML', yaml: 'YAML', toml: 'TOML', sql: 'SQL',
  c: 'C', h: 'C', cpp: 'C++', hpp: 'C++', txt: 'Plain text', xml: 'XML',
};

/** "TypeScript", "Markdown"… for a file name (the slim file header). */
export function languageForFile(name: string): string {
  const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
  return LANGUAGE_BY_EXT[ext] ?? (ext ? ext.toUpperCase() : 'Plain text');
}
