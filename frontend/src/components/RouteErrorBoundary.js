import { Component, createElement } from 'react';

export function reloadCurrentPage(browserWindow = window) {
  browserWindow.location.reload();
}

function renderRouteError(retry) {
  return createElement(
    'section',
    {
      role: 'alert',
      'aria-labelledby': 'route-load-error-title',
      className: 'mx-auto mt-10 max-w-lg rounded-xl border border-amber-200 bg-amber-50 p-6 text-center',
    },
    createElement(
      'h1',
      { id: 'route-load-error-title', className: 'text-lg font-bold text-slate-800' },
      'This page could not load',
    ),
    createElement(
      'p',
      { className: 'mt-2 text-sm text-slate-600' },
      'The app may have updated or your connection may have been interrupted. Try again or return to Home.',
    ),
    createElement(
      'div',
      { className: 'mt-5 flex flex-wrap justify-center gap-3' },
      createElement(
        'button',
        {
          type: 'button',
          onClick: retry,
          className: 'rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:opacity-90',
        },
        'Retry',
      ),
      createElement(
        'a',
        {
          href: '/',
          className: 'rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-white',
        },
        'Return to Home',
      ),
    ),
  );
}

export class RouteErrorBoundary extends Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, errorInfo) {
    console.error('[routes] page failed to load:', error, errorInfo.componentStack);
  }

  handleRetry = () => {
    if (this.props.onRetry) {
      this.props.onRetry();
      return;
    }
    // This is only called after an explicit click. Reloading fetches the current
    // app shell after a deployment changes a lazy chunk's hashed filename.
    reloadCurrentPage();
  };

  render() {
    if (this.state.error) return renderRouteError(this.handleRetry);
    return this.props.children;
  }
}
