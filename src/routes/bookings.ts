import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db.js';
import { ApiError, badRequest } from '../errors.js';
import { hashBody } from '../idempotency.js';
import { charge } from '../payment.js';
import {
  beginCharge,
  confirmBooking,
  createBooking,
  getBooking,
  listBookingsFor,
  releaseBooking,
} from '../services/booking.js';

export const bookingsRouter = Router();

const createSchema = z.object({
  eventId: z.string().uuid(),
  customerRef: z.string().min(1).max(120),
  items: z
    .array(
      z.object({
        tierId: z.string().uuid(),
        seatIds: z.array(z.string().uuid()).optional(),
        quantity: z.number().int().positive().max(10).optional(),
      }),
    )
    .min(1),
});

const paymentSchema = z.object({
  // Lets the UI show a declined card on purpose. Without it the simulator
  // decides, which makes the failure path awkward to demonstrate.
  outcome: z.enum(['success', 'failure']).optional(),
});

/**
 * Holds the requested tickets. Takes no money.
 *
 * The Idempotency-Key is required rather than optional. A booking is a write
 * the client cannot safely repeat, so leaving the header out would mean a
 * dropped response turns into a second set of tickets.
 */
bookingsRouter.post('/', async (req, res) => {
  const key = req.header('Idempotency-Key');
  if (!key) throw badRequest('Idempotency-Key header is required');

  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) throw badRequest('Invalid booking request', parsed.error.flatten());

  const result = await createBooking(parsed.data, key, hashBody(parsed.data));
  res.status(result.statusCode).json(result.body);
});

/**
 * A customer's running holds and paid-for tickets.
 *
 * Declared before /:id so the literal path is not swallowed by the parameter.
 *
 * With mocked users the reference comes straight from the query string, which
 * is fine here and would not be once accounts are real: it would come from the
 * session instead, since otherwise anyone can read anyone's holds.
 */
bookingsRouter.get('/', async (req, res) => {
  const customerRef = req.query.customerRef;
  if (typeof customerRef !== 'string' || customerRef.length === 0) {
    throw badRequest('customerRef query parameter is required');
  }

  const client = await pool.connect();
  try {
    res.json({ bookings: await listBookingsFor(client, customerRef) });
  } finally {
    client.release();
  }
});

/** Lets a client read its booking back, so a reload does not lose track of it. */
bookingsRouter.get('/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    res.json(await getBooking(client, req.params.id));
  } finally {
    client.release();
  }
});

/**
 * Charges for a held booking.
 *
 * Three things can happen and all three are normal:
 *   we win the charge and the card clears, so the holds become tickets
 *   we win the charge and the card is declined, so the holds go back
 *   somebody already started this charge, so we report state and charge nothing
 */
bookingsRouter.post('/:id/payment', async (req, res) => {
  const parsed = paymentSchema.safeParse(req.body ?? {});
  if (!parsed.success) throw badRequest('Invalid payment request', parsed.error.flatten());

  const bookingId = req.params.id;
  const claim = await beginCharge(bookingId);

  // A retry, a double click, or a second tab. The first request owns the
  // charge; this one only reports where things stand.
  if (!claim.owned) {
    const current = await readBooking(bookingId);

    // Still 'pending_payment' means the hold ran out. The seats are gone
    // either way, so say that rather than repeat the status back.
    const lapsed = claim.status === 'pending_payment';

    // Only an already-confirmed booking is a success worth repeating.
    return res.status(claim.status === 'confirmed' ? 200 : 409).json({
      ...current,
      note: lapsed
        ? 'This hold has expired, so it can no longer be paid for'
        : claim.status === 'charging'
          ? 'Payment is already being processed for this booking'
          : `Booking is already ${claim.status}`,
    });
  }

  // Outside any transaction on purpose. This is seconds of network time, and
  // nothing else can touch these seats while they sit in 'held'.
  const payment = await charge(claim.totalCents, parsed.data.outcome);

  if (!payment.ok) {
    await releaseBooking(bookingId, 'failed');
    throw new ApiError(402, 'payment_failed', 'Payment was declined', {
      reason: payment.reason,
      bookingId,
    });
  }

  const confirmed = await confirmBooking(bookingId);

  // The hold went away while the card was being charged. The seats belong to
  // somebody else now, so the only honest answer is to give the money back.
  if (!confirmed.confirmed) {
    throw new ApiError(409, 'hold_expired',
      'The hold expired while payment was being processed; the charge has been reversed',
      { bookingId, paymentReference: payment.reference });
  }

  res.json({ ...(await readBooking(bookingId)), paymentReference: payment.reference });
});

async function readBooking(bookingId: string) {
  const client = await pool.connect();
  try {
    return await getBooking(client, bookingId);
  } finally {
    client.release();
  }
}
