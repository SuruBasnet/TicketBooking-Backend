import { config } from '../config.js';
import { withTransaction } from '../db.js';
import { releaseInventory } from './booking.js';

// A card still being charged gets this much slack past the hold before we
// assume the request died. Without it a slow payment provider could have the
// hold swept out from under a charge that was about to succeed.
//
// Interpolated rather than bound because Postgres will not take a parameter
// inside an interval literal. It is a constant in this file, never user input.
const CHARGING_GRACE = '60 seconds';

/**
 * Returns held inventory that nobody paid for.
 *
 * A hold has no owner watching it. The user can close the tab mid-payment and
 * no success and no failure ever arrives, so without this the seat would sit
 * unsellable forever.
 *
 * Safe to run on every API instance at once. Marking a booking expired is a
 * conditional UPDATE, so one instance wins each booking and the others release
 * nothing.
 */
export async function sweepExpiredHolds() {
  return withTransaction(async (tx) => {
    const expired = await tx.query(
      `UPDATE bookings
          SET status = 'expired', updated_at = now()
        WHERE (status = 'pending_payment' AND expires_at <= now())
           OR (status = 'charging'        AND expires_at <= now() - interval '${CHARGING_GRACE}')
      RETURNING id`,
    );

    if (expired.rowCount === 0) return 0;

    await releaseInventory(tx, expired.rows.map((r) => r.id));
    return expired.rowCount;
  });
}

export function startSweeper() {
  const timer = setInterval(() => {
    sweepExpiredHolds().catch((err) => console.error('[sweeper]', err));
  }, config.sweepIntervalMs);

  // Do not hold the process open just for the sweep timer.
  timer.unref();
  return () => clearInterval(timer);
}
