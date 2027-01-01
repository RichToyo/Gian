/**
 * The Slack Bridge capability gate (v0.8.3 WS-4). The 0.8.3 contract gates
 * every control on `features.slackBridge` from `GET /api/capabilities`:
 * absent or false hides them (settings/gate.ts).
 */
import { loadSlackBridgeAvailability } from '../../api.js';
import { hostGate, type Gate } from '../gate.js';

export type SlackBridgeCapability = Gate;

const gate = hostGate(async () => (await loadSlackBridgeAvailability()).available);

export const slackBridgeCapability = gate.get;
export const refreshSlackBridgeCapability = gate.refresh;
/** The page's own reads (capabilities or a 404 on status) update the gate. */
export const noteSlackBridgeCapability = gate.note;
export const useSlackBridgeCapability = gate.use;
/** Tests: forget what was read. */
export const resetSlackBridgeCapability = gate.reset;
