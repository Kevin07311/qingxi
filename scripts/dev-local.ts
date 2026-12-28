import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { makeApi } from '../src/server/api.js';
import { loadConfig } from '../src/server/config.js';
import { migrate } from '../src/server/migrate.js';
import { seedInitial } from '../src/server/seed.js';
import { hashPassword } from '../src/server/security.js';
import { work } from '../src/server/worker.js';
import { embedded } from './embedded.js';

const root = resolve(process.env.QINGXI_LOCAL_DATA_DIR ?? '.data/local');
await mkdir(root, { recursive: true });
const file = resolve(root, 'credentials.json');
const newSecret = () => randomBytes(18).toString('base64url');
try {
  await writeFile(file, JSON.stringify({ participant: newSecret(), organizer: newSecret(), documentKey: randomBytes(32).toString('hex') }, null, 2), { flag: 'wx', mode: 0o600 });
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
}
const local = JSON.parse(await readFile(file, 'utf8'));
const config = loadConfig({
  NODE_ENV: 'development', APP_BASE_URL: 'http://localhost:5176', DATABASE_URL: 'embedded', DATA_DIR: resolve(root, 'files'),
  DEMO_PASSWORD_HASH: await hashPassword(local.participant), ORGANIZER_PASSWORD_HASH: await hashPassword(local.organizer), DOCUMENT_TOKEN_KEY: local.documentKey,
});
const db = embedded(resolve(root, 'postgres'));
const stop = new AbortController();
const app = await makeApi(db, config);
const web = await createServer();
await migrate(db);
await seedInitial(db, config);
await app.listen({ host: config.HOST, port: config.PORT });
await web.listen();
console.log('演示入口 http://localhost:5176');
console.log('本地口令 ' + file);
const worker = work(db, config, stop.signal);
async function close() {
  if (stop.signal.aborted) return;
  stop.abort();
  await Promise.all([worker, app.close(), web.close()]);
  await db.end();
}
process.once('SIGINT', () => void close());
process.once('SIGTERM', () => void close());
