/**
 * S09 · Avatar crop and consistent identity (PRD §8, R5-D4; M0.3–6, M10.5).
 * One local resolver for the owner and every bot (Upload image or Letter),
 * the square crop modal, propagation to every surface that draws a face,
 * remote identities read-only with a clean fallback, and the M0.H adapter
 * seam (this device until the Host stores avatars; never a faked Host save).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { LocaleProvider } from '../src/i18n/index.js';
import { AvatarPicker, type AvatarValue } from '../src/settings/AvatarPicker.js';
import { BotAvatar } from '../src/components/AssistantAvatar.js';
import { OwnerAvatar } from '../src/bots/channel/avatars.js';
import { OwnerProfileFields } from '../src/settings/pages/ProfilePage.js';
import { Dialog } from '../src/ui/index.js';
import { resetV08Prefs, updateV08Prefs, AVATAR_UPLOAD } from '../src/settings/prefs-adapter.js';
import {
  __resetBotLooksForTest, botLookOf, defaultBotLook, forgetBotLook, remoteLook, seedColor, storeBotLook,
} from '../src/identity/looks.js';
import { configureIdentityApi, identityApi, localIdentityApi } from '../src/identity/identity-api.js';
import { createMockIdentityApi } from '../harness/fixtures/identity-mock.js';
import { saveBotAvatar } from '../src/identity/save-look.js';
import { CROP_BOX, centredCrop, clampCrop, cropSource, zoomCrop } from '../src/identity/AvatarCropDialog.js';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';

const IMAGE = 'data:image/png;base64,iVBORw0KGgo=';

/** jsdom decodes no images: this one "loads" at 800 × 400. */
class LoadedImage {
  naturalWidth = 800;
  naturalHeight = 400;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  set src(_value: string) { queueMicrotask(() => this.onload?.()); }
}

function inApp(node: React.ReactNode) {
  return <LocaleProvider locale="en">{node}</LocaleProvider>;
}

function Picker({ initial, onChange }: { initial: AvatarValue; onChange?: (next: AvatarValue) => void }) {
  const [value, setValue] = useState(initial);
  return <AvatarPicker name="Release Captain" value={value} onChange={next => { setValue(next); onChange?.(next); }} />;
}

function pngFile(bytes = 1200, type = 'image/png', name = 'release-captain.png'): File {
  const file = new File([new Uint8Array(Math.min(bytes, 2048))], name, { type });
  Object.defineProperty(file, 'size', { value: bytes });
  return file;
}

