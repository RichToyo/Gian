/**
 * Settings › Remote (0.7.7): a paired device's "Allow remote channels"
 * (`allow_channel_controller`, default off; Host controllers only) and,
 * per connected Gian, its bots that may join channels here (read-only).
 * Both read through operations/groups.ts; on a Host without them they
 * render nothing.
 */
import { useCallback, useEffect, useState } from 'react';
import type { RemoteBotSummary } from '@gian/shared';
import { useT } from '../../i18n/index.js';
import { readPairedDevices, readRemoteBots, runSetDeviceChannelController, type PairedDevice } from '../../operations/groups.js';

/** The paired devices' channel gate, read again when `revision` changes. */
export function useChannelControllers(revision: unknown): {
  devices: ReadonlyMap<string, PairedDevice>;
  set(deviceId: string, allow: boolean): Promise<void>;
} {
  const [devices, setDevices] = useState<ReadonlyMap<string, PairedDevice>>(new Map());
  const read = useCallback(() => readPairedDevices()
    .then(list => setDevices(new Map(list.map(device => [device.id, device]))), () => setDevices(new Map())), []);
  useEffect(() => { void read(); }, [read, revision]);
  const set = useCallback(async (deviceId: string, allow: boolean) => {
    try { await runSetDeviceChannelController({ deviceId, allow }); }
    finally { await read(); }
  }, [read]);
  return { devices, set };
}

/** "Allow remote channels" on one paired device. */
export function ChannelControllerToggle({ device, onChange }: {
  device: PairedDevice | undefined;
  onChange: (allow: boolean) => Promise<void>;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // Only a Host controller may run another Gian's channel members; one
  // already allowed keeps its switch so it can be turned off.
  if (!device || (!device.isHostController && !device.allowChannelController)) return null;
  return (
    <span className="rs-device-sub">
      <label className="switch" data-testid={`remote-device-channels-${device.id}`}>
        <input type="checkbox" checked={device.allowChannelController} disabled={busy}
               onChange={event => {
                 setBusy(true);
                 setFailed(false);
                 void onChange(event.target.checked).catch(() => setFailed(true)).finally(() => setBusy(false));
               }} />
        <span>{t('settings.remote.devices.channels')}</span>
      </label>
      {failed && <span className="field-error" role="alert"> {t('groups.settings.failed')}</span>}
    </span>
  );
}

/** Opted-in bots on the owner's other Gians, by Gian (`GET /api/pa/remote-bots`). */
export function useOptedInRemoteBots(revision: unknown): ReadonlyMap<string, RemoteBotSummary[]> {
  const [byGian, setByGian] = useState<ReadonlyMap<string, RemoteBotSummary[]>>(new Map());
  useEffect(() => {
    const controller = new AbortController();
    void readRemoteBots(controller.signal).then(items => {
      const next = new Map<string, RemoteBotSummary[]>();
      for (const bot of items.filter(item => item.allowExternalChannels)) next.set(bot.environmentId, [...(next.get(bot.environmentId) ?? []), bot]);
      setByGian(next);
    }, () => { if (!controller.signal.aborted) setByGian(new Map()); });
    return () => controller.abort();
  }, [revision]);
  return byGian;
}

/** "Bots in your channels: Scout, Writer" under a connected Gian. */
export function OptedInBotsLine({ environmentId, bots }: { environmentId: string; bots: readonly RemoteBotSummary[] | undefined }) {
  const t = useT();
  if (!bots?.length) return null;
  return (
    <span className="rs-device-sub" data-testid={`remote-environment-bots-${environmentId}`}>
      {t('settings.remote.env.channelBots').replace('{names}', bots.map(bot => bot.name).join(', '))}
    </span>
  );
}
