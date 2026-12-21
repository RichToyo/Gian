import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';

const VIEWPORT_MARGIN = 8;
const MENU_GAP = 4;

interface MenuPosition {
  top: number;
  left: number;
  maxHeight: number;
}

function getMenuItems(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)'));
}

/**
 * Portal-rendered dropdown menu anchored to a trigger element.
 * Renders into `document.body` with `position: fixed` and high z-index so it
 * is never clipped by `overflow: hidden` preview/panel containers.
 * Supports Escape (restoring focus), ArrowUp/ArrowDown/Home/End navigation,
 * viewport edge clamping, and outside pointerdown dismissal.
 */
export function PortalMenu({
  open,
  anchorRef,
  returnFocusRef,
  onClose,
  align = 'end',
  className = 'sheet-act-menu',
  ariaLabel,
  children,
}: {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  align?: 'start' | 'end';
  className?: string;
  ariaLabel?: string;
  children: ReactNode;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<MenuPosition | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }

    const updatePosition = () => {
      const anchor = anchorRef.current;
      const menu = menuRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      const menuWidth = menu?.offsetWidth || 200;
      const menuHeight = menu?.offsetHeight || 220;

      const spaceBelow = vh - rect.bottom - MENU_GAP - VIEWPORT_MARGIN;
      const spaceAbove = rect.top - MENU_GAP - VIEWPORT_MARGIN;
      const openUpward = spaceBelow < Math.min(menuHeight, 180) && spaceAbove > spaceBelow;

      let top: number;
      let maxHeight: number;
      if (openUpward) {
        maxHeight = Math.max(120, Math.min(340, spaceAbove));
        const usedHeight = Math.min(menuHeight, maxHeight);
        top = Math.max(VIEWPORT_MARGIN, rect.top - MENU_GAP - usedHeight);
      } else {
        maxHeight = Math.max(120, Math.min(340, spaceBelow));
        top = Math.min(vh - VIEWPORT_MARGIN - 40, rect.bottom + MENU_GAP);
      }

      let left = align === 'end' ? rect.right - menuWidth : rect.left;
      left = Math.max(VIEWPORT_MARGIN, Math.min(left, vw - menuWidth - VIEWPORT_MARGIN));

      setPos({ top, left, maxHeight });
    };

    updatePosition();
    const raf = window.requestAnimationFrame(updatePosition);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, anchorRef, align]);

  useEffect(() => {
    if (!open) return;

    function onPointerDown(event: PointerEvent) {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      onClose();
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        (returnFocusRef?.current ?? anchorRef.current)?.focus();
      }
    }

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, anchorRef, returnFocusRef, onClose]);

  if (!open || typeof document === 'undefined') return null;

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = getMenuItems(menuRef.current);
    if (items.length === 0) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
      items[next]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = currentIndex <= 0 ? items.length - 1 : currentIndex - 1;
      items[prev]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  return createPortal(
    <div
      ref={menuRef}
      className={`${className} portal-menu`}
      role="menu"
      aria-label={ariaLabel}
      onKeyDown={onMenuKeyDown}
      style={{
        position: 'fixed',
        top: pos ? `${pos.top}px` : '-9999px',
        left: pos ? `${pos.left}px` : '-9999px',
        right: 'auto',
        maxHeight: pos ? `${pos.maxHeight}px` : '340px',
        zIndex: 1200,
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
