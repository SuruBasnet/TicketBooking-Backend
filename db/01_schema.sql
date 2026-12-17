-- Ticket booking schema.
--
-- Two inventory shapes live here on purpose:
--   seated tiers (VIP, Front Row) -> one row per seat, with a status
--   GA tier                       -> one counter row, no seats at all
-- Both end up guarded the same way: a conditional UPDATE that only matches
-- while the seat or the stock is still free.

CREATE TYPE tier_kind   AS ENUM ('seated', 'ga');
CREATE TYPE seat_status AS ENUM ('available', 'held', 'booked');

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

CREATE TABLE seats (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tier_id    uuid        NOT NULL REFERENCES tiers(id) ON DELETE CASCADE,
  label      text        NOT NULL,
  status     seat_status NOT NULL DEFAULT 'available',

  UNIQUE (tier_id, label)
);

CREATE INDEX seats_tier_idx ON seats (tier_id);
CREATE INDEX tiers_event_idx ON tiers (event_id);
