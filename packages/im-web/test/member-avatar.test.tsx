import { fireEvent, render, screen } from '@testing-library/react';
import { MemberAvatar, safeAvatarSrc } from '../src/components/MemberAvatar';
import type { Member } from '../src/api/contract';

function makeMember(overrides: Partial<Member> = {}): Member {
  return {
    id: 'mem_1',
    kind: 'bot',
    handle: 'helper',
    display_name: 'Helper Bot',
    avatar_url: null,
    status: 'active',
    ...overrides,
  };
}

describe('MemberAvatar and presence dot', () => {
  it('validates safe https and raster base64 data URLs only', () => {
    expect(safeAvatarSrc('https://cdn.example.com/a.png')).toBe('https://cdn.example.com/a.png');
    expect(safeAvatarSrc('data:image/png;base64,iVBORw0KGgo=')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(safeAvatarSrc('javascript:alert(1)')).toBeNull();
    expect(safeAvatarSrc('http://insecure.example.com/a.png')).toBeNull();
    expect(safeAvatarSrc('data:image/svg+xml;base64,PHN2Zz4=')).toBeNull();
    expect(safeAvatarSrc('data:text/html;base64,PHNjcmlwdD4=')).toBeNull();
  });

  it('renders metadata.look letter and color without inline styles', () => {
    const { container } = render(
      <MemberAvatar member={makeMember({ metadata: { look: { kind: 'letter', letter: 'Z', color: 'teal' } } })} />,
    );
    const avatar = container.querySelector('.avatar')!;
    expect(avatar).toHaveTextContent('Z');
    expect(avatar).toHaveAttribute('data-look-color', 'teal');
    expect(avatar.getAttribute('style')).toBeNull();
  });

  it('renders metadata.look dataUrl image and falls back to letter on error', () => {
    const { container } = render(
      <MemberAvatar
        member={makeMember({
          metadata: { look: { kind: 'image', dataUrl: 'data:image/png;base64,AAAA', color: 'ember' } },
        })}
      />,
    );
    const img = screen.getByRole('img', { name: 'Helper Bot avatar' });
    expect(img).toHaveAttribute('src', 'data:image/png;base64,AAAA');
    fireEvent.error(img);
    expect(screen.queryByRole('img')).toBeNull();
    const avatar = container.querySelector('.avatar')!;
    expect(avatar).toHaveTextContent('H');
    expect(avatar).toHaveAttribute('data-look-color', 'ember');
  });

  it('ignores unsafe look URLs and falls back to safe avatar_url', () => {
    render(
      <MemberAvatar
        member={makeMember({
          avatar_url: 'https://cdn.example.com/fallback.png',
          metadata: { look: { kind: 'image', dataUrl: 'javascript:alert(1)' } },
        })}
      />,
    );
    expect(screen.getByRole('img', { name: 'Helper Bot avatar' })).toHaveAttribute('src', 'https://cdn.example.com/fallback.png');
  });

  it('renders online and offline presence dots when showPresence is enabled', () => {
    const { rerender, container } = render(
      <MemberAvatar member={makeMember({ presence: 'online' })} showPresence />,
    );
    expect(container.querySelector('.presence-dot.online')).toHaveAttribute('data-presence', 'online');

    rerender(<MemberAvatar member={makeMember({ presence: 'offline' })} showPresence />);
    expect(container.querySelector('.presence-dot.offline')).toHaveAttribute('data-presence', 'offline');

    rerender(<MemberAvatar member={makeMember({ presence: 'unknown' })} showPresence />);
    expect(container.querySelector('.presence-dot')).toBeNull();
  });
});
