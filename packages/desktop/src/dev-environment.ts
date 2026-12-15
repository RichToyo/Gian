import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { isIsolatedMultiInstanceMode } from './config.js';

export type DevEnvironment = 'dev' | 'prod';

export interface DevStartupResolution {
  dataDir: string;
  title: string;
  productionDataSelected: false;
}

export function environmentSettings(environment: DevEnvironment, home: string) {
  if (environment !== 'dev' && environment !== 'prod') throw new Error('Unknown GianDev environment');
  return {
    dataDir: join(home, environment === 'prod' ? '.gian' : '.gian-dev'),
    title: `GianDev · ${environment === 'prod' ? 'Prod' : 'Dev'}`,
  };
}

/**
 * Resolves the startup data directory and window title for packaged GianDev
 * without prompting the user to pick an environment.
 *
 * - In isolated multi-instance / smoke mode (`GIAN_DEV_MULTI_INSTANCE=1` or
 *   `GIAN_DESKTOP_SMOKE_MANAGE_HOST=1`), requires an explicit `GIAN_DATA_DIR`
 *   outside both `~/.gian` and `~/.gian-dev`.
 * - In normal GianDev launches, boots directly into `dev` (`~/.gian-dev`),
 *   honoring an explicit non-production `GIAN_DATA_DIR` override while never
 *   allowing inherited or accidental `~/.gian` production data selection.
 */
export function resolveDevStartupEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): DevStartupResolution {
  const prodDir = resolve(home, '.gian');
  const devDefaults = environmentSettings('dev', home);
  const defaultDevDir = resolve(devDefaults.dataDir);
  const rawPath = env['GIAN_DATA_DIR']?.trim();
  const normalized = rawPath ? resolve(rawPath) : '';
  const explicitLabel = env['GIAN_DESKTOP_LABEL']?.trim();

  if (isIsolatedMultiInstanceMode(env)) {
    if (!normalized || normalized === prodDir || normalized === defaultDevDir) {
      throw new Error('GianDev isolated mode requires a dedicated GIAN_DATA_DIR outside ~/.gian and ~/.gian-dev');
    }
    return {
      dataDir: normalized,
      title: explicitLabel || 'GianDev',
      productionDataSelected: false,
    };
  }

  const dataDir = normalized && normalized !== prodDir ? normalized : devDefaults.dataDir;
  return {
    dataDir,
    title: explicitLabel || devDefaults.title,
    productionDataSelected: false,
  };
}

// Only an explicit refusal proves the port is unused; timeouts/errors fail closed.
export function portIsOccupied(port: number, hostname = '127.0.0.1'): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ host: hostname, port });
    const finish = (occupied: boolean) => { socket.destroy(); resolve(occupied); };
    socket.setTimeout(1000, () => finish(true));
    socket.once('connect', () => finish(true));
    socket.once('error', (error: NodeJS.ErrnoException) => finish(error.code !== 'ECONNREFUSED'));
  });
}

export async function productionHostIsOccupied(probe = portIsOccupied) {
  return await probe(8990) || await probe(8990, '::1');
}
