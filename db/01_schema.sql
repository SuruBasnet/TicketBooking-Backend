-- Ticket booking schema.
--
-- Two inventory shapes live here on purpose:
--   seated tiers (VIP, Front Row) -> one row per seat, with a status
--   GA tier                       -> one counter row, no seats at all
-- Both end up guarded the same way: a conditional UPDATE that only matches
-- while the seat or the stock is still free.

CREATE TYPE tier_kind      AS ENUM ('seated', 'ga');
CREATE TYPE seat_status    AS ENUM ('available', 'held', 'booked');
-- 'charging' is what stops a booking being paid for twice. Moving into it is
-- a conditional UPDATE, so only one request can ever make that move.
CREATE TYPE booking_status AS ENUM ('pending_payment', 'charging', 'confirmed', 'failed', 'expired');
CREATE TYPE idem_status    AS ENUM ('in_progress', 'succeeded', 'failed');

CREATE TABLE events (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text        NOT NULL,
  venue      text        NOT NULL,
  city       text        NOT NULL,
  starts_at  timestamptz NOT NULL
);

CREATE TABLE tiers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id    uuid      NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  name        text      NOT NULL,
  kind        tier_kind NOT NULL,
  price_cents integer   NOT NULL CHECK (price_cents >= 0),
  capacity    integer   NOT NULL CHECK (capacity >= 0),

  -- GA stock lives here. Seated tiers count their seat rows instead, so this
  -- stays NULL for them and the CHECK below stops the two shapes from mixing.
  available   integer   CHECK (available >= 0),

  UNIQUE (event_id, name),
  CONSTRAINT stock_matches_kind CHECK (
    (kind = 'ga'     AND available IS NOT NULL) OR
    (kind = 'seated' AND available IS NULL)
  )
);

CREATE TABLE bookings (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id     uuid           NOT NULL REFERENCES events(id),
  status       booking_status NOT NULL DEFAULT 'pending_payment',
  total_cents  integer        NOT NULL CHECK (total_cents >= 0),
  customer_ref text           NOT NULL,   -- mocked user, there is no auth here
  expires_at   timestamptz    NOT NULL,
  created_at   timestamptz    NOT NULL DEFAULT now(),
  updated_at   timestamptz    NOT NULL DEFAULT now()
);

CREATE TABLE seats (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tier_id    uuid        NOT NULL REFERENCES tiers(id) ON DELETE CASCADE,
  label      text        NOT NULL,
  status     seat_status NOT NULL DEFAULT 'available',

  -- A hold is a promise that this seat is somebody's until the clock runs out.
  held_until timestamptz,

  -- One column, so a seat can only ever point at one booking. Two owners for
  -- the same seat is not something this table can even express.
  booking_id uuid REFERENCES bookings(id) ON DELETE SET NULL,

  UNIQUE (tier_id, label),
  CONSTRAINT seat_state_is_consistent CHECK (
    (status = 'available' AND booking_id IS NULL     AND held_until IS NULL) OR
    (status = 'held'      AND booking_id IS NOT NULL AND held_until IS NOT NULL) OR
    (status = 'booked'    AND booking_id IS NOT NULL)
  )
);

CREATE TABLE booking_items (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id       uuid    NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  tier_id          uuid    NOT NULL REFERENCES tiers(id),
  seat_id          uuid    REFERENCES seats(id),   -- NULL for GA, which has no seat
  quantity         integer NOT NULL CHECK (quantity > 0),
  unit_price_cents integer NOT NULL
);

-- The same request arriving twice must not buy twice. The key is the primary
-- key, so the second insert loses and we hand back the first one's answer.
CREATE TABLE idempotency_keys (
  key          text PRIMARY KEY,

  -- Catches a key being reused with a different body, which means the client
  -- has a bug. Replaying the stored answer would hand back the wrong booking.
  request_hash text        NOT NULL,

  status       idem_status NOT NULL,
  status_code  integer,
  response     jsonb,
  booking_id   uuid REFERENCES bookings(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- The sweeper scans for lapsed holds every few seconds. Partial indexes keep
-- that scan away from the rows it will never care about.
CREATE INDEX seats_held_expiry_idx     ON seats (held_until)    WHERE status = 'held';
CREATE INDEX bookings_expiry_idx       ON bookings (expires_at) WHERE status IN ('pending_payment', 'charging');
-- Looking up a customer's own holds when they come back to a closed tab.
CREATE INDEX bookings_customer_idx     ON bookings (customer_ref) WHERE status IN ('pending_payment', 'charging');
CREATE INDEX seats_tier_idx            ON seats (tier_id);
CREATE INDEX tiers_event_idx           ON tiers (event_id);
CREATE INDEX booking_items_booking_idx ON booking_items (booking_id);
