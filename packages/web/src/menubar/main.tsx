import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Unplug } from 'lucide-react';
import '../styles/tokens.css';
import '../styles/sizes.css';
// The selected skin's token maps (WS-3b): without them the panel fell back to
// the legacy warm palette under a cool glass tint (cream cards on gray).
import '../styles/skins/skins.css';
import '../styles/controls.css';
import '../styles/status.css';
import '../styles/ui.css';
import { followMacClock } from '../clock.js';
import { resolveMenubarBridge } from './bridge.js';
import { GianMark } from './GianMark.js';
import { MenubarRoot } from './MenubarRoot.js';
import { EmptyState } from '../ui/index.js';
// Last, after the sheets that come with src/ui: what is its own wins.
import './menubar.css';

/* Standalone menubar panel entry (packages/web/menubar.html). Deliberately
 * separate from the main App bootstrap: no session subscriptions, editor or
 * chat startup. Data arrives only through the contracted window.gianMenubar
 * bridge; when the bridge is absent the panel says so — it never renders
 * fixture or demo data as a production fallback. */

function BridgeMissing() {
  return (
    <div className="mb-panel">
      <div className="mb-head">
        <GianMark size={18} />
        <span className="mb-title">Gian</span>
      </div>
      <div className="mb-sheet">
        <EmptyState kind="unavailable" icon={<Unplug />} title="No connection to Gian" description="The menu bar panel is unavailable in this context." />
      </div>
    </div>
  );
}

followMacClock();

const container = document.getElementById('root');
if (!container) throw new Error('root element missing');

const bridge = resolveMenubarBridge();

createRoot(container).render(
  <StrictMode>
    {bridge ? <MenubarRoot bridge={bridge} /> : <BridgeMissing />}
  </StrictMode>,
);
