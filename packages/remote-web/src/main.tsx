/**
 * Boot entry. Remote Web ships as a static artifact (proposal §13.3).
 * `?fixture=<scenario>` drives screenshot/visual verification. Without it the
 * production controller owns enrollment, relay, E2EE, and cache.
 */

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@gian/chat-ui/styles.css';
import { GianIconProvider } from '@gian/chat-ui';
import './styles/tokens.css';
import './styles/remote-web.css';
import { App } from './app.js';
import { createFixtureController } from './controller/fixture.js';
import type { FixtureScenario } from './controller/fixture.js';
import { createProductionController, resolveRemoteWebBoot } from './controller/create.js';
import { ControllerProvider } from './ui/controller-context.js';
import { LocaleProvider } from './i18n/index.js';
import { ViewportProvider } from './ui/viewport.js';
import { FIXTURE_SCENARIOS } from './scenarios.js';
import { preparePairingLink } from './pairing-link.js';
import { EnrollmentPage } from './ui/enrollment.js';

declare global {
  interface Window {
    __GIAN_REMOTE__?: { publicOrigin: string; buildId: string; botChannelV1?: boolean; channelsV1?: boolean };
  }
}

function BootGate({ reason }: { reason: string }) {
  return (
    <div className="rw-pair">
      <div className="rw-pair-card">
        <span className="rw-pair-brand">
          <span className="rw-host-dot" aria-hidden="true" />
          Gian Remote
        </span>
        <span className="rw-fail-title">Transport not wired</span>
        <span className="rw-fail-desc">{reason}</span>
      </div>
    </div>
  );
}

const boot = resolveRemoteWebBoot(window.location.search);

let content: React.ReactNode;
if (window.location.pathname === '/enrollment') {
  content = <EnrollmentPage />;
} else if (boot !== 'production') {
  const scenario: FixtureScenario | undefined = FIXTURE_SCENARIOS[boot.fixture];
  if (!scenario) {
    content = <BootGate reason={`Unknown fixture scenario "${boot.fixture}".`} />;
  } else {
    // Screenshot evidence: `&theme=dark|light|warm` (fixtures only).
    const theme = new URLSearchParams(window.location.search).get('theme');
    const controller = createFixtureController(theme === 'dark' || theme === 'light' || theme === 'warm'
      ? { ...scenario, settings: { theme, accent: scenario.settings?.accent ?? 'plum' } } : scenario);
    content = (
      <ControllerProvider controller={controller}>
        <App />
      </ControllerProvider>
    );
  }
} else {
  const injected = window.__GIAN_REMOTE__;
  const pairingLink = preparePairingLink(window.location.href, url => {
    window.history.replaceState(null, '', url);
  });
  const controller = createProductionController({
    baseUrl: window.location.origin,
    publicOrigin: injected?.publicOrigin ?? window.location.origin,
    // Offer the reader by default. The Host decides whether it is available.
    botChannelV1: injected?.botChannelV1 !== false,
    // Same for the channel-keyed reads (Threads): the Host decides.
    channelsV1: injected?.channelsV1 !== false,
    pairingNonce: pairingLink.nonce,
    onPairingLinkDismissed: pairingLink.dismiss,
  });
  content = (
    <ControllerProvider controller={controller}>
      <App />
    </ControllerProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* 'en' covers the controller-less boot/pairing surfaces; App re-binds
        the provider to the Host snapshot locale once a controller mounts. */}
    <LocaleProvider locale="en">
      <GianIconProvider>
        <ViewportProvider>{content}</ViewportProvider>
      </GianIconProvider>
    </LocaleProvider>
  </StrictMode>,
);
