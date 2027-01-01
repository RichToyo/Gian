import { useEffect, useState } from 'react';
import type { HostFeatures } from '@gian/shared';
import { loadHostCapabilities, peekHostCapabilities } from '../api.js';

const NONE: Partial<HostFeatures> = {};

/** This Host counts what Workers do, tidies up old tasks and ends connectors by itself (v0.8.8). */
export const countsWork = (features: Partial<HostFeatures> | undefined): boolean => features?.paLifecycleV2 === true;

/**
 * What this Host can do (`features` on `GET /api/capabilities`). A page shows
 * a part only while its feature is there: an older Host doesn't have the name,
 * and everything stays as it was. It starts with what was read last.
 */
export function useHostFeatures(): Partial<HostFeatures> {
  const [features, setFeatures] = useState<Partial<HostFeatures>>(() => peekHostCapabilities()?.features ?? NONE);
  useEffect(() => {
    let gone = false;
    // No answer at all says nothing about the Host: what it said before stays.
    void loadHostCapabilities().then(answer => { if (!gone) setFeatures((answer ?? peekHostCapabilities())?.features ?? NONE); });
    return () => { gone = true; };
  }, []);
  return features;
}

/** An MCP server at an address takes headers here. Without the name nobody is asked for one: an older Host would leave it out and say nothing. */
export const takesHeaders = (features: Partial<HostFeatures>): boolean => features.mcpHttpHeaders === true;
/** Agents get the tools of an SSE server, too. Headers say nothing about that: a Host can test such a server that no agent takes. */
export const takesSse = (features: Partial<HostFeatures>): boolean => features.mcpSseServers === true;

/** This Host takes any emoji as a reaction, not just the thirteen. It has no name of its own for that: it came with the agent switch (v0.8.5). */
export const takesAnyEmoji = (features: Partial<HostFeatures>): boolean => features.agentSwitch === true;

/** It keeps a bot's facts (v0.8.8). Without the name nothing is asked of it. */
export const keepsFacts = (features: Partial<HostFeatures>): boolean => features.memoryClaims === true;
