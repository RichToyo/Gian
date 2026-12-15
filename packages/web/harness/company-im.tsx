/**
 * Dev-only harness: the company IM view on the in-memory mock adapter.
 * `?theme=warm|dark`; `&scenario=enrolled|disconnected|auth_failed|unenrolled|disabled`;
 * `&empty=1` (enrolled, no conversations); `&open=home|threads|later|drafts|<conversation id>`;
 * `&delivery=sent|pending|unknown` (what a send reports); `&receipts=demo` seeds M2 receipts
 * (working, queued, needs you, offline); `&tick=<ms>` paces the receipt ladder after a send. Nothing leaves the browser.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { GianIconProvider } from '@gian/chat-ui';
import { LocaleProvider } from '../src/i18n/index.js';
import { CompanyImProvider, createMockCompanyImApi, type ImDelivery, type MockImScenario } from '../src/company-im/index.js';
import { CompanyImView } from '../src/company-im/view/CompanyImView.js';
import type { ImSelection } from '../src/company-im/view/model.js';
import '../src/styles/index.css';

const params = new URLSearchParams(window.location.search);
document.body.dataset.theme = params.get('theme') ?? 'warm';
const api = createMockCompanyImApi({
  scenario: (params.get('scenario') ?? 'enrolled') as MockImScenario,
  empty: params.get('empty') === '1',
  sendDelivery: (params.get('delivery') ?? 'sent') as ImDelivery,
  receiptDemo: params.get('receipts') === 'demo',
  receiptTickMs: Number(params.get('tick') ?? 900),
});
const open = params.get('open') ?? 'home';
const initial: ImSelection = ['home', 'threads', 'later', 'drafts'].includes(open)
  ? { kind: open as 'home' } : { kind: 'conversation', id: open };
(window as unknown as { companyImMock: typeof api }).companyImMock = api;

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <GianIconProvider>
      <LocaleProvider>
        <CompanyImProvider api={api}>
          <div className="hx-frame">
            <div className="hx-top"><b>IM</b><span>Bots</span></div>
            <div className="hx-body">
              <CompanyImView initialSelection={initial} onOpenSettings={() => alert('Settings › Company IM')}
                             onOpenUrl={url => console.log('open url', url)} onOpenPath={(path, line) => console.log('open path', path, line)} />
            </div>
          </div>
        </CompanyImProvider>
      </LocaleProvider>
    </GianIconProvider>
  </StrictMode>,
);
