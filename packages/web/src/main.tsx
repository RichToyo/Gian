import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { GianIconProvider } from '@gian/chat-ui';
import { App } from './App.js';
import { followMacClock } from './clock.js';
import './styles/index.css';

followMacClock();

const container = document.getElementById('root');
if (!container) throw new Error('root element missing');

createRoot(container).render(
  <StrictMode>
    <GianIconProvider>
      <App />
    </GianIconProvider>
  </StrictMode>,
);
