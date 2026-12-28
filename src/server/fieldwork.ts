import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import sharp from 'sharp';
import { z } from 'zod';
import { components as componentTemplates, DEMO_RULES, RULE_VERSION, STANDARD, type ReportSnapshot } from '../shared/domain.js';
import type { Config } from './config.js';
import type { Connection, Database } from './db.js';
import { AppError, canonical, decryptToken, digest, encryptToken, token } from './security.js';
import { currentMedia, supersedeMedia } from './media.js';
import { mutateWorkOrder, parseDetails, requireState, type WorkflowOrder } from './workflow.js';
import { companyPredicate, companyValues, orderScope, storePredicate, storeValues, type Auth } from './access.js';

export type FieldworkAuth = Auth;
type Authorize = (request: FastifyRequest) => Promise<FieldworkAuth>;
const idParams = z.object({ id: z.uuid() });
const base = z.object({ requestId: z.uuid(), expectedVersion: z.number().int().positive() });
const tokenValue = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const evidenceRoot = 'evidence';
const scope = (auth: FieldworkAuth) => [auth.session_id, auth.generation];
const partCode = z.enum(['hood', 'baffle', 'water_wheel', 'duct', 'fan', 'purifier', 'photolysis']);
const photoPhase = z.enum(['before', 'process', 'after', 'reinspection']);
const safetySchema = base.extend({
  briefedBy: z.string().trim().min(1).max(80), safetyOfficer: z.string().trim().min(1).max(80),
  siteSupervisor: z.string().trim().min(1).max(80), warningSigns: z.literal(true), combustiblesRemoved: z.literal(true),
  gasPowerIsolated: z.literal(true), fireSystemConfirmed: z.literal(true), extinguisherType: z.string().trim().min(1).max(80),
  extinguisherCount: z.number().int().min(1).max(100), openFlameChecked: z.literal(true),
  fireSystemRemoved: z.boolean().default(false), fireSystemApprovalName: z.string().trim().max(80).default(''),
  fireSystemApprovalMethod: z.string().trim().max(120).default(''), hotWorkRequired: z.boolean().default(false),
  hotWorkPermitNumber: z.string().trim().max(80).default(''), hotWorkApprover: z.string().trim().max(80).default(''),
});
const actionSchema = z.discriminatedUnion('action', [
  base.extend({ action: z.literal('verify_site'), siteToken: tokenValue.optional(), traceCode: tokenValue.optional(), checkedInBy: z.string().trim().min(1).max(80).optional() }),
  safetySchema.extend({ action: z.literal('preflight') }),
  base.extend({ action: z.literal('start_work') }),
  base.extend({ action: z.literal('work_record'), componentCode: partCode, methods: z.array(z.string().trim().min(1).max(80)).min(1).max(12), operatorName: z.string().trim().min(1).max(80), note: z.string().max(1000).default(''), wasteDisposal: z.string().max(500).default('') }),
  base.extend({ action: z.literal('measurement'), componentCode: z.literal('hood'), pointName: z.enum(['集油槽边缘', '导油板下沿']), thicknessMm: z.number().min(0).max(9999).multipleOf(0.01), recordedBy: z.string().trim().min(1).max(80), note: z.string().max(500).default('') }),
  base.extend({ action: z.literal('acceptance'), examiner: z.string().trim().min(1).max(80), checks: z.array(z.object({ componentCode: partCode, kind: z.enum(['visual', 'functional', 'quantitative']), state: z.enum(['tested', 'not_tested', 'not_applicable']), result: z.enum(['pass', 'fail']).nullable(), note: z.string().max(1000).default('') })).min(1).max(60) }),
  base.extend({ action: z.literal('hazard'), mode: z.enum(['create', 'rectified', 'handed_over']), hazardId: z.uuid().optional(), description: z.string().trim().min(2).max(1000).optional(), level: z.enum(['low', 'medium', 'high']).optional(), responsibleParty: z.string().trim().min(1).max(80).optional(), confirmedBy: z.string().trim().max(80).optional(), rectificationNote: z.string().trim().max(1000).optional(), handoverNumber: z.string().trim().max(100).optional(), recipient: z.string().trim().max(80).optional(), attachmentNote: z.string().trim().max(500).optional() }),
  base.extend({ action: z.literal('restoration'), confirmedBy: z.string().trim().min(1).max(80), gasPower: z.literal(true), removedComponents: z.literal(true), fireSystem: z.literal(true), noGasOrPowerReason: z.string().max(200).default('') }),
  base.extend({ action: z.literal('sign'), party: z.enum(['contractor', 'client']), name: z.string().trim().min(1).max(80), refused: z.boolean().default(false), refusalReason: z.string().trim().max(1000).default(''), signatureImage: z.string().regex(/^signatures\/[0-9a-f-]{36}\/g\d+\/[0-9a-f-]{36}\.png$/).optional() }),
]);
const scanSchema = z.object({ siteToken: tokenValue });
const mediaQuerySchema = z.object({
  componentId: z.uuid(), position: z.string().trim().min(1).max(120), phase: photoPhase,
  requestId: z.uuid(), expectedVersion: z.coerce.number().int().positive(), capturedBy: z.string().trim().min(1).max(80),
  functionalSafetyConfirmed: z.enum(['true', 'false']).default('false'),
});

function isFunctionalPosition(componentCode: string, position: string) {
  const template = componentTemplates.find(row => row.code === componentCode);
  return template?.functional.some(candidate => candidate === position) ?? false;
}

