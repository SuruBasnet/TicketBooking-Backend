# Ticketline API

Backend for a concert ticket booking app. Node, TypeScript, Express and
Postgres. The web client lives in a separate repository.

The interesting part of this problem is not the CRUD. Tickets are a fixed,
shared pool and thousands of people reach for the same ones at the same moment.
Everything below is arranged around that.

---

## Running it

Needs Docker. Node 20+ as well if you want to run the API outside a container.

```bash
cp .env.example .env
npm run up            # database + API, http://localhost:4000
```

That builds the API image, starts Postgres, loads the schema and seed, and
waits for the database to be healthy before the API comes up.

While working on the API it is quicker to run Postgres on its own and the API
from source, because it restarts in a second instead of rebuilding:

```bash
npm install
npm run db:up         # Postgres only
npm run dev           # API with reload
```

`npm run db:reset` drops the volume and reloads the schema and seed.

If port 5432 or 4000 is already taken, set `DB_PORT` or `API_PORT` in `.env`.
Keep `DATABASE_URL` in step with `DB_PORT` when running the API from source.

### Seeded data

Three events, each with VIP ($100, 12 seats), Front Row ($50, 16 seats) and
General Admission ($10, a few hundred). Seat counts are small so a tier can be
sold out by hand while testing.

### Seeing the interesting parts

```bash
# one seat, fifty simultaneous buyers -> exactly one wins
SEAT=$(curl -s localhost:4000/api/events/11111111-1111-1111-1111-111111111111 \
  | python -c "import sys,json;print(json.load(sys.stdin)['seats'][0]['id'])")

for i in $(seq 1 50); do
  curl -s -o /dev/null -w "%{http_code} " -X POST localhost:4000/api/bookings \
    -H 'Content-Type: application/json' -H "Idempotency-Key: $(uuidgen)" \
    -d "{\"eventId\":\"11111111-1111-1111-1111-111111111111\",\"customerRef\":\"r$i\",
         \"items\":[{\"tierId\":\"aaaaaaa1-0000-0000-0000-000000000001\",\"seatIds\":[\"$SEAT\"]}]}" &
done; wait
# one 201, forty-nine 409
```

Set `HOLD_TTL_SECONDS=20` to watch a hold lapse and the seat come back.

---

## The four problems

### 1. Two people, one seat

The naive booking is a read, a decision, then a write:

```ts
const seat = await db.query('SELECT status FROM seats WHERE id = $1', [id]);
if (seat.status !== 'available') throw new Error('taken');
await db.query('UPDATE seats SET status = $1 WHERE id = $2', ['held', id]);
```

Two requests both read `available`, both pass the check, both write. The
database did serialise the writes, but the decision was made before the lock,
on data that went stale while the request waited on I/O. No isolation level
fixes that, because nothing here is wrong from the database's point of view.

This does not need two servers or two cores. Every `await` hands the event loop
to another request, so a single-threaded Node process on one core races with
itself.

The fix is to move the decision into the write, so there is no gap:

```sql
UPDATE seats
   SET status = 'held', held_until = $3, booking_id = $4
 WHERE id = $1 AND status = 'available'
```

If another transaction is already updating that row, this one waits, then
re-checks `status = 'available'` against whatever that transaction committed.
Postgres does the re-check itself under READ COMMITTED. The loser matches zero
rows and is told the seat is gone.

GA has no seats, so its guard is the same shape over a number:

```sql
UPDATE tiers SET available = available - $2
 WHERE id = $1 AND available >= $2
```

The column cannot go negative, so the tier cannot oversell, however many
requests arrive at once.

Two details in [`src/services/booking.ts`](src/services/booking.ts):

- Multi-seat holds lock rows in id order (`ORDER BY id ... FOR UPDATE`). Two
  people buying `{A,B}` and `{B,A}` at the same moment would otherwise each
  take one and wait on the other, and Postgres would kill one as a deadlock.
- A partial win is not kept. If one seat of three is gone, the whole
  transaction rolls back rather than leaving somebody with a broken order.

