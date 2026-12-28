import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Connection, Database } from './db.js';
import { transaction } from './db.js';
import { AppError, canonical, digest } from './security.js';
import type { ConsultationProgress, HistoryData, RectificationData } from '../shared/v2.js';
import { retentionDate } from './client.js';
import { companyPredicate, companyValues, orderScope, type Auth } from './access.js';

interface Scene { id: string; title: string; generation: number; business_date: string }
const scope = (auth: Auth) => [auth.session_id, auth.generation];
const mutation = z.object({ generation: z.number().int().positive(), requestId: z.uuid() });
const contactInput = mutation.extend({
  category: z.enum(['business', 'fault']), message: z.string().trim().min(2).max(2000),
  siteId: z.uuid().nullable().optional(), workOrderId: z.uuid().nullable().optional(),
}).strict();
const contactUpdate = mutation.extend({ expectedVersion: z.number().int().positive(), status: z.enum(['accepted', 'resolved']), note: z.string().trim().max(2000) }).strict();
const contactCode = z.string().regex(/^DEMO-CNS-[A-F0-9]{16}$/);
async function activeScene(c: Connection, current: Auth, exclusive = false): Promise<Scene> {
  const row = (await c.query<Scene>(
    "SELECT id,title,generation,business_date::text FROM demo_sessions WHERE id=$1 AND generation=$2 AND status='active' AND expires_at>now() FOR " + (exclusive ? 'UPDATE' : 'SHARE'), scope(current),
  )).rows[0];
  if (!row) throw new AppError(409, 'SCENE_CHANGED', '场次已更新，请重新进入');
  return row;
}

