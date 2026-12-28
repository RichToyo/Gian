import { useEffect, useMemo, useRef, useState } from 'react';
import { Settings } from 'lucide-react';
import type {
  MenubarPreferences,
  OfficialQuotaSnapshot,
  UsageSelection,
} from '@gian/shared';
import { DetailView } from './DetailView.js';
import { PERIOD_LABELS } from './format.js';
import { GianMark } from './GianMark.js';
import { QuotaSection, type QuotaLoadState } from './QuotaSection.js';
import { ConfirmClearDialog } from './SettingsMenu.js';
import { TokensSection } from './TokensSection.js';
import type { MenubarBridgeVersion, MenubarUsageView, UsageSummaryV2 } from './v2-types.js';
import { Alert, cx, IconButton, useMenuButton } from '../ui/index.js';

export interface MenubarAppProps {
  /** Today plus the selected range; null until the first load. */
  usage: MenubarUsageView | null;
  /** Bridge generation that produced `usage` (v1 is the pre-0.8.3 fallback). */
  source: MenubarBridgeVersion;
  selection: UsageSelection;
  quota: OfficialQuotaSnapshot | null;
  quotaExpanded: boolean;
  /** Agent ids whose explicit refresh is in flight. */
  quotaRefreshing: ReadonlySet<string>;
  quotaLoadState: QuotaLoadState;
  quotaRefreshFailed: boolean;
  /** Explicit refresh is offered on a V2 bridge only. */
  canRefreshQuota: boolean;
  preferences: MenubarPreferences | null;
  /** Last local call failed; retained data stays visible. */
  disconnected: boolean;
  /** Increments on every `opened` change: resets the view and Official Quota. */
  openedTick: number;
  onSelectSelection: (selection: UsageSelection) => void;
  onQuotaExpandedChange: (expanded: boolean) => void;
  onQuotaRefresh: (agentId: string) => void;
  onQuotaRetry: () => void;
  onPreferencesChange: (preferences: MenubarPreferences) => void;
  onClearStats: () => void;
  onHide: () => void;
}

function matches(summary: UsageSummaryV2 | undefined, selection: UsageSelection): UsageSummaryV2 | null {
  return summary && summary.selection.mode === selection.mode && summary.selection.period === selection.period
    ? summary
    : null;
}

/** The panel shell. Purely props/callback driven — the bridge-bound container
 * is MenubarRoot; this component never talks to the Host itself. */
export function MenubarApp(props: MenubarAppProps) {
  const [view, setView] = useState<'main' | 'detail'>('main');
  const [confirmClear, setConfirmClear] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const { preferences } = props;
  /** The token toggle and the destructive clear action. The panel's look follows
   *  the main window, and Quit is in the native menu of the menu bar icon. */
  const settings = useMenuButton(() => (preferences ? [
    { id: 'tokens', label: 'Today’s tokens in the menu bar', checked: preferences.showTokens, keepOpen: true,
      onSelect: () => props.onPreferencesChange({ ...preferences, showTokens: !preferences.showTokens }) },
    { kind: 'separator', id: 'sep' },
    { id: 'clear', label: 'Clear token stats…', danger: true, onSelect: () => setConfirmClear(true) },
  ] : []), { label: 'Menu bar settings', align: 'end' });
  const { close: closeMenu } = settings;

  const { openedTick } = props;
  useEffect(() => {
    setView('main');
    closeMenu();
    setConfirmClear(false);
    panelRef.current?.focus({ preventScroll: true });
  }, [openedTick]);

  const { onHide } = props;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (confirmClear) setConfirmClear(false);
      else onHide();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [confirmClear, onHide]);

  const periodLabel = PERIOD_LABELS[props.selection.mode][props.selection.period];
  // A summary whose selection no longer matches is stale: show loading
  // skeletons until the matching summary arrives.
  const summary = matches(props.usage?.selectedRange, props.selection);
  const today = props.usage?.today ?? null;
  // Official Quota rows match local Agents by agentIds, never by label.
  const agentLabels = useMemo(() => {
    const labels = new Map<string, string>();
    for (const group of [...(today?.byAgent ?? []), ...(props.usage?.selectedRange.byAgent ?? [])]) {
      if (group.id !== null && !labels.has(group.id)) labels.set(group.id, group.label);
    }
    return labels;
  }, [today, props.usage]);

  return (
    // Its question lies over the panel, which is never lower than that.
    <div className={cx('mb-panel', confirmClear && 'is-asked')} ref={panelRef} tabIndex={-1}>
      {view === 'main' ? (
        <>
          <div className="mb-head">
            <GianMark size={18} />
            <span className="mb-title">Gian</span>
            <IconButton className="mb-head-end" icon={<Settings />} label="Settings" {...settings.button} />
          </div>
          <div className="mb-sheet ui-compact">
            {props.disconnected && (
              <Alert small tone="warning" data-testid="mb-disconnected">
                {props.usage ? 'Can’t reach the Gian Host — showing the last known data' : 'Can’t reach the Gian Host'}
              </Alert>
            )}
            <TokensSection
              summary={summary}
              today={today}
              selection={props.selection}
              source={props.source}
              unreachable={props.disconnected}
              onSelectSelection={props.onSelectSelection}
              onOpenDetail={() => setView('detail')}
            />
            <QuotaSection
              quota={props.quota}
              expanded={props.quotaExpanded}
              refreshing={props.quotaRefreshing}
              loadState={props.quotaLoadState}
              refreshFailed={props.quotaRefreshFailed}
              canRefresh={props.canRefreshQuota}
              agentLabels={agentLabels}
              onExpandedChange={props.onQuotaExpandedChange}
              onRefresh={props.onQuotaRefresh}
              onRetry={props.onQuotaRetry}
            />
          </div>
          {settings.menu}
        </>
      ) : (
        <DetailView
          summary={summary}
          periodLabel={periodLabel}
          source={props.source}
          onBack={() => setView('main')}
        />
      )}

      {confirmClear && (
        <ConfirmClearDialog
          onCancel={() => setConfirmClear(false)}
          onConfirm={() => {
            setConfirmClear(false);
            props.onClearStats();
          }}
        />
      )}
    </div>
  );
}
