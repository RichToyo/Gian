// Quick Look: documents the app cannot show open in the macOS previewer.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canQuickLook, prefersQuickLook } from '../src/presentation/quick-look.js';

describe('Quick Look routing', () => {
  afterEach(() => {
    delete (window as { gianDesktop?: unknown }).gianDesktop;
  });

  it('prefers Quick Look for spreadsheets, documents, slides and media, not for text', () => {
    for (const path of ['/w/report.xlsx', '/w/Deck.PPTX', '/w/spec.pdf', '/w/clip.mov', '/w/notes.docx']) {
      expect(prefersQuickLook(path), path).toBe(true);
    }
    for (const path of ['/w/data.csv', '/w/README.md', '/w/app.ts', '/w/index.html', '/w/Makefile']) {
      expect(prefersQuickLook(path), path).toBe(false);
    }
  });

  it('is available only in the macOS desktop app, for local absolute paths', () => {
    expect(canQuickLook('/w/report.xlsx')).toBe(false);
    (window as { gianDesktop?: unknown }).gianDesktop = { platform: 'darwin', quickLook: vi.fn() };
    expect(canQuickLook('/w/report.xlsx')).toBe(true);
    expect(canQuickLook('relative/report.xlsx')).toBe(false);
    expect(canQuickLook('/api/remote/sessions/s/files/report.xlsx')).toBe(false);
    expect(canQuickLook(undefined)).toBe(false);
    (window as { gianDesktop?: unknown }).gianDesktop = { platform: 'linux', quickLook: vi.fn() };
    expect(canQuickLook('/w/report.xlsx')).toBe(false);
  });
});
