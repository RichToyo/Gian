import { Fragment, useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FolderInput,
  GitBranch,
  GitFork,
  Globe,
  Mail,
  Pencil,
  RefreshCw,
  type LucideIcon,
} from 'lucide-react';
import { ICON_SIZE_SMALL } from '@gian/chat-ui';
import type { Executor } from '@gian/shared';
import { useT } from '../i18n/index.js';

export type PathSegmentKind = 'environment' | 'workspace' | 'branch' | 'session';

export interface PathSegment {
  kind: PathSegmentKind;
  label: string;
  copyHint?: string;
  editing?: boolean;
  /** Environment segment only: the session executes on a paired remote
   *  environment — the segment carries a globe marker. */
  remote?: boolean;
  /** Marks the one segment that owns the session menu (click opens it, the
   *  caret shows). */
  menuAnchor?: boolean;
}

export interface SessionMenuActions {
  /** Which context this menu is for — drives the item set, order, grouping and
   *  danger styling (see buildMenuItems). Defaults to 'session'. */
  kind?: 'session' | 'subtask';
  onRename: () => void;
  // All others are optional — the menu adapts to the context (full session /
  // subtask). When a callback is absent, its item is hidden.
  // Subtask drops the legacy fork-as-executor and delete; the protocol head
  // Fork (forkHead) shows in BOTH layouts (§15: standard control, greyed).
  onCopyName?: () => void;
  /** Move a standalone Session into one of the user's active Tasks. */
  onAssignTask?: () => void;
  onForceRecover?: () => void;
  /** True while a session.recover run is in flight — the Force-recover item
   *  renders disabled with a "recovering" label (Phase 2a pending policy). */
  recovering?: boolean;
  onMarkUnread?: () => void;
  onFork?: (executor: Executor) => void;
  /** Protocol head Fork entry (gian.proxy/2.0 proposal §10.6/§15): always
   *  present on the session menu when provided, greyed with `title` carrying
   *  the gating reason when disabled. */
  forkHead?: {
    disabled?: boolean;
    title?: string;
    onFork: () => void;
  };
  onDelete?: () => void;
}

/** The branch segment's worktree dropdown (view-level working-tree switch).
 *  Items are the workspace's working trees; `onPick` selects one. Every item
 *  shows the worktree directory name as its label; branch and "Primary" are
 *  secondary detail only. */
export interface BranchMenuActions {
  items: Array<{ id: string; label: string; detail?: string | null; active?: boolean }>;
  /** Refresh the available working trees immediately before opening. */
  onOpen?: () => void;
  onPick: (id: string) => void;
}

interface Props {
  segments: PathSegment[];
  onRenameSubmit?: (value: string) => void;
  onRenameCancel?: () => void;
  sessionMenu?: SessionMenuActions | null;
  branchMenu?: BranchMenuActions | null;
}

interface MenuItemDesc {
  key: string;
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  /** Render a divider above this item (group separator). */
  ruleBefore?: boolean;
  /** Danger (red) styling. */
  danger?: boolean;
  /** Inert while its operation is in flight (e.g. Force recover pending). */
  disabled?: boolean;
  /** Tooltip override — carries the gating reason on greyed standard
   *  controls (defaults to the label). */
  title?: string;
  /** Right-aligned hint, e.g. the F2 shortcut. */
  hint?: string;
}

/**
 * Build the ordered menu item list for the active context. Two distinct
 * layouts (decided 2026-06-29) — they differ in order, grouping and which
 * actions are destructive, so a single fixed template can't express them:
 *
 *  session : Rename · Copy · AssignTask? · Fork ┊ Unread ┊ Recover(red)
 *  subtask : Rename · Copy · Fork ┊ Unread ┊ Recover(red)
 *
 * 2026-08-03: the session menu's Fork×3 and Delete items were removed (fork
 * plumbing in use-topbar-model stays, unused by the menu); the subtask
 * menu's Delete item went with them. The task menu was dropped entirely when
 * the Tasks-view breadcrumb lost the task segment — task rename/done/delete
 * live on the sidebar rail row's ⋯ menu. 2026-08-05: the subtask menu's
 * Complete/Reopen item was removed too — completion is toggled from the
 * subtask row's hover check in the Tasks rail. 2026-08-21: the protocol head
 * Fork (§10.6) joined BOTH layouts — it is a standard control that stays
 * visible (greyed with its reason) everywhere (§15).
 */
