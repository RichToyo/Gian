import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { GianIconProvider } from '@gian/chat-ui';
import { App } from './App.js';
import { followMacClock } from './clock.js';
import { SMALL, closeSmall, knowsWindows } from './workbench/this-window.js';
import { smallHasTabs } from './workbench/use-ide-layout.js';
import './styles/index.css';

followMacClock();

const container = document.getElementById('root');
if (!container) throw new Error('root element missing');

const start = () => createRoot(container).render(
  <StrictMode>
    <GianIconProvider>
      <App />
    </GianIconProvider>
  </StrictMode>,
);

// A small window is there for its tabs: those it had, or the one it was made for.
if (!SMALL) start();
else void knowsWindows.then(({ asked }) => { if (asked || smallHasTabs()) start(); else void closeSmall(); });
