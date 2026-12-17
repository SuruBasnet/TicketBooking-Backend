import { config } from '../config.js';
import { withTransaction, type Tx } from '../db.js';
import { badRequest, notFound, soldOut } from '../errors.js';
import { claimKey, recordResult } from '../idempotency.js';

export type BookingRequestItem = {
  tierId: string;
  seatIds?: string[];   // seated tiers: exactly which seats
  quantity?: number;    // GA: how many, there are no seat numbers
};

export type CreateBookingInput = {
  eventId: string;
  customerRef: string;
  items: BookingRequestItem[];
};

type TierRow = {
  id: string;
  event_id: string;
  name: string;
  kind: 'seated' | 'ga';
  price_cents: number;
  available: number | null;
};

/**
 * Takes tickets out of circulation and returns a booking that can be paid for.
 *
 * This is deliberately one short transaction. The obvious alternative, locking
 * the seats and charging the card in the same transaction, is correct and
 * unusable: a payment call is seconds of network time and the row locks last as
 * long as the transaction, so every other buyer ends up queued behind it.
 */
export async function createBooking(
  input: CreateBookingInput,
  idempotencyKey: string,
  requestHash: string,
) {
  return withTransaction(async (tx) => {
    // First statement in the transaction, before any inventory is touched.
    const claim = await claimKey(tx, idempotencyKey, requestHash);
    if (claim.replay) return { statusCode: claim.statusCode, body: claim.body };

    const tiers = await loadTiers(tx, input.eventId);
    const priced = priceItems(input.items, tiers);

    const expiresAt = new Date(Date.now() + config.holdTtlSeconds * 1000);

    // The booking row goes in first so the seats have something to point at.
    // If any seat below is already taken we throw, the transaction rolls back,
    // and this row goes away with it.
    const booking = await tx.query(
      `INSERT INTO bookings (event_id, status, total_cents, customer_ref, expires_at)
       VALUES ($1, 'pending_payment', $2, $3, $4)
       RETURNING id`,
      [input.eventId, priced.totalCents, input.customerRef, expiresAt],
    );
    const bookingId: string = booking.rows[0].id;

    const held: { tierName: string; seatLabel: string | null; quantity: number }[] = [];

    for (const item of priced.items) {
      if (item.tier.kind === 'seated') {
        const seats = await holdSeats(tx, item.tier, item.seatIds, bookingId, expiresAt);
        for (const seat of seats) {
          await tx.query(
            `INSERT INTO booking_items (booking_id, tier_id, seat_id, quantity, unit_price_cents)
             VALUES ($1, $2, $3, 1, $4)`,
            [bookingId, item.tier.id, seat.id, item.tier.price_cents],
          );
          held.push({ tierName: item.tier.name, seatLabel: seat.label, quantity: 1 });
        }
      } else {
        await holdGeneralAdmission(tx, item.tier, item.quantity);
        await tx.query(
          `INSERT INTO booking_items (booking_id, tier_id, seat_id, quantity, unit_price_cents)
           VALUES ($1, $2, NULL, $3, $4)`,
          [bookingId, item.tier.id, item.quantity, item.tier.price_cents],
        );
        held.push({ tierName: item.tier.name, seatLabel: null, quantity: item.quantity });
      }
    }

    const body = {
      bookingId,
      status: 'pending_payment' as const,
      totalCents: priced.totalCents,
      expiresAt: expiresAt.toISOString(),
      items: held,
    };

    // Written in the same transaction as the booking, so the record of "this
    // request already happened" cannot disagree with what actually happened.
    await recordResult(tx, idempotencyKey, 201, body, bookingId);

    return { statusCode: 201, body };
  });
}

/**
 * Seated tiers: mark the requested seats held, but only the ones still free.
 *
 * The whole guard is `status = 'available'` sitting inside the UPDATE. Reading
 * the seat first and deciding in JavaScript does not work, however careful the
 * code looks: both requests read 'available', both pass the check, both write.
 * The gap between the read and the write is the bug, so there is no read.
 *
 * Under READ COMMITTED, a row another transaction is already updating makes
 * this statement wait, then re-check the WHERE against whatever that
 * transaction committed. The loser matches zero rows and is told so.
 *
 * Seats are locked in id order. Two people buying {A,B} and {B,A} at the same
 * moment would otherwise each take one and wait on the other, and Postgres
 * would kill one of them as a deadlock.
 */
async function holdSeats(
  tx: Tx,
  tier: TierRow,
  seatIds: string[],
  bookingId: string,
  expiresAt: Date,
) {
  const result = await tx.query(
    `WITH target AS (
       SELECT id
         FROM seats
        WHERE id = ANY($1::uuid[])
          AND tier_id = $2
          AND status = 'available'
        ORDER BY id
        FOR UPDATE
     )
     UPDATE seats s
        SET status = 'held', held_until = $3, booking_id = $4
       FROM target t
      WHERE s.id = t.id
     RETURNING s.id, s.label`,
    [seatIds, tier.id, expiresAt, bookingId],
  );

  // Fewer rows back than asked for means somebody else got there first. A
  // partial booking is not kept: throwing rolls back every seat in the request.
  if (result.rowCount !== seatIds.length) {
    const won = new Set(result.rows.map((r) => r.id));
    throw soldOut(`Some seats in ${tier.name} were taken while you were choosing`, {
      tierId: tier.id,
      unavailableSeatIds: seatIds.filter((id) => !won.has(id)),
    });
  }

  return result.rows as { id: string; label: string }[];
}

