import { useEffect, useState, type ReactNode } from 'react';
import { SessionProvider } from '../stores/session';
import { RouterProvider } from './router';

export type Theme = 'system' | 'light' | 'dark';
export function applyTheme(theme: Theme) {
  localStorage.setItem('im.theme', theme);
  const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
export function Providers({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    applyTheme((localStorage.getItem('im.theme') as Theme) ?? 'system');
    const media = matchMedia('(prefers-color-scheme: dark)');
    const update = () => (localStorage.getItem('im.theme') ?? 'system') === 'system' && applyTheme('system');
    media.addEventListener('change', update);
    const viewport = window.visualViewport;
    const resize = () => {
      const offset = viewport ? Math.max(0, innerHeight - viewport.height - viewport.offsetTop) : 0;
      document.documentElement.style.setProperty('--kb', `${offset}px`);
      document.body.classList.toggle('kb-open', offset > 0);
    };
    viewport?.addEventListener('resize', resize);
    setReady(true);
    return () => { media.removeEventListener('change', update); viewport?.removeEventListener('resize', resize); };
  }, []);
  return <RouterProvider><SessionProvider>{ready ? children : null}</SessionProvider></RouterProvider>;
}
