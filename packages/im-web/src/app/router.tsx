import { createContext, useCallback, useContext, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react';

const cleanPath = () => {
  const path = location.pathname;
  return path === '/im' ? '/' : path.startsWith('/im/') ? path.slice(3) : '/';
};
type RouterValue = { path: string; navigate: (to: string, replace?: boolean) => void };
const RouterContext = createContext<RouterValue | null>(null);

export function RouterProvider({ children }: { children: ReactNode }) {
  const [path, setPath] = useState(cleanPath);
  useEffect(() => {
    const update = () => setPath(cleanPath());
    addEventListener('popstate', update);
    return () => removeEventListener('popstate', update);
  }, []);
  const navigate = useCallback((to: string, replace = false) => {
    const url = to.startsWith('/im/') || to === '/im' ? to : `/im${to.startsWith('/') ? to : `/${to}`}`;
    history[replace ? 'replaceState' : 'pushState']({}, '', url);
    setPath(cleanPath());
    window.scrollTo(0, 0);
  }, []);
  return <RouterContext.Provider value={useMemo(() => ({ path, navigate }), [path, navigate])}>{children}</RouterContext.Provider>;
}

export function useRouter() {
  const value = useContext(RouterContext);
  if (!value) throw new Error('RouterProvider is required');
  return value;
}

export function Link({ to, children, className, onClick, 'aria-label': ariaLabel }: { to: string; children: ReactNode; className?: string; onClick?: () => void; 'aria-label'?: string }) {
  const { navigate } = useRouter();
  const click = (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onClick?.();
    navigate(to);
  };
  return <a href={`/im${to}`} className={className} onClick={click} aria-label={ariaLabel}>{children}</a>;
}
