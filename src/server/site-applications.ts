import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';
import type { Auth } from './access.js';
import { requireCompanyAdmin } from './access.js';
import type { Config } from './config.js';
import type { Connection, Database } from './db.js';
import { transaction } from './db.js';
import { AppError, canonical, decryptToken, digest } from './security.js';
import { issueTraceCode } from './trace.js';
import { materializeTraceSite } from './trace-sites.js';

const createSchema = z.object({
  requestId: z.uuid(),
  storeName: z.string().trim().min(2).max(120),
  address: z.string().trim().min(2).max(240),
  contactName: z.string().trim().min(1).max(80),
  contactPhone: z.string().trim().min(5).max(30),
  businessType: z.string().trim().min(1).max(80),
  facilities: z.record(z.string(), z.unknown()).default({}),
}).strict();
const reviewSchema = z.object({
  requestId: z.uuid(),
  action: z.enum(['approve', 'reject']),
  reviewNote: z.string().trim().max(500).default(''),
}).strict();
const idParams = z.object({ id: z.uuid() });

type Authorize = (request: FastifyRequest) => Promise<Auth>;

export async function ownedTraceSite(connection: Connection, current: Auth, companyId: string, traceSiteId: string) {
  return (await connection.query<{ id: string; name: string; address: string; business_type: string }>(
    'SELECT t.id,t.name,t.address,t.business_type FROM trace_sites t WHERE t.id=$4 AND (' +
    'EXISTS(SELECT 1 FROM sites s WHERE s.trace_site_id=t.id AND s.session_id=$1 AND s.generation=$2 AND s.company_id=$3) OR ' +
    'EXISTS(SELECT 1 FROM site_applications a WHERE a.trace_site_id=t.id AND a.session_id=$1 AND a.generation=$2 AND a.company_id=$3))',
    [current.session_id, current.generation, companyId, traceSiteId],
  )).rows[0];
}

async function activeTraceCode(connection: Connection, config: Config, traceSiteId: string) {
  const code = (await connection.query<{ id: string; token_ciphertext: string; issued_at: string }>(
    "SELECT id,token_ciphertext,issued_at::text FROM site_trace_codes WHERE trace_site_id=$1 AND status='active'",
    [traceSiteId],
  )).rows[0];
  if (!code) throw new AppError(404, 'TRACE_CODE', '该门店尚未发放有效溯源码');
  const traceCode = decryptToken(code.token_ciphertext, config.DOCUMENT_TOKEN_KEY);
  const scanUrl = new URL('/s/' + traceCode, config.APP_BASE_URL).toString();
  return {
    traceCodeId: code.id,
    traceCode,
    issuedAt: code.issued_at,
    scanUrl,
    image: await QRCode.toDataURL(scanUrl, { width: 360, margin: 2 }),
  };
}

