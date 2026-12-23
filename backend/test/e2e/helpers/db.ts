import pg from 'pg';
import { inject } from 'vitest';

// A connection to the database of the server, for what cannot be done or seen
// through the api
export async function connectDb(): Promise<pg.Client> {
  const env = inject('serverEnv');
  const db = new pg.Client({
    host: env['PICSUR_DB_HOST'],
    port: Number(env['PICSUR_DB_PORT']),
    user: env['PICSUR_DB_USERNAME'],
    password: env['PICSUR_DB_PASSWORD'],
    database: env['PICSUR_DB_DATABASE'],
  });
  await db.connect();
  return db;
}
