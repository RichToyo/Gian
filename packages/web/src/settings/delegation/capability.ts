/** Whether this Host lets the owner say how the bots pick an agent: `features.routingProfiles`, and nothing else is asked. */
import { loadRoutingAvailability } from '../../api.js';
import { hostGate } from '../gate.js';

const gate = hostGate(loadRoutingAvailability);

export const noteDelegationCapability = gate.note;
export const useDelegationCapability = gate.use;
/** Tests: forget what was read. */
export const resetDelegationCapability = gate.reset;
