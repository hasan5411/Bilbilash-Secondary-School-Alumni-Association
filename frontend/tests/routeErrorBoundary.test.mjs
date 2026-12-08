import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { RouteErrorBoundary, reloadCurrentPage } from '../src/components/RouteErrorBoundary.js';

test('the boundary passes through normal route content unchanged', () => {
  const child = React.createElement('div', null, 'Route content');
  const boundary = new RouteErrorBoundary({ children: child });

  assert.equal(boundary.render(), child);
});

test('a lazy import rejection is captured and renders Retry and Home actions', () => {
  const error = new Error('Failed to fetch dynamically imported module');
  const boundary = new RouteErrorBoundary({ children: null, onRetry() {} });
  boundary.state = RouteErrorBoundary.getDerivedStateFromError(error);

  const fallback = boundary.render();
  const children = React.Children.toArray(fallback.props.children);
  const title = children[0];
  const actions = React.Children.toArray(children[2].props.children);

  assert.equal(boundary.state.error, error);
  assert.equal(fallback.type, 'section');
  assert.equal(fallback.props.role, 'alert');
  assert.equal(title.props.children, 'This page could not load');
  assert.equal(actions[0].props.children, 'Retry');
  assert.equal(actions[1].props.href, '/');
  assert.equal(actions[1].props.children, 'Return to Home');
});

test('Retry reloads the document only after the user activates it', () => {
  let retryCount = 0;
  const boundary = new RouteErrorBoundary({ children: null, onRetry: () => { retryCount += 1; } });
  boundary.state = RouteErrorBoundary.getDerivedStateFromError(new Error('chunk failed'));

  const fallback = boundary.render();
  const actions = React.Children.toArray(React.Children.toArray(fallback.props.children)[2].props.children);
  assert.equal(retryCount, 0, 'rendering the fallback must not retry automatically');

  actions[0].props.onClick();
  assert.equal(retryCount, 1);
});

test('the reload helper performs one explicit document reload', () => {
  let reloadCount = 0;
  reloadCurrentPage({ location: { reload: () => { reloadCount += 1; } } });
  assert.equal(reloadCount, 1);
});
