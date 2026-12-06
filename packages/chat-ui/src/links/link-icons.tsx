/**
 * Per-target inline icons shown before link text inside `LinkAnchor`.
 *
 * Web links resolve in order: the real site favicon once a hover preview has
 * already fetched one (favicon-store — rendering never fetches), a hand-rolled
 * brand glyph for known developer sites (WEB_BRAND_ICONS below), or the
 * generic globe. Brand colors must read on BOTH light and dark themes: marks
 * that are black/white by brand (GitHub, X, MDN) use `currentColor` and
 * follow the theme; fixed hues are mid-tone enough to survive both
 * backgrounds.
 *
 * Every non-brand glyph is a 14px Lucide icon (0.7.0 icon rule, owner
 * 2026-12-03). File links get a muted Lucide file icon by extension
 * (FILE_EXTENSION_ICONS) — the old colored letter squares were unreadable
 * at inline size. Fragment links carry no icon: they are in-page jumps and an
 * extra glyph would only add noise to heading prose.
 */

import { useMemo } from 'react';
import {
  Code, FileBraces, FileCode, FileCog, FileIcon, FileText, Globe, Mail, Monitor,
  type LucideIcon,
} from 'lucide-react';
import type { LinkKind } from './classify.js';
import { useLinkFavicon } from './favicon-store.js';
import { ICON_SIZE_SMALL } from '../icons.js';

export function LinkKindIcon({
  kind,
  href,
  fileAbs,
}: {
  kind: LinkKind;
  /** Link target — picks the web brand/favicon (kind `web`) or the file
   *  extension glyph (kind `relative`, which has no fileAbs). */
  href?: string | undefined;
  /** Resolved absolute path for kind `file`; its extension drives the icon. */
  fileAbs?: string | null | undefined;
}) {
  switch (kind) {
    case 'web':
      return <WebLinkIcon href={href ?? ''} />;
    case 'file':
    case 'relative':
      return <FileLinkIcon path={fileAbs ?? href ?? ''} />;
    case 'editor':
      return <LinkGlyph icon={Code} id={kind} />;
    case 'external-scheme':
      // mailto: et al.
      return <LinkGlyph icon={Mail} id={kind} />;
    default:
      return null;
  }
}

// ── Web links ───────────────────────────────────────────────────────────────

function WebLinkIcon({ href }: { href: string }) {
  const favicon = useLinkFavicon(href);
  const host = useMemo(() => hostnameOf(href), [href]);
  if (favicon) {
    return (
      <img
        className="link-kind-icon link-favicon-icon"
        data-link-icon="web-favicon"
        src={favicon}
        width={ICON_SIZE_SMALL}
        height={ICON_SIZE_SMALL}
        alt=""
      />
    );
  }
  if (host && isLocalHost(host)) {
    // The link points at a server on this machine.
    return <LinkGlyph icon={Monitor} id="web-local" />;
  }
  const brand = host ? webBrandFor(host) : null;
  if (brand) {
    return (
      <svg
        className="link-kind-icon"
        data-link-icon={`web-${brand.id}`}
        viewBox="0 0 16 16"
        width={ICON_SIZE_SMALL}
        height={ICON_SIZE_SMALL}
        aria-hidden="true"
      >
        {brand.glyph}
      </svg>
    );
  }
  return <LinkGlyph icon={Globe} id="web" />;
}

function hostnameOf(href: string): string | null {
  try {
    return new URL(href).hostname.toLowerCase();
  } catch {
    return null;
  }
}