export async function stableOrderSnapshot(connection: Connection, order: WorkflowOrder) {
  const orderData = (await connection.query<{ code: string; kind: string; planned_date: string; reclean_deadline: string | null }>(
    'SELECT code,kind,planned_date::text,reclean_deadline::text FROM work_orders WHERE session_id=$1 AND generation=$2 AND id=$3',
    [order.session_id, order.generation, order.id],
  )).rows[0];
  const site = (await connection.query<{ name: string; address: string; client_name: string }>(
    'SELECT s.name,s.address,c.name AS client_name FROM sites s JOIN clients c ON c.id=s.client_id WHERE s.session_id=$1 AND s.generation=$2 AND s.id=$3',
    [order.session_id, order.generation, order.site_id],
  )).rows[0];
  const company = (await connection.query<{ name: string }>(
    'SELECT c.name FROM sites s JOIN companies c ON c.session_id=s.session_id AND c.generation=s.generation AND c.id=s.company_id WHERE s.session_id=$1 AND s.generation=$2 AND s.id=$3',
    [order.session_id, order.generation, order.site_id],
  )).rows[0];
  const safety = (await connection.query('SELECT details FROM safety_checklists WHERE session_id=$1 AND generation=$2 AND work_order_id=$3', [order.session_id, order.generation, order.id])).rows;
  const measurements = (await connection.query(
    'SELECT point_name,thickness_mm,recorded_by,details FROM thickness_measurements WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 ORDER BY point_name,received_at,id',
    [order.session_id, order.generation, order.id],
  )).rows;
  const records = (await connection.query(
    'SELECT c.code,c.name,w.methods,w.operator_name,w.details FROM work_records w JOIN components c ON c.id=w.component_id WHERE w.session_id=$1 AND w.generation=$2 AND w.work_order_id=$3 ORDER BY c.code',
    [order.session_id, order.generation, order.id],
  )).rows;
  const checks = (await connection.query(
    'SELECT c.code,c.name,a.kind,a.state,a.result,a.details FROM acceptance_checks a JOIN components c ON c.id=a.component_id WHERE a.session_id=$1 AND a.generation=$2 AND a.work_order_id=$3 ORDER BY c.code,a.kind',
    [order.session_id, order.generation, order.id],
  )).rows;
  const hazards = (await connection.query(
    'SELECT code,description,level,state,responsible_party,details FROM hazards WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 ORDER BY code',
    [order.session_id, order.generation, order.id],
  )).rows;
  const restoration = (await connection.query(
    'SELECT confirmed_by,confirmed_at,details FROM restorations WHERE session_id=$1 AND generation=$2 AND work_order_id=$3',
    [order.session_id, order.generation, order.id],
  )).rows;
  const media = (await connection.query<{ id: string; code: string; component_code: string; component: string; position: string; phase: string; source: string; sha256: string; derived_sha256: string }>(
    'SELECT m.id,m.code,c.code AS component_code,c.name AS component,m.position,m.phase,m.source,m.sha256,m.derived_sha256 FROM media_evidence m JOIN components c ON c.id=m.component_id WHERE m.session_id=$1 AND m.generation=$2 AND m.work_order_id=$3 AND '+currentMedia('m')+' ORDER BY c.code,m.position,m.phase,m.code',
    [order.session_id, order.generation, order.id],
  )).rows;
  const fieldwork = {
    safetyChecklist: safety[0] ? parseDetails(safety[0].details) : null,
    measurements: measurements.map(row => ({
      point_name: row.point_name,
      thickness_mm: String(row.thickness_mm),
      recorded_by: row.recorded_by,
      details: parseDetails(row.details),
    })),
    workRecords: records.map(row => ({
      code: row.code,
      name: row.name,
      methods: Array.isArray(row.methods) ? row.methods : [],
      operator_name: row.operator_name,
      details: parseDetails(row.details),
    })),
    acceptanceChecks: checks.map(row => ({
      code: row.code,
      name: row.name,
      kind: row.kind,
      state: row.state,
      result: row.result,
      details: parseDetails(row.details),
    })),
    hazards: hazards.map(row => ({
      code: row.code,
      description: row.description,
      level: row.level,
      state: row.state,
      responsible_party: row.responsible_party,
      details: parseDetails(row.details),
    })),
    restoration: restoration[0] ? {
      confirmed_by: restoration[0].confirmed_by,
      confirmed_at: restoration[0].confirmed_at,
      details: parseDetails(restoration[0].details),
    } : null,
  };
  const stable = {
    workOrder: { code: orderData?.code, kind: orderData?.kind, priority: order.priority, businessDate: order.business_date, acceptanceResult: order.acceptance_result },
    site,
    company: company?.name ?? '',
    fieldwork,
    media,
  };
  return { stable, orderData, site, company, media, fieldwork };
}

async function componentForOrder(connection: Connection, order: WorkflowOrder, componentCode: string) {
  const component = (await connection.query<{ id: string; applicability: string; name: string }>(
    'SELECT id,applicability,name FROM components WHERE session_id=$1 AND generation=$2 AND site_id=$3 AND code=$4',
    [order.session_id, order.generation, order.site_id, componentCode],
  )).rows[0];
  if (!component) throw new AppError(400, 'COMPONENT', '工单点位没有该设备部件');
  if (component.applicability !== 'applicable') throw new AppError(400, 'COMPONENT_NOT_APPLICABLE', '该部件已标记为不适用');
  return component;
}

function requireSiteVerified(connection: Connection, order: WorkflowOrder) {
  return connection.query(
    'SELECT work_order_id FROM site_verifications WHERE session_id=$1 AND generation=$2 AND work_order_id=$3',
    [order.session_id, order.generation, order.id],
  ).then(result => {
    if (!result.rowCount) throw new AppError(409, 'SITE_NOT_VERIFIED', '请先核对点位二维码');
  });
}

// 按当前身份可见的工单：公司范围内，门店负责人再限定到本店。
function orderForActor(db: Database, current: FieldworkAuth, orderId: string) {
  const scope = orderScope(current, 'w', 's', 4);
  return db.query(
    'SELECT w.id FROM work_orders w JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id ' +
    'WHERE w.session_id=$1 AND w.generation=$2 AND w.id=$3' + scope.sql,
    [current.session_id, current.generation, orderId, ...scope.values],
  );
}

function actorText(current: FieldworkAuth) {
  return [current.account_role ?? current.role, current.account_id ?? current.actor].join(':');
}

// 已被签署记录引用的手写签名图片路径；登录接口和匿名门店码只读镜像共用。
export async function signatureImageFileFor(db: Database, config: Config, current: FieldworkAuth, params: { id: string; session: string; generation: number; image: string }) {
  const key = `signatures/${params.session}/g${params.generation}/${params.image}.png`;
  const order = (await orderForActor(db, current, params.id)).rows[0];
  if (!order) throw new AppError(404, 'ORDER', '当前场次没有这张工单');
  const signature = (await db.query(
    'SELECT 1 FROM signatures WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 AND details->>\'signatureImage\'=$4',
    [current.session_id, current.generation, params.id, key],
  )).rows[0];
  if (!signature) throw new AppError(404, 'SIGNATURE_IMAGE', '未找到签名图片');
  const file = resolve(join(config.DATA_DIR, key));
  await access(file).catch(() => { throw new AppError(404, 'SIGNATURE_IMAGE', '签名图片暂不可用'); });
  return file;
}

