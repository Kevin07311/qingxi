import { randomUUID } from 'node:crypto';
import type { Config } from './config.js';
import type { Connection } from './db.js';
import { digest, encryptToken, token } from './security.js';

export interface IssuedTraceCode {
  id: string;
  traceSiteId: string;
  traceCode: string;
}

export async function issueTraceCode(
  connection: Connection,
  config: Config,
  traceSiteId: string,
  replacesId: string | null = null,
): Promise<IssuedTraceCode> {
  const id = randomUUID();
  const traceCode = token();
  await connection.query(
    'INSERT INTO site_trace_codes(id,trace_site_id,token_hash,token_ciphertext,replaces_id) VALUES($1,$2,$3,$4,$5)',
    [id, traceSiteId, digest(traceCode), encryptToken(traceCode, config.DOCUMENT_TOKEN_KEY), replacesId],
  );
  return { id, traceSiteId, traceCode };
}

export async function ensureTraceCodes(connection: Connection, config: Config) {
  const missing = (await connection.query<{ id: string }>(
    "SELECT t.id FROM trace_sites t WHERE NOT EXISTS (SELECT 1 FROM site_trace_codes c WHERE c.trace_site_id=t.id AND c.status='active') ORDER BY t.created_at,t.id",
  )).rows;
  for (const site of missing) await issueTraceCode(connection, config, site.id);
}
