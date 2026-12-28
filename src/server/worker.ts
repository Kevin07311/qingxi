import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from './config.js';
import { transaction, type Database } from './db.js';
import { renderDocument, type DocumentKind } from './pdf.js';
import { canonical, decryptToken, digest } from './security.js';
import type { ReportSnapshot } from '../shared/domain.js';

interface Job {
  id: string;
  session_id: string;
  generation: number;
  report_id: string;
  kind: DocumentKind;
  attempts: number;
  verification_token_ciphertext: string;
  snapshot: ReportSnapshot;
  content_hash: string;
  certificate_code: string;
}
const maxAttempts = 3;

export async function runJob(db: Database, config: Config, render = renderDocument) {
  const owner = randomUUID();
  await db.query(
    "UPDATE document_jobs SET status='failed', error_code='LEASE_EXPIRED', locked_by=NULL,lease_until=NULL " +
    "WHERE status='running' AND lease_until<=now() AND attempts >= $1", [maxAttempts],
  );
  const job = (await db.query<Job>(
    "WITH candidate AS (SELECT j.id FROM document_jobs j JOIN demo_sessions s ON s.id=j.session_id AND s.generation=j.generation " +
    "WHERE s.status='active' AND s.expires_at>now() AND j.attempts < $2 AND ((j.status='queued' AND j.next_attempt_at<=now()) OR " +
    "(j.status='running' AND j.lease_until<=now())) ORDER BY j.created_at, j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED), " +
    "claimed AS (UPDATE document_jobs j SET status='running', attempts=j.attempts+1,locked_by=$1,lease_until=now()+interval '2 minutes' " +
    "FROM candidate WHERE j.id=candidate.id RETURNING j.*) " +
    "SELECT claimed.*,r.snapshot,r.content_hash,c.code AS certificate_code FROM claimed JOIN report_versions r ON r.id=claimed.report_id " +
    "JOIN certificates c ON c.report_id=r.id", [owner, maxAttempts],
  )).rows[0];
  if (!job) return false;
  const key = ['sessions', job.session_id, 'g' + job.generation, 'documents', job.id + '-' + owner + '.pdf'].join('/');
  const file = join(config.DATA_DIR, key);
  const stage = file + '.tmp';
  try {
    if (digest(canonical(job.snapshot)) !== job.content_hash) throw Error('Snapshot hash does not match');
    const verification = decryptToken(job.verification_token_ciphertext, config.DOCUMENT_TOKEN_KEY);
    const pdf = await render(job.kind, job.snapshot, job.certificate_code, config.APP_BASE_URL + '/verify#' + verification, job.content_hash);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(stage, pdf, { flag: 'wx' });
    await transaction(db, async connection => {
      // Reset uses the same lock order. It either revokes a published result or wins before publication.
      const active = await connection.query("SELECT 1 FROM demo_sessions WHERE id=$1 AND generation=$2 AND status='active' AND expires_at>now() FOR UPDATE", [job.session_id, job.generation]);
      if (!active.rowCount) return;
      const owned = await connection.query(
        "UPDATE document_jobs SET status='succeeded',completed_at=now(),verification_token_ciphertext=NULL,lease_until=NULL,locked_by=NULL,error_code=NULL " +
        "WHERE id=$1 AND status='running' AND locked_by=$2 AND lease_until>now() RETURNING id", [job.id, owner],
      );
      if (!owned.rowCount) return;
      await rename(stage, file);
      if (job.kind === 'report') {
        const issued = (await connection.query(
          "UPDATE report_versions SET storage_key=$2,file_hash=$3,status='issued' WHERE id=$1 AND status='generating' RETURNING work_order_id", [job.report_id, key, digest(pdf)],
        )).rows[0];
        if (!issued) throw Error('Report is no longer generating');
        await connection.query("UPDATE work_orders SET execution_state='issued' WHERE id=$1 AND execution_state='pending_signature'", [issued.work_order_id]);
      } else {
        const column = job.kind === 'certificate_a4' ? 'a4_key' : 'label_key';
        await connection.query('UPDATE certificates SET ' + column + '=$2 WHERE report_id=$1', [job.report_id, key]);
      }
    });
  } catch {
    const retry = job.attempts < maxAttempts;
    await db.query(
      "UPDATE document_jobs SET status=$3,locked_by=NULL,lease_until=NULL,next_attempt_at=now()+interval '10 seconds',error_code='RENDER_FAILED' " +
      "WHERE id=$1 AND locked_by=$2 AND status='running'", [job.id, owner, retry ? 'queued' : 'failed'],
    );
  } finally {
    await rm(stage, { force: true });
  }
  return true;
}

export async function work(db: Database, config: Config, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      if (await runJob(db, config)) continue;
    } catch {
      console.error('成文任务暂不可用，将自动重试');
    }
    await delay(1200, undefined, { signal }).catch(() => {});
  }
}