/**
 * GA has no seats, so stock is a single number and a hold is a decrement.
 * `available >= $2` is the entire guard: the column cannot go negative, so the
 * tier cannot oversell, however many requests arrive at once.
 *
 * Stock comes out at hold time rather than at payment. Held and sold both mean
 * "not for sale", and the counter has no reason to tell them apart.
 */
async function holdGeneralAdmission(tx: Tx, tier: TierRow, quantity: number) {
  const result = await tx.query(
    `UPDATE tiers
        SET available = available - $2
      WHERE id = $1
        AND kind = 'ga'
        AND available >= $2`,
    [tier.id, quantity],
  );

  if (result.rowCount === 0) {
    throw soldOut(`${tier.name} does not have ${quantity} ticket(s) left`, { tierId: tier.id });
  }
}

/**
 * Moves a booking into 'charging' and says whether this caller owns the charge.
 *
 * The booking id is already a natural key here, so this needs no idempotency
 * header. Only one request can win the move out of 'pending_payment'; a double
 * click or a second tab is handed the current state instead of a second charge.
 */
export async function beginCharge(bookingId: string) {
  return withTransaction(async (tx) => {
    const claimed = await tx.query(
      `UPDATE bookings
          SET status = 'charging', updated_at = now()
        WHERE id = $1
          AND status = 'pending_payment'
          AND expires_at > now()
      RETURNING total_cents`,
      [bookingId],
    );

    if (claimed.rowCount === 1) {
      return { owned: true as const, totalCents: claimed.rows[0].total_cents as number };
    }

    const current = await tx.query(`SELECT status FROM bookings WHERE id = $1`, [bookingId]);
    if (current.rowCount === 0) throw notFound('Booking');

    return { owned: false as const, status: current.rows[0].status as string };
  });
}

/**
 * The card cleared. Turn the holds into real tickets.
 *
 * Conditional, like everything else that touches shared state: if the booking
 * has moved on while the card was being charged, this matches nothing and the
 * caller has to put the money back rather than sell a seat twice.
 */
export async function confirmBooking(bookingId: string) {
  return withTransaction(async (tx) => {
    const booking = await tx.query(
      `UPDATE bookings
          SET status = 'confirmed', updated_at = now()
        WHERE id = $1 AND status = 'charging'
      RETURNING id`,
      [bookingId],
    );

    if (booking.rowCount === 0) return { confirmed: false as const };

    await tx.query(
      `UPDATE seats
          SET status = 'booked', held_until = NULL
        WHERE booking_id = $1 AND status = 'held'`,
      [bookingId],
    );

    return { confirmed: true as const };
  });
}

/** The card was declined, or the hold ran out. Put the inventory back. */
export async function releaseBooking(bookingId: string, reason: 'failed' | 'expired') {
  return withTransaction(async (tx) => {
    const booking = await tx.query(
      `UPDATE bookings
          SET status = $2, updated_at = now()
        WHERE id = $1 AND status IN ('pending_payment', 'charging')
      RETURNING id`,
      [bookingId, reason],
    );

    if (booking.rowCount === 0) return { released: false as const };

    await releaseInventory(tx, [bookingId]);
    return { released: true as const };
  });
}

/**
 * Hands seats and GA stock back for the given bookings.
 *
 * Only rows still in 'held' are touched, so a seat that has already been paid
 * for is never clawed back by a release that arrives late.
 */
export async function releaseInventory(tx: Tx, bookingIds: string[]) {
  await tx.query(
    `UPDATE seats
        SET status = 'available', held_until = NULL, booking_id = NULL
      WHERE booking_id = ANY($1::uuid[]) AND status = 'held'`,
    [bookingIds],
  );

  // GA stock came out of the counter at hold time, so it goes back the same way.
  await tx.query(
    `UPDATE tiers t
        SET available = t.available + totals.qty
       FROM (
         SELECT tier_id, SUM(quantity)::int AS qty
           FROM booking_items
          WHERE booking_id = ANY($1::uuid[]) AND seat_id IS NULL
          GROUP BY tier_id
       ) totals
      WHERE t.id = totals.tier_id AND t.kind = 'ga'`,
    [bookingIds],
  );
}

