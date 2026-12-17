import { Router } from 'express';
import { pool } from '../db.js';
import { notFound } from '../errors.js';

export const eventsRouter = Router();

// Availability is counted from the seat rows rather than kept in a column on
// seated tiers. One less number to hold in sync, and the seat table is small
// enough that counting is cheap. At scale this is the read that would move to
// a replica or a cache, because it only has to be close to right.
const TIER_COLUMNS = `
  t.id, t.name, t.kind, t.price_cents, t.capacity,
  COALESCE(
    t.available,
    (SELECT count(*) FROM seats s WHERE s.tier_id = t.id AND s.status = 'available')
  )::int AS available`;

eventsRouter.get('/', async (_req, res) => {
  const events = await pool.query(
    `SELECT e.id, e.name, e.venue, e.city, e.starts_at,
            (SELECT json_agg(tier ORDER BY tier.price_cents DESC)
               FROM (SELECT ${TIER_COLUMNS} FROM tiers t WHERE t.event_id = e.id) tier
            ) AS tiers
       FROM events e
      ORDER BY e.starts_at`,
  );

  res.json({ events: events.rows.map(shapeEvent) });
});

eventsRouter.get('/:id', async (req, res) => {
  const event = await pool.query(
    `SELECT id, name, venue, city, starts_at FROM events WHERE id = $1`,
    [req.params.id],
  );
  if (event.rowCount === 0) throw notFound('Event');

  const tiers = await pool.query(
    `SELECT ${TIER_COLUMNS} FROM tiers t WHERE t.event_id = $1 ORDER BY t.price_cents DESC`,
    [req.params.id],
  );

  // Seats carry their status so the UI can grey out what is gone. A seat shown
  // as free here can still be taken by the time somebody clicks it. The
  // booking request is what actually decides.
  const seats = await pool.query(
    `SELECT s.id, s.tier_id, s.label, s.status
       FROM seats s
       JOIN tiers t ON t.id = s.tier_id
      WHERE t.event_id = $1
      ORDER BY t.price_cents DESC, length(s.label), s.label`,
    [req.params.id],
  );

  res.json({
    ...shapeEvent({ ...event.rows[0], tiers: tiers.rows }),
    seats: seats.rows.map((s) => ({
      id: s.id,
      tierId: s.tier_id,
      label: s.label,
      status: s.status,
    })),
  });
});

function shapeEvent(row: any) {
  return {
    id: row.id,
    name: row.name,
    venue: row.venue,
    city: row.city,
    startsAt: row.starts_at,
    tiers: (row.tiers ?? []).map((t: any) => ({
      id: t.id,
      name: t.name,
      kind: t.kind,
      priceCents: t.price_cents,
      capacity: t.capacity,
      available: t.available,
    })),
  };
}
