import {
  JSONRPC_ERROR_CODES,
  JSONRPC_VERSION,
  PROTOCOL_NAME,
  PROTOCOL_V22,
  RUNTIME_BOOTSTRAP_ENV,
  RUNTIME_BOOTSTRAP_VALUE,
} from './constants.js';
import type { RuntimeDiscoverResult, RuntimeProbeResult } from './schemas.js';
import { BoundedCommandError } from './bounded-command.js';
import { parseProxyRequest } from './conformance.js';
import { ProxyProtocolError } from './errors.js';
import { readNdjsonLines } from './framing.js';
import { redactSensitiveProtocolText } from './redact.js';
import {
  runtimeInstallPlanResultSchema,
  type RuntimeInstallPlanParams,
  type RuntimeInstallPlanResult,
} from './runtime-install.js';

export function isRuntimeBootstrapOffer(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[RUNTIME_BOOTSTRAP_ENV] === RUNTIME_BOOTSTRAP_VALUE;
}

export interface RuntimeBootstrapServerOptions {
  pluginId: string;
  pluginName: string;
  pluginVersion: string;
  processScope: 'shared' | 'session';
  discover: () => Promise<RuntimeDiscoverResult>;
  probe: (path: string) => Promise<RuntimeProbeResult>;
  installPlan?: (params: RuntimeInstallPlanParams) => RuntimeInstallPlanResult | Promise<RuntimeInstallPlanResult>;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
}

function writeLine(stdout: NodeJS.WritableStream, value: unknown): void {
  stdout.write(`${JSON.stringify(value)}\n`);
}

/**
 * 2.2-only stdio server. Serves initialize, catalog.list, runtime.discover,
 * runtime.probe, and shutdown without creating a vendor Runtime, bridge,
 * native Session store, or model service.
 */
export async function serveRuntimeBootstrap(options: RuntimeBootstrapServerOptions): Promise<void> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  let initialized = false;

  for await (const line of readNdjsonLines(stdin)) {
    if (!line.trim()) continue;
    let request: { id?: unknown } | null;
    try {
      request = JSON.parse(line);
    } catch {
      writeLine(stdout, {
        jsonrpc: JSONRPC_VERSION,
        id: null,
        error: { code: JSONRPC_ERROR_CODES.PARSE_ERROR, message: 'Parse error' },
      });
      continue;
    }
    if (typeof request?.id !== 'string' || request.id.length === 0) {
      writeLine(stdout, {
        jsonrpc: JSONRPC_VERSION,
        id: null,
        error: { code: JSONRPC_ERROR_CODES.INVALID_REQUEST, message: 'Request id must be a non-empty string.' },
      });
      continue;
    }
    const id = request.id;

    try {
      const { method, params } = parseProxyRequest(request);
      if (method === 'initialize') {
        if (!params.protocol.versions.includes(PROTOCOL_V22)) {
          throw Object.assign(new Error('Runtime bootstrap requires gian.proxy/2.2.'), { rpcCode: JSONRPC_ERROR_CODES.INVALID_PARAMS });
        }
        initialized = true;
        writeLine(stdout, {
          jsonrpc: JSONRPC_VERSION,
          id,
          result: {
            protocol: { name: PROTOCOL_NAME, version: PROTOCOL_V22 },
            plugin: {
              id: options.pluginId,
              name: options.pluginName,
              version: options.pluginVersion,
            },
            process: { scope: options.processScope },
            capabilities: {
              'runtime.discover': 1, 'runtime.probe': 1,
              ...(options.installPlan ? { 'runtime.install.plan': 1 } : {}),
            },
          },
        });
        continue;
      }
      if (!initialized) {
        throw Object.assign(new Error('initialize must be first.'), { rpcCode: JSONRPC_ERROR_CODES.INVALID_REQUEST });
      }
      if (method === 'catalog.list') {
        writeLine(stdout, {
          jsonrpc: JSONRPC_VERSION,
          id,
          result: {
            catalogRevision: 'runtime-bootstrap',
            input: [{ type: 'text' }],
            configOptions: [],
            slashCommands: [],
            specialCatalogs: {},
          },
        });
        continue;
      }
      if (method === 'runtime.discover') {
        writeLine(stdout, {
          jsonrpc: JSONRPC_VERSION,
          id,
          result: await options.discover(),
        });
        continue;
      }
      if (method === 'runtime.probe') {
        writeLine(stdout, {
          jsonrpc: JSONRPC_VERSION,
          id,
          result: await options.probe(params.path),
        });
        continue;
      }
      if (method === 'runtime.install.plan' && options.installPlan) {
        writeLine(stdout, {
          jsonrpc: JSONRPC_VERSION, id,
          result: runtimeInstallPlanResultSchema.parse(await options.installPlan(params)),
        });
        continue;
      }
      if (method === 'shutdown') {
        writeLine(stdout, { jsonrpc: JSONRPC_VERSION, id, result: { ok: true } });
        return;
      }
      writeLine(stdout, {
        jsonrpc: JSONRPC_VERSION,
        id,
        error: {
          code: JSONRPC_ERROR_CODES.METHOD_NOT_FOUND,
          message: `${method} is not available during Runtime bootstrap.`,
        },
      });
    } catch (error) {
      const code = error instanceof ProxyProtocolError
        ? error.jsonRpcCode
        : (error as { rpcCode?: unknown } | null)?.rpcCode;
      writeLine(stdout, {
        jsonrpc: JSONRPC_VERSION,
        id,
        error: {
          code: typeof code === 'number' ? code : JSONRPC_ERROR_CODES.INTERNAL_ERROR,
          message: redactSensitiveProtocolText(error instanceof BoundedCommandError
            ? `${error.message}: ${error.stderr.trim().slice(0, 2048)}`
            : error instanceof Error ? error.message : String(error)),
        },
      });
    }
  }
}
