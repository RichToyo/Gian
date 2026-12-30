import type { UserAgentStatus } from '@gian/shared';
import { officialAgent, type LoginChoice } from './official-agents.js';

interface OwnCli {
  pluginId: string;
  home?: { path: string } | null;
  cli: { path: string | null };
}

/** A command for Terminal that runs this Agent's own CLI with its HOME. */
export function terminalCommand(agent: OwnCli, args: string): string | null {
  const official = officialAgent(agent.pluginId);
  const path = agent.cli.path;
  const home = agent.home?.path;
  if (!path || !home || !official?.homeVariable) return null;
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const command = /\.[cm]?js$/i.test(path) ? `node ${quote(path)}` : quote(path);
  return `${official.homeVariable}=${quote(official.homeInside ? home.replace(/\/[^/]+\/?$/, '') || '/' : home)} ${command} ${args}`.trimEnd();
}

/** The same login by hand, for a Host that can't be told which account. */
export const loginCommand = (agent: OwnCli, choice: LoginChoice): string | null => (
  terminalCommand(agent, choice === 'global' || choice === 'cn' ? `login --region ${choice}` : `login ${choice}`));

/** Whether Gian can open this Agent's own login in a terminal (Agents page ›
 *  Log in, and the getting-started guide's Sign in). */
export function canLogInHere(agent: Pick<UserAgentStatus, 'pluginId' | 'home'>): boolean {
  return Boolean(agent.home?.path) && officialAgent(agent.pluginId)?.signIn === 'gian';
}
