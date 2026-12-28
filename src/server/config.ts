import 'dotenv/config';
import { resolve } from 'node:path';
import { z } from 'zod';
const schema=z.object({NODE_ENV:z.enum(['development','test','production']).default('development'),HOST:z.string().default('127.0.0.1'),PORT:z.coerce.number().int().min(1).max(65535).default(3016),APP_BASE_URL:z.url().default('http://localhost:5176'),DATABASE_URL:z.string().min(1),TRUST_PROXY:z.string().min(1).optional(),DATA_DIR:z.string().default('.data'),DOCUMENT_TOKEN_KEY:z.string().regex(/^[a-f0-9]{64}$/),DEMO_PASSWORD_HASH:z.string().startsWith('scrypt$'),ORGANIZER_PASSWORD_HASH:z.string().startsWith('scrypt$')});
export type Config=ReturnType<typeof loadConfig>;
export function loadConfig(env:NodeJS.ProcessEnv=process.env){const value=schema.parse(env);return {...value,DATA_DIR:resolve(value.DATA_DIR),APP_BASE_URL:new URL(value.APP_BASE_URL).origin};}
