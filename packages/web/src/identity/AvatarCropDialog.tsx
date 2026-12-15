import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { Upload, ZoomIn, ZoomOut } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { AVATAR_UPLOAD } from '../settings/prefs-adapter.js';
import '../styles/identity.css';

/** The stage and the square the image is cropped to (design-v1 `.cr-stage`, `.cr-box`). */
export const CROP_STAGE = 340;
export const CROP_BOX = 260;
const BOX_AT = (CROP_STAGE - CROP_BOX) / 2;
export const MAX_ZOOM = 4;
const PREVIEWS = [56, 36, 20, 14] as const;

export interface CropState { width: number; height: number; zoom: number; x: number; y: number }

function scaleOf(state: Pick<CropState, 'width' | 'height' | 'zoom'>): number {
  return (CROP_BOX / Math.min(state.width, state.height)) * state.zoom;
}

/** Keeps the crop square covered: the image never leaves a gap inside it. */
export function clampCrop(state: CropState): CropState {
  const zoom = Math.min(MAX_ZOOM, Math.max(1, state.zoom));
  const scale = scaleOf({ ...state, zoom });
  const minX = BOX_AT + CROP_BOX - state.width * scale;
  const minY = BOX_AT + CROP_BOX - state.height * scale;
  return { ...state, zoom, x: Math.min(BOX_AT, Math.max(minX, state.x)), y: Math.min(BOX_AT, Math.max(minY, state.y)) };
}

/** The image centred under the square at the given zoom. */
export function centredCrop(width: number, height: number, zoom = 1): CropState {
  const scale = scaleOf({ width, height, zoom });
  return clampCrop({ width, height, zoom, x: CROP_STAGE / 2 - (width * scale) / 2, y: CROP_STAGE / 2 - (height * scale) / 2 });
}

/** Zoom around the square's centre, keeping what is under it in place. */
export function zoomCrop(state: CropState, zoom: number): CropState {
  const before = scaleOf(state);
  const next = { ...state, zoom: Math.min(MAX_ZOOM, Math.max(1, zoom)) };
  const after = scaleOf(next);
  const centre = CROP_STAGE / 2;
  return clampCrop({ ...next, x: centre - ((centre - state.x) / before) * after, y: centre - ((centre - state.y) / before) * after });
}

/** The source pixels inside the square. */
export function cropSource(state: CropState): { sx: number; sy: number; size: number } {
  const scale = scaleOf(state);
  return { sx: (BOX_AT - state.x) / scale, sy: (BOX_AT - state.y) / scale, size: CROP_BOX / scale };
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('decode'));
    image.src = src;
  });
}

/** Draws the square at 256 × 256 (Rev 3). Without a canvas (tests), the original. */
async function renderCrop(src: string, state: CropState): Promise<string> {
  try {
    const image = await loadImage(src);
    const canvas = document.createElement('canvas');
    canvas.width = AVATAR_UPLOAD.size; canvas.height = AVATAR_UPLOAD.size;
    const context = canvas.getContext('2d');
    if (!context) return src;
    const { sx, sy, size } = cropSource(state);
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, sx, sy, size, size, 0, 0, AVATAR_UPLOAD.size, AVATAR_UPLOAD.size);
    return canvas.toDataURL('image/png');
  } catch {
    return src;
  }
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * The square crop modal (PRD §8 / I2, design-v1 `cropModal`): drag the image
 * under the square, zoom with the slider (or + / −, arrows to nudge), see it
 * at 56 / 36 / 20 / 14 px, then **Use image** saves 256 × 256. Escape closes
 * only this modal, never the dialog that opened it.
 */
