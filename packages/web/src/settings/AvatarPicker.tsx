import { useRef, useState } from 'react';
import type { Accent } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { AVATAR_COLORS, AVATAR_UPLOAD, type OwnerProfile } from './prefs-adapter.js';
import { IdentityFace } from '../identity/IdentityFace.js';
import { AvatarCropDialog } from '../identity/AvatarCropDialog.js';

export type AvatarValue = OwnerProfile['avatar'];

/** An avatar: the uploaded image, else the initial on its colour (design-v1 `.av` tile). */
export function AvatarFace({ name, avatar, size = 28, className = '', shape = 'tile' }: {
  name: string;
  avatar: AvatarValue;
  size?: number;
  className?: string;
  shape?: 'round' | 'tile';
}) {
  return <IdentityFace name={name} look={avatar} size={size} shape={shape} className={className} />;
}

function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/**
 * The compact avatar picker (Rev 5 #3, R5-D4): one row with the preview,
 * a segmented **Upload | Letter** choice, then that option's control inline
 * (Choose image… / Replace…, or the 8 colours). A chosen image opens the
 * square crop modal (PRD §8 / I2) before it is used. The file limits are on
 * the button's tooltip and in a short hint. `note` (e.g. "Saved on this
 * device") follows the control.
 */
export function AvatarPicker({ name, value, onChange, shape = 'tile', note, disabled = false }: {
  name: string;
  value: AvatarValue;
  onChange: (next: AvatarValue) => void;
  /** design-v1 draws everyone as a rounded tile; `round` is the picker's option. */
  shape?: 'round' | 'tile';
  note?: string | null;
  disabled?: boolean;
}) {
  const t = useT();
  const fileRef = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<'upload' | 'letter'>(value.kind === 'image' ? 'upload' : 'letter');
  const [error, setError] = useState<string | null>(null);
  const [cropping, setCropping] = useState<{ src: string; name: string; size: number } | null>(null);
  const limits = t('settings8.avatar.limits');

  const choose = async (file: File | undefined) => {
    if (!file) return;
    if (!(AVATAR_UPLOAD.types as readonly string[]).includes(file.type)) { setError(t('settings8.avatar.badType')); return; }
    if (file.size > AVATAR_UPLOAD.maxBytes) { setError(t('settings8.avatar.tooBig')); return; }
    setError(null);
    try {
      setCropping({ src: await readFile(file), name: file.name, size: file.size });
    } catch {
      setError(t('settings8.avatar.badType'));
    }
  };

  return (
    <div className="av8-picker" data-testid="avatar-picker">
      <AvatarFace name={name || '?'} avatar={value} size={44} shape={shape} />
      <div className="seg8" role="radiogroup" aria-label={t('settings8.avatar.label')}>
        {(['upload', 'letter'] as const).map(option => (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={mode === option}
            className={mode === option ? 'on' : ''}
            data-testid={`avatar-mode-${option}`}
            disabled={disabled}
            onClick={() => {
              setMode(option);
              setError(null);
              if (option === 'letter' && value.kind === 'image') onChange({ ...value, kind: 'letter' });
              if (option === 'upload' && value.kind === 'letter' && value.dataUrl) {
                onChange({ kind: 'image', dataUrl: value.dataUrl, color: value.color });
              }
            }}
          >
            {t(option === 'upload' ? 'settings8.avatar.upload' : 'settings8.avatar.letter')}
          </button>
        ))}
      </div>
      {mode === 'upload' ? (
        <div className="av8-upload">
          <button type="button" className="btn8" title={limits} data-testid="avatar-choose" disabled={disabled} onClick={() => fileRef.current?.click()}>
            {t(value.kind === 'image' ? 'settings8.avatar.replace' : 'settings8.avatar.choose')}
          </button>
          <span className="hint8" role={error ? 'alert' : undefined}>{error ?? limits}</span>
          <input
            ref={fileRef}
            type="file"
            hidden
            accept={AVATAR_UPLOAD.types.join(',')}
            data-testid="avatar-file"
            onChange={event => { void choose(event.target.files?.[0]); event.target.value = ''; }}
          />
        </div>
      ) : (
        <div className="av8-swatches" role="radiogroup" aria-label={t('settings8.avatar.color')}>
          {AVATAR_COLORS.map(color => (
            <button
              key={color.key}
              type="button"
              role="radio"
              aria-checked={value.kind === 'letter' && value.color === color.key}
              aria-label={color.name}
              title={color.name}
              className={`sw8${value.kind === 'letter' && value.color === color.key ? ' on' : ''}`}
              style={{ background: color.css }}
              data-testid={`avatar-color-${color.key}`}
              disabled={disabled}
              onClick={() => onChange({ ...value, kind: 'letter', color: color.key as Accent })}
            />
          ))}
        </div>
      )}
      {note && <span className="av8-saved" data-testid="avatar-saved-note">{note}</span>}
      {cropping && (
        <AvatarCropDialog
          src={cropping.src}
          fileName={cropping.name}
          fileSize={cropping.size}
          onCancel={() => setCropping(null)}
          onChooseAnother={() => fileRef.current?.click()}
          onUse={dataUrl => { setCropping(null); setMode('upload'); onChange({ kind: 'image', dataUrl, color: value.color }); }}
        />
      )}
    </div>
  );
}
