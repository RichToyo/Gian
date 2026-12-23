import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  MenubarPreferences,
  OfficialQuotaSnapshot,
  UsageSelection,
} from '@gian/shared';
import { DetailView } from './DetailView.js';
import { PERIOD_LABELS } from './format.js';
import { GianMark } from './GianMark.js';
import { ICON, SvgIcon } from './icons.js';
import { QuotaSection, type QuotaLoadState } from './QuotaSection.js';
import { ConfirmClearDialog, SettingsMenu } from './SettingsMenu.js';
import { TokensSection } from './TokensSection.js';
import type { MenubarBridgeVersion, MenubarUsageView, UsageSummaryV2 } from './v2-types.js';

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
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const settingsButtonRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const { openedTick } = props;
  useEffect(() => {
    setView('main');
    setMenuOpen(false);
    setConfirmClear(false);
    panelRef.current?.focus({ preventScroll: true });
  }, [openedTick]);

  const { onHide } = props;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (confirmClear) setConfirmClear(false);
      else if (menuOpen) setMenuOpen(false);
      else onHide();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!menuOpen) return;
      const target = event.target as Node | null;
      const menu = document.querySelector('.mb-menu');
      if (target && !menu?.contains(target) && !settingsButtonRef.current?.contains(target)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [menuOpen, confirmClear, onHide]);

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
    <div className="mb-panel" ref={panelRef} tabIndex={-1}>
      {view === 'main' ? (
        <div className="mb-view">
          <div className="mb-p-head">
            <span className="mb-p-brand">
              <GianMark size={18} />
              <span className="mb-p-name">Gian</span>
            </span>
            <span className="mb-p-head-r">
              <button
                ref={settingsButtonRef}
                type="button"
                className="mb-iconbtn"
                title="Settings"
                aria-label="Settings"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen(open => !open)}
              >
                <SvgIcon d={ICON.settings} size={15} />
              </button>
            </span>
          </div>

          <div className="mb-p-body">
            {props.disconnected && (
              <div className="mb-state-note mb-disconnected">
                <SvgIcon d={ICON.info} size={13} />
                <span>Can’t reach the Gian Host — showing the last known data</span>
              </div>
            )}
            <TokensSection
              summary={summary}
              today={today}
              selection={props.selection}
              source={props.source}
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

          {menuOpen && props.preferences && (
            <SettingsMenu
              preferences={props.preferences}
              onPreferencesChange={props.onPreferencesChange}
              onRequestClear={() => {
                setMenuOpen(false);
                setConfirmClear(true);
              }}
            />
          )}
        </div>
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
