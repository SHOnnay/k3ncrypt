// UI-only deterministic harness for the web U2 screenshot tests. The Playwright test replaces the chat,
// file and media contexts with fixture data, so the real application shell renders with no network,
// no vault and no crypto. This file is never imported by the application.
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../../client/src/App';
import { ThemeProvider } from '../../client/src/theme/ThemeContext';
import '../../client/src/theme/inkRail.css';
import '../../client/src/theme/u2.css';

function Fixture() {
  const [, refresh] = useState(0);
  useEffect(() => (window as any).__u2.subscribe(() => refresh(value => value + 1)), []);
  return <ThemeProvider><App /></ThemeProvider>;
}
createRoot(document.getElementById('app')!).render(<Fixture />);
