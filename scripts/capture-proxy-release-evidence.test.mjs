import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { proxyReleaseNotes } from './capture-proxy-release-evidence.mjs';
import { scanPublicEntries } from './public-english.mjs';

test('capture authors English RichToyo release notes without rewriting historical evidence', () => {
  const source = readFileSync(new URL('./capture-proxy-release-evidence.mjs', import.meta.url));
  const scanned = scanPublicEntries([{ path: 'scripts/capture-proxy-release-evidence.mjs', bytes: source }], new Map());
  assert.equal(scanned.ok, true, JSON.stringify(scanned.violations));
  assert.equal(source.includes('history-copy'), false);
  assert.match(source.toString(), /const repository = 'RichToyo\/Gian-Proxies'/);
  assert.match(source.toString(), /assert.equal\(certificate.repository, repository\)/);
  assert.match(proxyReleaseNotes.claude.text, /streaming-input mode/);
  assert.match(proxyReleaseNotes.claude.text, /background/);
  assert.match(proxyReleaseNotes.claude.text, /Claude Code Runtime from 2\.1\.330 to 2\.1\.334/);
  assert.match(proxyReleaseNotes.codex.text, /ChatGPT subscription quota/);
  assert.match(proxyReleaseNotes.antigravity.text, /Tool permission \(Ask, Run sandboxed without asking or Never ask\)/);
  for (const provider of ['claude', 'codex', 'dsh', 'kimi', 'grok', 'zcode', 'antigravity']) {
    assert.match(proxyReleaseNotes[provider].text, /Proxy Protocol SDK 1\.0\.5/);
    assert.match(proxyReleaseNotes[provider].text, /acceptance are not claimed/);
  }
  assert.match(proxyReleaseNotes.zcode.text, /without altering original upstream source or notices/);
  assert.match(proxyReleaseNotes.codex.text, /0\.171\.0 to official 0\.173\.0/);
  assert.match(proxyReleaseNotes.dsh.text, /bundled Bridge 0\.1\.13/);
  assert.match(proxyReleaseNotes.kimi.text, /per-session kimi acp lane/);
  assert.match(proxyReleaseNotes.kimi.text, /Kimi Code 2\.8\.1/);
  assert.match(proxyReleaseNotes.grok.text, /Gian tools on the real Grok CLI 1\.0\.98/);
  assert.match(proxyReleaseNotes.zcode.text, /CLI 0\.17\.1/);
  assert.match(proxyReleaseNotes.zcode.text, /NATIVE_SESSION_NOT_FOUND/);
  assert.match(proxyReleaseNotes.antigravity.text, /never asks for approval/);
  assert.match(proxyReleaseNotes.antigravity.text, /agy 1\.5\.24/);
  assert.doesNotMatch(source.toString(), /version: '0\.1\.10'/);
  assert.match(source.toString(), /packages\/proxies\/dsh-bridge\/package\.json/);
  for (const note of Object.values(proxyReleaseNotes)) {
    assert.equal(typeof note.text, 'string');
    assert.equal(Object.hasOwn(note, 'zh'), false);
    assert.equal(Object.hasOwn(note, 'en'), false);
  }
});
