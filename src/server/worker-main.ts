import { loadConfig } from './config.js';
import { postgres } from './db.js';
import { work } from './worker.js';

const config = loadConfig();
const db = postgres(config.DATABASE_URL);
const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
process.once('SIGINT', () => stop.abort());
try {
  await work(db, config, stop.signal);
} finally {
  await db.end();
}