// 门店负责人只允许以委托方身份签署本店工单，其余现场操作需要施工人员（或组织者）身份。
function requireFieldworkActor(current: FieldworkAuth, action: string, payload: object) {
  const party = 'party' in payload ? payload.party : undefined;
  if (current.actor === 'store') {
    if (action !== 'sign' || party !== 'client') throw new AppError(403, 'STORE_ROLE', '门店负责人身份只能确认验收，其他操作请切换为施工人员');
    return;
  }
  if (current.role === 'participant' && current.actor !== 'staff') throw new AppError(403, 'STAFF_ROLE', '该操作需要施工人员身份');
}

export async function registerFieldwork(app: FastifyInstance, db: Database, config: Config, authorize: Authorize) {
  for (const mime of ['image/jpeg', 'image/png', 'image/webp']) {
    app.addContentTypeParser(mime, { parseAs: 'buffer', bodyLimit: 8 * 1024 * 1024 }, (_request, body, done) => done(null, body));
  }

  app.get('/api/sites/:id/qr', async request => {
    const current = await authorize(request);
    const { id } = idParams.parse(request.params);
    const site = (await db.query<{ id: string; name: string; address: string; qr_token_ciphertext: string }>(
      'SELECT id,name,address,qr_token_ciphertext FROM sites WHERE session_id=$1 AND generation=$2 AND id=$3'+companyPredicate(current, 'sites.company_id', 4), [...scope(current), id, ...companyValues(current)],
    )).rows[0];
    if (!site?.qr_token_ciphertext) throw new AppError(404, 'SITE', '当前场次没有该点位');
    const siteToken = decryptToken(site.qr_token_ciphertext, config.DOCUMENT_TOKEN_KEY);
    const scanUrl = new URL('/scan#' + siteToken, config.APP_BASE_URL).toString();
    return { site: { id: site.id, name: site.name, address: site.address }, image: await QRCode.toDataURL(scanUrl, { width: 320, margin: 2 }), scanUrl };
  });

  app.post('/api/site-scan', async request => {
    const current = await authorize(request);
    const input = scanSchema.parse(request.body);
    const site = (await db.query<{ id: string; code: string; name: string; address: string; manager: string; cleaning_scope: string; last_pass_date: string | null }>(
      'SELECT id,code,name,address,manager,cleaning_scope,last_pass_date::text FROM sites WHERE session_id=$1 AND generation=$2 AND qr_token_hash=$3'+companyPredicate(current, 'sites.company_id', 4),
      [...scope(current), digest(input.siteToken), ...companyValues(current)],
    )).rows[0];
    if (!site) throw new AppError(404, 'SITE_QR', '二维码无效或已过期');
    const scanAccess = orderScope(current, 'w', 's', 4);
    const orders = (await db.query(
      "SELECT w.id,w.code,w.version,w.execution_state,w.priority FROM work_orders w JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id WHERE w.session_id=$1 AND w.generation=$2 AND w.site_id=$3 AND w.execution_state IN ('assigned','preflight','in_progress','pending_acceptance','pending_restoration','pending_signature')"+scanAccess.sql+' ORDER BY w.planned_date,w.code',
      [...scope(current), site.id, ...scanAccess.values],
    )).rows;
    const result = (await db.query<{ business_date: string; result: string; signature_state: string }>(
      "SELECT r.snapshot->>'businessDate' AS business_date,r.snapshot->>'result' AS result,r.snapshot->>'signatureState' AS signature_state " +
      "FROM report_versions r JOIN work_orders w ON w.session_id=r.session_id AND w.generation=r.generation AND w.id=r.work_order_id JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id WHERE r.session_id=$1 AND r.generation=$2 AND w.site_id=$3 AND r.status='issued'"+scanAccess.sql+" ORDER BY r.snapshot->>'businessDate' DESC,r.created_at DESC,r.version DESC LIMIT 1", [...scope(current), site.id, ...scanAccess.values],
    )).rows[0];
    const { last_pass_date, ...siteDetails } = site;
    return { site: siteDetails, orders, recent: {
      cleaning_date: [last_pass_date, result?.business_date].filter(Boolean).sort().at(-1) ?? null,
      acceptance_result: result?.result ?? null,
      signature_state: result?.signature_state ?? null,
    } };
  });

  const signatureKey = /^signatures\/[0-9a-f-]{36}\/g\d+\/[0-9a-f-]{36}\.png$/;
  // 手写签名图片：施工人员和本店门店负责人均可上传，签署时在 sign 操作中引用。
  app.post('/api/work-orders/:id/signature-image', { bodyLimit: 256 * 1024 }, async request => {
    const current = await authorize(request);
    if (current.role === 'participant' && current.actor !== 'staff' && current.actor !== 'store') throw new AppError(403, 'ROLE', '当前身份不能签署');
    const { id } = idParams.parse(request.params);
    const source = request.body;
    if (!Buffer.isBuffer(source)) throw new AppError(400, 'IMAGE_REQUIRED', '请先书写签名');
    const order = (await orderForActor(db, current, id)).rows[0];
    if (!order) throw new AppError(404, 'ORDER', '当前场次没有这张工单');
    let normalized: Buffer;
    try {
      normalized = await sharp(source, { limitInputPixels: 4_000_000 }).png().toBuffer();
    } catch {
      throw new AppError(400, 'IMAGE_INVALID', '签名图片无法读取，请重新书写');
    }
    const key = 'signatures/' + current.session_id + '/g' + current.generation + '/' + randomUUID() + '.png';
    const directory = join(config.DATA_DIR, 'signatures', current.session_id, 'g' + current.generation);
    await mkdir(directory, { recursive: true });
    await writeFile(join(config.DATA_DIR, key), normalized, { flag: 'wx' });
    await db.query('INSERT INTO signature_uploads(storage_key,session_id,generation,work_order_id,account_id,actor) VALUES($1,$2,$3,$4,$5,$6)', [key, current.session_id, current.generation, id, current.account_id, current.account_role ?? current.actor]);
    return { key };
  });
  app.get('/api/work-orders/:id/signature-image/:session/:generation/:image', async (request, reply) => {
    const current = await authorize(request);
    const file = await signatureImageFileFor(db, config, current, idParams.extend({ session: z.uuid(), generation: z.coerce.number().int().positive(), image: z.uuid() }).parse(request.params));
    return reply.type('image/png').send(createReadStream(file));
  });

  app.post('/api/work-orders/:id/actions/:action', async request => {
    const current = await authorize(request);
    const { id } = idParams.parse(request.params);
    const operation = actionSchema.parse({ ...(request.body as object), action: (request.params as { action: string }).action });
    const { action: actionName, requestId, expectedVersion, ...payload } = operation;
    requireFieldworkActor(current, actionName, operation);
    const result = await mutateWorkOrder(db, {
      sessionId: current.session_id, generation: current.generation, orderId: id, companyId: current.company_id,
      traceSiteId: current.actor === 'store' ? current.store_trace_site_id : null,
      auth: current, requestId, expectedVersion, action: actionName, payload,
    }, async (connection, order) => {
      if (operation.action === 'verify_site') {
        requireState(order, ['assigned']);
        if (!operation.traceCode && !operation.siteToken) throw new AppError(400, 'SITE_TOKEN', '需要点位二维码或门店长期码');
        if (operation.traceCode) {
          // 用长期门店码签到：门店必须与工单一致，记录门店码编号和签到人。
          const code = (await connection.query<{ id: string; trace_site_id: string }>(
            "SELECT id,trace_site_id FROM site_trace_codes WHERE status='active' AND token_hash=$1", [digest(operation.traceCode)],
          )).rows[0];
          const orderSite = (await connection.query<{ trace_site_id: string }>(
            'SELECT trace_site_id FROM sites WHERE session_id=$1 AND generation=$2 AND id=$3', [order.session_id, order.generation, order.site_id],
          )).rows[0];
          if (!code || !orderSite || code.trace_site_id !== orderSite.trace_site_id) throw new AppError(400, 'WRONG_SITE', '门店二维码与当前工单不一致');
          if (!operation.checkedInBy) throw new AppError(400, 'CHECKIN_NAME', '请填写签到人姓名');
          await connection.query(
            'INSERT INTO site_verifications(work_order_id,session_id,generation,site_id,request_id,trace_code_id,checked_in_by) VALUES($1,$2,$3,$4,$5,$6,$7)',
            [order.id, order.session_id, order.generation, order.site_id, operation.requestId, code.id, operation.checkedInBy],
          );
          await connection.query("UPDATE work_orders SET execution_state='preflight' WHERE id=$1", [order.id]);
          return { ok: true, executionState: 'preflight', checkin: { traceCodeId: code.id, checkedInBy: operation.checkedInBy } };
        }
        const site = (await connection.query<{ qr_token_hash: string }>(
          'SELECT qr_token_hash FROM sites WHERE session_id=$1 AND generation=$2 AND id=$3', [order.session_id, order.generation, order.site_id],
        )).rows[0];
        if (!site || site.qr_token_hash !== digest(operation.siteToken ?? '')) throw new AppError(400, 'WRONG_SITE', '扫码点位与当前工单不一致');
        await connection.query('INSERT INTO site_verifications(work_order_id,session_id,generation,site_id,request_id) VALUES($1,$2,$3,$4,$5)', [order.id, order.session_id, order.generation, order.site_id, operation.requestId]);
        await connection.query("UPDATE work_orders SET execution_state='preflight' WHERE id=$1", [order.id]);
        return { ok: true, executionState: 'preflight' };
      }

      if (operation.action === 'preflight') {
        requireState(order, ['preflight']);
        await requireSiteVerified(connection, order);
        if (operation.fireSystemRemoved && (!operation.fireSystemApprovalName || !operation.fireSystemApprovalMethod)) throw new AppError(400, 'FIRE_SYSTEM_APPROVAL', '灭火装置拆除或遮挡需要记录批准人和批准方式');
        if (operation.hotWorkRequired && (!operation.hotWorkPermitNumber || !operation.hotWorkApprover)) throw new AppError(400, 'HOT_WORK_APPROVAL', '动火作业需要审批单号和批准人');
        const details = { ...payload, capturedAt: new Date().toISOString(), isDemo: true };
        await connection.query(
          'INSERT INTO safety_checklists(work_order_id,session_id,generation,details) VALUES($1,$2,$3,$4) ON CONFLICT(work_order_id) DO UPDATE SET details=EXCLUDED.details',
          [order.id, order.session_id, order.generation, JSON.stringify(details)],
        );
        return { ok: true, checklist: details };
      }

      if (operation.action === 'start_work') {
        requireState(order, ['preflight']);
        await requireSiteVerified(connection, order);
        const checklist = (await connection.query('SELECT details FROM safety_checklists WHERE session_id=$1 AND generation=$2 AND work_order_id=$3', [order.session_id, order.generation, order.id])).rows[0];
        if (!checklist) throw new AppError(409, 'PREFLIGHT_REQUIRED', '请先完成开工安全清单');
        await connection.query("UPDATE work_orders SET execution_state='in_progress' WHERE id=$1", [order.id]);
        return { ok: true, executionState: 'in_progress' };
      }

      if (operation.action === 'work_record') {
        requireState(order, ['in_progress']);
        const component = await componentForOrder(connection, order, operation.componentCode);
        await connection.query(
          'INSERT INTO work_records(id,session_id,generation,work_order_id,component_id,methods,operator_name,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(session_id,generation,work_order_id,component_id) DO UPDATE SET methods=EXCLUDED.methods,operator_name=EXCLUDED.operator_name,details=EXCLUDED.details',
          [randomUUID(), order.session_id, order.generation, order.id, component.id, operation.methods, operation.operatorName, JSON.stringify({ note: operation.note, wasteDisposal: operation.wasteDisposal, businessDate: order.business_date, recordedAt: new Date().toISOString() })],
        );
        return { ok: true, component: component.name };
      }

      if (operation.action === 'measurement') {
        requireState(order, ['assigned', 'preflight', 'in_progress']);
        await requireSiteVerified(connection, order);
        const component = await componentForOrder(connection, order, 'hood');
        const measuredAt = new Date().toISOString();
        await connection.query(
          'INSERT INTO thickness_measurements(id,session_id,generation,work_order_id,component_id,point_name,thickness_mm,business_date,recorded_by,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
          [randomUUID(), order.session_id, order.generation, order.id, component.id, operation.pointName, operation.thicknessMm, order.business_date, operation.recordedBy, JSON.stringify({ note: operation.note, receivedAt: measuredAt, triggerThresholdMm: DEMO_RULES.thicknessTriggerMm, triggered: operation.thicknessMm >= DEMO_RULES.thicknessTriggerMm })],
        );
        if (operation.thicknessMm >= DEMO_RULES.thicknessTriggerMm) await connection.query("UPDATE work_orders SET priority='high' WHERE id=$1", [order.id]);
        return { ok: true, triggered: operation.thicknessMm >= DEMO_RULES.thicknessTriggerMm, measuredAt };
      }

      if (operation.action === 'acceptance') {
        requireState(order, ['in_progress']);
        const applicable = (await connection.query<{ id: string; code: string }>(
          "SELECT id,code FROM components WHERE session_id=$1 AND generation=$2 AND site_id=$3 AND applicability='applicable' ORDER BY code", [order.session_id, order.generation, order.site_id],
        )).rows;
        const workRecords = (await connection.query('SELECT component_id FROM work_records WHERE session_id=$1 AND generation=$2 AND work_order_id=$3', [order.session_id, order.generation, order.id])).rows;
        const recorded = new Set(workRecords.map(row => row.component_id));
        if (applicable.some(row => !recorded.has(row.id))) throw new AppError(409, 'WORK_INCOMPLETE', '请先为每个适用部件保存作业记录');
        const media = (await connection.query<{ component_id: string; position: string; phase: string }>(
          'SELECT component_id,position,phase FROM media_evidence WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 AND '+currentMedia(), [order.session_id, order.generation, order.id],
        )).rows;
        for (const component of applicable) {
          const staticBefore = new Set(media.filter(row => row.component_id === component.id && row.phase === 'before' && !isFunctionalPosition(component.code, row.position)).map(row => row.position));
          if (![...staticBefore].some(position => media.some(row => row.component_id === component.id && row.phase === 'after' && row.position === position))) {
            throw new AppError(409, 'EVIDENCE_PAIR_REQUIRED', `「${component.code}」至少需要同一静态机位的清洗前、清洗后照片`);
          }
        }
        const previousAcceptance = await connection.query(
          'SELECT 1 FROM acceptance_history WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 LIMIT 1', [order.session_id, order.generation, order.id],
        );
        if (!previousAcceptance.rowCount) {
          const baseline = (await connection.query<{ result: string; checks: unknown }>(
            'SELECT $4::text AS result,coalesce(jsonb_agg(jsonb_build_object(\'componentId\',a.component_id,\'kind\',a.kind,\'state\',a.state,\'result\',a.result,\'details\',a.details) ORDER BY a.component_id,a.kind) FILTER (WHERE a.id IS NOT NULL),\'[]\'::jsonb) AS checks FROM work_orders w LEFT JOIN acceptance_checks a ON a.session_id=w.session_id AND a.generation=w.generation AND a.work_order_id=w.id WHERE w.session_id=$1 AND w.generation=$2 AND w.id=$3 GROUP BY w.acceptance_result',
            [order.session_id, order.generation, order.id, order.acceptance_result],
          )).rows[0]!;
          await connection.query("INSERT INTO acceptance_history(id,session_id,generation,work_order_id,event_type,result,checks,recorded_by) VALUES($1,$2,$3,$4,'baseline',$5,$6,$7)", [randomUUID(), order.session_id, order.generation, order.id, baseline.result, JSON.stringify(baseline.checks), '系统基线']);
        }
        const applicableByCode = new Map(applicable.map(row => [row.code, row]));
        const submittedKeys = new Set<string>();
        for (const row of operation.checks) {
          const component = applicableByCode.get(row.componentCode);
          if (!component) throw new AppError(400, 'CHECK_COMPONENT', '验收项目必须关联适用部件');
          const template = componentTemplates.find(item => item.code === row.componentCode)!;
          const supportsFunction = template.functional.length > 0;
          if (row.kind === 'functional' && !supportsFunction && row.state !== 'not_applicable') {
            throw new AppError(400, 'CHECK_KIND', '该部件没有功能运行验收项目');
          }
          if (row.kind !== 'functional' && row.state === 'not_applicable') throw new AppError(400, 'CHECK_STATE', '外观与定量项目不能标记为不适用');
          if (row.kind === 'functional' && supportsFunction && row.state === 'not_applicable') throw new AppError(400, 'CHECK_STATE', '该部件有功能运行验收项目，不能标记为不适用');
          if (row.state === 'tested' && row.result === null) throw new AppError(400, 'CHECK_RESULT_REQUIRED', '已检测的验收项目必须填写结论');
          if (row.state !== 'tested' && row.result !== null) throw new AppError(400, 'CHECK_RESULT_UNEXPECTED', '未检测或不适用项目不能填写验收结论');
          const key = `${row.componentCode}:${row.kind}`;
          if (submittedKeys.has(key)) throw new AppError(400, 'CHECK_DUPLICATE', '同一验收项目不能重复提交');
          submittedKeys.add(key);
          await connection.query(
            'INSERT INTO acceptance_checks(id,session_id,generation,work_order_id,component_id,kind,state,result,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(session_id,generation,work_order_id,component_id,kind) DO UPDATE SET state=EXCLUDED.state,result=EXCLUDED.result,details=EXCLUDED.details',
            [randomUUID(), order.session_id, order.generation, order.id, component.id, row.kind, row.state, row.state === 'tested' ? row.result : row.state === 'not_tested' ? 'incomplete' : 'pending', JSON.stringify({ note: row.note, examiner: operation.examiner, recordedAt: new Date().toISOString() })],
          );
        }
        const savedChecks = (await connection.query<{ code: string; kind: string; state: string; result: string }>(
          'SELECT c.code,a.kind,a.state,a.result FROM acceptance_checks a JOIN components c ON c.id=a.component_id WHERE a.session_id=$1 AND a.generation=$2 AND a.work_order_id=$3',
          [order.session_id, order.generation, order.id],
        )).rows;
        let fail = false;
        let incomplete = false;
        for (const component of applicable) {
          const template = componentTemplates.find(row => row.code === component.code)!;
          const requiredKinds = template.functional.length ? ['visual', 'functional', 'quantitative'] : ['visual', 'quantitative'];
          for (const kind of requiredKinds) {
            const row = savedChecks.find(check => check.code === component.code && check.kind === kind);
            if (!row || row.state === 'not_tested' || row.result === 'incomplete' || (kind !== 'functional' && row.state === 'not_applicable')) incomplete = true;
            if (row?.result === 'fail') fail = true;
          }
        }
        const result = fail ? 'fail' : incomplete ? 'incomplete' : 'pass';
        const nextState = result === 'incomplete' ? 'in_progress' : 'pending_restoration';
        await connection.query('UPDATE work_orders SET acceptance_result=$2,execution_state=$3 WHERE id=$1', [order.id, result, nextState]);
        await connection.query(
          "INSERT INTO acceptance_history(id,session_id,generation,work_order_id,request_id,event_type,result,checks,recorded_by) VALUES($1,$2,$3,$4,$5,'assessment',$6,$7,$8)",
          [randomUUID(), order.session_id, order.generation, order.id, operation.requestId, result, JSON.stringify(operation.checks), operation.examiner],
        );
        return { ok: true, acceptanceResult: result, executionState: nextState };
      }

      if (operation.action === 'hazard') {
        requireState(order, ['in_progress', 'pending_restoration']);
        if (operation.mode === 'create') {
          if (!operation.description || !operation.level || !operation.responsibleParty) throw new AppError(400, 'HAZARD_FIELDS', '新增隐患需要描述、等级和责任方');
          const hazardId = randomUUID();
          const code = 'DEMO-HZD-' + hazardId.replaceAll('-', '').slice(0, 12).toUpperCase();
          await connection.query('INSERT INTO hazards(id,session_id,generation,work_order_id,code,description,level,state,responsible_party,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [hazardId, order.session_id, order.generation, order.id, code, operation.description, operation.level, 'open', operation.responsibleParty, JSON.stringify({ createdAt: new Date().toISOString() })]);
          await connection.query("INSERT INTO hazard_history(id,session_id,generation,work_order_id,hazard_id,event_type,state,details,actor) VALUES($1,$2,$3,$4,$5,'created','open',$6,$7)", [randomUUID(), order.session_id, order.generation, order.id, hazardId, JSON.stringify({ description: operation.description, level: operation.level, responsibleParty: operation.responsibleParty }), actorText(current)]);
          return { ok: true, code, state: 'open' };
        }
        if (!operation.hazardId) throw new AppError(400, 'HAZARD_ID', '请选择需要处理的隐患');
        const hazard = (await connection.query<{ state: string; details: unknown }>('SELECT state,details FROM hazards WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 AND id=$4 FOR UPDATE', [order.session_id, order.generation, order.id, operation.hazardId])).rows[0];
        if (!hazard) throw new AppError(404, 'HAZARD', '没有找到该隐患');
        const priorHistory = await connection.query('SELECT 1 FROM hazard_history WHERE session_id=$1 AND generation=$2 AND hazard_id=$3 LIMIT 1', [order.session_id, order.generation, operation.hazardId]);
        if (!priorHistory.rowCount) {
          await connection.query("INSERT INTO hazard_history(id,session_id,generation,work_order_id,hazard_id,event_type,state,details,actor) VALUES($1,$2,$3,$4,$5,'baseline',$6,$7,'系统基线')", [randomUUID(), order.session_id, order.generation, order.id, operation.hazardId, hazard.state, JSON.stringify(parseDetails(hazard.details))]);
        }
        if (operation.mode === 'rectified') {
          if (!operation.confirmedBy || !operation.rectificationNote) throw new AppError(400, 'RECTIFICATION_FIELDS', '现场整改需要确认人和处理说明');
          const details = { ...parseDetails(hazard.details), rectifiedAt: new Date().toISOString(), confirmedBy: operation.confirmedBy, rectificationNote: operation.rectificationNote };
          await connection.query("UPDATE hazards SET state='rectified',details=$2 WHERE id=$1", [operation.hazardId, JSON.stringify(details)]);
          await connection.query("INSERT INTO hazard_history(id,session_id,generation,work_order_id,hazard_id,event_type,previous_state,state,details,actor) VALUES($1,$2,$3,$4,$5,'state_changed',$6,'rectified',$7,$8)", [randomUUID(), order.session_id, order.generation, order.id, operation.hazardId, hazard.state, JSON.stringify({ confirmedBy: operation.confirmedBy, rectificationNote: operation.rectificationNote }), actorText(current)]);
          return { ok: true, state: 'rectified' };
        }
        if (!operation.handoverNumber || !operation.recipient) throw new AppError(400, 'HANDOVER_FIELDS', '书面移交需要移交单编号和接收人');
        const details = { ...parseDetails(hazard.details), handoverNumber: operation.handoverNumber, recipient: operation.recipient, attachmentNote: operation.attachmentNote ?? '', handedOverAt: new Date().toISOString() };
        await connection.query("UPDATE hazards SET state='handed_over',details=$2 WHERE id=$1", [operation.hazardId, JSON.stringify(details)]);
        await connection.query("INSERT INTO hazard_history(id,session_id,generation,work_order_id,hazard_id,event_type,previous_state,state,details,actor) VALUES($1,$2,$3,$4,$5,'state_changed',$6,'handed_over',$7,$8)", [randomUUID(), order.session_id, order.generation, order.id, operation.hazardId, hazard.state, JSON.stringify({ handoverNumber: operation.handoverNumber, recipient: operation.recipient, attachmentNote: operation.attachmentNote ?? '' }), actorText(current)]);
        return { ok: true, state: 'handed_over', handedOverAt: details.handedOverAt };
      }

      if (operation.action === 'restoration') {
        requireState(order, ['pending_restoration']);
        const open = (await connection.query("SELECT id FROM hazards WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 AND state='open'", [order.session_id, order.generation, order.id])).rowCount;
        if (open) throw new AppError(409, 'HAZARDS_OPEN', '请先完成现场整改或书面移交');
        const confirmedAt = new Date().toISOString();
        const details = { gasPower: operation.gasPower, removedComponents: operation.removedComponents, fireSystem: operation.fireSystem, noGasOrPowerReason: operation.noGasOrPowerReason, isDemo: true };
        await connection.query('INSERT INTO restorations(work_order_id,session_id,generation,confirmed_by,confirmed_at,details) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(work_order_id) DO UPDATE SET confirmed_by=EXCLUDED.confirmed_by,confirmed_at=EXCLUDED.confirmed_at,details=EXCLUDED.details', [order.id, order.session_id, order.generation, operation.confirmedBy, confirmedAt, JSON.stringify(details)]);
        await connection.query("UPDATE work_orders SET execution_state='pending_signature' WHERE id=$1", [order.id]);
        return { ok: true, confirmedAt };
      }

      if (operation.action === 'sign') {
        requireState(order, ['pending_signature']);
        const restoration = (await connection.query('SELECT work_order_id FROM restorations WHERE session_id=$1 AND generation=$2 AND work_order_id=$3', [order.session_id, order.generation, order.id])).rows[0];
        if (!restoration) throw new AppError(409, 'RESTORATION_REQUIRED', '完成恢复确认后才能签署');
        const existing = (await connection.query<{ party: string }>(
          'SELECT party FROM signatures WHERE session_id=$1 AND generation=$2 AND work_order_id=$3', [order.session_id, order.generation, order.id],
        )).rows;
        if (existing.some(row => row.party === operation.party)) throw new AppError(409, 'ALREADY_SIGNED', '该方已完成签署，不能重复提交');
        const contractor = existing.find(row => row.party === 'contractor');
        if (operation.party === 'client' && !contractor) throw new AppError(409, 'CONTRACTOR_SIGNATURE_REQUIRED', '清洗方先签署后，委托方才能确认或拒签');
        if (operation.refused && (!operation.refusalReason || operation.party !== 'client')) throw new AppError(400, 'REFUSAL_REASON', '委托方拒签必须记录原因');
        if (!operation.refused && operation.refusalReason) throw new AppError(400, 'REFUSAL_REASON', '未拒签时不应填写拒签原因');

        const snapshotData = await stableOrderSnapshot(connection, order);
        const snapshotHash = digest(canonical(snapshotData.stable));
        const state = operation.refused ? 'refused' : 'signed';
        const signedAt = new Date().toISOString();
        // 手写签名图片：只接受本代次已上传的签名文件，签署后随签署记录保存。
        let signatureImage: string | null = null;
        if (operation.signatureImage) {
          if (!operation.signatureImage.includes('/g' + order.generation + '/')) throw new AppError(400, 'SIGNATURE_IMAGE', '签名图片已失效，请重新书写');
          const upload = (await connection.query<{ account_id: string | null }>(
            'SELECT account_id FROM signature_uploads WHERE storage_key=$1 AND session_id=$2 AND generation=$3 AND work_order_id=$4',
            [operation.signatureImage, order.session_id, order.generation, order.id],
          )).rows[0];
          if (!upload || upload.account_id !== current.account_id) throw new AppError(400, 'SIGNATURE_IMAGE', '签名图片不属于当前工单或登录身份，请重新书写');
          const file = join(config.DATA_DIR, operation.signatureImage);
          await access(file).catch(() => { throw new AppError(400, 'SIGNATURE_IMAGE', '签名图片已失效，请重新书写'); });
          signatureImage = operation.signatureImage;
        }
        await connection.query(
          'INSERT INTO signatures(id,session_id,generation,work_order_id,party,name,state,snapshot_hash,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [randomUUID(), order.session_id, order.generation, order.id, operation.party, operation.name, state, snapshotHash, JSON.stringify({ refused: operation.refused, reason: operation.refusalReason, signedAt, signatureImage, isDemo: true })],
        );
        const signatureState = operation.refused ? 'client_refused' : operation.party === 'contractor' ? 'contractor_signed' : 'both_signed';
        await connection.query('UPDATE work_orders SET signature_state=$2 WHERE id=$1', [order.id, signatureState]);

        if (operation.party === 'client') {
          const signerRows = (await connection.query<{ party: 'contractor' | 'client'; name: string; state: 'signed' | 'refused'; signed_at: string; details: unknown }>(
            "SELECT party,name,state,signed_at::text,details FROM signatures WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 ORDER BY CASE party WHEN 'contractor' THEN 1 ELSE 2 END",
            [order.session_id, order.generation, order.id],
          )).rows;
          const result = order.acceptance_result as ReportSnapshot['result'];
          const reason = (result === 'fail' ? '验收存在不合格项目。' : '适用验收项目已完成。') + (operation.refused ? `委托方拒签，原因：${operation.refusalReason}` : '');
          const reportSnapshot: ReportSnapshot = {
            number: snapshotData.orderData!.code,
            version: 1,
            standard: STANDARD,
            ruleVersion: RULE_VERSION,
            site: snapshotData.site!.name,
            address: snapshotData.site!.address,
            company: snapshotData.company?.name ?? '演示清洗服务单位',
            businessDate: order.business_date,
            generatedAt: signedAt,
            result,
            signatureState,
            reason,
            deadline: snapshotData.orderData?.reclean_deadline ?? '',
            signers: signerRows.map(row => row.name),
            media: snapshotData.media.map(row => ({ id: row.code, component: row.component, position: row.position, phase: row.phase, source: row.source, hash: row.derived_sha256 })),
            fieldwork: snapshotData.fieldwork,
            signatures: signerRows.map(row => {
              const details = parseDetails(row.details);
              return { party: row.party, name: row.name, state: row.state, signedAt: row.signed_at, reason: String(details.reason ?? '') };
            }),
          };
          const reportId = randomUUID();
          const certificateId = randomUUID();
          const verificationValue = token();
          const verificationHash = digest(verificationValue);
          const storedSnapshot = JSON.parse(JSON.stringify(reportSnapshot)) as ReportSnapshot;
          const contentHash = digest(canonical(storedSnapshot));
          const certificateCode = snapshotData.orderData!.code + '-C1';
          await connection.query(
            "INSERT INTO report_versions(id,session_id,generation,work_order_id,code,version,status,snapshot,content_hash) VALUES($1,$2,$3,$4,$5,1,'generating',$6,$7)",
            [reportId, order.session_id, order.generation, order.id, snapshotData.orderData!.code + '-R1', JSON.stringify(storedSnapshot), contentHash],
          );
          await connection.query(
            'INSERT INTO certificates(id,session_id,generation,report_id,code,result,planned_location) VALUES($1,$2,$3,$4,$5,$6,$7)',
            [certificateId, order.session_id, order.generation, reportId, certificateCode, result, '厨房入口演示张贴位'],
          );
          await connection.query(
            'INSERT INTO verification_tokens(token_hash,session_id,generation,report_id,expires_at) SELECT $1,$2,$3,$4,expires_at FROM demo_sessions WHERE id=$2 AND generation=$3',
            [verificationHash, order.session_id, order.generation, reportId],
          );
          for (const kind of ['report', 'certificate_a4', 'certificate_label']) {
            await connection.query(
              "INSERT INTO document_jobs(id,session_id,generation,report_id,kind,status,verification_token_ciphertext) VALUES($1,$2,$3,$4,$5,'queued',$6)",
              [randomUUID(), order.session_id, order.generation, reportId, kind, encryptToken(verificationValue, config.DOCUMENT_TOKEN_KEY)],
            );
          }
        }
        return { ok: true, signatureState, snapshotHash };
      }
      throw new AppError(400, 'ACTION', '不支持的现场操作');
    });
    return result;
  });

  app.post('/api/work-orders/:id/media', { bodyLimit: 8 * 1024 * 1024 }, async request => {
    const current = await authorize(request);
    requireFieldworkActor(current, 'upload_media', {});
    const { id } = idParams.parse(request.params);
    const query = mediaQuerySchema.parse(request.query);
    const source = request.body;
    if (!Buffer.isBuffer(source)) throw new AppError(400, 'IMAGE_REQUIRED', '请选择现场图片');
    let normalized: Awaited<ReturnType<ReturnType<typeof sharp>['toBuffer']>>;
    try {
      normalized = await sharp(source, { limitInputPixels: 40_000_000 }).rotate().resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 86 }).toBuffer({ resolveWithObject: true });
    } catch {
      throw new AppError(400, 'IMAGE_INVALID', '图片无法读取，请重新选择 JPEG、PNG 或 WebP 图片');
    }
    if (normalized.info.width < 100 || normalized.info.height < 100) throw new AppError(400, 'IMAGE_DIMENSIONS', '图片尺寸过小，无法作为现场影像');
    const originalHash = digest(source);
    const derivedHash = digest(normalized.data);
    const mediaId = randomUUID();
    const code = 'DEMO-MEDIA-' + mediaId.replaceAll('-', '').slice(0, 12).toUpperCase();
    const key = evidenceRoot + '/' + current.session_id + '/g' + current.generation + '/' + mediaId + '.jpg';
    const directory = join(config.DATA_DIR, evidenceRoot, current.session_id, 'g' + current.generation);
    await mkdir(directory, { recursive: true });
    const temporary = join(directory, mediaId + '.tmp');
    const final = join(config.DATA_DIR, key);
    await writeFile(temporary, normalized.data, { flag: 'wx' });
    let moved = false;
    let inserted = false;
    try {
      const response = await mutateWorkOrder(db, {
        sessionId: current.session_id, generation: current.generation, orderId: id, companyId: current.company_id, traceSiteId: null,
        auth: current, requestId: query.requestId, expectedVersion: query.expectedVersion, action: 'upload_media',
        payload: { componentId: query.componentId, position: query.position, phase: query.phase, capturedBy: query.capturedBy, functionalSafetyConfirmed: query.functionalSafetyConfirmed === 'true', sha256: originalHash },
      }, async (connection, order) => {
        requireState(order, ['in_progress']);
        const component = (await connection.query<{ id: string; code: string; applicability: string }>(
          'SELECT id,code,applicability FROM components WHERE session_id=$1 AND generation=$2 AND site_id=$3 AND id=$4',
          [order.session_id, order.generation, order.site_id, query.componentId],
        )).rows[0];
        if (!component || component.applicability !== 'applicable') throw new AppError(400, 'COMPONENT', '影像必须关联本工单适用部件');
        const template = componentTemplates.find(row => row.code === component.code)!;
        if (!template.positions.some(position => position === query.position)) throw new AppError(400, 'POSITION', '机位不属于所选部件');
        const functional = isFunctionalPosition(component.code, query.position);
        if (functional && query.phase === 'process' && query.functionalSafetyConfirmed !== 'true') throw new AppError(400, 'FUNCTIONAL_SAFETY', '功能机位影像需要单独确认运行安全');
        if (!functional && query.functionalSafetyConfirmed === 'true') throw new AppError(400, 'FUNCTIONAL_SAFETY', '该机位不需要功能运行安全确认');
        await rename(temporary, final);
        moved = true;
        // 同一机位、同一阶段只保留一张当前影像，重新上传时替换上一张。
        const replaces = await supersedeMedia(connection, { sessionId: order.session_id, generation: order.generation, orderId: order.id }, component.id, query.position, query.phase, code);
        await connection.query(
          'INSERT INTO media_evidence(id,session_id,generation,work_order_id,component_id,code,position,phase,source,evidence_level,sha256,derived_sha256,storage_key,derived_key,mime,size,width,height,captured_by,business_date,request_id,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13,$14,$15,$16,$17,$18,$19,$20,$21)',
          [mediaId, order.session_id, order.generation, order.id, component.id, code, query.position, query.phase, 'native_capture', 'L1', originalHash, derivedHash, key, 'image/jpeg', normalized.data.length, normalized.info.width, normalized.info.height, query.capturedBy, order.business_date, query.requestId, JSON.stringify({ receivedAt: new Date().toISOString(), originalMime: request.headers['content-type'], functionalSafetyConfirmed: functional && query.phase === 'process' ? true : null, replaces })],
        );
        inserted = true;
        return { ok: true, id: mediaId, code, sha256: derivedHash, replaced: replaces.length };
      });
      if (!inserted) await rm(final, { force: true });
      return response;
    } catch (error) {
      if (moved) await rm(final, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  });
}