export async function registerSiteApplications(
  app: FastifyInstance,
  db: Database,
  config: Config,
  authorize: Authorize,
) {
  app.get('/api/contractor/profile', async request => {
    const current = await authorize(request);
    const companyId = requireCompanyAdmin(current);
    const company = (await db.query<{ id: string; name: string; qualification: string }>(
      'SELECT id,name,qualification FROM companies WHERE session_id=$1 AND generation=$2 AND id=$3',
      [current.session_id, current.generation, companyId],
    )).rows[0];
    if (!company) throw new AppError(404, 'COMPANY', '履约公司资料已变化，请重新进入');
    return { company };
  });

  app.get('/api/contractor/sites', async request => {
    const current = await authorize(request);
    const companyId = requireCompanyAdmin(current);
    const sites = (await db.query(
      'SELECT s.id,s.trace_site_id,s.code,s.scenario,s.name,s.address,s.business_type,s.cycle_days,s.last_pass_date::text,' +
      "EXISTS(SELECT 1 FROM site_trace_codes t WHERE t.trace_site_id=s.trace_site_id AND t.status='active') AS has_trace_code " +
      'FROM sites s WHERE s.session_id=$1 AND s.generation=$2 AND s.company_id=$3 ORDER BY s.scenario,s.name',
      [current.session_id, current.generation, companyId],
    )).rows;
    return { companyId, sites };
  });

  app.get('/api/contractor/site-applications', async request => {
    const current = await authorize(request);
    const companyId = requireCompanyAdmin(current);
    const items = (await db.query(
      'SELECT id,store_name,address,contact_name,contact_phone,business_type,facilities,status,review_note,trace_site_id,trace_code_id,created_at::text,reviewed_at::text ' +
      'FROM site_applications WHERE session_id=$1 AND generation=$2 AND company_id=$3 ORDER BY created_at DESC,id',
      [current.session_id, current.generation, companyId],
    )).rows;
    return { companyId, items };
  });

  app.post('/api/contractor/site-applications', async request => {
    const current = await authorize(request);
    const companyId = requireCompanyAdmin(current);
    const input = createSchema.parse(request.body);
    const { requestId, ...payload } = input;
    const requestHash = digest(canonical(payload));
    return transaction(db, async connection => {
      const previous = (await connection.query<{ id: string; request_hash: string }>(
        'SELECT id,request_hash FROM site_applications WHERE session_id=$1 AND generation=$2 AND company_id=$3 AND request_id=$4 FOR UPDATE',
        [current.session_id, current.generation, companyId, requestId],
      )).rows[0];
      if (previous) {
        if (previous.request_hash !== requestHash) throw new AppError(409, 'REQUEST_ID_REUSED', '请求编号已用于其他申请');
        const application = (await connection.query(
          'SELECT id,store_name,address,contact_name,contact_phone,business_type,facilities,status,review_note,trace_site_id,trace_code_id,created_at::text,reviewed_at::text FROM site_applications WHERE id=$1',
          [previous.id],
        )).rows[0];
        return { application, replayed: true };
      }
      const id = randomUUID();
      const application = (await connection.query(
        'INSERT INTO site_applications(id,session_id,generation,company_id,request_id,request_hash,store_name,address,contact_name,contact_phone,business_type,facilities) ' +
        'VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ' +
        'RETURNING id,store_name,address,contact_name,contact_phone,business_type,facilities,status,review_note,trace_site_id,trace_code_id,created_at::text,reviewed_at::text',
        [id, current.session_id, current.generation, companyId, requestId, requestHash, input.storeName, input.address, input.contactName, input.contactPhone, input.businessType, JSON.stringify(input.facilities)],
      )).rows[0];
      return { application, replayed: false };
    });
  });

  app.post('/api/contractor/site-applications/:id/review', async request => {
    const current = await authorize(request);
    const companyId = requireCompanyAdmin(current);
    const { id } = idParams.parse(request.params);
    const input = reviewSchema.parse(request.body);
    if (input.action === 'reject' && !input.reviewNote) throw new AppError(400, 'REVIEW_NOTE', '驳回申请需要填写原因');
    const requestHash = digest(canonical({ action: input.action, reviewNote: input.reviewNote }));
    return transaction(db, async connection => {
      const application = (await connection.query<{
        id: string; status: string; review_request_id: string | null; review_hash: string | null; store_name: string; address: string; business_type: string; trace_site_id: string | null;
        facilities: Record<string, unknown>; contact_name: string; account_id: string | null;
      }>(
        'SELECT id,status,review_request_id,review_hash,store_name,address,business_type,trace_site_id,facilities,contact_name,account_id FROM site_applications ' +
        'WHERE session_id=$1 AND generation=$2 AND company_id=$3 AND id=$4 FOR UPDATE',
        [current.session_id, current.generation, companyId, id],
      )).rows[0];
      if (!application) throw new AppError(404, 'APPLICATION', '当前公司没有这条门店申请');
      if (application.status !== 'pending') {
        if (application.review_request_id !== input.requestId) throw new AppError(409, 'APPLICATION_REVIEWED', '该申请已完成审核');
        if (application.review_hash && application.review_hash !== requestHash) throw new AppError(409, 'REQUEST_ID_REUSED', '审核请求编号已用于其他决定');
        const code = application.trace_site_id ? await activeTraceCode(connection, config, application.trace_site_id) : null;
        return { id, status: application.status, traceSiteId: application.trace_site_id, trace: code, replayed: true };
      }
      if (input.action === 'reject') {
        await connection.query(
          "UPDATE site_applications SET status='rejected',review_note=$2,review_request_id=$3,review_hash=$4,reviewed_at=now() WHERE id=$1",
          [id, input.reviewNote, input.requestId, requestHash],
        );
        return { id, status: 'rejected', traceSiteId: null, trace: null, replayed: false };
      }
      const traceSiteId = randomUUID();
      const traceSite = { id: traceSiteId, name: application.store_name, address: application.address, business_type: application.business_type };
      await connection.query(
        'INSERT INTO trace_sites(id,name,address,business_type) VALUES($1,$2,$3,$4)',
        [traceSiteId, traceSite.name, traceSite.address, traceSite.business_type],
      );
      const issued = await issueTraceCode(connection, config, traceSiteId);
      await connection.query(
        "UPDATE site_applications SET status='approved',review_note=$2,review_request_id=$3,reviewed_at=now(),trace_site_id=$4,trace_code_id=$5,review_hash=$6 WHERE id=$1",
        [id, input.reviewNote, input.requestId, traceSiteId, issued.id, requestHash],
      );
      await connection.query("UPDATE accounts SET status='active',trace_site_id=$2,company_key=(SELECT credit_code FROM companies WHERE id=$3 AND session_id=$4 AND generation=$5) WHERE id=$1 AND account_role='store' AND status='pending'", [application.account_id, traceSiteId, companyId, current.session_id, current.generation]);
      // 审核通过的门店同时接入施工，可以直接预约、生成工单。
      const { siteId } = await materializeTraceSite(
        connection, config,
        { sessionId: current.session_id, generation: current.generation, companyId },
        traceSite, application.facilities, application.contact_name,
      );
      const trace = await activeTraceCode(connection, config, traceSiteId);
      return { id, status: 'approved', traceSiteId, siteId, trace, replayed: false };
    });
  });

  app.get('/api/contractor/trace-sites/:id/trace-code', async request => {
    const current = await authorize(request);
    const companyId = requireCompanyAdmin(current);
    const { id } = idParams.parse(request.params);
    return transaction(db, async connection => {
      const site = await ownedTraceSite(connection, current, companyId, id);
      if (!site) throw new AppError(404, 'TRACE_SITE', '当前公司没有该门店档案');
      return { site, trace: await activeTraceCode(connection, config, id) };
    });
  });

  app.post('/api/contractor/trace-sites/:id/trace-code/rotate', async request => {
    const current = await authorize(request);
    const companyId = requireCompanyAdmin(current);
    const { id } = idParams.parse(request.params);
    const { reason } = z.object({ reason: z.string().trim().min(1).max(200).default('履约公司换码') }).parse(request.body ?? {});
    return transaction(db, async connection => {
      const site = await ownedTraceSite(connection, current, companyId, id);
      if (!site) throw new AppError(404, 'TRACE_SITE', '当前公司没有该门店档案');
      const previous = (await connection.query<{ id: string }>(
        "SELECT id FROM site_trace_codes WHERE trace_site_id=$1 AND status='active' FOR UPDATE",
        [id],
      )).rows[0];
      if (previous) {
        await connection.query(
          "UPDATE site_trace_codes SET status='revoked',revoked_at=now(),reason=$2 WHERE id=$1",
          [previous.id, reason],
        );
      }
      const issued = await issueTraceCode(connection, config, id, previous?.id ?? null);
      await connection.query('UPDATE site_applications SET trace_code_id=$2 WHERE trace_site_id=$1', [id, issued.id]);
      const trace = await activeTraceCode(connection, config, id);
      return { site, trace, revokedCodeId: previous?.id ?? null };
    });
  });
}
