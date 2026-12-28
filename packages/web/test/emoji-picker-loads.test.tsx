// v0.8.5: the picker's code comes with the first click on "Emoji" or "Add reaction" in IM, so that the
// app starts without it. While it can't be had, the click does nothing, and the next one asks again.
import { useRef } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { EmojiButton } from '../src/im-composer/emoji.js';

const file = vi.hoisted(() => ({ asked: 0, gone: true }));
vi.mock('../src/components/composer/EmojiPicker.js', async original => {
  file.asked += 1;
  const real = await original<typeof import('../src/components/composer/EmojiPicker.js')>();
  // The first time the Host doesn't have it.
  return { get EmojiPicker() { if (file.gone) throw new Error('not there'); return real.EmojiPicker; } };
});

function Box() {
  const box = useRef({ focus: () => {}, insertText: () => {}, insertSign: () => {} });
  return <EmojiButton box={box} testId="room" />;
}

it('comes with the first click; where it can’t be had, the button is as it was and the next click asks again', async () => {
  const user = userEvent.setup();
  render(<LocaleProvider locale="en"><Box /></LocaleProvider>);
  const button = screen.getByTestId('room-emoji');
  expect(file.asked).toBe(0);
  await user.click(button);
  await waitFor(() => expect(button).toHaveAttribute('aria-expanded', 'false'));
  expect(file.asked).toBe(1);
  expect(screen.queryByTestId('room-emoji-picker')).toBeNull();
  file.gone = false;
  await user.click(button);
  expect(await screen.findByTestId('room-emoji-picker')).toBeInTheDocument();
  expect(button).toHaveAttribute('aria-expanded', 'true');
});
