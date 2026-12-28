import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireCompany, requireCompanyAdmin, requireStaff, requireStore, type Auth } from './access.js';
import type { Config } from './config.js';
import type { Connection, Database } from './db.js';
import { transaction } from './db.js';
import { currentMedia } from './media.js';
import { AppError, canonical, digest } from './security.js';
import { ownedTraceSite } from './site-applications.js';
import { materializeTraceSite } from './trace-sites.js';
import { registerPublicTrace } from './public-trace.js';

const tokenFormat = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const idParams = z.object({ id: z.uuid() });
const actorSchema = z.object({ actor: z.enum(['staff', 'store']), traceCode: tokenFormat.optional() }).strict();
const requestSchema = z.object({
  requestId: z.uuid(),
  contactName: z.string().trim().min(1).max(80),
  contactPhone: z.string().trim().min(5).max(30),
  preferredDate: z.iso.date(),
  note: z.string().trim().max(500).default(''),
}).strict();
const reviewSchema = z.object({
  requestId: z.uuid(),
  action: z.enum(['accept', 'reject']),
  reviewNote: z.string().trim().max(500).default(''),
  responsiblePerson: z.string().trim().max(80).default(''),
  assignedAccountId: z.uuid().nullable().optional(),
}).strict();

type Authorize = (request: FastifyRequest) => Promise<Auth>;
type CurrentToken = (request: FastifyRequest) => Promise<string>;
const requestColumns = 'id,contact_name,contact_phone,preferred_date::text,note,status,review_note,work_order_id,created_at::text,reviewed_at::text';

// 某长期门店档案在当前代次的门店记录（已接入施工时存在）。
export async function currentSiteOf(db: Pick<Connection, 'query'>, current: Pick<Auth, 'session_id' | 'generation'>, traceSiteId: string) {
  return (await db.query<{ id: string; code: string; name: string; address: string; business_type: string; cycle_days: number; last_pass_date: string | null }>(
    'SELECT id,code,name,address,business_type,cycle_days,last_pass_date::text FROM sites WHERE session_id=$1 AND generation=$2 AND trace_site_id=$3',
    [current.session_id, current.generation, traceSiteId],
  )).rows[0] ?? null;
}

