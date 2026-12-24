import { useT } from '../../i18n/index.js';
import { IdentityFace } from '../../identity/IdentityFace.js';
import { remoteLook, useOwnerLook } from '../../identity/looks.js';

/** The owner's avatar on every message, thread, receipt and user turn
 *  (PRD §8, M0.6): the profile's uploaded image, else its initial on the
 *  chosen colour — the same look as the avatar menu and Settings › Profile. */
export function OwnerAvatar({ size = 32 }: { size?: number }) {
  const t = useT();
  const owner = useOwnerLook(t('channel.you'));
  return (
    <span className="bc-uav" data-size={size <= 16 ? 'xs' : size <= 26 ? 'sm' : 'md'} style={{ width: size, height: size }} aria-hidden
          data-look={owner.avatar.kind}>
      <IdentityFace name={owner.name} look={owner.avatar} size={size} shape="tile" />
    </span>
  );
}

/** A remote human colleague's avatar on IM channel/DM rows: the image their
 *  home sent (`avatarUrl`, e.g. a Slack member's), else their monogram. */
export function PeerAvatar({ id, name, size = 32, avatarUrl = null }: { id: string; name: string; size?: number; avatarUrl?: string | null }) {
  const look = remoteLook({ id, name, avatarUrl });
  return (
    <span className="bc-uav" data-size={size <= 16 ? 'xs' : size <= 26 ? 'sm' : 'md'} style={{ width: size, height: size }} aria-hidden
          data-look={look.kind}>
      <IdentityFace name={name} look={look} size={size} shape="tile" />
    </span>
  );
}
