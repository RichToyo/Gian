import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, open, rename, rm, rmdir, symlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { isApprovedAssetUrl } from './github-auth.js';

const releases = 'https://api.github.com/repos/trycua/cua/releases';
const downloads = 'https://github.com/trycua/cua/releases/download/';
const maxArchive = 128 * 1024 * 1024;
const app = 'CuaDriver.app';
const executable = join(app, 'Contents', 'MacOS', 'cua-driver');
const exec = promisify(execFile);

// Only these messages may cross the broker. Never expose a redirected URL,
// a staging path, a subprocess command or arbitrary stderr in status JSON.
class InstallError extends Error {}

interface Asset {
  name: string;
  browser_download_url: string;
  size: number;
  digest?: string | null;
}

export interface InstallProgress {
  state: 'idle' | 'downloading' | 'verifying' | 'installing' | 'installed' | 'error';
  target_version: string | null;
  bytes_downloaded: number;
  total_bytes: number;
  progress_percent: number;
  error: string | null;
}

const idle: InstallProgress = {
  state: 'idle', target_version: null, bytes_downloaded: 0, total_bytes: 0, progress_percent: 0, error: null,
};

export const unavailableInstall = { install_supported: false, managed_install: false, install: idle };

type Run = (path: string, args: string[], timeout: number) => Promise<string>;

interface Dependencies {
  platform?: NodeJS.Platform;
  arch?: string;
  fetch?: typeof fetch;
  verifySignature?: (bundle: string) => Promise<void>;
}

function directory(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) throw new InstallError('Unsafe Cua Driver directory.');
  return !!info;
}

// Only follow a relative, installer-created current link. Never follow a
// symlink in tools, the version directory or the executable's bundle path.
export function managedDriver(tools: string) {
  try {
    const root = join(tools, 'cua-driver');
    if (!directory(tools) || !directory(root)) return;
    const name = readlinkSync(join(root, 'current'));
    const match = /^(\d+\.\d+\.\d+)-[a-f0-9-]{36}$/.exec(name);
    if (!match || !directory(join(root, name))) return;
    const path = join(root, name, executable);
    if (realpathSync(path) !== join(realpathSync(root), name, executable) || !lstatSync(path).isFile()) return;
    accessSync(path, constants.X_OK);
    return { path, version: match[1]!, name };
  } catch { return; }
}

async function download(fetcher: typeof fetch, url: string, limit: number, signal: AbortSignal,
  write?: (chunk: Uint8Array, size: number) => Promise<void>) {
  const metadata = url.startsWith(releases + '?');
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (!metadata && (!isApprovedAssetUrl(url) ||
        (new URL(url).hostname === 'github.com' && !url.startsWith(downloads)))) {
      throw new InstallError('Untrusted Cua Driver download URL.');
    }
    const response = await fetcher(url, {
      signal, redirect: 'manual', credentials: 'omit', headers: { 'user-agent': 'Gian' },
    });
    if (!metadata && [301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) throw new InstallError('Missing download redirect.');
      url = new URL(location, url).href;
      continue;
    }
    if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel();
      throw new InstallError('Invalid or oversized Cua Driver download (HTTP ' + response.status + ').');
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw new InstallError('Cua Driver download exceeds size limit.');
      if (write) await write(chunk, size);
      else chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  throw new InstallError('Too many Cua Driver download redirects.');
}

async function latest(fetcher: typeof fetch, arch: string, signal: AbortSignal) {
  // This monorepo publishes numeric driver tags as GitHub prereleases.
  for (let page = 1; page <= 5; page++) {
    const raw = await download(fetcher, releases + '?per_page=30&page=' + page, 8 << 20, signal);
    const list: { tag_name: string; draft: boolean; assets: Asset[] }[] = JSON.parse(raw.toString());
    if (!Array.isArray(list)) throw new InstallError('Invalid Cua Driver release metadata.');
    for (const release of list) {
      const version = /^cua-driver-rs-v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1];
      if (release.draft || !version || !Array.isArray(release.assets)) continue;
      const stem = 'cua-driver-rs-' + version + '-darwin-' + (arch === 'arm64' ? 'arm64' : 'x86_64');
      const archive = release.assets.find(a => a.name === stem + '.tar.gz');
      if (!archive) continue;
      const sums = release.assets.find(a => a.name === 'SHA256SUMS');
      for (const asset of [archive, sums]) {
        if (!asset) continue;
        if (asset.browser_download_url !== downloads + release.tag_name + '/' + asset.name ||
            !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > (asset === sums ? 256 * 1024 : maxArchive)) {
          throw new InstallError('Invalid Cua Driver asset URL or size.');
        }
      }
      return { version, stem, archive, sums };
    }
    if (list.length < 30) break;
  }
  throw new InstallError('No compatible Cua Driver release found.');
}

