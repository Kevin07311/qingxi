import { loadConfig } from './config.js';
import { postgres } from './db.js';
import { migrate } from './migrate.js';
import { seedInitial } from './seed.js';

const config = loadConfig();
const db = postgres(config.DATABASE_URL);
try {
  await migrate(db);
  await seedInitial(db, config);
  console.log('数据库迁移与演示初始化完成');
} finally { await db.end(); }
