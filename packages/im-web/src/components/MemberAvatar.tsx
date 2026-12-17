import { useEffect, useState } from 'react';
import type { Member } from '../api/contract';

const LOOK_COLORS = new Set(['ember', 'rose', 'plum', 'ink', 'azure', 'teal', 'moss', 'citron']);
const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpe?g|gif|webp|avif|bmp|ico);base64,/i;

export function safeAvatarSrc(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('https://') || SAFE_DATA_IMAGE_RE.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export function normalizeLookColor(color?: string | null): string | undefined {
  if (!color) return undefined;
  const lower = color.trim().toLowerCase();
  return LOOK_COLORS.has(lower) ? lower : undefined;
}

export function MemberAvatar({
  member,
  fallbackName,
  size = 'md',
  showPresence = false,
}: {
  member?: Pick<Member, 'display_name' | 'avatar_url' | 'metadata' | 'presence'> | null;
  fallbackName?: string;
  size?: 'sm' | 'md' | 'lg';
  showPresence?: boolean;
}) {
  const look = member?.metadata?.look;
  const lookImage = safeAvatarSrc(look?.dataUrl ?? look?.image);
  const resolvedSrc = (look?.kind === 'image' || lookImage ? lookImage : null) ?? safeAvatarSrc(member?.avatar_url);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  useEffect(() => {
    if (failedSrc && failedSrc !== resolvedSrc) setFailedSrc(null);
  }, [failedSrc, resolvedSrc]);

  const showImage = Boolean(resolvedSrc && failedSrc !== resolvedSrc);
  const label = (member?.display_name ?? fallbackName ?? '').trim() || 'Unknown';
  const letter = (look?.letter?.trim() || label).slice(0, 1).toUpperCase() || '?';
  const color = normalizeLookColor(look?.color);
  const sizeClass = size === 'lg' ? ' large' : size === 'sm' ? ' small' : '';
  const presence = showPresence && (member?.presence === 'online' || member?.presence === 'offline')
    ? member.presence
    : null;

  return (
    <span className={`avatar-wrap${sizeClass}`}>
      <span
        className={`avatar${sizeClass}${showImage ? ' has-image' : ''}`}
        data-look-color={showImage ? undefined : color}
        aria-hidden={showImage ? undefined : true}
      >
        {showImage ? (
          <img
            className="avatar-img"
            src={resolvedSrc!}
            alt={`${label} avatar`}
            onError={() => setFailedSrc(resolvedSrc)}
          />
        ) : (
          letter
        )}
      </span>
      {presence && (
        <span
          className={`presence-dot ${presence}`}
          data-presence={presence}
          aria-label={presence === 'online' ? 'Online' : 'Offline'}
          title={presence === 'online' ? 'Online' : 'Offline'}
        />
      )}
    </span>
  );
}
