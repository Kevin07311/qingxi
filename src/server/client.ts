import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Connection, Database } from './db.js';
import { transaction } from './db.js';
import { AppError, canonical, digest } from './security.js';
import { DEMO_NOTICE, DEMO_RULES } from '../shared/domain.js';
import { progressSteps, progressLabels, evaluationLabels, type ClientDashboard, type ClientOrder, type ClientReport, type SiteLedger, type ProgressItem, type QuotationView } from '../shared/client.js';
import { companyPredicate, companyValues, orderScope, type Auth } from './access.js';

interface Scene { id: string; title: string; generation: number; business_date: string }
interface SiteRow { id: string; name: string; address: string; code: string; scenario: string; cycle_days: number; last_pass_date: string | null }
const scope = (auth: Auth) => [auth.session_id, auth.generation];
const dateOnly = (value: unknown) => value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
export function addDays(date: string, days: number) {
  const value = new Date(date + 'T00:00:00Z');
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}
export function retentionDate(date: string) {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const lastDay = new Date(Date.UTC(year + 3, month, 0)).getUTCDate();
  return String(year + 3).padStart(4, '0') + '-' + String(month).padStart(2, '0') + '-' + String(Math.min(day, lastDay)).padStart(2, '0');
}
function quarter(date: string) {
  const year = Number(date.slice(0, 4));
  const month = Math.floor((Number(date.slice(5, 7)) - 1) / 3) * 3;
  return { start: new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10), end: new Date(Date.UTC(year, month + 3, 0)).toISOString().slice(0, 10) };
}
async function activeScene(c: Connection, current: Auth, exclusive = false): Promise<Scene> {
  const scene = (await c.query<Scene>(
    "SELECT id,title,generation,business_date::text FROM demo_sessions WHERE id=$1 AND generation=$2 AND status='active' AND expires_at>now() FOR " + (exclusive ? 'UPDATE' : 'SHARE'), scope(current),
  )).rows[0];
  if (!scene) throw new AppError(409, 'SCENE_CHANGED', '场次已更新，请重新进入');
  return scene;
}
async function ledger(c: Connection, current: Auth, scene: Scene) {
  const visibility = orderScope(current, 'wo', 'scope_site', 3);
  const sites = (await c.query<SiteRow>(
    'SELECT st.id,st.name,st.address,st.code,st.scenario,st.cycle_days,st.last_pass_date::text FROM sites st WHERE st.session_id=$1 AND st.generation=$2 AND EXISTS(SELECT 1 FROM work_orders wo JOIN sites scope_site ON scope_site.id=wo.site_id WHERE wo.session_id=st.session_id AND wo.generation=st.generation AND wo.site_id=st.id' + visibility.sql + ') ORDER BY st.scenario',
    [...scope(current), ...visibility.values],
  )).rows;
  const orderVisibility = orderScope(current, 'w', 's', 3);
  const orders = (await c.query<ClientOrder>(
    'SELECT w.id,w.code,w.site_id,s.name AS site_name,s.scenario,w.kind,w.priority,w.planned_date::text,w.execution_state,w.acceptance_result,w.signature_state,w.parent_id,p.code AS parent_code,w.reclean_deadline::text ' +
    'FROM work_orders w JOIN sites s ON s.id=w.site_id LEFT JOIN work_orders p ON p.id=w.parent_id WHERE w.session_id=$1 AND w.generation=$2' + orderVisibility.sql + ' ORDER BY w.planned_date DESC,w.code', [...scope(current), ...orderVisibility.values],
  )).rows;
  const reportVisibility = orderScope(current, 'w', 's', 3);
  const rawReports = (await c.query<{ id: string; work_order_id: string; code: string; version: number; status: string; snapshot: Record<string, any> }>(
    "SELECT r.id,r.work_order_id,r.code,r.version,r.status,r.snapshot FROM report_versions r JOIN work_orders w ON w.session_id=r.session_id AND w.generation=r.generation AND w.id=r.work_order_id JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id WHERE r.session_id=$1 AND r.generation=$2 AND r.status IN ('issued','superseded')" + reportVisibility.sql + " ORDER BY r.snapshot->>'businessDate' DESC,r.created_at DESC,r.version DESC,r.code", [...scope(current), ...reportVisibility.values],
  )).rows;
  const reports: ClientReport[] = rawReports.map(row => {
    const completed = dateOnly(row.snapshot.businessDate);
    const retain = retentionDate(completed);
    return { id: row.id, work_order_id: row.work_order_id, code: row.code, version: row.version, status: row.status,
      business_date: completed, generated_at: String(row.snapshot.generatedAt ?? ''), result: String(row.snapshot.result),
      signature_state: String(row.snapshot.signatureState), reason: String(row.snapshot.reason ?? ''), deadline: String(row.snapshot.deadline ?? ''),
      retention_date: retain, retention_due: retain <= scene.business_date };
  });
  const ledgers: SiteLedger[] = sites.map(site => {
    const siteOrders = orders.filter(row => row.site_id === site.id && row.execution_state !== 'voided');
    const siteReports = reports.filter(row => siteOrders.some(order => order.id === row.work_order_id) && row.status === 'issued' && row.business_date <= scene.business_date);
    const successes = siteReports.filter(row => row.result === 'pass');
    const seeded = site.last_pass_date && site.last_pass_date <= scene.business_date ? site.last_pass_date : null;
    const success = successes[0]?.business_date ?? null;
    const baseline = [seeded, success].filter((value): value is string => !!value).sort().at(-1) ?? null;
    const dueDate = baseline ? addDays(baseline, site.cycle_days) : null;
    const immediate = siteOrders.filter(row => row.kind === 'thickness' && row.planned_date <= scene.business_date && !['issued','archived'].includes(row.execution_state));
    const latest = siteReports[0];
    const latestOrder = siteOrders.find(row => row.planned_date <= scene.business_date);
    const unresolved = siteOrders.filter(row => {
      if (!['fail','incomplete'].includes(row.acceptance_result) || row.planned_date > scene.business_date) return false;
      return !siteOrders.some(child => child.parent_id === row.id && successes.some(report => report.work_order_id === child.id));
    });
    const reminder = immediate.length ? 'thickness' : !baseline ? 'initial' : dueDate! < scene.business_date ? 'overdue' : dueDate === scene.business_date ? 'due' : 'scheduled';
    return { id: site.id, name: site.name, address: site.address, code: site.code, scenario: site.scenario, cycle_days: site.cycle_days,
      last_success_date: baseline, baseline_source: baseline && baseline === success ? '合格报告业务完成日期' : baseline ? '演示历史合格日期' : '尚无成功清洗历史',
      initial_task: baseline ? null : { id: 'initial-' + site.id, title: '初次清洗待办', work_order_id: siteOrders.find(row => !['issued','archived'].includes(row.execution_state))?.id ?? null },
      due_date: dueDate, due: reminder !== 'scheduled', reminder, immediate_order_ids: immediate.map(row => row.id),
      latest_result: latest?.result ?? latestOrder?.acceptance_result ?? 'pending', latest_signature: latest?.signature_state ?? latestOrder?.signature_state ?? 'pending',
      action_deadlines: unresolved.map(row => {
        const frozen = siteReports.find(report => report.work_order_id === row.id);
        const deadline = frozen?.deadline || row.reclean_deadline;
        return { order_id: row.id, code: row.code, result: row.acceptance_result, deadline, overdue: !!deadline && deadline < scene.business_date };
      }) };
  });
  return { sites: ledgers, orders, reports };
}
export function sampleQuotation(): QuotationView {
  const line = (name: string, unit: string, quantity: number, unitPriceFen: number) => ({ name, unit, quantity, unitPriceFen, amountFen: quantity * unitPriceFen });
  const cleaning = [line('烟罩及挡油板清洗', '套', 2, 30000), line('排油烟管道清洗', '米', 12, 8000), line('风机及净化器清洗', '套', 1, 60000)];
  const services = [line('现场证据采集', '次', 1, 20000), line('验收检测', '次', 1, 30000), line('报告出具', '次', 1, 15000), line('台账与到期提醒', '次', 1, 15000)];
  const cleaningSubtotalFen = cleaning.reduce((sum, row) => sum + row.amountFen, 0);
  const servicesSubtotalFen = services.reduce((sum, row) => sum + row.amountFen, 0);
  const basisPoints = 1000;
  return { title: '虚构餐饮点位单次服务报价样例', notice: '演示金额 · 虚构数量与单价', cleaning, services,
    cleaningSubtotalFen, servicesSubtotalFen, totalFen: cleaningSubtotalFen + servicesSubtotalFen,
    accrual: { basis: '新增服务费小计', basisFen: servicesSubtotalFen, basisPoints, amountFen: Math.round(servicesSubtotalFen * basisPoints / 10000),
      explanation: '软件服务按新增服务费的 10% 演示计提，已包含在新增服务费中。' } };
}
async function progress(c: Connection, current: Auth): Promise<ProgressItem[]> {
  const rows = (await c.query('SELECT step,state,version,updated_at FROM demo_progress WHERE session_id=$1 AND generation=$2', scope(current))).rows;
  return progressSteps.map(step => {
    const row = rows.find(value => value.step === step.key);
    return { key: step.key, label: step.label, state: row?.state ?? 'not_started', version: row?.version ?? 0, updated_at: row?.updated_at ? new Date(row.updated_at).toISOString() : null };
  });
}
const mutation = z.object({ generation: z.number().int().positive(), requestId: z.uuid() });
export async function registerClient(app: FastifyInstance, db: Database, auth: (request: FastifyRequest, organizer?: boolean) => Promise<Auth>) {
  app.get('/api/client/dashboard', async request => {
    const current = await auth(request);
    return transaction(db, async c => {
      const scene = await activeScene(c, current);
      const data = await ledger(c, current, scene);
      const period = quarter(scene.business_date);
      const orders = data.orders.filter(row => row.execution_state !== 'voided' && row.planned_date >= period.start && row.planned_date <= period.end);
      const result: ClientDashboard = { business_date: scene.business_date, quarter_start: period.start, quarter_end: period.end,
        counts: { orders: orders.length, pass: orders.filter(row => row.acceptance_result === 'pass').length,
          fail: orders.filter(row => row.acceptance_result === 'fail').length, incomplete: orders.filter(row => row.acceptance_result === 'incomplete').length,
          refused: orders.filter(row => row.signature_state === 'client_refused').length,
          reclean: orders.filter(row => row.kind === 'reclean' && !['issued','archived'].includes(row.execution_state)).length,
          due: data.sites.filter(row => row.due).length }, orders, sites: data.sites,
        retention: data.reports.filter(row => row.retention_due).map(row => {
          const order = data.orders.find(order => order.id === row.work_order_id)!;
          return { ...row, site_id: order.site_id, site_name: order.site_name };
        }) };
      return result;
    });
  });
  app.get('/api/client/sites/:id/history', async request => {
    const current = await auth(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    return transaction(db, async c => {
      const scene = await activeScene(c, current);
      const data = await ledger(c, current, scene);
      const site = data.sites.find(row => row.id === id);
      if (!site) throw new AppError(404, 'SITE', '当前场次没有这个点位');
      const orders = data.orders.filter(row => row.site_id === id);
      const reports = data.reports.filter(row => orders.some(order => order.id === row.work_order_id));
      const postingVisibility = orderScope(current, 'w', 's', 4);
      const postings = (await c.query(
        'SELECT p.id,p.report_id,p.sequence,p.state,p.location,p.recorder,p.created_at,p.content_hash FROM posting_supplements p JOIN report_versions r ON r.id=p.report_id JOIN work_orders w ON w.id=r.work_order_id JOIN sites s ON s.id=w.site_id ' +
        'WHERE p.session_id=$1 AND p.generation=$2 AND w.site_id=$3' + postingVisibility.sql + ' ORDER BY p.created_at,p.sequence', [...scope(current), id, ...postingVisibility.values],
      )).rows;
      return { business_date: scene.business_date, site, orders, reports, postings };
    });
  });
  app.get('/api/client/quotation', async request => {
    const current = await auth(request);
    return transaction(db, async c => { await activeScene(c, current); return sampleQuotation(); });
  });
  async function organizerMutation(input: z.infer<typeof mutation>, current: Auth, action: string, payload: unknown, apply: (c: Connection, scene: Scene) => Promise<Record<string, unknown>>) {
    if (input.generation !== current.generation) throw new AppError(409, 'GENERATION_CHANGED', '当前场次已更新');
    return transaction(db, async c => {
      const scene = await activeScene(c, current, true);
      const hash = digest(canonical(payload));
      const previous = (await c.query('SELECT action,payload_hash,response FROM organizer_requests WHERE session_id=$1 AND generation=$2 AND request_id=$3', [...scope(current), input.requestId])).rows[0];
      if (previous) {
        if (previous.action !== action || previous.payload_hash !== hash) throw new AppError(409, 'REQUEST_ID_REUSED', '请求编号已用于其他内容，请刷新后提交');
        return previous.response;
      }
      const response = await apply(c, scene);
      await c.query('INSERT INTO organizer_requests(session_id,generation,request_id,action,payload_hash,response) VALUES($1,$2,$3,$4,$5,$6)', [...scope(current), input.requestId, action, hash, JSON.stringify(response)]);
      return response;
    });
  }
  app.post('/api/organizer/sites/:id/cycle', async request => {
    const current = await auth(request, true);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = mutation.extend({ cycleDays: z.number().int(), expectedCycleDays: z.number().int().min(1).max(90) }).strict().parse(request.body);
    if (input.cycleDays < 1 || input.cycleDays > DEMO_RULES.maxCycleDays) throw new AppError(400, 'CYCLE_RANGE', '点位清洗周期必须为 1 至 90 天');
    return organizerMutation(input, current, 'cycle-' + id, input, async c => {
      const site = (await c.query('SELECT cycle_days FROM sites WHERE session_id=$1 AND generation=$2 AND id=$3', [...scope(current), id])).rows[0];
      if (!site) throw new AppError(404, 'SITE', '当前场次没有这个点位');
      if (site.cycle_days !== input.expectedCycleDays) throw new AppError(409, 'VERSION_CONFLICT', '点位周期已被修改，请刷新后提交');
      await c.query('UPDATE sites SET cycle_days=$4 WHERE session_id=$1 AND generation=$2 AND id=$3', [...scope(current), id, input.cycleDays]);
      return { id, cycleDays: input.cycleDays };
    });
  });
  app.get('/api/organizer/review', async request => {
    const current = await auth(request, true);
    return transaction(db, async c => {
      await activeScene(c, current);
      return { progress: await progress(c, current), feedback: (await c.query('SELECT id,item,evaluation,notes,created_at,context FROM feedback WHERE session_id=$1 AND generation=$2 ORDER BY created_at DESC,id', scope(current))).rows };
    });
  });
  app.post('/api/organizer/progress', async request => {
    const current = await auth(request, true);
    const input = mutation.extend({ step: z.enum(['A','B','C','D','ledger','quotation']), state: z.enum(['not_started','in_progress','completed']), expectedVersion: z.number().int().nonnegative() }).strict().parse(request.body);
    return organizerMutation(input, current, 'progress', input, async c => {
      const previous = (await progress(c, current)).find(row => row.key === input.step)!;
      if (previous.version !== input.expectedVersion) throw new AppError(409, 'VERSION_CONFLICT', '演示进度已被更新，请刷新后提交');
      await c.query('INSERT INTO demo_progress(session_id,generation,step,state,version) VALUES($1,$2,$3,$4,1) ON CONFLICT(session_id,generation,step) DO UPDATE SET state=$4,version=demo_progress.version+1,updated_at=now()', [...scope(current), input.step, input.state]);
      return { progress: await progress(c, current) };
    });
  });
  app.post('/api/organizer/feedback', async request => {
    const current = await auth(request, true);
    const input = mutation.extend({ item: z.string().trim().min(1).max(300), evaluation: z.enum(['accepted','adjust','rejected']), notes: z.string().trim().min(1).max(2000) }).strict().parse(request.body);
    return organizerMutation(input, current, 'feedback', input, async (c, scene) => {
      const context = { title: scene.title, sessionId: scene.id, generation: scene.generation, businessDate: scene.business_date, progress: await progress(c, current) };
      const record = (await c.query('INSERT INTO feedback(id,session_id,generation,item,evaluation,notes,context) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,item,evaluation,notes,created_at,context', [randomUUID(), ...scope(current), input.item, input.evaluation, input.notes, JSON.stringify(context)])).rows[0]!;
      return { record };
    });
  });
  app.get('/api/organizer/feedback/export', async (request, reply) => {
    const current = await auth(request, true);
    const exported = await transaction(db, async c => {
      const scene = await activeScene(c, current);
      const records = (await c.query('SELECT item,evaluation,notes,created_at,context FROM feedback WHERE session_id=$1 AND generation=$2 ORDER BY created_at,id', scope(current))).rows;
      return { 演示声明: DEMO_NOTICE, 场次: { 名称: scene.title, 编号: scene.id, 代次: scene.generation, 业务日期: scene.business_date }, 导出实际时间: new Date().toISOString(),
        当前演示进度: (await progress(c, current)).map(row => ({ 项目: row.label, 状态: progressLabels[row.state] })),
        反馈: records.map(row => ({ 场次: { 名称: row.context.title ?? scene.title, 代次: scene.generation, 记录时业务日期: row.context.businessDate ?? null },
          评估问题: row.item, 评价: evaluationLabels[row.evaluation as keyof typeof evaluationLabels], 说明: row.notes, 记录实际时间: new Date(row.created_at).toISOString(),
          记录时演示进度: row.context.progress?.map((item: ProgressItem) => ({ 项目: item.label, 状态: progressLabels[item.state] })) ?? null })) };
    });
    return reply.header('Content-Disposition', 'attachment; filename="demo-feedback-g' + current.generation + '.json"').type('application/json; charset=utf-8').send(JSON.stringify(exported, null, 2));
  });
}
