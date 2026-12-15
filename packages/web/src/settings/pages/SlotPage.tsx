import { ArrowUpRight } from 'lucide-react';
import { useT } from '../../i18n/index.js';

/**
 * An empty section slot: Automations and Connectors & MCP until their
 * overview pages register (M6/M7), and Company IM until lane 1 registers
 * its enrollment page. `onOpen` (optional) opens today's view for it.
 */
export function SlotPage({ slot, onOpen }: { slot: 'automations' | 'connectors' | 'company-im'; onOpen?: () => void }) {
  const t = useT();
  return (
    <div className="set8-stack" data-testid={`settings8-slot-${slot}`}>
      <section className="card8 slot8">
        <p>{t(`settings8.slot.${slot}`)}</p>
        {onOpen && (
          <button type="button" className="btn8" data-testid={`settings8-slot-open-${slot}`} onClick={onOpen}>
            {t(`settings8.slot.${slot}.open`)}<ArrowUpRight aria-hidden />
          </button>
        )}
      </section>
    </div>
  );
}
