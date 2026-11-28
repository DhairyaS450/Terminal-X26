// The net under the panels. A render error would otherwise blank the whole
// page mid-demo; here it shows one line and a way back. The 3D scene lives
// outside React's tree (runtime.ts), so it survives and is put back on remount.

import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";

interface State {
  broken: boolean;
  tries: number;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { broken: false, tries: 0 };

  static getDerivedStateFromError(): Partial<State> {
    return { broken: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("panel:", error, info.componentStack);
  }

  private retry = (): void => {
    this.setState((s) => ({ broken: false, tries: s.tries + 1 }));
  };

  private reload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    if (!this.state.broken) return <div key={this.state.tries} style={{ display: "contents" }}>{this.props.children}</div>;
    return (
      <div className="crash" role="alert" data-testid="crash">
        <div className="crash-card">
          <h2>Something broke in the panels.</h2>
          <p>Your part is saved. Show it again, or reload the page.</p>
          <div className="crash-actions">
            <button type="button" className="crash-primary" onClick={this.retry} autoFocus>
              Show the part again
            </button>
            <button type="button" onClick={this.reload}>
              Reload the page
            </button>
          </div>
        </div>
      </div>
    );
  }
}