interface WebBrand {
  id: string;
  hosts: string[];
  glyph: React.ReactNode;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function isLocalHost(host: string): boolean {
  return LOCAL_HOSTS.has(host) || host.endsWith('.localhost');
}

function webBrandFor(host: string): WebBrand | null {
  for (const brand of WEB_BRAND_ICONS) {
    if (brand.hosts.some(domain => host === domain || host.endsWith(`.${domain}`))) return brand;
  }
  return null;
}

/** Domain → brand glyph. Matching also covers subdomains (`a.github.com`). */
const WEB_BRAND_ICONS: WebBrand[] = [
  {
    id: 'github',
    hosts: ['github.com', 'github.dev', 'github.io'],
    // Octocat mark, simplified; currentColor so it reads on dark themes.
    glyph: (
      <path
        fill="currentColor"
        d="M8 .8a7.2 7.2 0 0 0-2.28 14.03c.36.07.5-.16.5-.35v-1.23c-2.02.44-2.44-.97-2.44-.97-.33-.83-.8-1.05-.8-1.05-.65-.45.05-.44.05-.44.72.05 1.1.74 1.1.74.64 1.1 1.68.79 2.09.6.07-.47.25-.79.46-.97-1.61-.18-3.3-.8-3.3-3.59 0-.79.28-1.44.74-1.95-.08-.18-.32-.92.07-1.92 0 0 .6-.2 1.98.74a6.9 6.9 0 0 1 3.6 0c1.37-.94 1.98-.74 1.98-.74.39 1 .15 1.74.07 1.92.46.51.74 1.16.74 1.95 0 2.79-1.7 3.4-3.32 3.58.26.22.48.66.48 1.34v1.98c0 .2.13.42.5.35A7.2 7.2 0 0 0 8 .8z"
      />
    ),
  },
  {
    id: 'gitlab',
    hosts: ['gitlab.com'],
    // Tanuki head, simplified to its downward-fox silhouette.
    glyph: (
      <path
        fill="#e24329"
        d="M8 13.8 3.1 6.2l1.1-3.4a.38.38 0 0 1 .72 0L6.3 6h3.4l1.38-3.2a.38.38 0 0 1 .72 0l1.1 3.4z"
      />
    ),
  },
  {
    id: 'npm',
    hosts: ['npmjs.com'],
    // Letters punched out of the red block (holes show the page background
    // on any theme).
    glyph: (
      <path
        fill="#cb3837"
        fillRule="evenodd"
        d="M2 3.5h12v9H8.5v1.75H6.25V12.5H2zM4.75 5.5v5h1.5V7h1v3.5h1.5V7h1v3.5h1.5v-5z"
      />
    ),
  },
  {
    id: 'stackoverflow',
    hosts: ['stackoverflow.com'],
    // Tray in the theme foreground; the rising stack lines stay brand orange.
    glyph: (
      <>
        <path fill="currentColor" d="M3.5 9.5v4h9v-4H14v5.5H2V9.5z" />
        <path
          fill="#f48024"
          d="M5 11.4h6v1.3H5zM5.3 9.1l6 .9-.2 1.3-6-.9zM5.9 6.8l5.8 1.8-.4 1.3-5.8-1.8zM7 4.6l5.2 3-.6 1.2-5.3-3zM9.2 2.2l4.1 4.3-1 1L8.2 3.1z"
        />
      </>
    ),
  },
  {
    id: 'mdn',
    hosts: ['developer.mozilla.org'],
    // Bold M wordmark initial; currentColor (the brand mark is monochrome).
    glyph: (
      <path
        fill="currentColor"
        d="M2 12.8V3.2h2.4L8 8.6l3.6-5.4H14v9.6h-2.1V6.9L8 12l-3.9-5.1v5.9z"
      />
    ),
  },
  {
    id: 'arxiv',
    hosts: ['arxiv.org'],
    // Stylized X from the arXiv wordmark.
    glyph: (
      <path
        fill="#b31b1b"
        d="M3 3.2h2l3 3.9 3-3.9h2L9.2 8l3.8 4.8h-2L8 9.1l-3 3.7H3L6.8 8z"
      />
    ),
  },
  {
    id: 'x',
    hosts: ['x.com', 'twitter.com'],
    // X logo; currentColor (the brand mark is pure black/white).
    glyph: (
      <path
        fill="currentColor"
        d="M9.5 6.8 14.9.8h-1.4L8.8 6 4.9.8H1.2l5.6 8.1-5.6 6.3h1.4l5-5.8 4 5.8h3.7zM8 8.1l-.6-.9L2.3 1.9h2.1l4.1 5.8.6.9 5.1 7.3h-2.1z"
      />
    ),
  },
  {
    id: 'figma',
    hosts: ['figma.com'],
    // The five-shape Figma mark in its brand colors.
    glyph: (
      <>
        <path fill="#f24e1e" d="M5.2 1.8h3.1v4.3H5.2a2.15 2.15 0 1 1 0-4.3z" />
        <path fill="#ff7262" d="M8.3 1.8h2.5a2.15 2.15 0 1 1 0 4.3H8.3z" />
        <path fill="#a259ff" d="M5.2 6.1h3.1v4.3H5.2a2.15 2.15 0 1 1 0-4.3z" />
        <circle cx="10.45" cy="8.25" r="2.15" fill="#1abcfe" />
        <path fill="#0acf83" d="M5.2 10.4h3.1v2.15a2.15 2.15 0 1 1-3.1-2.15z" />
      </>
    ),
  },
  {
    id: 'gdocs',
    hosts: ['docs.google.com'],
    // Blue page with a folded corner and white text lines.
    glyph: (
      <>
        <path fill="#4285f4" d="M4 1.6h5l3 3v9.8H4z" />
        <path fill="#aecbfa" d="M9 1.6l3 3H9z" />
        <path fill="#fff" d="M5.5 7.8h5v1h-5zM5.5 9.8h5v1h-5zM5.5 11.8h3.5v1H5.5z" />
      </>
    ),
  },
];

// ── File links ──────────────────────────────────────────────────────────────

/** Extension → muted Lucide file icon; `id` feeds `data-link-icon="file-<id>"`. */
const FILE_EXTENSION_ICONS: Record<string, { id: string; icon: LucideIcon }> = {
  ts: { id: 'ts', icon: FileCode },
  tsx: { id: 'ts', icon: FileCode },
  js: { id: 'js', icon: FileCode },
  jsx: { id: 'js', icon: FileCode },
  mjs: { id: 'js', icon: FileCode },
  cjs: { id: 'js', icon: FileCode },
  json: { id: 'json', icon: FileBraces },
  md: { id: 'md', icon: FileText },
  css: { id: 'css', icon: FileCode },
  py: { id: 'py', icon: FileCode },
  rs: { id: 'rs', icon: FileCode },
  go: { id: 'go', icon: FileCode },
  html: { id: 'html', icon: FileCode },
  htm: { id: 'html', icon: FileCode },
  vue: { id: 'vue', icon: FileCode },
  yaml: { id: 'yaml', icon: FileCog },
  yml: { id: 'yaml', icon: FileCog },
  toml: { id: 'toml', icon: FileCog },
};

function FileLinkIcon({ path }: { path: string }) {
  const match = FILE_EXTENSION_ICONS[extensionOf(path) ?? ''];
  if (!match) return <LinkGlyph icon={FileIcon} id="file" />;
  return <LinkGlyph icon={match.icon} id={`file-${match.id}`} />;
}

/** Lowercased extension of the last path segment; null for dotfiles and
 *  extension-less names (Makefile, LICENSE, …). */
function extensionOf(path: string): string | null {
  const base = path.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return null;
  return base.slice(dot + 1).toLowerCase();
}

// ── Shared ──────────────────────────────────────────────────────────────────

function LinkGlyph({ icon: Icon, id }: { icon: LucideIcon; id: string }) {
  return <Icon className="link-kind-icon" data-link-icon={id} size={ICON_SIZE_SMALL} aria-hidden />;
}
