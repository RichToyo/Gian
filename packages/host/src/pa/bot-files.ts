import { join } from 'node:path';

/** Everything a bot keeps on disk lives under `<data dir>/bots/<bot id>/`. */
export const botDir = (dataDir: string, botId: string): string => join(dataDir, 'bots', botId);
/** Working directory of a bot that has no project workspace. */
export const botHomeDir = (dataDir: string, botId: string): string => join(botDir(dataDir, botId), 'home');
/** The bot's memory: MEMORY.md, journal/YYYY-MM-DD.md and notes/. */
export const botMemoryDir = (dataDir: string, botId: string): string => join(botDir(dataDir, botId), 'memory');
