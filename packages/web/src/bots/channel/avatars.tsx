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

/** A remote human colleague's monogram avatar on Company IM channel/DM rows. */
export function PeerAvatar({ id, name, size = 32 }: { id: string; name: string; size?: number }) {
  const look = remoteLook({ id, name });
  return (
    <span className="bc-uav" data-size={size <= 16 ? 'xs' : size <= 26 ? 'sm' : 'md'} style={{ width: size, height: size }} aria-hidden
          data-look={look.kind}>
      <IdentityFace name={name} look={look} size={size} shape="tile" />
    </span>
  );
}
