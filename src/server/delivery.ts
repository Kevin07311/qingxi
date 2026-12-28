import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import sharp from 'sharp';
import { z } from 'zod';
import { DEMO_NOTICE, type PostingRecord } from '../shared/domain.js';
import type { Config } from './config.js';
import type { Database } from './db.js';
import { AppError, canonical, digest, encryptToken, token } from './security.js';
import { mutateWorkOrder, requireState } from './workflow.js';
import { archiveReport, privatePath } from './archive.js';
import { renderRecord } from './delivery-pdf.js';
import { orderScope, type Auth } from './access.js';

const ids = z.object({ id: z.uuid() });
const change = z.object({ requestId: z.uuid(), expectedVersion: z.number().int().positive() });
const postingSchema = change.extend({
  state: z.enum(['posted', 'unable_to_post']), location: z.string().trim().min(1).max(200),
  recorder: z.string().trim().min(1).max(80), explanation: z.string().trim().max(2000).default(''),
  photoIds: z.array(z.uuid()).max(8).default([]),
}).superRefine((value, context) => {
  if (value.state === 'posted' && !value.photoIds.length) context.addIssue({ code: 'custom', message: '张贴回传需要现场照片', path: ['photoIds'] });
  if (value.state === 'unable_to_post' && !value.explanation) context.addIssue({ code: 'custom', message: '无法张贴需要原因与现场说明', path: ['explanation'] });
  if (new Set(value.photoIds).size !== value.photoIds.length) context.addIssue({ code: 'custom', message: '照片不能重复', path: ['photoIds'] });
});
const correctionSchema = change.extend({
  reason: z.string().trim().min(2).max(500), content: z.string().trim().min(2).max(4000),
  summary: z.string().trim().min(2).max(500), recordedBy: z.string().trim().min(1).max(80),
});
const photoQuery = change.extend({ expectedVersion: z.coerce.number().int().positive(), recorder: z.string().trim().min(1).max(80) });

export async function postingRecords(db: Database, session: Auth, reportId: string): Promise<PostingRecord[]> {
  return (await db.query<PostingRecord>(
    'SELECT id,sequence,state,location,recorder,created_at::text,details,content_hash FROM posting_supplements WHERE session_id=$1 AND generation=$2 AND report_id=$3 ORDER BY sequence',
    [session.session_id, session.generation, reportId],
  )).rows;
}

export async function reportFor(db: Database, current: Auth, id: string) {
  const orderAccess = orderScope(current, 'w', 's', 4);
  const report = (await db.query<{ id: string; work_order_id: string; code: string; version: number; status: string; certificate_id: string; certificate_code: string; planned_location: string }>(
    'SELECT r.id,r.work_order_id,r.code,r.version,r.status,c.id AS certificate_id,c.code AS certificate_code,c.planned_location FROM report_versions r JOIN certificates c ON c.report_id=r.id ' +
    'JOIN work_orders w ON w.session_id=r.session_id AND w.generation=r.generation AND w.id=r.work_order_id JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id ' +
    'WHERE r.session_id=$1 AND r.generation=$2 AND r.id=$3'+orderAccess.sql,
    [current.session_id, current.generation, id, ...orderAccess.values],
  )).rows[0];
  if (!report) throw new AppError(404, 'REPORT', '当前场次没有该报告');
  return report;
}

// 以下读取函数同时供登录接口和匿名门店码只读镜像使用；数据范围由传入的 auth 决定。
export async function reportDeliveryFor(db: Database, current: Auth, id: string) {
  const report = await reportFor(db, current, id);
  const records = await postingRecords(db, current, id);
  const photos = (await db.query('SELECT id,supplement_id,recorder,source,received_at::text FROM posting_photos WHERE session_id=$1 AND generation=$2 AND report_id=$3 ORDER BY received_at,id', [current.session_id, current.generation, id])).rows;
  return { report, records, photos };
}

