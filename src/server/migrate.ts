import { readdir,readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Database } from './db.js';
import { transaction } from './db.js';
import { digest } from './security.js';
export async function migrate(db:Database){await transaction(db,async c=>{await c.query('CREATE TABLE IF NOT EXISTS schema_migrations(version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');await c.query('LOCK TABLE schema_migrations IN EXCLUSIVE MODE');const files=(await readdir(resolve('migrations'))).filter(name=>/^\d+.*\.sql$/.test(name)).sort();for(const file of files){const sql=await readFile(resolve('migrations',file),'utf8');const checksum=digest(sql);const existing=await c.query('SELECT checksum FROM schema_migrations WHERE version=$1',[file]);if(existing.rows[0]){if(existing.rows[0].checksum!==checksum)throw Error('已应用的迁移文件发生变化 '+file);continue;}await c.query(sql);await c.query('INSERT INTO schema_migrations(version,checksum) VALUES($1,$2)',[file,checksum]);}});}