/**
 * Everything a customer still cares about: holds that are running, and tickets
 * they have paid for.
 *
 * Both exist for the same reason. The booking id only ever lived in the URL,
 * so closing the tab lost it. A buyer came back to a seat map with their own
 * seats greyed out, or with no way to find tickets they had already bought.
 *
 * Lapsed holds are filtered here as well as swept, because the sweeper runs on
 * an interval and a booking can be past its time but not yet collected.
 * Confirmed bookings have no expiry to check: they are tickets.
 */
export async function listBookingsFor(tx: Tx, customerRef: string) {
  const result = await tx.query(
    `SELECT b.id, b.status, b.total_cents, b.expires_at, b.created_at,
            e.id AS event_id, e.name AS event_name, e.venue, e.city, e.starts_at,
            (SELECT json_agg(line ORDER BY line.unit_price_cents DESC, line.seat_label)
               FROM (
                 SELECT t.name AS tier_name, s.label AS seat_label,
                        i.quantity, i.unit_price_cents
                   FROM booking_items i
                   JOIN tiers t ON t.id = i.tier_id
                   LEFT JOIN seats s ON s.id = i.seat_id
                  WHERE i.booking_id = b.id
               ) line
            ) AS items
       FROM bookings b
       JOIN events e ON e.id = b.event_id
      WHERE b.customer_ref = $1
        AND (
          (b.status IN ('pending_payment', 'charging') AND b.expires_at > now())
          OR b.status = 'confirmed'
        )
      ORDER BY b.created_at DESC`,
    [customerRef],
  );

  return result.rows.map((row) => ({
    bookingId: row.id,
    status: row.status,
    totalCents: row.total_cents,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    event: {
      id: row.event_id,
      name: row.event_name,
      venue: row.venue,
      city: row.city,
      startsAt: row.starts_at,
    },
    items: (row.items ?? []).map((i: any) => ({
      tierName: i.tier_name,
      seatLabel: i.seat_label,
      quantity: i.quantity,
      unitPriceCents: i.unit_price_cents,
    })),
  }));
}

export async function getBooking(tx: Tx, bookingId: string) {
  const booking = await tx.query(
    `SELECT b.id, b.status, b.total_cents, b.expires_at, b.created_at,
            e.id AS event_id, e.name AS event_name, e.venue, e.city, e.starts_at
       FROM bookings b
       JOIN events e ON e.id = b.event_id
      WHERE b.id = $1`,
    [bookingId],
  );
  if (booking.rowCount === 0) throw notFound('Booking');

  const items = await tx.query(
    `SELECT t.name AS tier_name, t.kind, s.label AS seat_label,
            i.quantity, i.unit_price_cents
       FROM booking_items i
       JOIN tiers t ON t.id = i.tier_id
       LEFT JOIN seats s ON s.id = i.seat_id
      WHERE i.booking_id = $1
      ORDER BY t.price_cents DESC, s.label`,
    [bookingId],
  );

  const row = booking.rows[0];
  return {
    bookingId: row.id,
    status: row.status,
    totalCents: row.total_cents,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    event: {
      id: row.event_id,
      name: row.event_name,
      venue: row.venue,
      city: row.city,
      startsAt: row.starts_at,
    },
    items: items.rows.map((i) => ({
      tierName: i.tier_name,
      seatLabel: i.seat_label,
      quantity: i.quantity,
      unitPriceCents: i.unit_price_cents,
    })),
  };
}

async function loadTiers(tx: Tx, eventId: string) {
  const result = await tx.query(
    `SELECT id, event_id, name, kind, price_cents, available FROM tiers WHERE event_id = $1`,
    [eventId],
  );
  if (result.rowCount === 0) throw notFound('Event');
  return result.rows as TierRow[];
}

/**
 * Prices the request from the tier rows, never from anything the client sent.
 * The client is free to lie about price; it is not free to pay less.
 */
function priceItems(items: BookingRequestItem[], tiers: TierRow[]) {
  if (items.length === 0) throw badRequest('Booking must contain at least one item');

  const byId = new Map(tiers.map((t) => [t.id, t]));
  const seen = new Set<string>();
  let totalCents = 0;

  const priced = items.map((item) => {
    const tier = byId.get(item.tierId);
    if (!tier) throw badRequest(`Unknown tier ${item.tierId} for this event`);
    if (seen.has(tier.id)) throw badRequest(`Tier ${tier.name} listed twice; combine them`);
    seen.add(tier.id);

    if (tier.kind === 'seated') {
      const seatIds = item.seatIds ?? [];
      if (seatIds.length === 0) throw badRequest(`${tier.name} needs specific seats`);
      if (new Set(seatIds).size !== seatIds.length) {
        throw badRequest(`${tier.name} lists the same seat twice`);
      }
      totalCents += tier.price_cents * seatIds.length;
      return { tier, seatIds, quantity: seatIds.length };
    }

    const quantity = item.quantity ?? 0;
    if (quantity < 1) throw badRequest(`${tier.name} needs a quantity of 1 or more`);
    totalCents += tier.price_cents * quantity;
    return { tier, seatIds: [] as string[], quantity };
  });

  return { items: priced, totalCents };
}
