const { execFileSync } = require('node:child_process');
const { chmodSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');

const GO_PROXIES = Object.freeze([
  'antigravity-proxy',
  'cc-proxy',
  'codex-proxy',
  'dsh-proxy',
  'grok-proxy',
  'kimi-proxy',
]);

function shouldBundleGoProxies(env = process.env) {
  return env.GIAN_BUNDLE_PROXIES !== '0';
}

// Build from an explicit allowlist, never from the contents of cmd/.
function buildGoProxies(sourceDir, outputDir, env, run = execFileSync) {
  if (!shouldBundleGoProxies(env)) return;
  mkdirSync(outputDir, { recursive: true });
  for (const name of GO_PROXIES) {
    const output = join(outputDir, name);
    run('go', ['build', '-trimpath', '-o', output, `./cmd/${name}`], {
      cwd: sourceDir,
      env: { ...env, CGO_ENABLED: '0' },
      stdio: 'inherit',
    });
    chmodSync(output, 0o755);
  }
}

module.exports = { GO_PROXIES, shouldBundleGoProxies, buildGoProxies };