export async function registerV2(app: FastifyInstance, db: Database, auth: (request: FastifyRequest, organizer?: boolean) => Promise<Auth>) {
  app.get('/api/client/history', async request => {
    const current = await auth(request);
    const { includePending } = z.object({ includePending: z.literal('1').optional() }).parse(request.query);
    return transaction(db, async c => {
      const scene = await activeScene(c, current);
      const sites = (await c.query<HistoryData['sites'][number]>(
        'SELECT id,code,name,address,scenario FROM sites WHERE session_id=$1 AND generation=$2'+companyPredicate(current, 'sites.company_id', 3)+' ORDER BY scenario,name', [...scope(current), ...companyValues(current)],
      )).rows;
      const orderAccess = orderScope(current, 'w', 's', 3);
      const orders = (await c.query<HistoryData['orders'][number]>(
        'SELECT w.id,w.code,w.site_id,s.name AS site_name,s.scenario,w.kind,w.planned_date::text,(SELECT min(coalesce(wr.details->>\'businessDate\',left(wr.details->>\'start\',10))) FROM work_records wr WHERE wr.work_order_id=w.id) AS business_date,w.execution_state,w.acceptance_result,w.signature_state,w.parent_id,p.code AS parent_code,w.reclean_deadline::text ' +
        'FROM work_orders w JOIN sites s ON s.id=w.site_id LEFT JOIN work_orders p ON p.id=w.parent_id WHERE w.session_id=$1 AND w.generation=$2'+orderAccess.sql+' ORDER BY w.planned_date DESC,w.code', [...scope(current), ...orderAccess.values],
      )).rows;
      const reportAccess = orderScope(current, 'w', 's', 4);
      const reports = (await c.query(
        "SELECT r.id,r.work_order_id,r.code,r.version,r.status,r.snapshot,r.created_at,j.status AS document_status,a.status AS certificate_a4_status,l.status AS certificate_label_status, " +
        "coalesce((SELECT jsonb_agg(jsonb_build_object('id',x.id,'sequence',x.sequence,'reason',x.reason,'content',x.content,'summary',x.summary,'recorded_by',x.recorded_by,'created_at',x.created_at,'content_hash',x.content_hash) ORDER BY x.sequence) FROM report_corrections x WHERE x.report_id=r.id),'[]'::jsonb) AS corrections " +
        "FROM report_versions r JOIN work_orders w ON w.session_id=r.session_id AND w.generation=r.generation AND w.id=r.work_order_id JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id LEFT JOIN document_jobs j ON j.report_id=r.id AND j.kind='report' " +
        "LEFT JOIN document_jobs a ON a.report_id=r.id AND a.kind='certificate_a4' LEFT JOIN document_jobs l ON l.report_id=r.id AND l.kind='certificate_label' WHERE r.session_id=$1 AND r.generation=$2 " +
        "AND (r.status IN ('issued','superseded') OR ($3::boolean AND r.status='generating'))"+reportAccess.sql+" ORDER BY r.snapshot->>'businessDate' DESC,r.created_at DESC,r.version DESC", [...scope(current), Boolean(includePending), ...reportAccess.values],
      )).rows.map(row => {
        const completed = String(row.snapshot.businessDate ?? new Date(row.created_at).toISOString()).slice(0, 10);
        return { id: row.id, work_order_id: row.work_order_id, code: row.code, version: row.version, status: row.status, document_status: row.document_status,
          certificate_a4_status: row.certificate_a4_status, certificate_label_status: row.certificate_label_status,
          business_date: completed, generated_at: String(row.snapshot.generatedAt ?? ''), result: String(row.snapshot.result ?? 'pending'),
          signature_state: String(row.snapshot.signatureState ?? 'pending'), reason: String(row.snapshot.reason ?? ''), deadline: String(row.snapshot.deadline ?? ''),
          retention_date: retentionDate(completed), retention_due: retentionDate(completed) <= scene.business_date, corrections: row.corrections ?? [] };
      });
      const inspections = (await c.query<HistoryData['inspections'][number]>(
        'SELECT i.id,i.code,i.site_id,s.name AS site_name,i.business_date::text,i.inspector,i.kind,i.state, ' +
        "i.details->>'triggerThresholdMm' AS trigger_threshold_mm,w.id AS order_id,w.code AS order_code,w.priority AS order_priority " +
        'FROM inspections i JOIN sites s ON s.id=i.site_id LEFT JOIN work_orders w ON w.source_inspection_id=i.id WHERE i.session_id=$1 AND i.generation=$2'+companyPredicate(current, 's.company_id', 3)+' ORDER BY i.business_date DESC,i.created_at DESC,i.code', [...scope(current), ...companyValues(current)],
      )).rows;
      const measurements = (await c.query<HistoryData['inspections'][number]['measurements'][number] & { inspection_id: string }>(
        'SELECT m.inspection_id,m.point_name,m.thickness_mm::text,m.recorded_by FROM thickness_measurements m JOIN inspections i ON i.session_id=m.session_id AND i.generation=m.generation AND i.id=m.inspection_id JOIN sites s ON s.session_id=i.session_id AND s.generation=i.generation AND s.id=i.site_id WHERE m.session_id=$1 AND m.generation=$2 AND m.inspection_id IS NOT NULL'+companyPredicate(current, 's.company_id', 3)+' ORDER BY m.received_at,m.id', [...scope(current), ...companyValues(current)],
      )).rows;
      const measurementsByInspection = new Map<string, typeof measurements>();
      for (const row of measurements) {
        const list = measurementsByInspection.get(row.inspection_id) ?? [];
        list.push(row);
        measurementsByInspection.set(row.inspection_id, list);
      }
      const postingAccess = orderScope(current, 'w', 's', 3);
      const postings = (await c.query<HistoryData['postings'][number]>(
        'SELECT p.id,p.report_id,p.sequence,p.state,p.location,p.recorder,p.created_at FROM posting_supplements p JOIN report_versions r ON r.session_id=p.session_id AND r.generation=p.generation AND r.id=p.report_id JOIN work_orders w ON w.session_id=r.session_id AND w.generation=r.generation AND w.id=r.work_order_id JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id WHERE p.session_id=$1 AND p.generation=$2'+postingAccess.sql+' ORDER BY p.created_at DESC,p.sequence DESC', [...scope(current), ...postingAccess.values],
      )).rows;
      const result: HistoryData = { business_date: scene.business_date, sites, orders, reports, postings,
        inspections: inspections.map(row => {
          const measurements = measurementsByInspection.get(row.id) ?? [];
          const threshold = row.trigger_threshold_mm == null ? null : Number(row.trigger_threshold_mm);
          return { ...row, measurements: measurements.map(({ inspection_id: _id, ...reading }) => reading), trigger_threshold_mm: threshold,
            triggered: row.order_priority === 'high' || (threshold !== null && measurements.some(reading => Number(reading.thickness_mm) >= threshold)) };
        }),
      };
      return result;
    });
  });

  app.get('/api/client/rectifications', async request => {
    const current = await auth(request);
    return transaction(db, async c => {
      const scene = await activeScene(c, current);
      const sites = (await c.query<RectificationData['sites'][number]>('SELECT id,name FROM sites WHERE session_id=$1 AND generation=$2'+companyPredicate(current, 'sites.company_id', 3)+' ORDER BY scenario,name', [...scope(current), ...companyValues(current)])).rows;
      const hazardAccess = orderScope(current, 'w', 's', 3);
      const hazards = (await c.query<RectificationData['hazards'][number]>(
        'SELECT h.id,h.code,w.site_id,s.name AS site_name,w.id AS order_id,w.code AS order_code,h.description,h.level,h.state AS status,h.responsible_party,h.details, ' +
        "coalesce(h.details->>'rectifiedAt',h.details->>'handedOverAt',h.details->>'createdAt') AS updated_at " +
        'FROM hazards h JOIN work_orders w ON w.id=h.work_order_id JOIN sites s ON s.id=w.site_id WHERE h.session_id=$1 AND h.generation=$2'+hazardAccess.sql+' ORDER BY h.code', [...scope(current), ...hazardAccess.values],
      )).rows;
      const acceptanceAccess = orderScope(current, 'w', 's', 3);
      const unresolved = (await c.query(
        "SELECT w.id AS order_id,w.code AS order_code,w.site_id,s.name AS site_name,w.acceptance_result,w.responsible_person AS responsible_party,w.reclean_deadline::text FROM work_orders w JOIN sites s ON s.id=w.site_id WHERE w.session_id=$1 AND w.generation=$2 AND w.acceptance_result IN ('fail','incomplete') AND w.execution_state<>'voided'"+acceptanceAccess.sql+' ORDER BY w.planned_date DESC,w.code', [...scope(current), ...acceptanceAccess.values],
      )).rows;
      const childAccess = orderScope(current, 'w', 's', 3);
      const childRows = (await c.query(
        "SELECT w.id,w.code,w.parent_id,w.acceptance_result,w.execution_state FROM work_orders w JOIN sites s ON s.id=w.site_id WHERE w.session_id=$1 AND w.generation=$2 AND w.parent_id IS NOT NULL AND w.kind='reclean' AND w.execution_state<>'voided'"+childAccess.sql+' ORDER BY w.planned_date DESC,w.created_at DESC,w.id', [...scope(current), ...childAccess.values],
      )).rows;
      const latestAccess = orderScope(current, 'w', 's', 3);
      const latestReports = (await c.query(
        "SELECT DISTINCT ON (r.work_order_id) r.id,r.work_order_id,r.code,r.snapshot->>'deadline' AS deadline FROM report_versions r JOIN work_orders w ON w.session_id=r.session_id AND w.generation=r.generation AND w.id=r.work_order_id JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id WHERE r.session_id=$1 AND r.generation=$2 AND r.status IN ('issued','superseded')"+latestAccess.sql+' ORDER BY r.work_order_id,r.version DESC', [...scope(current), ...latestAccess.values],
      )).rows;
      const reportByOrder = new Map(latestReports.map(row => [row.work_order_id, row]));
      const acceptance = unresolved.map(row => {
        const child = childRows.find(value => value.parent_id === row.order_id);
        const sourceReport = reportByOrder.get(row.order_id);
        const deadline = row.reclean_deadline || sourceReport?.deadline || null;
        let status = row.acceptance_result === 'fail' ? 'reclean_required' : 'reinspection_required';
        if (child?.acceptance_result === 'pass') status = 'reinspection_passed';
        else if (child?.acceptance_result === 'fail') status = 'reclean_failed';
        else if (child?.acceptance_result === 'incomplete') status = 'reinspection_required';
        else if (child && !['pending_assignment', 'assigned'].includes(child.execution_state)) status = 'reclean_in_progress';
        return { order_id: row.order_id, order_code: row.order_code, site_id: row.site_id, site_name: row.site_name,
          result: row.acceptance_result, responsible_party: row.responsible_party, status, deadline,
          overdue: status !== 'reinspection_passed' && !!deadline && deadline < scene.business_date,
          reclean_order_id: child?.id ?? null, reclean_code: child?.code ?? null, source_report_id: sourceReport?.id ?? null,
          source_report_code: sourceReport?.code ?? null, reinspection_result: child?.acceptance_result ?? null };
      });
      const result: RectificationData = { sites, hazards, acceptance };
      return result;
    });
  });

  app.get('/api/consultations/:code', async request => {
    const current = await auth(request);
    const { code } = z.object({ code: contactCode }).parse(request.params);
    return transaction(db, async c => {
      await activeScene(c, current);
      const item = (await c.query<ConsultationProgress>(
        'SELECT code,created_at::text,status,organizer_note,updated_at::text FROM consultation_messages WHERE session_id=$1 AND generation=$2 AND code=$3'+companyPredicate(current, 'consultation_messages.company_id', 4),
        [...scope(current), code, ...companyValues(current)],
      )).rows[0];
      if (!item) throw new AppError(404, 'CONSULTATION', '当前场次没有这条留言');
      return { item };
    });
  });

  app.post('/api/consultations', { config: { rateLimit: { max: 8, timeWindow: '15 minutes' } } }, async request => {
    const current = await auth(request);
    const input = contactInput.parse(request.body);
    if (input.generation !== current.generation) throw new AppError(409, 'GENERATION_CHANGED', '当前场次已更新');
    return transaction(db, async c => {
      await activeScene(c, current);
      const siteId = input.siteId ?? null;
      const orderId = input.workOrderId ?? null;
      let resolvedSiteId = siteId;
      if (orderId) {
        const orderAccess = orderScope(current, 'w', 's', 4);
        const order = (await c.query<{ site_id: string }>(
          'SELECT w.site_id FROM work_orders w JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id WHERE w.session_id=$1 AND w.generation=$2 AND w.id=$3'+orderAccess.sql, [...scope(current), orderId, ...orderAccess.values],
        )).rows[0];
        if (!order) throw new AppError(404, 'ORDER', '当前场次没有这张工单');
        if (siteId && order.site_id !== siteId) throw new AppError(400, 'SITE_ORDER', '所选门店与工单不匹配');
        resolvedSiteId = order.site_id;
      } else if (siteId) {
        const site = await c.query('SELECT id FROM sites WHERE session_id=$1 AND generation=$2 AND id=$3'+companyPredicate(current, 'sites.company_id', 4), [...scope(current), siteId, ...companyValues(current)]);
        if (!site.rowCount) throw new AppError(404, 'SITE', '当前场次没有这个点位');
      }
      const payload = { category: input.category, message: input.message, siteId: resolvedSiteId, workOrderId: orderId, companyId: current.company_id };
      const requestHash = digest(canonical(payload));
      const id = randomUUID();
      const code = 'DEMO-CNS-' + id.replaceAll('-', '').slice(0, 16).toUpperCase();
      const inserted = (await c.query(
        'INSERT INTO consultation_messages(id,session_id,generation,request_id,request_hash,code,category,message,site_id,work_order_id,company_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ' +
        'ON CONFLICT(session_id,generation,request_id) DO NOTHING RETURNING code,created_at',
        [id, ...scope(current), input.requestId, requestHash, code, input.category, input.message, resolvedSiteId, orderId, current.company_id],
      )).rows[0];
      if (inserted) return { receipt: inserted };
      const previous = (await c.query(
        'SELECT code,created_at,request_hash FROM consultation_messages WHERE session_id=$1 AND generation=$2 AND request_id=$3'+companyPredicate(current, 'consultation_messages.company_id', 4), [...scope(current), input.requestId, ...companyValues(current)],
      )).rows[0];
      if (!previous || previous.request_hash !== requestHash) throw new AppError(409, 'REQUEST_ID_REUSED', '本次提交编号已用于其他内容，请重新提交');
      return { receipt: { code: previous.code, created_at: previous.created_at } };
    });
  });

  app.get('/api/organizer/consultations', async request => {
    const current = await auth(request, true);
    return transaction(db, async c => {
      await activeScene(c, current);
      const items = (await c.query(
        'SELECT m.id,m.code,m.category,m.message,m.site_id,m.work_order_id,m.status,m.organizer_note,m.version,m.created_at,m.updated_at,s.name AS site_name,w.code AS order_code ' +
        'FROM consultation_messages m LEFT JOIN sites s ON s.id=m.site_id LEFT JOIN work_orders w ON w.id=m.work_order_id WHERE m.session_id=$1 AND m.generation=$2 ORDER BY CASE m.status WHEN \'received\' THEN 0 WHEN \'accepted\' THEN 1 ELSE 2 END,m.created_at DESC,m.code', scope(current),
      )).rows;
      return { items };
    });
  });

  app.post('/api/organizer/consultations/:id', async request => {
    const current = await auth(request, true);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = contactUpdate.parse(request.body);
    if (input.generation !== current.generation) throw new AppError(409, 'GENERATION_CHANGED', '当前场次已更新');
    return transaction(db, async c => {
      await activeScene(c, current, true);
      const hash = digest(canonical(input));
      const replay = (await c.query(
        'SELECT action,payload_hash,response FROM organizer_requests WHERE session_id=$1 AND generation=$2 AND request_id=$3', [...scope(current), input.requestId],
      )).rows[0];
      if (replay) {
        if (replay.action !== 'consultation-' + id || replay.payload_hash !== hash) throw new AppError(409, 'REQUEST_ID_REUSED', '请求编号已用于其他操作，请刷新后重试');
        return replay.response;
      }
      const previous = (await c.query(
        'SELECT version,status FROM consultation_messages WHERE session_id=$1 AND generation=$2 AND id=$3 FOR UPDATE', [...scope(current), id],
      )).rows[0];
      if (!previous) throw new AppError(404, 'CONSULTATION', '当前场次没有这条留言');
      if (previous.version !== input.expectedVersion) throw new AppError(409, 'VERSION_CONFLICT', '留言已由其他人更新，请刷新后处理');
      if (previous.status === 'resolved' && input.status !== 'resolved') throw new AppError(409, 'STATUS_TRANSITION', '已处理留言不能退回未处理状态');
      const updated = (await c.query(
        'UPDATE consultation_messages SET status=$4,organizer_note=$5,version=version+1,updated_at=now() WHERE session_id=$1 AND generation=$2 AND id=$3 RETURNING id,code,category,message,site_id,work_order_id,status,organizer_note,version,created_at,updated_at',
        [...scope(current), id, input.status, input.note],
      )).rows[0];
      await c.query(
        'INSERT INTO organizer_requests(session_id,generation,request_id,action,payload_hash,response) VALUES($1,$2,$3,$4,$5,$6)',
        [...scope(current), input.requestId, 'consultation-' + id, hash, JSON.stringify({ item: updated })],
      );
      return { item: updated };
    });
  });
}
