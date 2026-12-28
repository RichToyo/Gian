import { act } from '@testing-library/react';
import { expect, it } from 'vitest';

it('the panel’s page without the desktop’s bridge says so and makes up no numbers', async () => {
  document.body.innerHTML = '<div id="root"></div>';
  await act(async () => { await import('../src/menubar/main.js'); });
  expect(document.body.textContent).toBe('GianNo connection to GianThe menu bar panel is unavailable in this context.');
  expect(document.querySelectorAll('button, [role="progressbar"]')).toHaveLength(0);
});
