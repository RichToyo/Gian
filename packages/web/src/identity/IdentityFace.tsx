import { useState, type CSSProperties } from 'react';
import { avatarColorCss } from '../settings/prefs-adapter.js';
import { initialOf, type IdentityLook } from './looks.js';
import '../styles/identity.css';

/**
 * One avatar (PRD §8): the uploaded image, else the initial on its colour.
 * A rounded tile (design-v1 `.av`) for the owner and bots alike. An image that
 * fails to load (a remote host's URL gone) falls back to the letter.
 */
export function IdentityFace({ name, look, size = 28, shape = 'tile', className = '', label }: {
  name: string;
  look: IdentityLook;
  size?: number;
  shape?: 'round' | 'tile';
  className?: string;
  /** Accessible name; omitted = decorative (the name is next to it). */
  label?: string;
}) {
  const [broken, setBroken] = useState<string | null>(null);
  const image = look.kind === 'image' && broken !== look.dataUrl ? look.dataUrl : null;
  const style = {
    '--id-s': `${size}px`,
    '--id-c': avatarColorCss(look.color),
    fontSize: Math.max(8, Math.round(size * 0.5)),
  } as CSSProperties;
  const a11y = label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true as const };
  return (
    <span
      className={`id8 ${shape} ${image ? 'pic' : 'mono'} ${className}`.trim()}
      style={style}
      data-look={image ? 'image' : 'letter'}
      data-color={look.color}
      data-testid="identity-face"
      {...a11y}
    >
      {image ? <img src={image} alt="" draggable={false} onError={() => setBroken(image)} /> : initialOf(name)}
    </span>
  );
}
