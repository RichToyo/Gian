import type { ReactNode } from 'react';

/** A sidebar view's compact header (VS Code style): the view's name in
 *  small capitals and its actions on the right. */
export function SideHead({ title, children, testId }: { title: string; children?: ReactNode; testId?: string }) {
  return (
    <div className="side-head" data-testid={testId}>
      <h2 className="side-head-title">{title}</h2>
      {children && <span className="side-head-actions">{children}</span>}
    </div>
  );
}
