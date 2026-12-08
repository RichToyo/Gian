import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { GianIconProvider } from '@gian/chat-ui';
import { LocaleProvider } from '../src/i18n/index.js';
import { ChannelHarness } from '../src/bots/channel/harness/ChannelHarness.js';
import '../src/styles/index.css';

const params = new URLSearchParams(window.location.search);
document.body.dataset.theme = params.get('theme') ?? 'warm';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <GianIconProvider>
      <LocaleProvider>
        <ChannelHarness />
      </LocaleProvider>
    </GianIconProvider>
  </StrictMode>,
);
