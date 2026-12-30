/**
 * Link display policies — what a surface ALLOWS, independent of what the
 * host can DO (that is `LinkBehavior`). `LinkAnchor` combines both:
 * policy first, behavior second.
 */

import type { LinkTarget } from './classify.js';

/** `anchor`: render a navigable/routable link. `inert`: render as a
 *  non-interactive span with an explanatory tooltip. `text`: render the
 *  link text as plain text (no link affordance at all). */
export type LinkDisplay = 'anchor' | 'inert' | 'text';

export interface LinkPolicy {
  display(target: LinkTarget): LinkDisplay;
}

/** Transcript prose: everything classifiable renders as a link; `unsafe`
 *  never does (LinkAnchor enforces that regardless of policy). */
export const transcriptPolicy: LinkPolicy = {
  display: target => (target.kind === 'unsafe' ? 'text' : 'anchor'),
};
