import 'dotenv/config';

const num = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export const config = {
  port: num(process.env.PORT, 4000),
  databaseUrl:
    process.env.DATABASE_URL ?? 'postgres://tickets:tickets@localhost:5432/tickets',

  // A hold is a promise to the user that the seat is theirs for this long.
  // Too short and slow payers lose seats; too long and abandoned carts
  // starve everyone else. Ten minutes is the usual ticketing compromise.
  holdTtlSeconds: num(process.env.HOLD_TTL_SECONDS, 600),

  sweepIntervalMs: num(process.env.SWEEP_INTERVAL_MS, 5000),

  payment: {
    failureRate: num(process.env.PAYMENT_FAILURE_RATE, 0.15),
    latencyMs: num(process.env.PAYMENT_LATENCY_MS, 1200),
  },
};