The schema backs this up instead of trusting the code. A seat has a single
`booking_id` column, so two owners is not something the table can express, and
a CHECK constraint keeps `status`, `held_until` and `booking_id` consistent.

### 2. Payment is slow

The obvious extension of the fix above is to lock the seat and charge the card
in one transaction. That is correct and unusable: a payment call is seconds of
network time and the row lock lasts as long as the transaction, so the
connection pool fills with requests waiting on a card processor and the site
stops.

Doing nothing is worse, because then the seat reads as available while the card
is being charged, and that is problem 1 again.

So the seat gets a third state. The lock is short; the *hold* is long and is
just data other requests can read.

```
available ──hold──> held ──pay──> booked
                     │
                     └── declined or lapsed ──> available
```

```
txn 1   ~1ms    mark held, set held_until, commit
        ~2s     charge the card, no transaction open, no lock held
txn 2   ~1ms    mark booked, commit
```

Nobody is watching a hold, so it needs an expiry. A user can close the tab
mid-payment and no success and no failure ever arrives. Without `held_until`
that seat would sit unsellable forever.
[`src/services/sweeper.ts`](src/services/sweeper.ts) returns lapsed holds every
few seconds, and because the sweep is conditional too, every API instance can
run it: one wins each booking, the others release nothing.

The cost is worth stating plainly: a seat is unsellable for up to ten minutes
even if the buyer has wandered off, so availability reads slightly low while
carts are open. That is the price of not making everybody queue, and it is the
correct direction to be wrong in.

**The expiry race.** The sweeper can release a hold at the same moment a
payment succeeds. Both the confirm and the sweep are conditional updates, so
exactly one wins. If the sweeper wins, the confirm matches zero rows and the
API answers 409 and reverses the charge, because the seats genuinely belong to
somebody else by then. A `charging` state with a minute of slack keeps the
sweeper off bookings that are mid-charge in the normal case.

### 3. The same request arriving twice

A booking request times out. The client has no idea whether the server did the
work, so it retries, and without help the server sells a second set of tickets.
A double click or a proxy retry does the same thing.

The client sends a key, generated once and reused on every retry of that
attempt:

```
POST /api/bookings
Idempotency-Key: 7f3a-91bc-...
```

The key is the primary key of a table, and claiming it is the **first**
statement in the booking transaction. Order matters. If the claim came last,
two copies of one request would both reach the seat update, the second would
lose the race against the first, and the user would be told "sold out" for a
seat they were already buying.

A duplicate arriving while the first is still open waits on that primary key
until the first transaction ends:

| first transaction | what the duplicate sees |
| --- | --- |
| commits | the stored response, replayed |
| rolls back | no row, so it is free to do the work |

The answer is written in the same transaction as the booking, so "this request
already happened" cannot disagree with what actually happened.

Two things the key deliberately does **not** do:

- It is not derived from the user and the seat. A derived key is permanent, so
  a buyer whose card was declined could never retry that seat, and GA has no
  seat to derive from. The client owns the key's lifetime: the same cart keeps
  its key, a changed cart mints a new one.
- It is not used on the payment endpoint. There the booking id is already a
  natural key, so a conditional move out of `pending_payment` does the same job
  with no header. Only one request can win that move; the rest are handed the
  current state instead of a second charge.

### 4. Buyers are everywhere, tickets are in one place

Low latency wants data near the user. Correct inventory wants one place that
decides. These pull against each other, and the choice has to be made on
purpose rather than by accident.

Multi-master replication looks like it gets both. It does not. Each master runs
the conditional update against its own copy, each succeeds, and the conflict
only appears at replication time, by which point two people hold confirmation
emails. There is no repair at that point, only choosing who to apologise to.
Selling a seat and taking it back is worse than being slow, so this design does
not do it.

What it does instead:

```
          reads (browse, seat map)          writes (hold, pay)
Tokyo  ──> Tokyo replica   ~15ms       ──>  primary        ~160ms
EU     ──> EU replica      ~15ms       ──>  primary
US     ──> US replica       ~5ms       ──>  primary
```