export async function registerTracePortal(app: FastifyInstance, db: Database, config: Config, authorize: Authorize, currentToken: CurrentToken) {
  await registerPublicTrace(app, db, config);

  // 参与者切换操作身份。门店负责人身份需要扫描本公司的门店长期码。
  app.post('/api/session/actor', async request => {
    const current = await authorize(request);
    const input = actorSchema.parse(request.body);
    const companyId = requireCompany(current);
    if (current.account_role === 'store' && input.actor !== 'store') throw new AppError(403, 'ACCOUNT_ROLE', '门店账号固定为门店身份');
    if (current.account_role === 'staff' && input.actor !== 'staff') throw new AppError(403, 'ACCOUNT_ROLE', '施工账号固定为施工身份');
    if (current.account_role === 'company_admin' && input.actor === 'store') throw new AppError(403, 'ACCOUNT_ROLE', '公司管理员不能切换为门店身份');
    if (input.actor === 'staff') {
      await db.query("UPDATE auth_sessions SET actor='staff',store_trace_site_id=NULL WHERE token_hash=$1", [await currentToken(request)]);
      return { actor: 'staff', storeTraceSiteId: null };
    }
    if (!input.traceCode) throw new AppError(400, 'TRACE_CODE', '请扫描门店二维码后切换为门店负责人');
    const traceCode = input.traceCode;
    return transaction(db, async connection => {
      const code = (await connection.query<{ trace_site_id: string }>(
        "SELECT trace_site_id FROM site_trace_codes WHERE status='active' AND token_hash=$1", [digest(traceCode)],
      )).rows[0];
      if (!code) throw new AppError(404, 'NOT_FOUND', '页面不存在');
      const site = await ownedTraceSite(connection, current, companyId, code.trace_site_id);
      if (!site) throw new AppError(403, 'STORE_ROLE', '该门店不属于当前履约公司，不能切换为门店负责人');
      await connection.query("UPDATE auth_sessions SET actor='store',store_trace_site_id=$2 WHERE token_hash=$1", [await currentToken(request), code.trace_site_id]);
      return { actor: 'store', storeTraceSiteId: code.trace_site_id };
    });
  });

  // 门店负责人视图：本店预约、工单和最近报告。
  app.get('/api/store/overview', async request => {
    const current = await authorize(request);
    const traceSiteId = requireStore(current);
    return storeOverview(db, current, traceSiteId);
  });

  app.post('/api/store/requests', async request => {
    const current = await authorize(request);
    const traceSiteId = requireStore(current);
    const input = requestSchema.parse(request.body);
    const { requestId, ...payload } = input;
    const requestHash = digest(canonical(payload));
    return transaction(db, async connection => {
      const previous = (await connection.query<{ id: string; request_hash: string }>(
        'SELECT id,request_hash FROM store_requests WHERE session_id=$1 AND generation=$2 AND company_id=$3 AND request_id=$4 FOR UPDATE',
        [current.session_id, current.generation, current.company_id, requestId],
      )).rows[0];
      if (previous) {
        if (previous.request_hash !== requestHash) throw new AppError(409, 'REQUEST_ID_REUSED', '请求编号已用于其他预约');
        const item = (await connection.query('SELECT ' + requestColumns + ' FROM store_requests WHERE id=$1', [previous.id])).rows[0];
        return { request: item, replayed: true };
      }
      const site = await currentSiteOf(connection, current, traceSiteId);
      if (!site) throw new AppError(409, 'SITE_NOT_READY', '门店尚未接入施工，请联系履约公司');
      const item = (await connection.query(
        'INSERT INTO store_requests(id,session_id,generation,company_id,trace_site_id,request_id,request_hash,contact_name,contact_phone,preferred_date,note) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ' + requestColumns,
        [randomUUID(), current.session_id, current.generation, current.company_id, traceSiteId, requestId, requestHash, input.contactName, input.contactPhone, input.preferredDate, input.note],
      )).rows[0];
      return { request: item, replayed: false };
    });
  });

  app.get('/api/contractor/store-requests', async request => {
    const current = await authorize(request);
    const companyId = requireCompanyAdmin(current);
    if (current.account_role === 'store' || (!current.account_role && current.actor !== 'staff')) throw new AppError(403, 'COMPANY_ADMIN', '该操作需要履约公司管理员身份');
    const items = (await db.query(
      'SELECT r.id,r.trace_site_id,t.name AS store_name,t.address,r.contact_name,r.contact_phone,r.preferred_date::text,r.note,r.status,r.review_note,r.work_order_id,r.created_at::text,r.reviewed_at::text ' +
      'FROM store_requests r JOIN trace_sites t ON t.id=r.trace_site_id WHERE r.session_id=$1 AND r.generation=$2 AND r.company_id=$3 ORDER BY r.created_at DESC,r.id',
      [current.session_id, current.generation, companyId],
    )).rows;
    return { companyId, items };
  });

  // 履约公司接单：为本店在当前代次建立工单（门店未接入施工时先补建）。
  app.post('/api/contractor/store-requests/:id/review', async request => {
    const current = await authorize(request);
    const companyId = requireCompanyAdmin(current);
    if (current.account_role === 'store' || (!current.account_role && current.actor !== 'staff')) throw new AppError(403, 'COMPANY_ADMIN', '该操作需要履约公司管理员身份');
    const { id } = idParams.parse(request.params);
    const input = reviewSchema.parse(request.body);
    if (input.action === 'reject' && !input.reviewNote) throw new AppError(400, 'REVIEW_NOTE', '拒绝预约需要填写原因');
    return transaction(db, async connection => {
      const item = (await connection.query<{ id: string; status: string; review_request_id: string | null; trace_site_id: string; preferred_date: string; work_order_id: string | null; contact_name: string }>(
        'SELECT id,status,review_request_id,trace_site_id,preferred_date::text,work_order_id,contact_name FROM store_requests WHERE session_id=$1 AND generation=$2 AND company_id=$3 AND id=$4 FOR UPDATE',
        [current.session_id, current.generation, companyId, id],
      )).rows[0];
      if (!item) throw new AppError(404, 'REQUEST', '当前公司没有这条预约');
      if (item.status !== 'pending') {
        if (item.review_request_id !== input.requestId) throw new AppError(409, 'REQUEST_REVIEWED', '该预约已处理');
        return { id, status: item.status, workOrderId: item.work_order_id, replayed: true };
      }
      if (input.action === 'reject') {
        await connection.query(
          "UPDATE store_requests SET status='rejected',review_note=$2,review_request_id=$3,reviewed_at=now() WHERE id=$1",
          [id, input.reviewNote, input.requestId],
        );
        return { id, status: 'rejected', workOrderId: null, replayed: false };
      }
      let assignee: { id: string; display_name: string } | undefined;
      if (input.assignedAccountId) {
        assignee = (await connection.query<{ id: string; display_name: string }>(
          "SELECT id,display_name FROM accounts WHERE id=$1 AND session_id=$2 AND company_key=(SELECT credit_code FROM companies WHERE id=$3 AND session_id=$2 AND generation=$4) AND account_role='staff' AND status='active'",
          [input.assignedAccountId, current.session_id, companyId, current.generation],
        )).rows[0];
        if (!assignee) throw new AppError(400, 'ASSIGNEE', '派工对象必须是本公司有效的施工账号');
      }
      const traceSite = (await connection.query<{ id: string; name: string; address: string; business_type: string }>(
        'SELECT id,name,address,business_type FROM trace_sites WHERE id=$1', [item.trace_site_id],
      )).rows[0]!;
      const application = (await connection.query<{ facilities: Record<string, unknown> }>(
        "SELECT facilities FROM site_applications WHERE trace_site_id=$1 AND status='approved' ORDER BY created_at DESC LIMIT 1", [item.trace_site_id],
      )).rows[0];
      const { siteId } = await materializeTraceSite(connection, config, { sessionId: current.session_id, generation: current.generation, companyId }, traceSite, application?.facilities ?? {}, item.contact_name);
      const workOrderId = randomUUID();
      const code = 'DEMO-G' + current.generation + '-WO-' + workOrderId.replaceAll('-', '').slice(0, 12).toUpperCase();
      await connection.query(
        "INSERT INTO work_orders(id,session_id,generation,site_id,code,kind,priority,planned_date,execution_state,acceptance_result,signature_state,responsible_person,details) VALUES($1,$2,$3,$4,$5,'scheduled','normal',$6,'assigned','pending','pending',$7,$8)",
        [workOrderId, current.session_id, current.generation, siteId, code, item.preferred_date, assignee?.display_name || input.responsiblePerson || '履约公司待派工', JSON.stringify({ isDemo: true, storeRequestId: id })],
      );
      if (assignee) {
        await connection.query('INSERT INTO order_assignments(account_id,work_order_id,assigned_by) VALUES($1,$2,$3)', [assignee.id, workOrderId, current.account_id]);
        await connection.query('INSERT INTO order_assignment_history(id,work_order_id,previous_account_id,account_id,assigned_by) VALUES($1,$2,$3,$4,$5)', [randomUUID(), workOrderId, null, assignee.id, current.account_id]);
      }
      await connection.query(
        "UPDATE store_requests SET status='accepted',review_note=$2,review_request_id=$3,reviewed_at=now(),work_order_id=$4 WHERE id=$1",
        [id, input.reviewNote, input.requestId, workOrderId],
      );
      const order = (await connection.query('SELECT id,code,execution_state FROM work_orders WHERE id=$1', [workOrderId])).rows[0];
      return { id, status: 'accepted', workOrderId, order, replayed: false };
    });
  });
}

