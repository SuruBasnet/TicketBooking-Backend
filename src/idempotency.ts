import crypto from 'node:crypto';
import type { Tx } from './db.js';
import { inProgress, keyReused } from './errors.js';

export const hashBody = (body: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(body ?? null)).digest('hex');

type Claim =
  | { replay: false }
  | { replay: true; statusCode: number; body: unknown };

/**
 * Claims the key, or reports that this exact request already ran.
 *
 * Call this as the first statement of the transaction, before touching any
 * inventory. If it ran last, two copies of the same request would both reach
 * the seat update, the second would lose the race against the first, and the
 * user would be told "sold out" for a seat they are in the middle of buying.
 *
 * A duplicate that arrives while the first is still open waits here on the
 * primary key until that transaction ends. That wait is what makes the check
 * reliable:
 *   first commits    -> we see the row and replay its answer
 *   first rolls back -> the row is gone and we are free to do the work
 */
export async function claimKey(tx: Tx, key: string, requestHash: string): Promise<Claim> {
  const inserted = await tx.query(
    `INSERT INTO idempotency_keys (key, request_hash, status)
     VALUES ($1, $2, 'in_progress')
     ON CONFLICT (key) DO NOTHING`,
    [key, requestHash],
  );

  if (inserted.rowCount === 1) return { replay: false };

  const existing = await tx.query(
    `SELECT request_hash, status, status_code, response FROM idempotency_keys WHERE key = $1`,
    [key],
  );
  const row = existing.rows[0];

  // Same key, different body. Replaying the stored answer would hand back
  // somebody else's booking, so refuse rather than guess.
  if (!row || row.request_hash !== requestHash) throw keyReused();

  // Still running somewhere else. Only reachable if that request died after
  // committing the claim, since a live one would have blocked us above.
  if (row.status === 'in_progress') throw inProgress();

  return { replay: true, statusCode: row.status_code, body: row.response };
}

/** Stores the answer so a later retry gets the same one. Same transaction as the work. */
export async function recordResult(
  tx: Tx,
  key: string,
  statusCode: number,
  body: unknown,
  bookingId: string | null,
) {
  await tx.query(
    `UPDATE idempotency_keys
        SET status = 'succeeded', status_code = $2, response = $3, booking_id = $4
      WHERE key = $1`,
    [key, statusCode, JSON.stringify(body), bookingId],
  );
}