export async function postingPhotoRowFor(db: Database, current: Auth, id: string) {
  const photoAccess = orderScope(current, 'w', 's', 4);
  return (await db.query<{ storage_key: string }>(
    "SELECT p.storage_key FROM posting_photos p JOIN report_versions r ON r.id=p.report_id JOIN work_orders w ON w.session_id=r.session_id AND w.generation=r.generation AND w.id=r.work_order_id JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id " +
    "WHERE p.session_id=$1 AND p.generation=$2 AND p.id=$3 AND r.status='issued'"+photoAccess.sql,
    [current.session_id, current.generation, id, ...photoAccess.values],
  )).rows[0] ?? null;
}

export async function reportCorrectionsFor(db: Database, current: Auth, id: string) {
  await reportFor(db, current, id);
  return { corrections: (await db.query(
    'SELECT id,sequence,reason,content,summary,recorded_by,actor,created_at::text,content_hash FROM report_corrections WHERE session_id=$1 AND generation=$2 AND report_id=$3 ORDER BY sequence',
    [current.session_id, current.generation, id],
  )).rows };
}

export async function postingRecordPdfFor(db: Database, config: Config, current: Auth, id: string) {
  const postingAccess = orderScope(current, 'w', 's', 4);
  const row = (await db.query<PostingRecord & { report_id: string }>(
    "SELECT p.*,p.created_at::text FROM posting_supplements p JOIN report_versions r ON r.id=p.report_id JOIN work_orders w ON w.session_id=r.session_id AND w.generation=r.generation AND w.id=r.work_order_id JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id " +
    "WHERE p.session_id=$1 AND p.generation=$2 AND p.id=$3 AND r.status='issued'"+postingAccess.sql,
    [current.session_id, current.generation, id, ...postingAccess.values],
  )).rows[0];
  if (!row) throw new AppError(404, 'POSTING_RECORD', '补充记录不存在或已失效');
  if (digest(canonical(row.details)) !== row.content_hash) throw new AppError(409, 'INTEGRITY', '补充记录摘要校验失败');
  const images = [];
  for (const photo of row.details.photos) {
    const file = (await db.query('SELECT storage_key,sha256 FROM posting_photos WHERE session_id=$1 AND generation=$2 AND supplement_id=$3 AND id=$4', [current.session_id, current.generation, row.id, photo.id])).rows[0];
    if (!file) throw new AppError(409, 'INTEGRITY', '补充照片索引不完整');
    const data = await readFile(await privatePath(config, file.storage_key));
    if (digest(data) !== photo.sha256) throw new AppError(409, 'INTEGRITY', '补充照片摘要校验失败');
    images.push({ data, label: '现场上传 · ' + photo.id + ' · ' + photo.received_at });
  }
  const pdf = await renderRecord('张贴归档补充记录', row.details.code, [
    '关联报告 ' + row.details.reportCode + ' / V' + row.details.reportVersion, '记录证明 ' + row.details.certificateCode,
    '张贴状态 ' + (row.state === 'posted' ? '已张贴回传' : '无法张贴'), '位置 ' + row.location, '记录人 ' + row.recorder,
    '实际记录时间 ' + row.created_at, '现场说明 ' + row.details.explanation, '独立内容摘要 ' + row.content_hash,
  ], images);
  return { pdf, code: row.details.code };
}

