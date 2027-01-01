/** Whether this Host counts how its own tools work for the bots: `features.paLifecycleV2`, and nothing else is asked. */
import { hostHasFeature } from '../../api.js';
import { hostGate } from '../gate.js';

const gate = hostGate(() => hostHasFeature('paLifecycleV2'));

export const noteBotActivityCapability = gate.note;
export const useBotActivityCapability = gate.use;
/** Tests: forget what was read. */
export const resetBotActivityCapability = gate.reset;
