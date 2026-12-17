-- Demo data. Seat counts are small so the seat map stays readable and a tier
-- can be sold out by hand while testing.

INSERT INTO events (id, name, venue, city, starts_at) VALUES
  ('11111111-1111-1111-1111-111111111111', 'Midnight Static - World Tour', 'Dashrath Stadium', 'Kathmandu', now() + interval '30 days'),
  ('22222222-2222-2222-2222-222222222222', 'Low Orbit - Live',             'Tokyo Dome',       'Tokyo',     now() + interval '45 days'),
  ('33333333-3333-3333-3333-333333333333', 'Paper Harbour - Acoustic',     'Barclays Center',  'New York',  now() + interval '60 days');

INSERT INTO tiers (id, event_id, name, kind, price_cents, capacity, available) VALUES
  ('aaaaaaa1-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'VIP',              'seated', 10000,  12, NULL),
  ('aaaaaaa1-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111', 'Front Row',        'seated',  5000,  16, NULL),
  ('aaaaaaa1-0000-0000-0000-000000000003', '11111111-1111-1111-1111-111111111111', 'General Admission', 'ga',     1000, 500,  500),

  ('bbbbbbb2-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222', 'VIP',              'seated', 10000,  12, NULL),
  ('bbbbbbb2-0000-0000-0000-000000000002', '22222222-2222-2222-2222-222222222222', 'Front Row',        'seated',  5000,  16, NULL),
  ('bbbbbbb2-0000-0000-0000-000000000003', '22222222-2222-2222-2222-222222222222', 'General Admission', 'ga',     1000, 800,  800),

  ('ccccccc3-0000-0000-0000-000000000001', '33333333-3333-3333-3333-333333333333', 'VIP',              'seated', 10000,  12, NULL),
  ('ccccccc3-0000-0000-0000-000000000002', '33333333-3333-3333-3333-333333333333', 'Front Row',        'seated',  5000,  16, NULL),
  ('ccccccc3-0000-0000-0000-000000000003', '33333333-3333-3333-3333-333333333333', 'General Admission', 'ga',     1000, 300,  300);

-- Seats for every seated tier: VIP gets V1..V12, Front Row F1..F16.
INSERT INTO seats (tier_id, label)
SELECT t.id, left(t.name, 1) || n
  FROM tiers t
  CROSS JOIN LATERAL generate_series(1, t.capacity) AS n
 WHERE t.kind = 'seated';