function buildMenuItems(m: SessionMenuActions, t: (k: string) => string): MenuItemDesc[] {
  const items: MenuItemDesc[] = [
    { key: 'rename', icon: Pencil, label: t('path.menu.rename'), onClick: m.onRename, hint: 'F2' },
  ];
  const copy = () => {
    if (m.onCopyName) items.push({ key: 'copy', icon: Copy, label: t('path.menu.copyName'), onClick: m.onCopyName });
  };
  // Protocol head Fork (§10.6/§15): always on the menu, greyed with the
  // gating reason in the tooltip when either layer disallows it.
  const fork = () => {
    if (m.forkHead) items.push({
      key: 'fork',
      // Protocol Fork: git-fork, distinct from the breadcrumb's git-branch.
      icon: GitFork,
      label: t('fork.title'),
      onClick: m.forkHead.onFork,
      disabled: m.forkHead.disabled,
      ...(m.forkHead.title !== undefined ? { title: m.forkHead.title } : {}),
    });
  };

  if (m.kind === 'subtask') {
    copy();
    fork();
    if (m.onMarkUnread) items.push({ key: 'unread', icon: Mail, label: t('path.menu.markUnread'), onClick: m.onMarkUnread, ruleBefore: true });
    if (m.onForceRecover) items.push({ key: 'recover', icon: RefreshCw, label: t(m.recovering ? 'path.menu.recovering' : 'path.menu.forceRecover'), onClick: m.onForceRecover, danger: true, disabled: m.recovering, ruleBefore: true });
    return items;
  }

  // session (default)
  copy();
  if (m.onAssignTask) items.push({
    key: 'assign-task',
    icon: FolderInput,
    label: t('path.menu.assignTask'),
    onClick: m.onAssignTask,
  });
  fork();
  if (m.onMarkUnread) items.push({ key: 'unread', icon: Mail, label: t('path.menu.markUnread'), onClick: m.onMarkUnread });
  if (m.onForceRecover) items.push({ key: 'recover', icon: RefreshCw, label: t(m.recovering ? 'path.menu.recovering' : 'path.menu.forceRecover'), onClick: m.onForceRecover, danger: true, disabled: m.recovering, ruleBefore: true });
  return items;
}