A replica may *inform* a user; only the primary may *authorise* a booking. The
seat map is allowed to be a little stale, because it is a hint and the client
already handles being wrong by refreshing when a hold comes back 409.
Overselling is not allowed to be a little wrong.

Past the capacity of one primary the answer is sharding, not more masters.
Inventory partitions by event, and a seat belongs to exactly one event, so no
row is ever writable in two places:

```
events 1–1000     -> primary A
events 1001–2000  -> primary B
```

This also softens the latency problem, because demand for an event clusters
around its venue. A Tokyo show on a Tokyo shard serves Tokyo buyers in ~15ms.

---

## Non-functional targets

These were asked for as discussion rather than implementation.

### 99.99% availability

About 52 minutes of downtime a year. You buy it with redundancy at every layer
and by making failure partial instead of total.

| Layer | How |
| --- | --- |
| DNS / edge | Anycast, health checked, traffic steered away from a sick region |
| API | Stateless containers, 3+ per region, rolling deploys. `/health` checks the database, so an instance that cannot reach the primary is pulled out rather than left failing requests |
| Primary | Synchronous standby in a second availability zone, automatic failover through consensus (Patroni, or managed RDS/Aurora) |
| Replicas | Several per region; losing one costs nothing |
| Blast radius | Shard by event, so one primary failing takes out some events rather than the platform |

Failover is where "one writer" gets dangerous. If the old primary is only
unreachable rather than dead, promoting a replica gives two primaries, each
guarding its own copy correctly, both overselling. Promotion has to go through
consensus with fencing, so the old primary is demoted before the new one takes
writes. That is the main reason to use managed Postgres rather than hand-roll
it.

The honest failure mode: during a ~30 second failover, bookings for the
affected shard fail and browsing keeps working everywhere. Degraded, not down.

### 1M DAU, 50k concurrent

Browsing dwarfs buying. Of 50k concurrent users, roughly 95% are looking and 5%
are actually checking out.

- **Reads** scale sideways. Events and seat maps are cached at the edge with a
  short TTL and served from regional replicas, so none of it reaches the
  primary.
- **Writes** are the real number: ~2,500 concurrent checkouts, each a handful
  of ~1ms statements. A well-sized primary handles a few thousand write
  transactions a second, so this fits, with sharding by event as the next step.
- **Hot rows.** A single GA counter per tier is a bottleneck, because every GA
  buyer for that tier queues on one row. At a few thousand a second it holds;
  past that, split the tier into N counter rows, pick one at random on hold,
  and sum them for display. Seated tiers do not have this problem, because
  contention spreads naturally across seat rows.
- **A real on-sale**, where everyone arrives inside ten seconds, is a different
  shape of problem and wants a queue in front of the booking endpoint: admit a
  bounded number of users a second and show everybody else their place in line.
  Not built here, but it is the standard answer and it is what keeps the p95
  honest during a spike.

### p95 booking under 500ms

The hold request is the one a user waits on, and it was kept small deliberately:

| | |
| --- | --- |
| TLS and edge | ~20ms |
| container to primary, worst case cross-region | ~160ms |
| transaction: claim key, insert booking, conditional updates | ~5ms |
| **total** | **~185ms** |

Payment is a second request on purpose, so its seconds of latency never sit
inside that number. The user sees seats held immediately, and the charge runs
against a hold they already own.

What keeps it there: no N+1 queries on the write path, pricing done from rows
already loaded, indexes covering every lookup, a warm connection pool. Sharding
by event brings the 160ms down to ~15ms for most buyers.

---

## API

| | |
| --- | --- |
| `GET /api/events` | Events with per-tier price and availability |
| `GET /api/events/:id` | One event, plus every seat and its status |
| `POST /api/bookings` | Hold tickets. Requires `Idempotency-Key`. Takes no money |
| `GET /api/bookings?customerRef=` | A customer's running holds and paid-for tickets |
| `GET /api/bookings/:id` | Read a booking back, so a reload does not lose it |
| `POST /api/bookings/:id/payment` | Charge a held booking |
| `GET /health` | Liveness, including whether the database is reachable |

