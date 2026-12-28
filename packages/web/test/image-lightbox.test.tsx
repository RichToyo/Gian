/** A picture looked at (v0.8.5): the focus goes in and comes back by the rules of the dialogs. */
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ImageLightbox } from '../src/components/ImageLightbox.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { Dialog } from '../src/ui/index.js';

function Page({ asks = false, onNext }: { asks?: boolean; onNext?: () => void }) {
  const [open, setOpen] = useState(false);
  const [gone, setGone] = useState(false);
  const [asking, setAsking] = useState(false);
  return (
    <LocaleProvider locale="en">
      <div><button type="button">Before</button>{!gone && <button type="button" onClick={() => setOpen(true)}>A cat</button>}</div>
      <ImageLightbox image={open ? { src: 'cat.png', alt: 'A cat' } : null} onClose={() => setOpen(false)}
        gallery={{ onNext, caption: <button type="button" onClick={() => (asks ? setAsking(true) : setGone(true))}>Delete</button> }} />
      <Dialog open={asking} title="Delete it?" onClose={() => setAsking(false)} footer={<button type="button">Really</button>} />
    </LocaleProvider>
  );
}
const open = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'A cat' }));
  const picture = screen.getByRole('dialog', { name: 'A cat' });
  expect(picture).toHaveFocus();
  return picture;
};

describe('a picture looked at', () => {
  it('keeps the focus while it is open and gives it back', async () => {
    render(<Page />);
    const picture = await open();
    const stops: string[] = [];
    for (let at = 0; at < 3; at++) { await userEvent.tab(); expect(picture).toContainElement(document.activeElement as HTMLElement); stops.push(document.activeElement!.textContent || document.activeElement!.getAttribute('aria-label')!); }
    expect(stops).toEqual(['Close', 'Delete', 'Close']);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'A cat' })).toHaveFocus();
  });

  it('gives it to the nearest thing when the picture it came from is gone', async () => {
    render(<Page />);
    await open();
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: 'Before' })).toHaveFocus();
  });

  it('leaves the keys to a dialog over it', async () => {
    const onNext = vi.fn();
    render(<Page asks onNext={onNext} />);
    await open();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    expect(onNext).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    expect(onNext).toHaveBeenCalledTimes(1);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Delete it?' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'A cat' })).toBeInTheDocument();
  });
});
