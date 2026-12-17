import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { config } from './config.js';
import { ApiError } from './errors.js';

const app = express();

app.use(cors());
app.use(express.json());

// Used by load balancers to decide whether this instance should get traffic.
app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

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

app.listen(config.port, () => {
  console.log(`API on http://localhost:${config.port}`);
});
