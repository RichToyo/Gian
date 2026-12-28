/** Marks the page while its window does not have the keyboard, so that no dot
 *  breathes there (v0.8.5, styles/status.css). The window can still be in
 *  sight then, beside another app or with the Browser's page in use, so what
 *  turns goes on turning. Call once per window. */
export function keepStillInTheBack(): () => void {
  const root = document.documentElement;
  const look = () => { root.toggleAttribute('data-still', document.hidden || !document.hasFocus()); };
  const events = [[window, 'focus'], [window, 'blur'], [document, 'visibilitychange']] as const;
  for (const [target, name] of events) target.addEventListener(name, look);
  look();
  return () => {
    for (const [target, name] of events) target.removeEventListener(name, look);
    root.removeAttribute('data-still');
  };
}