async function storeOverview(db: Database, current: Auth, traceSiteId: string) {
  const site = await currentSiteOf(db, current, traceSiteId);
  const requests = (await db.query(
    'SELECT ' + requestColumns + ' FROM store_requests WHERE session_id=$1 AND generation=$2 AND trace_site_id=$3 ORDER BY created_at DESC,id',
    [current.session_id, current.generation, traceSiteId],
  )).rows;
  const orders = site ? (await db.query(
    "SELECT w.id,w.code,w.kind,w.priority,w.execution_state,w.acceptance_result,w.signature_state,w.planned_date::text,w.version,s.scenario,s.name AS site_name,(SELECT count(*)::int FROM media_evidence m WHERE m.work_order_id=w.id AND " + currentMedia('m') + ') AS media_count ' +
    'FROM work_orders w JOIN sites s ON s.id=w.site_id WHERE w.session_id=$1 AND w.generation=$2 AND s.id=$3 ORDER BY w.planned_date,w.code',
    [current.session_id, current.generation, site.id],
  )).rows : [];
  const latest = (await db.query<{ code: string; business_date: string; result: string; signature_state: string }>(
    "SELECT r.code,r.snapshot->>'businessDate' AS business_date,r.snapshot->>'result' AS result,r.snapshot->>'signatureState' AS signature_state FROM report_versions r " +
    'JOIN work_orders w ON w.session_id=r.session_id AND w.generation=r.generation AND w.id=r.work_order_id JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id ' +
    "WHERE s.trace_site_id=$1 AND r.status='issued' ORDER BY r.snapshot->>'businessDate' DESC,r.created_at DESC LIMIT 1",
    [traceSiteId],
  )).rows[0];
  const traceSite = (await db.query<{ name: string; address: string; business_type: string }>(
    'SELECT name,address,business_type FROM trace_sites WHERE id=$1', [traceSiteId],
  )).rows[0]!;
  return {
    traceSite: { id: traceSiteId, ...traceSite },
    site: site && { id: site.id, code: site.code, name: site.name, address: site.address, businessType: site.business_type, cycleDays: site.cycle_days, lastPassDate: site.last_pass_date },
    requests, orders,
    latest: latest && { code: latest.code, businessDate: latest.business_date, result: latest.result, signatureState: latest.signature_state },
  };
}
