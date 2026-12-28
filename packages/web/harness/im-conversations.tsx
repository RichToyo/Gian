import './clock.js';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { GianIconProvider } from '@gian/chat-ui';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationsHarness } from '../src/conversations/harness/ConversationsHarness.js';
import '../src/styles/index.css';

const params = new URLSearchParams(window.location.search);
document.body.dataset.theme = params.get('theme') ?? 'warm';
// Chat text size as the app sets it (App.tsx): px / 14, default 15px.
document.body.style.setProperty('--chat-zone-scale', String(Number(params.get('chatPx') ?? 15) / 14));

// The Chat font family setting, as a CSS font stack (`&chatFont=Georgia,serif`).
const chatFont = params.get('chatFont');
if (chatFont) document.body.style.setProperty('--chat-font-family', chatFont);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <GianIconProvider>
      <LocaleProvider>
        <ConversationsHarness />
      </LocaleProvider>
    </GianIconProvider>
  </StrictMode>,
);