async function verifyDigest(fetcher: typeof fetch, archive: Asset, sums: Asset | undefined, hash: string, signal: AbortSignal) {
  if (!sums && !archive.digest) throw new InstallError('No Cua Driver SHA-256 available.');
  if (archive.digest != null && archive.digest !== 'sha256:' + hash) throw new InstallError('Cua Driver SHA-256 mismatch.');
  if (!sums) return;
  const data = await download(fetcher, sums.browser_download_url, sums.size, signal);
  if (data.length !== sums.size || (sums.digest != null && sums.digest !== 'sha256:' + createHash('sha256').update(data).digest('hex'))) {
    throw new InstallError('Invalid SHA256SUMS digest or size.');
  }
  const entries = data.toString().split(/\r?\n/).map(line => /^(\S+)\s+\*?(.+)$/.exec(line))
    .filter(match => match?.[2] === archive.name);
  if (entries.length !== 1 || entries[0]?.[1] !== hash) throw new InstallError('Cua Driver SHA256SUMS mismatch.');
}

async function extract(archive: string, stem: string, stage: string) {
  // Use the same system libarchive for both passes. The upstream bundle
  // contains only plain files and directories with simple ASCII names.
  const options = { env: { LC_ALL: 'C', COPYFILE_DISABLE: '1' }, timeout: 30000, maxBuffer: 256 * 1024 };
  const listing = await exec('/usr/bin/tar', ['-tzf', archive], options);
  const names = listing.stdout.split('\n');
  const { stdout } = await exec('/usr/bin/tar', ['--numeric-owner', '-tvzf', archive], options);
  let expanded = 0;
  const seen = new Set<string>();
  for (const line of stdout.trimEnd().split('\n')) {
    const fields = line.split(/\s+/);
    const name = names[seen.size];
    if (!name || name !== fields.at(-1)) throw new InstallError('Unsafe Cua Driver archive entry.');
    const parts = name.replace(/\/$/, '').split('/');
    // BSD tar prints link count, uid and gid; GNU tar prints uid/gid.
    const size = Number(fields[1]?.includes('/') ? fields[2] : fields[4]);
    expanded += size;
    if (!/^[-d]/.test(line) || !Number.isSafeInteger(size) || size < 0 || expanded > 256 * 1024 * 1024 ||
        parts[0] !== stem || parts.some(p => !/^[a-zA-Z0-9_.-]+$/.test(p) || p === '..' || p === '.') ||
        seen.has(name) || seen.size >= 2048) throw new InstallError('Unsafe Cua Driver archive entry.');
    seen.add(name);
  }
  if (seen.size !== names.length - 1 || !seen.has(stem + '/' + executable)) throw new InstallError('Missing Cua Driver executable.');
  await exec('/usr/bin/tar', ['-xzf', archive, '--no-same-owner', '--no-same-permissions', '-C', stage, stem + '/' + app], options);
  const path = join(stage, stem, executable);
  try {
    if (!lstatSync(path).isFile()) throw new Error();
    accessSync(path, constants.X_OK);
  } catch { throw new InstallError('Cua Driver is not executable.'); }
}

async function verifySignature(bundle: string) {
  const requirement = 'anchor apple generic and identifier "com.trycua.driver" and certificate leaf[subject.OU] = "YCK386LBJ7" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists';
  await exec('/usr/bin/codesign', ['--verify', '--strict', '--deep', '-R=' + requirement, bundle], { timeout: 30000 });
}

export class CuaDriverInstaller {
  private progress = { ...idle };
  private busy = false;
  private readonly root: string;
  private readonly arch: string;
  readonly supported: boolean;

