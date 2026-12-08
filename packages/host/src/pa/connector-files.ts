import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { botDir } from './bot-files.js';
import { gianToolSocketPath } from '../tool/rpc-server.js';

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";

/** The Host commits credential_version only after the immutable 0600 file exists.
 * Readers pick one version. A concurrent rotation may require retrying the same event ID. */
export class ConnectorFiles {
  constructor(private dataDir: string) {}

  private directory(botId: string, id: string) {
    return join(botDir(this.dataDir, botId), 'connectors', id);
  }

  stage(botId: string, id: string, version: string, token: string, create: boolean) {
    const dir = this.directory(botId, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, version), 'Authorization: Bearer ' + token + '\n', { mode: 0o600, flag: 'wx', flush: true });
    if (!create) return;
    // curl reads the header from a file. Even shell tracing cannot echo the credential.
    const curl = '/usr/bin/curl -q --noproxy "*" --silent --show-error --fail --max-time 30 --unix-socket ' +
      quote(gianToolSocketPath(this.dataDir));
    const script = [
      '#!/bin/sh', 'set -eu',
      'version=$(' + curl + ' http://localhost/integrations/pa/versions/' + id + ')',
      'case "$version" in ""|*[!0-9a-f-]*) exit 1;; esac',
      'exec ' + curl + ' --header @' + quote(dir + '/') + '"$version"' +
        " --header 'Content-Type: application/json' --data-binary @- http://localhost/integrations/pa/events",
      '',
    ].join('\n');
    const staged = join(dir, version + '.send');
    writeFileSync(staged, script, { mode: 0o700, flag: 'wx', flush: true });
    renameSync(staged, join(dir, 'send'));
  }

  command(botId: string, id: string) {
    return quote(join(this.directory(botId, id), 'send'));
  }

  remove(botId: string, id: string, version?: string) {
    const dir = this.directory(botId, id);
    try {
      rmSync(version ? join(dir, version) : dir, { force: true, recursive: !version });
    } catch {
      // Cleanup follows revocation or rollback. An inactive digest cannot authenticate.
      console.warn('[pa] Could not remove an inactive connector credential file');
    }
  }
}
