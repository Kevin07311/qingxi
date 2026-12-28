import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Auth, AccountRole } from './access.js';
import { requireCompanyAdmin } from './access.js';
import type { Database } from './db.js';
import { transaction } from './db.js';
import { AppError, hashPassword, canonical, digest } from './security.js';

const credentials = z.object({ username: z.string().trim().min(3).max(80).regex(/^[\p{L}\p{N}_.-]+$/u), password: z.string().min(8).max(200) }).strict();
const storeRequest = credentials.extend({ companyId: z.uuid(), storeName: z.string().trim().min(2).max(120), address: z.string().trim().min(2).max(240), contactName: z.string().trim().min(1).max(80), contactPhone: z.string().trim().min(5).max(30), businessType: z.string().trim().min(1).max(80), facilities: z.record(z.string(), z.unknown()).default({}) }).strict();
const staffInput = credentials.extend({ name: z.string().trim().min(1).max(80) }).strict();
const assignInput = z.object({ workOrderId: z.uuid(), accountId: z.uuid() }).strict();
type Authorize = (request: FastifyRequest) => Promise<Auth>;

export async function registerAccounts(app: FastifyInstance, db: Database, authorize: Authorize) {
  app.get('/api/public/companies', async () => {
    const session = (await db.query<{ id: string }>("SELECT id FROM demo_sessions WHERE status='active' AND expires_at>now() ORDER BY created_at DESC LIMIT 1")).rows[0];
    if (!session) throw new AppError(409, 'SCENE_UNAVAILABLE', '当前场次暂未开放');
    const rows = (await db.query<{ id: string; name: string; credit_code: string }>('SELECT id,name,credit_code FROM companies WHERE session_id=$1 AND generation=(SELECT generation FROM demo_sessions WHERE id=$1) ORDER BY name,id', [session.id])).rows;
    return { companies: rows.map(row => ({ id: row.id, name: row.name })) };
  });

  app.post('/api/accounts/register-store', { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } }, async request => {
    const input = storeRequest.parse(request.body);
    const session = (await db.query<{ id: string; generation: number }>("SELECT id,generation FROM demo_sessions WHERE status='active' AND expires_at>now() ORDER BY created_at DESC LIMIT 1")).rows[0];
    if (!session) throw new AppError(409, 'SCENE_UNAVAILABLE', '当前场次暂未开放');
    return transaction(db, async connection => {
      const company = (await connection.query<{ id: string; credit_code: string }>('SELECT id,credit_code FROM companies WHERE id=$1 AND session_id=$2 AND generation=$3', [input.companyId, session.id, session.generation])).rows[0];
      if (!company) throw new AppError(400, 'COMPANY', '请选择当前有效的履约公司');
      const duplicate = (await connection.query<{ id: string }>('SELECT id FROM accounts WHERE username=$1', [input.username])).rows[0];
      if (duplicate) throw new AppError(409, 'USERNAME_TAKEN', '用户名已被使用');
      const accountId = randomUUID();
      const requestId = randomUUID();
      const payload = { storeName: input.storeName, address: input.address, contactName: input.contactName, contactPhone: input.contactPhone, businessType: input.businessType, facilities: input.facilities };
      const appId = randomUUID();
      await connection.query("INSERT INTO accounts(id,session_id,username,password_hash,account_role,status,company_key) VALUES($1,$2,$3,$4,'store','pending',$5)", [accountId, session.id, input.username, await hashPassword(input.password), company.credit_code]);
      await connection.query('INSERT INTO site_applications(id,session_id,generation,company_id,request_id,request_hash,store_name,address,contact_name,contact_phone,business_type,facilities,account_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)', [appId, session.id, session.generation, company.id, requestId, digest(canonical(payload)), payload.storeName, payload.address, payload.contactName, payload.contactPhone, payload.businessType, JSON.stringify(payload.facilities), accountId]);
      return { accountId, applicationId: appId, status: 'pending' };
    });
  });

  app.get('/api/account/applications', async request => {
    const current = await authorize(request);
    if (current.account_role !== 'store' || !current.account_id) throw new AppError(403, 'ACCOUNT_ROLE', '该页面仅供门店账号使用');
    const items = (await db.query('SELECT id,store_name,address,contact_name,contact_phone,business_type,facilities,status,review_note,created_at::text,trace_site_id FROM site_applications WHERE account_id=$1 ORDER BY created_at DESC', [current.account_id])).rows;
    return { items };
  });

  app.post('/api/account/applications/:id/resubmit', async request => {
    const current = await authorize(request);
    if (current.account_role !== 'store' || !current.account_id || current.account_status !== 'pending') throw new AppError(403, 'ACCOUNT_ROLE', '该操作仅供待审核门店账号使用');
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = storeRequest.omit({ username: true, password: true, companyId: true }).extend({ requestId: z.uuid() }).strict().parse(request.body);
    const { requestId, ...payload } = input;
    const requestHash = digest(canonical(payload));
    return transaction(db, async connection => {
      await connection.query('SELECT id FROM accounts WHERE id=$1 FOR UPDATE', [current.account_id]);
      const previous = (await connection.query<{ id: string; request_hash: string }>('SELECT id,request_hash FROM site_applications WHERE account_id=$1 AND request_id=$2', [current.account_id, requestId])).rows[0];
      if (previous) {
        if (previous.request_hash !== requestHash) throw new AppError(409, 'REQUEST_ID_REUSED', '请求编号已用于其他申请资料');
        return { applicationId: previous.id, status: 'pending', replayed: true };
      }
      const original = (await connection.query<{ status: string }>('SELECT status FROM site_applications WHERE id=$1 AND account_id=$2 FOR UPDATE', [id, current.account_id])).rows[0];
      if (!original) throw new AppError(404, 'APPLICATION', '申请记录不存在');
      if (original.status !== 'rejected') throw new AppError(409, 'APPLICATION_STATE', '仅被驳回的申请可以修改后重提');
      const pending = await connection.query("SELECT id FROM site_applications WHERE account_id=$1 AND status IN ('pending','approved')", [current.account_id]);
      if (pending.rowCount) throw new AppError(409, 'APPLICATION_STATE', '已有待审核或已通过的申请');
      const applicationId = randomUUID();
      await connection.query('INSERT INTO site_applications(id,session_id,generation,company_id,account_id,request_id,request_hash,store_name,address,contact_name,contact_phone,business_type,facilities) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)', [applicationId, current.session_id, current.generation, current.company_id, current.account_id, requestId, requestHash, input.storeName, input.address, input.contactName, input.contactPhone, input.businessType, JSON.stringify(input.facilities)]);
      return { applicationId, status: 'pending', replayed: false };
    });
  });

  app.get('/api/accounts', async request => {
    const current = await authorize(request);
    const companyId = requireCompanyAdmin(current);
    const rows = (await db.query("SELECT id,username,display_name,account_role,status,created_at::text FROM accounts WHERE session_id=$1 AND company_key=(SELECT credit_code FROM companies WHERE id=$2) AND account_role IN ('staff','store') ORDER BY account_role,username", [current.session_id, companyId])).rows;
    return { accounts: rows };
  });

  app.post('/api/accounts/staff', { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } }, async request => {
    const current = await authorize(request);
    const companyId = requireCompanyAdmin(current);
    const input = staffInput.parse(request.body);
    const companyKey = (await db.query<{ credit_code: string }>('SELECT credit_code FROM companies WHERE id=$1 AND session_id=$2 AND generation=$3', [companyId, current.session_id, current.generation])).rows[0]?.credit_code;
    if (!companyKey) throw new AppError(409, 'COMPANY', '履约公司已变化');
    const id = randomUUID();
    const duplicate = (await db.query<{ id: string }>('SELECT id FROM accounts WHERE username=$1', [input.username])).rows[0];
    if (duplicate) throw new AppError(409, 'USERNAME_TAKEN', '用户名已被使用');
    await db.query("INSERT INTO accounts(id,session_id,username,display_name,password_hash,account_role,status,company_key) VALUES($1,$2,$3,$4,$5,'staff','active',$6)", [id, current.session_id, input.username, input.name, await hashPassword(input.password), companyKey]);
    return { id, username: input.username, name: input.name, account_role: 'staff' satisfies AccountRole, status: 'active' };
  });

  app.get('/api/accounts/assignable-orders', async request => {
    const current = await authorize(request);
    const companyId = requireCompanyAdmin(current);
    const rows = (await db.query("SELECT w.id,w.code,w.responsible_person,s.name AS site_name,oa.account_id,a.display_name AS assigned_name FROM work_orders w JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id LEFT JOIN order_assignments oa ON oa.work_order_id=w.id LEFT JOIN accounts a ON a.id=oa.account_id WHERE w.session_id=$1 AND w.generation=$2 AND s.company_id=$3 AND w.execution_state NOT IN ('issued','archived','voided') ORDER BY w.planned_date,w.code", [current.session_id, current.generation, companyId])).rows;
    return { orders: rows };
  });

  app.post('/api/accounts/assign', async request => {
    const current = await authorize(request);
    const companyId = requireCompanyAdmin(current);
    const input = assignInput.parse(request.body);
    return transaction(db, async connection => {
      const staff = (await connection.query<{ id: string }>("SELECT id FROM accounts WHERE id=$1 AND session_id=$2 AND company_key=(SELECT credit_code FROM companies WHERE id=$3) AND account_role='staff' AND status='active' FOR UPDATE", [input.accountId, current.session_id, companyId])).rows[0];
      const order = (await connection.query<{ id: string }>('SELECT w.id FROM work_orders w JOIN sites s ON s.id=w.site_id WHERE w.id=$1 AND w.session_id=$2 AND w.generation=$3 AND s.company_id=$4 FOR UPDATE OF w', [input.workOrderId, current.session_id, current.generation, companyId])).rows[0];
      if (!staff || !order) throw new AppError(404, 'ASSIGNMENT_SCOPE', '施工账号或工单不属于当前履约公司');
      const previous = (await connection.query<{ account_id: string }>('SELECT account_id FROM order_assignments WHERE work_order_id=$1 FOR UPDATE', [order.id])).rows[0];
      await connection.query('DELETE FROM order_assignments WHERE work_order_id=$1', [order.id]);
      await connection.query('INSERT INTO order_assignments(account_id,work_order_id,assigned_by) VALUES($1,$2,$3)', [staff.id, order.id, current.account_id]);
      await connection.query('INSERT INTO order_assignment_history(id,work_order_id,previous_account_id,account_id,assigned_by) VALUES($1,$2,$3,$4,$5)', [randomUUID(), order.id, previous?.account_id ?? null, staff.id, current.account_id]);
      await connection.query('UPDATE work_orders SET responsible_person=(SELECT display_name FROM accounts WHERE id=$2) WHERE id=$1', [order.id, staff.id]);
      return { ok: true, previousAccountId: previous?.account_id ?? null, accountId: staff.id };
    });
  });
}

export const accountLoginSchema = credentials;
export type AccountLogin = z.infer<typeof accountLoginSchema>;
