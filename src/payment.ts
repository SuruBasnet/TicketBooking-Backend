import { config } from './config.js';

export type PaymentResult =
  | { ok: true;  reference: string }
  | { ok: false; reason: string };

/**
 * Stand-in for a real payment provider. The two things that matter here are
 * that it is slow and that it can fail, because both are what force the
 * hold-then-charge split in the booking flow.
 *
 * `force` lets the UI and manual testing pick an outcome instead of waiting
 * for the dice to land on a decline.
 */
export async function charge(
  amountCents: number,
  force?: 'success' | 'failure',
): Promise<PaymentResult> {
  await new Promise((resolve) => setTimeout(resolve, config.payment.latencyMs));

  const failed = force ? force === 'failure' : Math.random() < config.payment.failureRate;
  if (failed) return { ok: false, reason: 'card_declined' };

  return { ok: true, reference: `sim_${Date.now().toString(36)}_${amountCents}` };
}
