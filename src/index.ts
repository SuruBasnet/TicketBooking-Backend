import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { config } from './config.js';
import { pool } from './db.js';
import { ApiError } from './errors.js';
import { bookingsRouter } from './routes/bookings.js';
import { eventsRouter } from './routes/events.js';
import { startSweeper } from './services/sweeper.js';

const app = express();

app.use(cors());
app.use(express.json());

// Used by load balancers to decide whether this instance should get traffic.
// It checks the database too, because an instance that cannot reach the
// primary cannot take bookings and is better pulled out than left failing.
app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok' });
  } catch {
    res.status(503).json({ status: 'degraded', reason: 'database unreachable' });
  }
});

app.use('/api/events', eventsRouter);
app.use('/api/bookings', bookingsRouter);

app.use((_req, res) => {
  res.status(404).json({ error: { code: 'not_found', message: 'No such endpoint' } });
});

// Express 5 forwards rejected async handlers here, so routes can throw instead
// of threading error handling through every call.
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ApiError) {
    return res.status(err.statusCode).json({
      error: { code: err.code, message: err.message, details: err.details },
    });
  }

  console.error('[unhandled]', err);
  res.status(500).json({ error: { code: 'internal', message: 'Something went wrong' } });
});

const stopSweeper = startSweeper();
const server = app.listen(config.port, () => {
  console.log(`API on http://localhost:${config.port}`);
});

// Let in-flight requests finish before exiting, so a deploy does not drop
// somebody midway through buying.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopSweeper();
    server.close(() => pool.end().then(() => process.exit(0)));
  });
}
