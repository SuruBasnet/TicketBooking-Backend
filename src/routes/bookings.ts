import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db.js';
import { badRequest } from '../errors.js';
import { createBooking, getBooking } from '../services/booking.js';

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

/** Holds the requested tickets. Takes no money. */
bookingsRouter.post('/', async (req, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) throw badRequest('Invalid booking request', parsed.error.flatten());

  res.status(201).json(await createBooking(parsed.data));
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