```bash
curl -X POST localhost:4000/api/bookings \
  -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{
    "eventId": "11111111-1111-1111-1111-111111111111",
    "customerRef": "guest_1",
    "items": [
      { "tierId": "aaaaaaa1-0000-0000-0000-000000000001", "seatIds": ["<seat uuid>"] },
      { "tierId": "aaaaaaa1-0000-0000-0000-000000000003", "quantity": 2 }
    ]
  }'
```

Errors come back as `{ "error": { "code", "message", "details" } }`. The ones
worth knowing: `409 unavailable` (lost the race), `409 hold_expired` (paid too
late, charge reversed), `402 payment_failed`, `422 idempotency_key_reused`.

---

## Decisions and trade-offs

**Two inventory shapes rather than one.** Seated tiers are rows, GA is a
counter. Modelling GA as 500 fake seat rows would give one code path everywhere
and spread contention, but it invents seat numbers that mean nothing to anyone.
The counter matches the real world and costs one hot row, with a known fix if
that row ever became the limit.

**Pessimistic holds, not optimistic retries.** An optimistic scheme (a version
column, retry on conflict) works, but during an on-sale almost every attempt
conflicts and the retries make it worse. Taking the seat out of circulation at
once is simpler and kinder to the buyer, who finds out at click time rather
than after filling in a card.

**Stock comes out at hold, not at payment.** Held and sold both mean "not for
sale", so the counter has no reason to tell them apart.

**Prices are read from the database, never from the request.** The client is
free to lie about price; it is not free to pay less.

**A ten minute hold.** Short enough that abandoned carts clear during an
on-sale, long enough for somebody to find their wallet. Configurable, and the
value that would get tuned against real abandonment data.

**No auth, mocked users.** The brief asked for this. A `customerRef` string
stands in for an account. Nothing in the concurrency design depends on
identity, so adding real auth later does not disturb any of it.

The one place it shows is `GET /api/bookings?customerRef=`, which trusts the
query string. With real accounts that reference would come from the session
instead, because otherwise anybody can read anybody's holds. The endpoint
exists because the booking id only ever lived in the URL: losing it cost a
buyer ten minutes staring at seats already theirs, or left tickets they had
paid for with nowhere to be seen.

**Postgres rather than Redis for inventory.** Redis is faster per operation,
but a lock there can be lost at failover while the database still believes the
seat is free, and then two sources of truth disagree. One store that is
authoritative is worth more here than the milliseconds.

---

## What is not here

- **Automated tests.** The brief lists them as a bonus, and they were traded
  for the design work above. Every behaviour in this README was checked by hand
  against a running stack: 50 simultaneous requests for one seat (one winner),
  more GA buyers than stock (sold exactly the stock), 20 concurrent requests
  sharing one idempotency key (one booking), 10 simultaneous payment clicks
  (one charge), and a hold left to lapse (seat and stock returned, late payment
  refused).

  The first test to write is the one that proves problem 1, because it is the
  one a reviewer should not have to take on trust: fire N concurrent holds at a
  single seat, assert exactly one succeeds, then the same for a GA tier with
  N+1 buyers chasing N tickets. The expiry race is second: confirm a payment at
  the moment the sweeper runs, assert the seat has one owner.
- **A real payment provider.** Simulated, with configurable latency and failure
  rate, and a flag for forcing a decline.
- **A waiting room** in front of the booking endpoint, which a real on-sale
  needs.
- **Multi-region deployment.** Discussed above; a single primary in practice.
- **Refunds, seat transfers, order history, email.** Out of scope for the brief.

---

## Layout

```
db/01_schema.sql        tables, enums, constraints, indexes
db/02_seed.sql          three events, their tiers and seats
src/services/booking.ts the conditional updates that prevent double-booking
src/services/sweeper.ts returns holds nobody paid for
src/idempotency.ts      claims a key, replays a stored answer
src/routes/             events and bookings endpoints
src/payment.ts          the payment simulator
```

Comments in the code explain why something is the way it is rather than what
the line does. The ones worth reading are in `booking.ts` and `idempotency.ts`.