export async function registerDelivery(app: FastifyInstance, db: Database, config: Config, authorize: (request: FastifyRequest, organizer?: boolean) => Promise<Auth>) {
  app.get('/api/reports/:id/delivery', async request => {
    const current = await authorize(request);
    const { id } = ids.parse(request.params);
    return reportDeliveryFor(db, current, id);
  });

  app.post('/api/reports/:id/posting-photos', { bodyLimit: 8 * 1024 * 1024 }, async request => {
    const current = await authorize(request);
    const { id } = ids.parse(request.params);
    const query = photoQuery.parse(request.query);
    const report = await reportFor(db, current, id);
    const source = request.body;
    if (!Buffer.isBuffer(source) || !source.length) throw new AppError(400, 'IMAGE', '请选择现场照片');
    let normalized: Buffer;
    try {
      const image = await sharp(source, { limitInputPixels: 24000000, animated: false }).rotate().resize({ width: 1400, height: 1400, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
      const watermark = Buffer.from('<svg width="900" height="60"><rect width="900" height="60" fill="#ffffff" fill-opacity="0.9"/><text x="14" y="37" font-family="sans-serif" font-size="22" fill="#173b40">DEMO / NON-PERFORMANCE EVIDENCE / POSTING PHOTO</text></svg>');
      normalized = await sharp(image).resize(900, 700, { fit: 'contain', background: '#ffffff' }).composite([{ input: watermark, gravity: 'southwest' }]).jpeg({ quality: 80 }).toBuffer();
    } catch { throw new AppError(400, 'IMAGE', '图片无法读取，请上传 JPEG、PNG 或 WebP 照片'); }
    const photoId = randomUUID();
    const key = ['sessions', current.session_id, 'g' + current.generation, 'posting', photoId + '.jpg'].join('/');
    const file = join(config.DATA_DIR, key);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, normalized, { flag: 'wx' });
    let saved = false;
    try {
      const result = await mutateWorkOrder(db, {
        sessionId: current.session_id, generation: current.generation, orderId: report.work_order_id, companyId: current.company_id, traceSiteId: null,
        auth: current, requestId: query.requestId, expectedVersion: query.expectedVersion, action: 'posting_photo',
        payload: { reportId: id, recorder: query.recorder, sha256: digest(source) },
      }, async (connection, order) => {
        requireState(order, ['issued', 'archived']);
        const active = await connection.query("SELECT 1 FROM report_versions WHERE id=$1 AND status='issued'", [id]);
        if (!active.rowCount) throw new AppError(409, 'REPORT_NOT_ISSUED', '报告出具后可回传张贴照片');
        await connection.query('INSERT INTO posting_photos(id,session_id,generation,report_id,request_id,storage_key,sha256,original_sha256,recorder,source) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [photoId, current.session_id, current.generation, id, query.requestId, key, digest(normalized), digest(source), query.recorder, 'native_capture']);
        return { id: photoId, sha256: digest(normalized) };
      });
      saved = result.id === photoId;
      return result;
    } finally {
      if (!saved) await rm(file, { force: true });
    }
  });

  app.get('/api/posting-photos/:id', async (request, reply) => {
    const current = await authorize(request);
    const { id } = ids.parse(request.params);
    const row = await postingPhotoRowFor(db, current, id);
    if (!row) throw new AppError(404, 'PHOTO', '照片不存在或已失效');
    return reply.type('image/jpeg').send(createReadStream(await privatePath(config, row.storage_key)));
  });

  app.get('/api/reports/:id/corrections', async request => {
    const current = await authorize(request);
    const { id } = ids.parse(request.params);
    return reportCorrectionsFor(db, current, id);
  });

  app.post('/api/reports/:id/corrections', async request => {
    const current = await authorize(request);
    const { id } = ids.parse(request.params);
    const input = correctionSchema.parse(request.body);
    const report = await reportFor(db, current, id);
    return mutateWorkOrder(db, {
      sessionId: current.session_id, generation: current.generation, orderId: report.work_order_id,
      companyId: current.company_id, traceSiteId: null, auth: current, requestId: input.requestId,
      expectedVersion: input.expectedVersion, action: 'report_correction',
      payload: { reportId: id, reason: input.reason, content: input.content, summary: input.summary, recordedBy: input.recordedBy },
    }, async (connection, order) => {
      requireState(order, ['issued', 'archived']);
      const frozen = (await connection.query<{ content_hash: string; status: string }>(
        "SELECT content_hash,status FROM report_versions WHERE session_id=$1 AND generation=$2 AND id=$3 FOR SHARE",
        [current.session_id, current.generation, id],
      )).rows[0];
      if (!frozen || frozen.status !== 'issued') throw new AppError(409, 'REPORT_NOT_ISSUED', '仅已出具报告可追加更正');
      const sequence = Number((await connection.query('SELECT coalesce(max(sequence),0)+1 AS next FROM report_corrections WHERE report_id=$1', [id])).rows[0]!.next);
      const createdAt = new Date().toISOString();
      const actor = [current.account_role ?? current.role, current.account_id ?? current.actor].join(':');
      const details = { reportId: id, reportCode: report.code, reportVersion: report.version, originalSnapshotHash: frozen.content_hash,
        sequence, reason: input.reason, content: input.content, summary: input.summary, recordedBy: input.recordedBy, actor, createdAt };
      const contentHash = digest(canonical(details));
      const correctionId = randomUUID();
      await connection.query(
        'INSERT INTO report_corrections(id,session_id,generation,report_id,sequence,reason,content,summary,recorded_by,actor,created_at,request_id,content_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',
        [correctionId, current.session_id, current.generation, id, sequence, input.reason, input.content, input.summary, input.recordedBy, actor, createdAt, input.requestId, contentHash],
      );
      return { id: correctionId, sequence, createdAt, contentHash, originalSnapshotHash: frozen.content_hash };
    });
  });

  app.post('/api/reports/:id/posting', async request => {
    const current = await authorize(request);
    const { id } = ids.parse(request.params);
    const input = postingSchema.parse(request.body);
    const report = await reportFor(db, current, id);
    return mutateWorkOrder(db, {
      sessionId: current.session_id, generation: current.generation, orderId: report.work_order_id, companyId: current.company_id, traceSiteId: null,
      auth: current, requestId: input.requestId, expectedVersion: input.expectedVersion, action: 'posting_supplement', payload: { reportId: id, ...input },
    }, async (connection, order) => {
      requireState(order, ['issued', 'archived']);
      const active = await connection.query("SELECT 1 FROM report_versions WHERE id=$1 AND status='issued'", [id]);
      if (!active.rowCount) throw new AppError(409, 'REPORT_NOT_ISSUED', '报告尚未出具或已失效');
      const ready = await connection.query("SELECT 1 FROM document_jobs WHERE report_id=$1 AND status<>'succeeded'", [id]);
      if (ready.rowCount) throw new AppError(409, 'DOCUMENTS_PENDING', '请等待报告和两种证明生成后归档');
      const photos = (await connection.query<{ id: string; sha256: string; source: string; received_at: string }>(
        'SELECT id,sha256,source,received_at::text FROM posting_photos WHERE session_id=$1 AND generation=$2 AND report_id=$3 AND supplement_id IS NULL AND id=ANY($4::uuid[]) ORDER BY id',
        [current.session_id, current.generation, id, input.photoIds],
      )).rows;
      if (photos.length !== input.photoIds.length) throw new AppError(400, 'POSTING_PHOTOS', '照片须属于当前报告且尚未用于补充记录');
      const sequence = Number((await connection.query('SELECT coalesce(max(sequence),0)+1 AS next FROM posting_supplements WHERE report_id=$1', [id])).rows[0]!.next);
      const supplementId = randomUUID();
      const createdAt = new Date().toISOString();
      const details = {
        code: report.code + '-S' + sequence, reportCode: report.code, reportVersion: report.version, certificateCode: report.certificate_code,
        createdAt, state: input.state, location: input.location, recorder: input.recorder, explanation: input.explanation, photos, notice: DEMO_NOTICE,
      };
      const contentHash = digest(canonical(details));
      await connection.query('INSERT INTO posting_supplements(id,session_id,generation,report_id,certificate_id,sequence,state,location,recorder,created_at,details,content_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)', [supplementId, current.session_id, current.generation, id, report.certificate_id, sequence, input.state, input.location, input.recorder, createdAt, JSON.stringify(details), contentHash]);
      await connection.query('UPDATE posting_photos SET supplement_id=$1 WHERE id=ANY($2::uuid[])', [supplementId, input.photoIds]);
      await connection.query("UPDATE work_orders SET execution_state='archived' WHERE id=$1", [order.id]);
      return { id: supplementId, code: details.code, contentHash };
    });
  });

  app.get('/api/posting-records/:id/pdf', async (request, reply) => {
    const current = await authorize(request);
    const { id } = ids.parse(request.params);
    const record = await postingRecordPdfFor(db, config, current, id);
    return reply.header('Content-Disposition', 'attachment; filename="' + record.code + '.pdf"').type('application/pdf').send(record.pdf);
  });

  app.get('/api/reports/:id/archive', async (request, reply) => {
    const current = await authorize(request);
    const { id } = ids.parse(request.params);
    const report = await reportFor(db, current, id);
    const stream = await archiveReport(db, config, current, id);
    return reply.header('Content-Disposition', 'attachment; filename="' + report.code + '-archive.zip"').type('application/zip').send(stream);
  });

  app.post('/api/reports/:id/retry', async request => {
    const current = await authorize(request);
    const { id } = ids.parse(request.params);
    const input = change.extend({ kind: z.enum(['report', 'certificate_a4', 'certificate_label']) }).parse(request.body);
    const report = await reportFor(db, current, id);
    return mutateWorkOrder(db, {
      sessionId: current.session_id, generation: current.generation, orderId: report.work_order_id, companyId: current.company_id, traceSiteId: null,
      auth: current, requestId: input.requestId, expectedVersion: input.expectedVersion, action: 'retry_document', payload: { reportId: id, ...input },
    }, async connection => {
      if (!['generating', 'issued'].includes(report.status)) throw new AppError(409, 'REPORT_STATE', '当前报告不能重试');
      const job = (await connection.query<{ id: string; verification_token_ciphertext: string | null }>("SELECT id,verification_token_ciphertext FROM document_jobs WHERE report_id=$1 AND kind=$2 AND status='failed' FOR UPDATE", [id, input.kind])).rows[0];
      if (!job) throw new AppError(409, 'JOB_STATE', '仅生成失败的文档可以重试');
      const valid = await connection.query('SELECT 1 FROM verification_tokens WHERE report_id=$1 AND revoked_at IS NULL AND expires_at>now()', [id]);
      if (!valid.rowCount) throw new AppError(409, 'VERIFICATION_REVOKED', '报告查验已失效，请联系组织者');
      let ciphertext = job.verification_token_ciphertext;
      if (!ciphertext) {
        const value = token();
        ciphertext = encryptToken(value, config.DOCUMENT_TOKEN_KEY);
        await connection.query('INSERT INTO verification_tokens(token_hash,session_id,generation,report_id,expires_at) SELECT $1,$2,$3,$4,expires_at FROM demo_sessions WHERE id=$2 AND generation=$3', [digest(value), current.session_id, current.generation, id]);
      }
      await connection.query("UPDATE document_jobs SET status='queued',attempts=0,error_code=NULL,locked_by=NULL,lease_until=NULL,next_attempt_at=now(),verification_token_ciphertext=$2 WHERE id=$1", [job.id, ciphertext]);
      return { ok: true };
    });
  });

  app.post('/api/reports/:id/revoke', async request => {
    const current = await authorize(request, true);
    const { id } = ids.parse(request.params);
    await reportFor(db, current, id);
    const { reason } = z.object({ reason: z.string().trim().min(1).max(500) }).parse(request.body);
    await db.query('UPDATE verification_tokens SET revoked_at=now(),reason=$4 WHERE session_id=$1 AND generation=$2 AND report_id=$3 AND revoked_at IS NULL', [current.session_id, current.generation, id, reason]);
    return { ok: true };
  });
}
