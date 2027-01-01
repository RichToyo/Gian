import type { RowKind } from '../agents/EnvEditor.js';
import { looksSecret, type EnvDraftRow, type LaunchIssue } from '../agents/launch-model.js';
import { say } from './connector-parts.js';

/**
 * The headers Gian sends to an MCP server at an address, public and secret.
 * The Host refuses all of them with one sentence (connector/http_config.go
 * `validateHTTP`), so what it wouldn't take is said here, at the row.
 */

/** Names of credentials: the Host takes these only as a secret. */
const CREDENTIAL = /authorization|cookie|token|secret|password|api[-_]?key|credential/i;
/** Names the connection sets for itself. */
const MANAGED = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version']);
const NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
/** Control characters, and those that some agents can't put into a header: they refuse the session then. */
// eslint-disable-next-line no-control-regex
const UNSENDABLE = /[^\t\x20-\x7e\xa0-\xff]/;
const MAX_HEADERS = 128;
const MAX_VALUE_BYTES = 32 * 1024;

export const isManaged = (name: string): boolean => MANAGED.has(name.trim().toLowerCase());
export const isCredential = (name: string): boolean => CREDENTIAL.test(name);

const WORDS: Record<string, string> = {
  HEADER_EMPTY: 'conn8.header.nameRequired', HEADER_NAME: 'conn8.header.nameWrong', HEADER_TWICE: 'conn8.header.twice', HEADER_MANAGED: 'conn8.header.managed',
  HEADER_SECRET: 'conn8.header.secretRequired', HEADER_VALUE: 'conn8.header.valueRequired', HEADER_CHARACTER: 'conn8.header.character', HEADER_LONG: 'conn8.header.long',
  HEADER_MANY: 'conn8.header.many',
};

/** How the rows of a command's variables read and act as headers. */
export const HEADER_ROWS: RowKind = {
  nameLabel: 'conn8.header.name',
  namePlaceholder: 'X-Team',
  valuePlaceholder: name => (/^(proxy-)?authorization$/i.test(name.trim()) ? 'Bearer …' : undefined),
  startsSecret: name => looksSecret(name) || isCredential(name) || /auth|session/i.test(name),
  alwaysSecret: isCredential,
  words: (t, issue) => say(t, WORDS[issue.code] ?? issue.code, { name: issue.key ?? '' }),
};

const at = (row: EnvDraftRow, code: string, severity: LaunchIssue['severity'] = 'error'): LaunchIssue =>
  ({ code, severity, target: { kind: 'env', rowId: row.id }, key: row.key.trim(), source: 'client' });

/** Said while it is typed: a name that is never the owner's to set. */
export const managedRows = (rows: readonly EnvDraftRow[]): LaunchIssue[] => rows.filter(row => isManaged(row.key)).map(row => at(row, 'HEADER_MANAGED', 'warning'));

/** The rows somebody wrote something in, as they are sent: around a value,
 *  spaces mean nothing in HTTP. */
export const filled = (rows: readonly EnvDraftRow[]): EnvDraftRow[] => rows
  .filter(row => row.key.trim() || row.value || row.stored).map(row => ({ ...row, key: row.key.trim(), value: row.value.trim() }));

export function headerIssues(rows: readonly EnvDraftRow[]): LaunchIssue[] {
  const seen = new Set<string>();
  const issues = rows.flatMap((row): LaunchIssue[] => {
    const name = row.key.toLowerCase();
    if (!name) return [at(row, 'HEADER_EMPTY')];
    if (!NAME.test(row.key)) return [at(row, 'HEADER_NAME')];
    if (isManaged(name)) return [at(row, 'HEADER_MANAGED')];
    if (seen.has(name)) return [at(row, 'HEADER_TWICE')];
    seen.add(name);
    if (row.secret && !row.stored && !row.value) return [at(row, 'HEADER_SECRET')];
    // It was secret, and its value doesn't come back.
    if (!row.secret && !row.value && row.saved?.stored) return [at(row, 'HEADER_VALUE')];
    if (UNSENDABLE.test(row.value)) return [at(row, 'HEADER_CHARACTER')];
    return new TextEncoder().encode(row.value).length > MAX_VALUE_BYTES ? [at(row, 'HEADER_LONG')] : [];
  });
  return rows.length > MAX_HEADERS ? [...issues, { code: 'HEADER_MANY', severity: 'error', target: { kind: 'envs' }, source: 'client' }] : issues;
}

/** As the Host takes them: the public ones, the names of the secret ones, and
 *  the values of those that are new or replaced. */
export function readHeaders(rows: readonly EnvDraftRow[]): { headers: Record<string, string>; secretHeaders: string[]; values: Record<string, string> } {
  const secret = rows.filter(row => row.secret);
  return {
    headers: Object.fromEntries(rows.filter(row => !row.secret).map(row => [row.key, row.value])),
    secretHeaders: secret.map(row => row.key),
    values: Object.fromEntries(secret.filter(row => row.value).map(row => [row.key, row.value])),
  };
}

/** After a save that failed: what the Host still has decides which values it
 *  has to be given again. What was typed stays. */
export const stillStored = (rows: readonly EnvDraftRow[], names: readonly string[]): EnvDraftRow[] =>
  rows.map(row => (row.stored && !names.includes(row.key) ? { ...row, stored: false, replace: false, saved: null } : row));

/** "X-Team: west", for the page. */
export const headerWords = (headers: Record<string, string> = {}): string[] => Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
