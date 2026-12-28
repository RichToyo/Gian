import { Component, type ReactNode } from 'react';
import { Button, EmptyState } from '../ui/index.js';

export function ViewContent({ render }: { render(): ReactNode }) {
  return render();
}

export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  override componentDidCatch(error: Error) {
    console.error('Gian view failed', error);
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <EmptyState kind="unavailable" role="alert" title="This view could not be displayed."
                  action={<Button onClick={() => this.setState({ failed: false })}>Reload view</Button>} />
    );
  }
}
