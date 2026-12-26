import { readFileSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  isMenubarPreferences, isMenubarSnapshot, isMenubarTheme, isOfficialQuotaSnapshot, OFFICIAL_QUOTA_REFRESH_TIMEOUT_MS,
  type MenubarPreferences, type MenubarSnapshotV2, type MenubarTheme,
} from '@gian/shared';

// Reuse the exact v1 guards after validating the added counters and projecting
// all three group arrays into the same validated shape.
export function isMenubarSnapshotV2(value: unknown): value is MenubarSnapshotV2 {
  const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const stripActive = (v: unknown) => {
    if (!record(v)) return null;
    const { activeTokens, ...rest } = v;
    const reads = rest.cacheReadTokens ?? 0;
    return typeof rest.totalTokens === 'number' && typeof reads === 'number' && Number.isSafeInteger(activeTokens)
      && activeTokens === Math.max(0, rest.totalTokens - reads) ? rest : null;
  };
  const project = (summary: unknown) => {
    const base = stripActive(summary);
    if (!base || !Array.isArray(base.byAgent) || !Array.isArray(base.byProvider) || !Array.isArray(base.byModel)) return null;
    const { byProvider, byModel, byAgent, ...rest } = base;
    return { ...rest, byAgent: [...byAgent, ...byProvider].map(stripActive), byModel: byModel.map(stripActive) };
  };
  return record(value) && Object.keys(value).length === 4 && isOfficialQuotaSnapshot(value.officialQuota)
    && isMenubarSnapshot({ asOf: value.asOf, today: project(value.today), selectedRange: project(value.selectedRange),
      pending: [], pendingTotal: 0 });
}

export const DEFAULT_MENUBAR_PREFERENCES: MenubarPreferences = {
  showTokens: true, showTodoCount: false, selection: { mode: 'calendar', period: 'day' },
};

export const MENUBAR_WIDTH = 392;
export const MENUBAR_MAX_HEIGHT = 640;

type MenubarRectangle = { x: number; y: number; width: number; height: number };

export class MenubarPanelAnchor {
  private clicked: MenubarRectangle | null = null;

  capture(bounds: MenubarRectangle): void {
    this.clicked = { ...bounds };
  }

  current(fallback: MenubarRectangle): MenubarRectangle {
    return this.clicked ?? fallback;
  }
}

/** The Slack theme or custom theme the stored settings show in `mode`, for the
 * panel to paint, or null when they name a catalog skin or are malformed (the
 * panel then paints the catalog skin). The renderer owns the themes; here the
 * settings are only checked and passed on. */
export function menubarTheme(settings: Record<string, unknown>, mode: 'light' | 'dark'): MenubarTheme | null {
  const id = mode === 'dark' ? settings.skin_dark : settings.skin_light;
  const picks = settings.rail_scrims as Record<string, Record<string, unknown> | null> | null | undefined;
  const railScrim = typeof id === 'string' && picks && Object.hasOwn(picks, id) ? picks[id]?.[mode] : null;
  const theme = {
    id,
    custom: id === 'custom' ? settings.custom_theme : null,
    windowGradient: typeof settings.window_gradient === 'boolean' ? settings.window_gradient : null,
    railScrim: railScrim === 'none' || railScrim === 'light' || railScrim === 'dark' ? railScrim : null,
  };
  return isMenubarTheme(theme) ? theme : null;
}

export function menubarRequestTimeout(path: string, method: 'GET' | 'POST'): number {
  return method === 'POST' && /^\/api\/agents\/[^/?#]+\/official-quota\/refresh$/u.test(path)
    ? OFFICIAL_QUOTA_REFRESH_TIMEOUT_MS + 5_000 : 12_000;
}

export function formatTrayTokens(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) return '?';
  if (value < 1_000) return String(value);
  return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}

export function formatTrayTitle(tokens: number, preferences: MenubarPreferences): string {
  return preferences.showTokens ? formatTrayTokens(tokens) : '';
}

export function menubarBounds(tray: { x: number; y: number; width: number; height: number },
  area: { x: number; y: number; width: number; height: number }, preferredHeight = 640): { x: number; y: number; width: number; height: number } {
  const width = Math.min(MENUBAR_WIDTH, area.width);
  const height = Math.min(Number.isFinite(preferredHeight) ? Math.max(120, Math.ceil(preferredHeight)) : MENUBAR_MAX_HEIGHT,
    MENUBAR_MAX_HEIGHT, area.height);
  const x = Math.round(Math.max(area.x, Math.min(area.x + area.width - width, tray.x + tray.width / 2 - width / 2)));
  const below = tray.y + tray.height;
  const y = Math.round(Math.max(area.y, Math.min(area.y + area.height - height, below)));
  return { x, y, width, height };
}

export function isMenubarResource(url: string, entry: URL): boolean {
  try {
    const candidate = new URL(url);
    if (candidate.origin !== entry.origin || candidate.username || candidate.password) return false;
    if (candidate.pathname === entry.pathname) return candidate.search === '';
    return /^\/(?:assets\/|src\/|node_modules\/|@vite\/|@react-refresh$|@fs\/|@id\/)/u.test(candidate.pathname)
      || /^\/fonts\/lato\/Lato(?:Latin)?-[A-Za-z]+\.woff2$/u.test(candidate.pathname)
      || /^\/api\/proxies\/[a-zA-Z0-9_.%:-]+\/logo\/(?:light|dark)$/u.test(candidate.pathname);
  } catch { return false; }
}

export function isLocalMenubarOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
      && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch { return false; }
}

export class FileMenubarPreferences {
  constructor(private readonly path: string) {}
  load(): MenubarPreferences {
    try {
      const value: unknown = JSON.parse(readFileSync(this.path, 'utf8'));
      if (isMenubarPreferences(value)) return value;
    } catch { /* Missing preferences use the product defaults. */ }
    return structuredClone(DEFAULT_MENUBAR_PREFERENCES);
  }
  save(preferences: MenubarPreferences): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporaryPath = `${this.path}.${process.pid}.tmp`;
    try {
      writeFileSync(temporaryPath, JSON.stringify(preferences), { mode: 0o600 });
      renameSync(temporaryPath, this.path);
    } catch (error) {
      try { unlinkSync(temporaryPath); } catch {}
      throw error;
    }
  }
}
