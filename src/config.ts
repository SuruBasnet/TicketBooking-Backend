import 'dotenv/config';

const num = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export const config = {
  port: num(process.env.PORT, 4000),
  databaseUrl:
    process.env.DATABASE_URL ?? 'postgres://tickets:tickets@localhost:5432/tickets',
};
