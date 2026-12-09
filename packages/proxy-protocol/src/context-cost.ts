import { z } from 'zod';

// Adapter-side observations. These do not extend negotiated proxy frames.
const id = z.string().min(1).max(512);
const count = z.int().nonnegative();
export const nativeContextSampleSchema = z.strictObject({
  nativeId: id, requestId: id, observedAt: count,
  inputTokensIncludingCachedPrefix: count.nullable(),
  effectiveCacheTtlSeconds: count.nullable(),
});
export const nativeRulesReceiptSchema = z.strictObject({
  nativeId: id, rulesVersion: id, seedKey: id,
  acceptedBy: z.enum(['session_instructions', 'first_prompt']),
});
export type NativeContextSample = z.infer<typeof nativeContextSampleSchema>;
export type NativeRulesReceipt = z.infer<typeof nativeRulesReceiptSchema>;
