import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Av } from '../src/admin/sections/shared';

afterEach(() => cleanup());

describe('Admin Console Av component', () => {
  it('renders an img when src is provided', () => {
    render(<Av text="CR" color="var(--c-teal)" src="/v1/web/admin/members/mem_bot_1/avatar" alt="Code Review" />);
    const img = screen.getByRole('img', { name: 'Code Review' });
    expect(img).toBeTruthy();
    expect(img.getAttribute('src')).toBe('/v1/web/admin/members/mem_bot_1/avatar');
  });

  it('falls back to initials when src is null or omitted', () => {
    const { container } = render(<Av text="WO" color="var(--c-ember)" src={null} alt="Work Operator" />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('WO');
  });

  it('falls back to initials on image load error and recovers when src changes', () => {
    const { container, rerender } = render(
      <Av text="TY" color="var(--c-ember)" src="/v1/web/admin/members/mem_broken/avatar" alt="Toyo" />,
    );
    const img = screen.getByRole('img', { name: 'Toyo' });
    fireEvent.error(img);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('TY');

    rerender(<Av text="TY" color="var(--c-ember)" src="/v1/web/admin/members/mem_fixed/avatar" alt="Toyo" />);
    const recovered = screen.getByRole('img', { name: 'Toyo' });
    expect(recovered.getAttribute('src')).toBe('/v1/web/admin/members/mem_fixed/avatar');
  });
});
