import { useEffect, useState } from 'react';
import { loadProxyStatus, type ProxyStatus } from '../api.js';
import { useT } from '../i18n/index.js';
import { Row, Section } from '../ui/index.js';
import { useHostFeatures } from '../utils/host-features.js';

/** Read when the page opens and when the window is in front again. Null: not known. */
function useProxyStatus(asks: boolean): ProxyStatus | null {
  const [status, setStatus] = useState<ProxyStatus | null>(null);
  useEffect(() => {
    if (!asks) { setStatus(null); return; }
    let latest = 0;
    const read = () => { const mine = ++latest; void loadProxyStatus().then(answer => { if (mine === latest) setStatus(answer); }); };
    read();
    window.addEventListener('focus', read);
    return () => { latest = -1; window.removeEventListener('focus', read); };
  }, [asks]);
  return status;
}

/** Whether Gian goes through a proxy, to read: the Host takes the one of macOS
 *  by itself. An automatic configuration (PAC) it sees and doesn't use. */
export function ProxyLine() {
  const t = useT();
  const status = useProxyStatus(useHostFeatures().systemProxyStatus === true);
  if (!status) return null;
  const { source, kinds } = status;
  const used = (['http', 'https', 'socks'] as const).filter(kind => kinds[kind]).map(kind => kind.toUpperCase());
  const on = status.enabled && used.length > 0;
  const say = !on ? (kinds.pac ? 'pacOnly' : 'none') : source === 'environment' ? 'environment' : kinds.pac ? 'systemPac' : 'system';
  return (
    <Section title={t('settings8.proxy.section')} data-testid="settings8-network">
      <Row
        label={t('settings8.proxy.label')}
        help={t(`settings8.proxy.${say}`)}
        control={<span className="ui-row-value" data-testid="settings8-proxy">{on ? used.join(', ') : t(kinds.pac ? 'settings8.proxy.notUsed' : 'settings8.proxy.no')}</span>}
      />
    </Section>
  );
}
