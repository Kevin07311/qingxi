import { loadConfig } from '../src/server/config.js';
import { postgres } from '../src/server/db.js';
import { migrate } from '../src/server/migrate.js';
import { seedInitial } from '../src/server/seed.js';

const config = loadConfig();
const db = postgres(config.DATABASE_URL);
try {
  if (process.argv[2] === 'migrate') await migrate(db);
  else if (process.argv[2] === 'seed') await seedInitial(db, config);
  else throw Error('Expected migrate or seed');
  console.log('数据库操作完成');
} finally { await db.end(); }
