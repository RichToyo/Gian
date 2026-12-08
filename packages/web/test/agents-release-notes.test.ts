import { describe, expect, it } from 'vitest';
import { groupReleaseNotes, parseReleaseHistory } from '../src/agents/release-notes.js';

// The signed history as `catalog/proxy-information/validate.mjs` renders it.
const HISTORY = [
  '# Kimi Code: Version history',
  '',
  'Release combination snapshot: Proxy **0.5.4**, Runtime **2.8.1**.',
  '',
  '## 0.5.4',
  '',
  'First published: 2026-12-07T12:00:00Z (UTC).',
  '',
  '- [RichToyo/Gian-Proxies distribution](https://example.invalid/0.5.4): 2026-12-07T12:00:00Z.',
  '- CLI: 2.8.1 (Manifest compatibility declaration, not local installation state).',
  '',
  '### Changed',
  '',
  '- Give bots Gian tools.',
  '',
  '## 0.5.3',
  '',
  'First published: 2026-12-02T12:00:00Z (UTC).',
  '',
  '- CLI: 2.7.0, 2.8.1 (Manifest compatibility declaration, not local installation state).',
  '',
  '## 0.5.0',
  '',
  'First published: 2026-11-01T12:00:00Z (UTC).',
  '',
  '- CLI: 2.6.2 (Manifest compatibility declaration, not local installation state).',
  '',
  '### Added',
  '',
  '- First release.',
  '',
  '## Withdrawn versions',
  '',
  '- 0.4.0: withdrawn on 2026-01-01; not installable.',
  '',
].join('\n');

describe('parseReleaseHistory', () => {
  it('reads each release\'s day, highest CLI version and own notes', () => {
    expect(parseReleaseHistory(HISTORY)).toEqual([
      { proxyVersion: '0.5.4', publishedAt: '2026-12-07T12:00:00Z', cliVersion: '2.8.1',
        body: '### Changed\n\n- Give bots Gian tools.' },
      { proxyVersion: '0.5.3', publishedAt: '2026-12-02T12:00:00Z', cliVersion: '2.8.1', body: '' },
      { proxyVersion: '0.5.0', publishedAt: '2026-11-01T12:00:00Z', cliVersion: '2.6.2',
        body: '### Added\n\n- First release.' },
    ]);
  });

  it('keeps the distribution line and withdrawn list out of the notes', () => {
    const text = parseReleaseHistory(HISTORY).map(note => note.body).join('\n');
    expect(text).not.toContain('distribution');
    expect(text).not.toContain('withdrawn');
  });

  it('tolerates Windows line endings and missing facts', () => {
    expect(parseReleaseHistory(HISTORY.replaceAll('\n', '\r\n'))[0]).toMatchObject({
      proxyVersion: '0.5.4', publishedAt: '2026-12-07T12:00:00Z', cliVersion: '2.8.1',
    });
    expect(parseReleaseHistory('## 1.0.0\n\n### Fixed\n\n- A fix.\n')).toEqual([
      { proxyVersion: '1.0.0', publishedAt: null, cliVersion: null, body: '### Fixed\n\n- A fix.' },
    ]);
    expect(parseReleaseHistory('# Kimi Code\n\nA product page, not a history.\n')).toEqual([]);
  });
});

describe('groupReleaseNotes', () => {
  it('groups consecutive releases that kept the same CLI', () => {
    const groups = groupReleaseNotes(parseReleaseHistory(HISTORY));
    expect(groups.map(group => [group.cliVersion, group.notes.map(note => note.proxyVersion)])).toEqual([
      ['2.8.1', ['0.5.4', '0.5.3']],
      ['2.6.2', ['0.5.0']],
    ]);
  });
});