export function PathBreadcrumb({ segments, onRenameSubmit, onRenameCancel, sessionMenu, branchMenu }: Props) {
  const t = useT();
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  // Branch segment worktree dropdown — mirrors the session menu above (own
  // open state + anchor/menu refs so an outside click or Escape closes it).
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const branchMenuRef = useRef<HTMLDivElement>(null);
  const branchAnchorRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!menuOpen && !branchMenuOpen) return;
    function onDown(e: PointerEvent) {
      const t = e.target as Node;
      if (menuRef.current?.contains(t)) return;
      if (anchorRef.current?.contains(t)) return;
      if (branchMenuRef.current?.contains(t)) return;
      if (branchAnchorRef.current?.contains(t)) return;
      setMenuOpen(false);
      setBranchMenuOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') { setMenuOpen(false); setBranchMenuOpen(false); }
    }
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen, branchMenuOpen]);

  function copy(idx: number, text: string) {
    try { void navigator.clipboard?.writeText(text); } catch (_) { /* ignore */ }
    setCopiedIdx(idx);
    window.setTimeout(() => {
      setCopiedIdx(curr => (curr === idx ? null : curr));
    }, 1400);
  }

  function handleSegClick(idx: number, seg: PathSegment) {
    if (seg.menuAnchor && sessionMenu) {
      // Mutually exclusive: opening one dropdown closes the other (2026-08-04
      // — both could stay open at once because the outside-click handler only
      // fires outside BOTH menus/anchors).
      setBranchMenuOpen(false);
      setMenuOpen(o => !o);
    } else if (seg.kind === 'branch' && branchMenu) {
      // With a branch menu wired up, clicking the branch switches worktree
      // instead of copying (copying stays available as a menu item).
      setMenuOpen(false);
      if (!branchMenuOpen) branchMenu.onOpen?.();
      setBranchMenuOpen(open => !open);
    } else {
      copy(idx, seg.label);
    }
  }

  if (!segments.length) {
    return <span className="path" style={{ flex: 1 }} />;
  }

  return (
    <div className="path">
      {segments.map((seg, i) => {
        const showMenu = seg.menuAnchor === true && menuOpen && sessionMenu;
        const showBranchMenu = seg.kind === 'branch' && branchMenuOpen && branchMenu;
        const isCopied = copiedIdx === i;
        return (
          <SegmentFragment key={i} idx={i} seg={seg} showSep={i > 0}>
            {seg.editing ? (
              <span className="path-editing">
                {seg.kind === 'branch' && (
                  <span className="path-seg-icon"><GitBranch data-icon="git-branch" size={ICON_SIZE_SMALL} aria-hidden /></span>
                )}
                <input
                  className="path-rename-input"
                  autoFocus
                  defaultValue={seg.label}
                  onBlur={e => onRenameSubmit?.(e.currentTarget.value)}
                  onKeyDown={e => {
                    // Skip while an IME composition is in flight — Chinese/
                    // Japanese/Korean input methods use Enter to commit the
                    // candidate, not to submit the rename.
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                    if (e.key === 'Escape') onRenameCancel?.();
                  }}
                />
              </span>
            ) : (
              <span
                className="path-seg-anchor"
                ref={seg.menuAnchor ? anchorRef : seg.kind === 'branch' ? branchAnchorRef : undefined}
              >
                <button
                  className={`path-seg ${seg.kind} ${isCopied ? 'copied' : ''}`}
                  title={seg.kind === 'branch' && branchMenu ? t('path.branch.switch') : seg.copyHint}
                  onClick={e => { e.stopPropagation(); handleSegClick(i, seg); }}
                >
                  {seg.kind === 'branch' && (
                    <span className="path-seg-icon"><GitBranch data-icon="git-branch" size={ICON_SIZE_SMALL} aria-hidden /></span>
                  )}
                  {seg.kind === 'environment' && seg.remote && (
                    <span className="path-seg-icon" data-testid="path-seg-remote"><Globe data-icon="globe" size={ICON_SIZE_SMALL} aria-hidden /></span>
                  )}
                  <span className="path-seg-label">{seg.label}</span>
                  {(seg.menuAnchor || (seg.kind === 'branch' && branchMenu)) && (
                    <span className="path-seg-affordance caret" aria-hidden>
                      <ChevronDown size={ICON_SIZE_SMALL} />
                    </span>
                  )}
                </button>
                {isCopied && (
                  <span className="path-copied" role="status">
                    <Check size={ICON_SIZE_SMALL} aria-hidden />
                    {t('common.copied')}
                  </span>
                )}
                {showMenu && sessionMenu && (
                  <div className="session-menu" ref={menuRef} onClick={e => e.stopPropagation()}>
                    {buildMenuItems(sessionMenu, t).map(it => (
                      <Fragment key={it.key}>
                        {it.ruleBefore && <div className="rule" />}
                        <button
                          className={`item${it.danger ? ' danger' : ''}`}
                          disabled={it.disabled}
                          title={it.title ?? it.label}
                          data-testid={`menu-${it.key}`}
                          onClick={() => { setMenuOpen(false); it.onClick(); }}
                        >
                          <it.icon size={ICON_SIZE_SMALL} aria-hidden /> {it.label}
                          {it.hint && <span className="sub">{it.hint}</span>}
                        </button>
                      </Fragment>
                    ))}
                  </div>
                )}
                {showBranchMenu && branchMenu && (
                  <div className="session-menu branch-menu" ref={branchMenuRef} onClick={e => e.stopPropagation()}>
                    {branchMenu.items.map(it => (
                      <button
                        key={it.id}
                        className={`item${it.active ? ' active' : ''}`}
                        title={it.label}
                        onClick={() => { setBranchMenuOpen(false); branchMenu.onPick(it.id); }}
                      >
                        {/* The check slot is always rendered so every label
                            starts at the same x, active row or not. Same
                            footprint as the session menu's leading icon. */}
                        <span className="item-check">{it.active && <Check size={ICON_SIZE_SMALL} aria-hidden />}</span>
                        <span className="item-label">{it.label}</span>
                        {/* Right-side detail uses the same `.sub` style as the
                            session menu's hint so both dropdowns read alike. */}
                        {it.detail && <span className="sub">{it.detail}</span>}
                      </button>
                    ))}
                  </div>
                )}
              </span>
            )}
          </SegmentFragment>
        );
      })}
      <span style={{ flex: 1 }} />
    </div>
  );
}

function SegmentFragment({
  showSep,
  children,
}: {
  idx: number;
  seg: PathSegment;
  showSep: boolean;
  children: React.ReactNode;
}) {
  if (!showSep) return <>{children}</>;
  return (
    <>
      <span className="path-sep"><ChevronRight data-icon="chevron-right" size={ICON_SIZE_SMALL} aria-hidden /></span>
      {children}
    </>
  );
}
