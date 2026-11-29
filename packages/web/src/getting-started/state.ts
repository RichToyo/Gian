import { useEffect, useState } from 'react';

/** Whether the getting-started guide is hidden on this Mac (per profile). */
const HIDDEN_KEY = 'gian.gettingStarted.hidden';
const CHANGED_EVENT = 'gian:getting-started-changed';
/** App listens: open the main page where the guide lives. */
export const SHOW_GETTING_STARTED_EVENT = 'gian:show-getting-started';

export function isGettingStartedHidden(): boolean {
  try {
    return localStorage.getItem(HIDDEN_KEY) === '1';
  } catch {
    return false;
  }
}

export function setGettingStartedHidden(hidden: boolean): void {
  try {
    if (hidden) localStorage.setItem(HIDDEN_KEY, '1');
    else localStorage.removeItem(HIDDEN_KEY);
  } catch {
    // Storage may be unavailable; the in-memory event still updates views.
  }
  window.dispatchEvent(new CustomEvent(CHANGED_EVENT, { detail: { hidden } }));
}

/** Show the guide again and ask App to bring up the main page. */
export function showGettingStarted(): void {
  setGettingStartedHidden(false);
  window.dispatchEvent(new CustomEvent(SHOW_GETTING_STARTED_EVENT));
}

export function useGettingStartedHidden(): boolean {
  const [hidden, setHidden] = useState(isGettingStartedHidden);
  useEffect(() => {
    const sync = (event: Event) => {
      const next = (event as CustomEvent<{ hidden?: boolean }>).detail?.hidden;
      setHidden(typeof next === 'boolean' ? next : isGettingStartedHidden());
    };
    window.addEventListener(CHANGED_EVENT, sync);
    return () => window.removeEventListener(CHANGED_EVENT, sync);
  }, []);
  return hidden;
}

/** The guide's GitHub step was skipped on this Mac (it stays optional). */
const GITHUB_SKIPPED_KEY = 'gian.gettingStarted.githubSkipped';

export function isGitHubStepSkipped(): boolean {
  try {
    return localStorage.getItem(GITHUB_SKIPPED_KEY) === '1';
  } catch {
    return false;
  }
}

export function skipGitHubStep(): void {
  try {
    localStorage.setItem(GITHUB_SKIPPED_KEY, '1');
  } catch {
    // Storage may be unavailable; the guide still marks the step for now.
  }
}