export function AvatarCropDialog({ src, fileName, fileSize, onCancel, onUse, onChooseAnother }: {
  src: string;
  fileName: string;
  fileSize: number;
  onCancel: () => void;
  onUse: (dataUrl: string) => void;
  onChooseAnother: () => void;
}) {
  const t = useT();
  const [state, setState] = useState<CropState | null>(null);
  const [busy, setBusy] = useState(false);
  const drag = useRef<{ id: number; x: number; y: number; from: CropState } | null>(null);

  useEffect(() => {
    let live = true;
    setState(null);
    loadImage(src)
      .then(image => { if (live) setState(centredCrop(image.naturalWidth || CROP_BOX, image.naturalHeight || CROP_BOX)); })
      .catch(() => { if (live) setState(centredCrop(CROP_BOX, CROP_BOX)); });
    return () => { live = false; };
  }, [src]);

  useEffect(() => {
    // Capture phase: the dialog behind (New bot, Gear) must not close too.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      if (!busy) onCancel();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [busy, onCancel]);

  const scale = state ? scaleOf(state) : 1;
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!state) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, from: state };
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const from = drag.current;
    if (!from || from.id !== event.pointerId) return;
    setState(clampCrop({ ...from.from, x: from.from.x + event.clientX - from.x, y: from.from.y + event.clientY - from.y }));
  };
  const onPointerUp = () => { drag.current = null; };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!state) return;
    const step = event.shiftKey ? 32 : 8;
    const moves: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    if (moves[event.key]) {
      event.preventDefault();
      setState(clampCrop({ ...state, x: state.x + moves[event.key]![0], y: state.y + moves[event.key]![1] }));
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault(); setState(zoomCrop(state, state.zoom + 0.25));
    } else if (event.key === '-') {
      event.preventDefault(); setState(zoomCrop(state, state.zoom - 0.25));
    }
  };
  const use = async () => {
    if (!state) return;
    setBusy(true);
    try { onUse(await renderCrop(src, state)); } finally { setBusy(false); }
  };

  const preview = (size: number): CSSProperties => {
    if (!state) return { width: size, height: size };
    const k = size / CROP_BOX;
    return {
      width: size, height: size, borderRadius: size <= 14 ? 4 : Math.round(size * 0.28),
      backgroundImage: `url("${src}")`,
      backgroundSize: `${state.width * scale * k}px ${state.height * scale * k}px`,
      backgroundPosition: `${(state.x - BOX_AT) * k}px ${(state.y - BOX_AT) * k}px`,
    };
  };

  return createPortal(
    <div className="ws-dialog-backdrop" onClick={event => { event.stopPropagation(); if (!busy) onCancel(); }}>
      <div className="ws-dialog crop8" role="dialog" aria-modal="true" aria-label={t('identity.crop.title')} data-testid="avatar-crop"
           onClick={event => event.stopPropagation()}>
        <header className="ws-dialog-head crop8-h">
          <h2 className="ws-dialog-title">{t('identity.crop.title')}</h2>
          <span className="crop8-file" data-testid="avatar-crop-file">{fileName} · {formatBytes(fileSize)}</span>
        </header>
        <div className="ws-dialog-body">
        <div className="crop8-b">
          <div
            className="crop8-stage"
            tabIndex={0}
            role="group"
            aria-label={t('identity.crop.stage')}
            data-testid="avatar-crop-stage"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onKeyDown={onKeyDown}
            data-x={state ? Math.round(state.x) : undefined}
            data-y={state ? Math.round(state.y) : undefined}
            data-zoom={state ? state.zoom.toFixed(2) : undefined}
          >
            {state && (
              <img src={src} alt="" draggable={false}
                   style={{ left: state.x, top: state.y, width: state.width * scale, height: state.height * scale }} />
            )}
            <div className="crop8-box" aria-hidden />
          </div>
          <div className="crop8-side">
            <div className="crop8-k">{t('identity.crop.preview')}</div>
            <div className="crop8-prev" data-testid="avatar-crop-preview">
              {PREVIEWS.map(size => <span key={size} style={preview(size)} />)}
            </div>
            <div className="crop8-lab">{PREVIEWS.map(size => <span key={size} style={{ width: size }}>{size === 14 ? '14 px' : size}</span>)}</div>
            <div className="crop8-k">{t('identity.crop.zoom')}</div>
            <div className="crop8-zoom">
              <ZoomOut aria-hidden />
              <input type="range" min={1} max={MAX_ZOOM} step={0.01} value={state?.zoom ?? 1} disabled={!state}
                     aria-label={t('identity.crop.zoom')} data-testid="avatar-crop-zoom"
                     onChange={event => { if (state) setState(zoomCrop(state, Number(event.target.value))); }} />
              <ZoomIn aria-hidden />
            </div>
            <p className="crop8-note">{t('identity.crop.note')}</p>
          </div>
        </div>
        <div className="crop8-f">
          <button type="button" className="btn sm" onClick={onChooseAnother} disabled={busy} data-testid="avatar-crop-another">
            <Upload size={13} aria-hidden />{t('identity.crop.another')}
          </button>
          <span className="fill" />
          <button type="button" className="btn sm ghost" onClick={onCancel} disabled={busy} data-testid="avatar-crop-cancel">{t('common.cancel')}</button>
          <button type="button" className="btn sm primary" onClick={() => { void use(); }} disabled={busy || !state} data-testid="avatar-crop-use">
            {t('identity.crop.use')}
          </button>
        </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
