import { useT } from '../../i18n/index.js';

/** The owner's avatar in the channel: the first letter of "You". */
export function OwnerAvatar({ size = 32 }: { size?: number }) {
  const t = useT();
  return (
    <span className="bc-uav" data-size={size <= 16 ? 'xs' : size <= 26 ? 'sm' : 'md'} style={{ width: size, height: size }} aria-hidden>
      {t('channel.you').slice(0, 1)}
    </span>
  );
}
