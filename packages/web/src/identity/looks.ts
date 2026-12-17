import { useSyncExternalStore } from 'react';
import type { Accent } from '@gian/shared';
import { AVATAR_COLORS } from '../settings/prefs-adapter.js';
import { getV08Prefs, useV08Prefs, type OwnerProfile } from '../settings/prefs-adapter.js';

/**
 * One local resolver for how the owner and every bot look (PRD §8, R5-D4,
 * M0.6): **Upload image** or **Default** (the initial letter on one of the 8
 * colours). New-bot creation, Gear, the conversation menu's Avatar…, the
 * avatar menu and every message row read the same values from here, so a
 * change shows everywhere at once.
 *
 * Bot looks are persisted by the Host and cached on this device
 * (`gian.v08.botLooks`) for fast rendering. A bot nobody picked a look for
 * shows its initial on the colour nearest its 0.7.6 colour, else one chosen
 * by its id. Remote bots never read or write local looks: they show the
 * image their home host supplies, else a deterministic monogram (read-only).
 */
export type IdentityLook = OwnerProfile['avatar'];

const LOOK_KEY = 'gian.v08.botLooks';

/** The 0.7.6 bot colours, mapped to the nearest of the 8 avatar colours. */
const LEGACY_COLOR: Record<string, Accent> = {
  plum: 'plum', rose: 'rose', brick: 'ember', amber: 'citron', olive: 'moss',
  green: 'moss', teal: 'teal', blue: 'azure', indigo: 'ink', slate: 'ink',
};

function isLook(value: unknown): value is IdentityLook {
  if (!value || typeof value !== 'object') return false;
  const look = value as Partial<IdentityLook> & { dataUrl?: unknown };
  if (!AVATAR_COLORS.some(color => color.key === look.color)) return false;
  return look.kind === 'letter' || (look.kind === 'image' && typeof look.dataUrl === 'string' && look.dataUrl.length > 0);
}

function readLooks(): Record<string, IdentityLook> {
  try {
    const parsed = JSON.parse(globalThis.localStorage?.getItem(LOOK_KEY) ?? '{}') as Record<string, unknown>;
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, IdentityLook] => isLook(entry[1])));
  } catch { return {}; }
}

let looks: Record<string, IdentityLook> = readLooks();
const listeners = new Set<() => void>();
function emit() { for (const listener of listeners) listener(); }
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

/** A colour that stays the same for one identity (by its id). */
export function seedColor(seed: string): Accent {
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return AVATAR_COLORS[(hash >>> 0) % AVATAR_COLORS.length]!.key;
}

/** The look a local bot has when none was picked here. */
export function defaultBotLook(bot: { id: string; color?: string | null }): IdentityLook {
  return { kind: 'letter', color: (bot.color && LEGACY_COLOR[bot.color]) || seedColor(bot.id) };
}

function normalizeBotLookId(id: string): string {
  return id.startsWith('bot_') ? id.slice(4) : id;
}

function storedBotLookOf(id: string): IdentityLook | undefined {
  return looks[id] ?? looks[normalizeBotLookId(id)];
}

/** A local bot's look (Host, else stored, else its default). */
export function botLookOf(bot: { id: string; color?: string | null; look?: IdentityLook | null }): IdentityLook {
  return bot.look ?? storedBotLookOf(bot.id) ?? defaultBotLook(bot);
}

/** Whether this device stores a look for the bot. */
export function hasStoredBotLook(botId: string): boolean {
  return botId in looks;
}

/** Store a local bot's look on this device (identity-api decides where else). */
export function storeBotLook(botId: string, look: IdentityLook): void {
  looks = { ...looks, [botId]: look };
  try { globalThis.localStorage?.setItem(LOOK_KEY, JSON.stringify(looks)); } catch { /* memory only */ }
  emit();
}

/** Forget a deleted bot's look. */
export function forgetBotLook(botId: string): void {
  if (!(botId in looks)) return;
  const { [botId]: _gone, ...rest } = looks;
  looks = rest;
  try { globalThis.localStorage?.setItem(LOOK_KEY, JSON.stringify(looks)); } catch { /* memory only */ }
  emit();
}

/** A local bot's look, kept current. */
export function useBotLook(bot: { id: string; color?: string | null; look?: IdentityLook | null }): IdentityLook {
  const stored = useSyncExternalStore(subscribe, () => storedBotLookOf(bot.id), () => storedBotLookOf(bot.id));
  return bot.look ?? stored ?? defaultBotLook(bot);
}

/** A bot that lives on another host (0.7.7 seam): its own image if its home
 *  host supplied one, else a monogram by its id. Never edited here. */
export interface RemoteIdentity { id: string; name: string; avatarUrl?: string | null }

export function remoteLook(remote: RemoteIdentity): IdentityLook {
  const color = seedColor(remote.id);
  return remote.avatarUrl ? { kind: 'image', dataUrl: remote.avatarUrl, color } : { kind: 'letter', color };
}

/** The owner as everyone sees them: the profile name (or the fallback) and avatar. */
export function ownerLook(fallbackName: string): { name: string; avatar: IdentityLook } {
  const owner = getV08Prefs().owner;
  return { name: owner.name.trim() || fallbackName, avatar: owner.avatar };
}

export function useOwnerLook(fallbackName: string): { name: string; avatar: IdentityLook } {
  const owner = useV08Prefs().owner;
  return { name: owner.name.trim() || fallbackName, avatar: owner.avatar };
}

/** The letter a Default avatar shows. */
export function initialOf(name: string): string {
  return Array.from(name.trim())[0]?.toUpperCase() || '?';
}

/** Tests: forget every stored bot look. */
export function __resetBotLooksForTest(): void {
  looks = {};
  try { globalThis.localStorage?.removeItem(LOOK_KEY); } catch { /* ignore */ }
  emit();
}

/** Tests: read the stored looks again (after seeding localStorage). */
export function __reloadBotLooksForTest(): void {
  looks = readLooks();
  emit();
}
