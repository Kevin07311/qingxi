import { makeApi } from './api.js';
import { loadConfig } from './config.js';
import { postgres } from './db.js';

const config = loadConfig();
const db = postgres(config.DATABASE_URL);
const app = await makeApi(db, config, config.NODE_ENV === 'production' || process.env.SERVE_WEB === '1');
app.addHook('onClose', async () => db.end());
process.once('SIGTERM', () => void app.close());
process.once('SIGINT', () => void app.close());
await app.listen({ host: config.HOST, port: config.PORT });
console.log('清洗演示 API 已启动');
