import { randomBytes, scryptSync } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

const [envPath, baseUrl, loginPath, mode = 'production'] = process.argv.slice(2);
if (!envPath || !baseUrl || !loginPath || !['production', 'development'].includes(mode)) throw Error('Usage: node scripts/secrets.mjs ENV BASE_URL CREDENTIALS [development]');
const origin = new URL(baseUrl).origin;
if (mode === 'production' && !origin.startsWith('https://')) throw Error('Production requires HTTPS');
const random = () => randomBytes(24).toString('hex');
const hash = password => {
  const salt = random();
  return 'scrypt$' + salt + '$' + scryptSync(password, salt, 64).toString('hex');
};
// Single quotes prevent Compose from expanding dollar signs in scrypt hashes.
const participant = random(), organizer = random(), postgres = random();
await writeFile(envPath, [
  'NODE_ENV=' + mode, 'APP_BASE_URL=' + origin,
  'DATABASE_URL=postgres://qingxi:' + postgres + '@db:5432/qingxi', 'POSTGRES_PASSWORD=' + postgres,
  "DEMO_PASSWORD_HASH='" + hash(participant) + "'", "ORGANIZER_PASSWORD_HASH='" + hash(organizer) + "'",
  'DOCUMENT_TOKEN_KEY=' + randomBytes(32).toString('hex'),
].join('\n') + '\n', { flag: 'wx', mode: 0o600 });
await writeFile(loginPath, JSON.stringify({ participant, organizer }, null, 2), { flag: 'wx', mode: 0o600 });
