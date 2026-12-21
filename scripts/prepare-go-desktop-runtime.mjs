import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertPortableMacNodeRuntime } from './desktop-runtime-portability.mjs';

if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  throw new Error('Gian 0.8 Go desktop runtime preparation currently targets macOS arm64.');
}
if (process.versions.node.split('.')[0] !== '24') {
  throw new Error(`Gian desktop runtime requires Node 24, received ${process.version}.`);
}

const linkedLibraries = execFileSync('/usr/bin/otool', ['-L', process.execPath], {
  encoding: 'utf8',
});
assertPortableMacNodeRuntime(linkedLibraries);

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runtimeDir = join(root, 'packages', 'desktop', 'runtime');
const proxiesDir = join(root, 'packages', 'desktop', 'proxies-bin');
const hostGoDir = join(root, 'packages', 'host-go');
const proxiesGoDir = join(root, 'packages', 'proxies-go');

const GO_PROXIES = [
  'antigravity-proxy',
  'cc-proxy',
  'codex-proxy',
  'dsh-proxy',
  'grok-proxy',
  'kimi-proxy',
];

const bundleProxies = process.env.GIAN_BUNDLE_PROXIES === '1';

await rm(runtimeDir, { recursive: true, force: true });
await rm(proxiesDir, { recursive: true, force: true });
await mkdir(runtimeDir, { recursive: true });
if (bundleProxies) {
  await mkdir(proxiesDir, { recursive: true });
}

const nodeRoot = resolve(dirname(process.execPath), '..');
const nodeLicense = join(nodeRoot, 'LICENSE');
await stat(nodeLicense);
await copyFile(process.execPath, join(runtimeDir, 'node'));
await chmod(join(runtimeDir, 'node'), 0o755);
await copyFile(nodeLicense, join(runtimeDir, 'NODE-LICENSE'));

if (process.env.GIAN_BUNDLE_AGENT_BROWSER !== '0') {
  const agentBrowserSource = process.env.GIAN_AGENT_BROWSER_BIN?.trim();
  if (!agentBrowserSource) {
    throw new Error('Set GIAN_AGENT_BROWSER_BIN to an agent-browser 0.45.1 binary when bundling.');
  }
  const version = execFileSync(agentBrowserSource, ['--version'], { encoding: 'utf8' });
  if (!/\b0\.45\.1\b/.test(version)) {
    throw new Error(`Expected agent-browser 0.45.1, received: ${version.trim()}`);
  }
  await copyFile(agentBrowserSource, join(runtimeDir, 'agent-browser'));
  await chmod(join(runtimeDir, 'agent-browser'), 0o755);
}

const goEnv = {
  ...process.env,
  CGO_ENABLED: '1',
  GOOS: 'darwin',
  GOARCH: 'arm64',
};

const hostOut = join(runtimeDir, 'gian-host');
console.log(`Building Go Host -> ${hostOut}`);
execFileSync('go', ['build', '-tags', 'sqlite_fts5', '-o', hostOut, './cmd/gian-host'], {
  cwd: hostGoDir,
  env: goEnv,
  stdio: 'inherit',
});
await chmod(hostOut, 0o755);

if (bundleProxies) {
  for (const name of GO_PROXIES) {
    const outPath = join(proxiesDir, name);
    console.log(`Building Go Proxy ${name} -> ${outPath}`);
    execFileSync('go', ['build', '-o', outPath, `./cmd/${name}`], {
      cwd: proxiesGoDir,
      env: { ...goEnv, CGO_ENABLED: '0' },
      stdio: 'inherit',
    });
    await chmod(outPath, 0o755);
  }
}

// Match the source dev launcher for local GianDev only. Release packaging
// still requires its own explicitly configured OAuth application.
const githubClientId = process.env.GIAN_GITHUB_CLIENT_ID?.trim()
  || (process.env.GIAN_LOCAL_GO_DEV === '1'
    ? (await import('./dev-runtime.mjs')).DEFAULT_GITHUB_CLIENT_ID
    : '');
if (githubClientId && !/^[A-Za-z0-9_-]{8,200}$/.test(githubClientId)) {
  throw new Error('GIAN_GITHUB_CLIENT_ID is not a valid GitHub OAuth client id.');
}
await writeFile(
  join(runtimeDir, 'github-auth.json'),
  `${JSON.stringify({ clientId: githubClientId })}\n`,
  { mode: 0o644 },
);
if (bundleProxies) {
  console.log(`Prepared Go Host, Node ${process.version}, and ${GO_PROXIES.length} opt-in bundled Go proxies under ${runtimeDir} and ${proxiesDir}`);
} else {
  console.log(`Prepared Go Host and Node ${process.version} under ${runtimeDir} (downloadable Go proxy plugin mode; 0 proxies bundled)`);
}
