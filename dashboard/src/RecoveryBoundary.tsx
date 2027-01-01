import { Component, type ReactNode } from 'react';

interface RecoveryProps {
  children: ReactNode;
  title: string;
  onRetry?: () => void;
  resetOn?: unknown;
  onFailed?: () => void;
  onRecovered?: () => void;
}

/** Errors are intentionally not rendered verbatim: server-supplied evidence can
 * contain sensitive data. Retry re-renders/read-loads, never submits a decision. */
export class RecoveryBoundary extends Component<RecoveryProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(): void {
    this.props.onFailed?.();
  }

  componentDidUpdate(previous: RecoveryProps, previousState: { failed: boolean }): void {
    if (this.state.failed && previous.resetOn !== this.props.resetOn) {
      this.setState({ failed: false });
    } else if (previousState.failed && !this.state.failed) {
      this.props.onRecovered?.();
    }
  }

  retry = () => {
    this.props.onRetry?.();
    if (this.props.resetOn === undefined) this.setState({ failed: false });
  };

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="page" role="alert">
        <h1>{this.props.title}</h1>
        <p>Retry to load the current state. No decision will be submitted automatically.</p>
        <button type="button" className="primary-button" onClick={this.retry}>Retry page</button>
        <a className="secondary-button" href="/dashboard/">Return to Human queue</a>
      </section>
    );
  }
}
