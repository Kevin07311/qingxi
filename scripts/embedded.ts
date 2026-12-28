import { pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import type { Connection, Database, Result } from '../src/server/db.js';

// PGlite has one PostgreSQL session. Hold its lock through COMMIT/ROLLBACK.
export function embedded(dataDir = 'memory://'): Database {
  const fileUrl = process.platform === 'win32'
    ? 'file://' + dataDir.replaceAll('\\', '/')
    : pathToFileURL(dataDir).href;
  const engine = new PGlite(dataDir === 'memory://' || dataDir.startsWith('file://') ? dataDir : fileUrl);
  let pending = Promise.resolve();
  async function connect(): Promise<Connection> {
    const previous = pending;
    let unlock!: () => void;
    pending = new Promise<void>(resolve => { unlock = resolve; });
    await previous;
    return {
      async query<T>(sql: string, values?: unknown[]): Promise<Result<T>> {
        const result = values?.length ? await engine.query<T>(sql, values) : (await engine.exec<T>(sql)).at(-1);
        return { rows: result?.rows ?? [], rowCount: result?.affectedRows || result?.rows.length || 0 };
      },
      release: unlock,
    };
  }
  return {
    connect,
    async query<T>(sql: string, values?: unknown[]) {
      const connection = await connect();
      try { return await connection.query<T>(sql, values); } finally { connection.release(); }
    },
    async end() { await pending; await engine.close(); },
  };
}
