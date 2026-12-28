/**
 * Behavior-injection contexts for `@gian/chat-ui`. Every side effect a
 * presentational component can trigger arrives through one of these
 * app-provided callbacks (or an explicit prop); the package itself never
 * touches a router, store, file index, or OS-level opener.
 */

import { createContext, type ComponentType } from 'react';
import type { MessageAttachment } from '@gian/shared';
import type { DiffItem } from './types.js';

/** Detail requests a chat-ui component can ask the host app to open in its
 *  own detail surface (Gian Web: panel 2). The app may widen this union with
 *  its own kinds; chat-ui only ever emits these. */
export type ChatUiPanelRequest =
  | { kind: 'agent'; id: string }
  | {
      kind: 'transcript-detail';
      title: string;
      text: string;
      sourceId?: string;
    }
  | {
      /** The turn's live process-event feed; `anchorId` is a transcript item
       *  identity (`transcriptItemIdentity`) to expand/scroll to/flash. */
      kind: 'event-feed';
      turn: number;
      anchorId?: string;
    };

/** Opens detail that belongs to the chat. Null: rows that would route to the
 *  detail surface fall back to in-place expansion (or stay inert). */
export const ChatPanelOpenContext = createContext<
  ((request: ChatUiPanelRequest) => void) | null
>(null);

/**
 * File-link and web-link behavior now travels through the unified
 * `LinkBehaviorContext` (see `links/LinkBehaviorContext.tsx`).
 */

/** Selector of the ancestor that actually scrolls the transcript. Null: the
 *  default `.main-scroll`. Set by Transcript from its `scrollerSelector` prop
 *  so item components (e.g. `useStableExpand`) resolve the same scroller. */
export const ScrollerSelectorContext = createContext<string | null>(null);

/** Opens an image in the host app's lightbox. Null: thumbnails keep their
 *  plain `href` (new tab) behavior. */
export const ImageZoomContext = createContext<
  ((src: string, alt?: string) => void) | null
>(null);

/** Opens a message attachment through an app-owned secure transport. Null
 * keeps the ordinary URL/image rendering used by local Gian Web. */
export const MessageAttachmentOpenContext = createContext<
  ((attachment: MessageAttachment) => void) | null
>(null);

/** With a secure opener, an image attachment's `url` is an opaque handle an
 *  <img> cannot load. This resolver returns a displayable source for it once
 *  the app has fetched one (a data: URL), or null to keep the file chip.
 *  Null context: file chips only, as before. */
export const MessageAttachmentPreviewContext = createContext<
  ((attachment: MessageAttachment) => string | null) | null
>(null);

/** A message's file in an app that shows it itself (v0.8.5: Gian Web, in
 *  Preview): `open` for a click on it inside the words, `Card` under them
 *  (its face: MessageFileFace). Null: a link that saves it, as before. */
export const MessageFileContext = createContext<{
  /** `pin`: in a tab that stays. */
  open: (attachment: MessageAttachment, pin: boolean) => void;
  Card: ComponentType<{ attachment: MessageAttachment }>;
} | null>(null);

/** Pushes a DiffItem into the host app's detail surface when the diff is too
 *  large for inline expansion. Null: the row stays inert. */
export const DiffOpenContext = createContext<((item: DiffItem) => void) | null>(null);

/** Opens a Schedule detail from a scheduled-message provenance tag. */
export const ScheduleOpenContext = createContext<((scheduleId: string) => void) | null>(null);

/** Compatibility path for transcript plan entries that open the chat-owned
 *  panel. */
export interface PlanOpenPayload {
  /** Stable id used as the detail tab key. */
  id: string;
  title: string;
  markdown: string;
}
export const PlanOpenContext = createContext<
  ((payload: PlanOpenPayload) => void) | null
>(null);

/** Retries a descriptor-only translation's full-text paging for a record id.
 *  Null: a failed sent-translation fetch renders no retry affordance. */
export const TranslationTextRetryContext = createContext<
  ((recordId: string) => void) | null
>(null);

/**
 * An app-supplied rehype plugin (typically bound to a file index) that
 * linkifies file references in transcript markdown. Null: markdown renders
 * with no file linkification.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const FileRefRehypeContext = createContext<null | (() => (tree: any) => void)>(null);
