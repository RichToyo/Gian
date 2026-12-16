import { Component, type ReactNode } from 'react';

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
    return <section role="alert" style={{ margin: 'auto', padding: 24 }}>
      <p>This view could not be displayed.</p>
      <button type="button" className="btn" onClick={() => this.setState({ failed: false })}>Reload view</button>
    </section>;
  }
}