beforeEach(() => {
  __resetBotLooksForTest();
  resetV08Prefs();
  configureIdentityApi(null);
  __resetFeedback();
  vi.stubGlobal('Image', LoadedImage);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('crop math (I2: square, covered, centred)', () => {
  it('centres a landscape image under the square, covering it at zoom 1', () => {
    const state = centredCrop(800, 400);
    expect(cropSource(state)).toEqual({ sx: 200, sy: 0, size: 400 });
  });

  it('never leaves a gap inside the square when dragged or zoomed out', () => {
    const state = centredCrop(800, 400);
    expect(cropSource(clampCrop({ ...state, x: 9999 })).sx).toBe(0);
    expect(cropSource(clampCrop({ ...state, x: -9999 })).sx).toBe(400);
    expect(clampCrop({ ...state, zoom: 0.2 }).zoom).toBe(1);
    expect(clampCrop({ ...state, zoom: 99 }).zoom).toBe(4);
  });

  it('zooms around the centre of the square', () => {
    const zoomed = zoomCrop(centredCrop(800, 400), 2);
    const source = cropSource(zoomed);
    expect(source.size).toBeCloseTo(200);
    expect(source.sx + source.size / 2).toBeCloseTo(400);
    expect(source.sy + source.size / 2).toBeCloseTo(200);
    expect(CROP_BOX).toBe(260);
  });
});

describe('the Upload | Letter picker and its crop modal (PRD §8)', () => {
  it('does not save an empty image when switching tabs without an upload', () => {
    const onChange = vi.fn();
    render(inApp(<Picker initial={{ kind: 'letter', color: 'teal' }} onChange={onChange} />));
    fireEvent.click(screen.getByTestId('avatar-mode-upload'));
    expect(screen.getByTestId('avatar-file')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('avatar-mode-letter'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('refuses a wrong type or an image over 5 MB before any crop', async () => {
    render(inApp(<Picker initial={{ kind: 'letter', color: 'teal' }} />));
    fireEvent.click(screen.getByTestId('avatar-mode-upload'));
    fireEvent.change(screen.getByTestId('avatar-file'), { target: { files: [pngFile(1200, 'image/gif', 'a.gif')] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Use a PNG, JPG or WebP image.');
    fireEvent.change(screen.getByTestId('avatar-file'), { target: { files: [pngFile(AVATAR_UPLOAD.maxBytes + 1)] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('That image is over 5 MB.');
    expect(screen.queryByTestId('avatar-crop')).toBeNull();
  });

  it('crops a chosen image in a modal (drag, keys, zoom, four previews), then uses it', async () => {
    const onChange = vi.fn();
    render(inApp(<Picker initial={{ kind: 'letter', color: 'teal' }} onChange={onChange} />));
    fireEvent.click(screen.getByTestId('avatar-mode-upload'));
    fireEvent.change(screen.getByTestId('avatar-file'), { target: { files: [pngFile(1_258_291)] } });
    const crop = await screen.findByTestId('avatar-crop');
    expect(within(crop).getByTestId('avatar-crop-file')).toHaveTextContent('release-captain.png · 1.2 MB');
    const stage = within(crop).getByTestId('avatar-crop-stage');
    await waitFor(() => expect(stage).toHaveAttribute('data-zoom', '1.00'));
    expect(within(crop).getByTestId('avatar-crop-preview').children).toHaveLength(4);
    const x = Number(stage.getAttribute('data-x'));
    fireEvent.keyDown(stage, { key: 'ArrowLeft' });
    expect(Number(stage.getAttribute('data-x'))).toBe(x + 8);
    fireEvent.change(within(crop).getByTestId('avatar-crop-zoom'), { target: { value: '2' } });
    expect(stage).toHaveAttribute('data-zoom', '2.00');
    fireEvent.click(within(crop).getByTestId('avatar-crop-use'));
    await waitFor(() => expect(screen.queryByTestId('avatar-crop')).toBeNull());
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ kind: 'image', color: 'teal' }));
    expect(screen.getByTestId('avatar-choose')).toHaveTextContent('Replace…');
    expect(screen.getAllByTestId('identity-face')[0]).toHaveAttribute('data-look', 'image');
  });

  it('Escape closes only the crop modal, never the dialog that opened it', async () => {
    const onClose = vi.fn();
    render(inApp(
      <Dialog title="New local bot" onClose={onClose}>
        <Picker initial={{ kind: 'letter', color: 'teal' }} />
      </Dialog>,
    ));
    fireEvent.click(screen.getByTestId('avatar-mode-upload'));
    fireEvent.change(screen.getByTestId('avatar-file'), { target: { files: [pngFile()] } });
    // It takes keys from the moment it has the focus, a little after it is there.
    await waitFor(() => expect(screen.getByTestId('avatar-crop-stage')).toHaveFocus());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('avatar-crop')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('retains the upload through Letter, recoloring and reopening, then allows replacement', async () => {
    const onChange = vi.fn();
    const old = 'data:image/png;base64,YQ==';
    const picker = render(inApp(<Picker initial={{ kind: 'image', dataUrl: old, color: 'rose' }} onChange={onChange} />));
    fireEvent.click(screen.getByTestId('avatar-mode-letter'));
    expect(screen.getByTestId('identity-face')).toHaveAttribute('data-look', 'letter');
    expect(screen.getAllByRole('radio', { name: /Ember|Rose|Plum|Ink|Azure|Teal|Moss|Citron/ })).toHaveLength(8);
    fireEvent.click(screen.getByTestId('avatar-color-teal'));
    expect(onChange).toHaveBeenLastCalledWith({ kind: 'letter', color: 'teal', dataUrl: old });
    picker.unmount();
    render(inApp(<Picker initial={onChange.mock.lastCall![0]} onChange={onChange} />));
    fireEvent.click(screen.getByTestId('avatar-mode-upload'));
    expect(onChange).toHaveBeenLastCalledWith({ kind: 'image', color: 'teal', dataUrl: old });
    expect(screen.getByTestId('identity-face')).toHaveAttribute('data-look', 'image');
    fireEvent.click(screen.getByTestId('avatar-choose'));
    fireEvent.change(screen.getByTestId('avatar-file'), { target: { files: [pngFile()] } });
    const useCrop = await screen.findByTestId('avatar-crop-use');
    await waitFor(() => expect(useCrop).toBeEnabled());
    fireEvent.click(useCrop);
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith({ kind: 'image', color: 'teal', dataUrl: expect.not.stringMatching(/YQ==$/) }));
  });
});

describe('one look everywhere (M0.6)', () => {
  it("updates every bot face at once when its look changes, and forgets a deleted bot's", () => {
    render(inApp(<><BotAvatar bot={{ id: 'b1', name: 'Dev Bot', color: 'blue' }} size={20} /><BotAvatar bot={{ id: 'b1', name: 'Dev Bot' }} size={36} /></>));
    const faces = () => screen.getAllByRole('img', { name: 'Dev Bot' });
    expect(faces()[0]).toHaveAttribute('data-color', 'azure');
    expect(faces()[0]).toHaveTextContent('D');
    act(() => storeBotLook('b1', { kind: 'image', dataUrl: IMAGE, color: 'azure' }));
    expect(faces().map(face => face.getAttribute('data-look'))).toEqual(['image', 'image']);
    act(() => storeBotLook('b1', { kind: 'letter', dataUrl: IMAGE, color: 'azure' }));
    expect(faces()[0]).toHaveAttribute('data-look', 'letter');
    act(() => forgetBotLook('b1'));
    expect(faces()[0]).toHaveAttribute('data-look', 'letter');
  });

  it("draws the owner's profile look on messages, not a fixed initial", () => {
    render(inApp(<OwnerAvatar size={28} />));
    expect(screen.getByTestId('identity-face')).toHaveTextContent('Y');
    act(() => updateV08Prefs(prefs => ({ ...prefs, owner: { name: 'Toni', avatar: { kind: 'letter', color: 'moss' } } })));
    expect(screen.getByTestId('identity-face')).toHaveTextContent('T');
    expect(screen.getByTestId('identity-face')).toHaveAttribute('data-color', 'moss');
    act(() => updateV08Prefs(prefs => ({ ...prefs, owner: { ...prefs.owner, avatar: { kind: 'image', dataUrl: IMAGE, color: 'moss' } } })));
    expect(screen.getByTestId('identity-face')).toHaveAttribute('data-look', 'image');
  });

  it('keeps the 0.7.6 colour as the default letter colour, else one per id', () => {
    expect(defaultBotLook({ id: 'x', color: 'indigo' })).toEqual({ kind: 'letter', color: 'ink' });
    expect(defaultBotLook({ id: 'x' })).toEqual({ kind: 'letter', color: seedColor('x') });
    expect(botLookOf({ id: 'x', color: 'green' }).color).toBe('moss');
  });

  it('prefers the Host look over a stale cached look and retains both fallbacks', () => {
    const cached = { kind: 'letter', color: 'rose' } as const;
    const authoritative = { kind: 'image', dataUrl: IMAGE, color: 'azure' } as const;
    storeBotLook('x', cached);
    expect(botLookOf({ id: 'x', look: authoritative })).toEqual(authoritative);
    expect(botLookOf({ id: 'x' })).toEqual(cached);
    expect(botLookOf({ id: 'bot_x' })).toEqual(cached);
    expect(botLookOf({ id: 'bot_x', look: authoritative })).toEqual(authoritative);
    expect(botLookOf({ id: 'x', look: null })).toEqual(cached);
    expect(botLookOf({ id: 'other', color: 'green' })).toEqual(defaultBotLook({ id: 'other', color: 'green' }));
  });
});

describe('remote identities are read-only (0.7.7 seam)', () => {
  it("shows a remote bot's own image, never a local look stored under the same id", () => {
    storeBotLook('remote:env:r1', { kind: 'letter', color: 'rose' });
    render(inApp(<BotAvatar bot={{ id: 'remote:env:r1', name: 'Ops' }} remote={{ avatarUrl: 'https://host.example/ops.png' }} />));
    const avatar = screen.getByRole('img', { name: 'Ops' });
    expect(avatar).toHaveAttribute('data-remote', 'true');
    expect(avatar).toHaveAttribute('data-look', 'image');
  });

  it('falls back cleanly to a deterministic monogram without an image or when it fails to load', () => {
    render(inApp(<>
      <BotAvatar bot={{ id: 'remote:env:r2', name: 'Scribe' }} remote={{}} />
      <BotAvatar bot={{ id: 'remote:env:r3', name: 'Gone' }} remote={{ avatarUrl: 'https://host.example/gone.png' }} />
    </>));
    const plain = screen.getByRole('img', { name: 'Scribe' });
    expect(plain).toHaveAttribute('data-look', 'letter');
    expect(plain).toHaveAttribute('data-color', remoteLook({ id: 'remote:env:r2', name: 'Scribe' }).color);
    const gone = screen.getByRole('img', { name: 'Gone' });
    fireEvent.error(gone.querySelector('img')!);
    expect(within(gone).getByTestId('identity-face')).toHaveAttribute('data-look', 'letter');
    expect(within(gone).getByTestId('identity-face')).toHaveTextContent('G');
  });
});

describe('where looks are saved (M0.H seam)', () => {
  it('keeps them on this device by default and says so', async () => {
    expect(identityApi()).toBe(localIdentityApi);
    expect(localIdentityApi.hostPersistence).toBe(false);
    render(inApp(<OwnerProfileFields />));
    expect(screen.getByTestId('avatar-saved-note')).toHaveTextContent('Saved on this device');
    fireEvent.click(screen.getByTestId('avatar-color-plum'));
    await waitFor(() => expect(screen.getAllByTestId('identity-face')[0]).toHaveAttribute('data-color', 'plum'));
  });

  it('goes through a Host adapter when one is configured, and reports a refused save', async () => {
    const api = createMockIdentityApi();
    configureIdentityApi(api);
    expect(await saveBotAvatar('b1', { kind: 'letter', color: 'ink' })).toBe(true);
    expect(api.saved).toEqual([{ kind: 'bot', botId: 'b1', look: { kind: 'letter', color: 'ink' } }]);
    expect(botLookOf({ id: 'b1' })).toEqual({ kind: 'letter', color: 'ink' });
    configureIdentityApi(createMockIdentityApi({ fail: true }));
    expect(await saveBotAvatar('b1', { kind: 'letter', color: 'rose' })).toBe(false);
    expect(botLookOf({ id: 'b1' }).color).toBe('ink');
    expect(getSnapshot().toasts.at(-1)).toMatchObject({ kind: 'error', message: 'The Host could not save the avatar.' });
  });
});