  constructor(readonly tools: string, private readonly deps: Dependencies = {}) {
    this.root = join(tools, 'cua-driver');
    this.arch = deps.arch ?? process.arch;
    this.supported = isAbsolute(tools) && (deps.platform ?? process.platform) === 'darwin' && ['arm64', 'x64'].includes(this.arch);
    const current = this.supported && managedDriver(tools);
    if (current) this.progress = { ...idle, state: 'installed', target_version: current.version, progress_percent: 100 };
  }

  status(path?: string) {
    return {
      install_supported: this.supported, managed_install: !!path && path === managedDriver(this.tools)?.path,
      install: { ...this.progress },
    };
  }

  start(run: Run) {
    if (!this.supported) throw new InstallError('Unsupported Cua Driver platform.');
    if (this.busy) return;
    this.busy = true;
    this.progress = { ...idle, state: 'downloading' };
    void this.install(run).then(() => {
      this.progress.state = 'installed';
      this.progress.progress_percent = 100;
    }).catch((error: unknown) => {
      this.progress.error = error instanceof InstallError ? error.message : 'Cua Driver failed during ' + this.progress.state + '.';
      this.progress.state = 'error';
    }).finally(() => { this.busy = false; });
  }

  private async install(run: Run) {
    const fetcher = this.deps.fetch ?? fetch;
    const signal = AbortSignal.timeout(5 * 60 * 1000);
    const { version, stem, archive, sums } = await latest(fetcher, this.arch, signal);
    const progress = this.progress;
    progress.target_version = version;
    progress.total_bytes = archive.size;
    if (!directory(this.tools)) await mkdir(this.tools, { recursive: true, mode: 0o700 });
    const previous = managedDriver(this.tools);
    if (directory(this.root) && !previous) throw new InstallError('Unrecognized Cua Driver directory.');
    const stage = await mkdtemp(join(this.tools, '.cua-driver-'));
    try {
      const file = join(stage, 'archive.tar.gz');
      const hash = createHash('sha256');
      const output = await open(file, 'wx', 0o600);
      try {
        await download(fetcher, archive.browser_download_url, archive.size, signal, async (chunk, size) => {
          hash.update(chunk);
          await output.writeFile(chunk);
          progress.bytes_downloaded = size;
          progress.progress_percent = Math.floor(100 * size / archive.size);
        });
      } finally { await output.close(); }
      if (progress.bytes_downloaded !== archive.size) throw new InstallError('Truncated Cua Driver archive.');
      progress.state = 'verifying';
      await verifyDigest(fetcher, archive, sums, hash.digest('hex'), signal);
      await extract(file, stem, stage);
      try {
        await (this.deps.verifySignature ?? verifySignature)(join(stage, stem, app));
      } catch { throw new InstallError('Invalid Cua Driver code signature.'); }

      // Probe at the final versioned path, before publishing it to any lease.
      progress.state = 'installing';
      const name = version + '-' + randomUUID();
      const destination = join(this.root, name);
      if (!previous) await mkdir(this.root, { mode: 0o700 });
      try {
        await rename(join(stage, stem), destination);
        const path = join(destination, executable);
        const reported = await run(path, ['--version'], 10000);
        if (reported.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0] !== version) throw new InstallError('Unexpected Cua Driver version.');
        const permissions = JSON.parse(await run(path, ['permissions', 'status', '--json'], 10000));
        if (typeof permissions?.accessibility !== 'boolean' || typeof permissions?.screen_recording !== 'boolean') {
          throw new InstallError('Invalid Cua Driver permission status.');
        }
        const link = join(stage, 'current');
        await symlink(name, link);
        await rename(link, join(this.root, 'current'));
      } catch (error) {
        await rm(destination, { recursive: true, force: true });
        if (!previous) await rmdir(this.root);
        throw error;
      }
      if (previous) await rm(join(this.root, previous.name), { recursive: true, force: true });
    } finally { await rm(stage, { recursive: true, force: true }); }
  }

  async uninstall(path: string | undefined, stop: () => void) {
    if (!this.supported || this.busy || !this.status(path).managed_install) return false;
    this.busy = true;
    try {
      stop();
      await rm(this.root, { recursive: true });
      this.progress = { ...idle };
      return true;
    } finally { this.busy = false; }
  }
}
