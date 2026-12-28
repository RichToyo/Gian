import { useEffect, useState } from 'react';
import type { HostFeatures } from '@gian/shared';
import { loadHostCapabilities, peekHostCapabilities } from '../api.js';

const NONE: Partial<HostFeatures> = {};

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

/** This Host takes any emoji as a reaction, not just the thirteen. It has no name of its own for that: it came with the agent switch (v0.8.5). */
export const takesAnyEmoji = (features: Partial<HostFeatures>): boolean => features.agentSwitch === true;
