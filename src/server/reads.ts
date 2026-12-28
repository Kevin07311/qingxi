import { createReadStream } from 'node:fs';
import { access } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Config } from './config.js';
import type { Database } from './db.js';
import { currentMedia } from './media.js';
import { AppError } from './security.js';
import { companyPredicate, companyValues, orderScope, storePredicate, storeValues, type Auth } from './access.js';

export const documentKinds = z.enum(['report', 'certificate_a4', 'certificate_label']);
const documentNames = { report: '验收报告', certificate_a4: '记录证明 A4', certificate_label: '记录证明 100 × 150 mm' };
const scope = (auth: Auth) => [auth.session_id, auth.generation];

// 以下读取函数同时供登录接口和匿名门店码只读镜像使用；数据范围由传入的 auth 决定。
export async function sendFile(reply: FastifyReply, config: Config, key: string, mime: string, filename?: string) {
  const file = resolve(join(config.DATA_DIR, key));
  if (!file.startsWith(config.DATA_DIR + sep)) throw new AppError(404, 'FILE', '未找到文件');
  await access(file).catch(() => { throw new AppError(404, 'FILE', '文件暂不可用'); });
  if (filename) reply.header('Content-Disposition', 'attachment; filename="' + filename + '"');
  return reply.type(mime).send(createReadStream(file));
}

export async function overviewFor(db: Database, current: Auth) {
  const orderVisibility = orderScope(current, 'w', 's', 3);
  const orders = (await db.query(
    'SELECT w.id,w.code,w.kind,w.priority,w.execution_state,w.acceptance_result,w.signature_state,w.version,w.planned_date::text,w.parent_id,' +
    ' s.name AS site_name,s.scenario,s.trace_site_id,s.id AS site_id,(SELECT count(*)::int FROM media_evidence m WHERE m.work_order_id=w.id AND '+currentMedia('m')+') AS media_count ' +
    'FROM work_orders w JOIN sites s ON s.id=w.site_id WHERE w.session_id=$1 AND w.generation=$2'+orderVisibility.sql+' ORDER BY s.scenario,w.parent_id NULLS FIRST', [...scope(current), ...orderVisibility.values],
  )).rows;
  const sites = current.account_role === 'staff'
    ? (await db.query(
      'SELECT DISTINCT s.id,s.trace_site_id,s.code,s.scenario,s.name,s.address,s.business_type,s.cycle_days,s.last_pass_date::text FROM sites s JOIN work_orders w ON w.site_id=s.id WHERE s.session_id=$1 AND s.generation=$2'+orderVisibility.sql+' ORDER BY s.scenario', [...scope(current), ...orderVisibility.values],
    )).rows
    : (await db.query(
      'SELECT s.id,s.trace_site_id,s.code,s.scenario,s.name,s.address,s.business_type,s.cycle_days,s.last_pass_date::text FROM sites s WHERE s.session_id=$1 AND s.generation=$2'+companyPredicate(current, 's.company_id', 3)+storePredicate(current, 's.trace_site_id', current.company_id ? 4 : 3)+' ORDER BY s.scenario', [...scope(current), ...companyValues(current), ...storeValues(current)],
    )).rows;
  return { sites, orders };
}

export async function workOrderDetailFor(db: Database, current: Auth, id: string) {
  const visibility = orderScope(current, 'w', 's', 4);
  const values = [...scope(current), id];
  const orderValues = [...values, ...visibility.values];
  const order = (await db.query(
    'SELECT w.id,w.code,w.kind,w.priority,w.version,w.execution_state,w.acceptance_result,w.signature_state,w.parent_id,w.responsible_person,w.planned_date::text,w.reclean_deadline::text,' +
    's.id AS site_id,s.name AS site_name,s.scenario,s.address,s.cleaning_scope,i.code AS inspection_code,p.code AS parent_code ' +
    'FROM work_orders w JOIN sites s ON s.id=w.site_id LEFT JOIN inspections i ON i.id=w.source_inspection_id LEFT JOIN work_orders p ON p.id=w.parent_id ' +
    'WHERE w.session_id=$1 AND w.generation=$2 AND w.id=$3'+visibility.sql, orderValues,
  )).rows[0];
  if (!order) throw new AppError(404, 'ORDER', '当前场次没有这张工单');
  const positions = (await db.query(
    "SELECT id,code,name,applicability,reason,details->'positions' AS positions,details->'functional' AS functional FROM components WHERE session_id=$1 AND generation=$2 AND site_id=$3 ORDER BY code", [...scope(current), order.site_id],
  )).rows;
  const measurements = (await db.query('SELECT point_name,thickness_mm,recorded_by,details FROM thickness_measurements WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 ORDER BY point_name,received_at,id', values)).rows;
  const media = (await db.query('SELECT m.id,m.code,m.component_id,c.code AS component_code,c.name AS component,m.position,m.phase,m.source,m.captured_by,m.details FROM media_evidence m JOIN components c ON c.id=m.component_id WHERE m.session_id=$1 AND m.generation=$2 AND m.work_order_id=$3 AND '+currentMedia('m')+' ORDER BY m.code', values)).rows;
  const siteVerified = Boolean((await db.query('SELECT 1 FROM site_verifications WHERE session_id=$1 AND generation=$2 AND work_order_id=$3', values)).rowCount);
  const safetyChecklist = (await db.query('SELECT details FROM safety_checklists WHERE session_id=$1 AND generation=$2 AND work_order_id=$3', values)).rows[0]?.details ?? null;
  const workRecords = (await db.query(
    'SELECT c.code AS component_code,c.name AS component,w.methods,w.operator_name,w.details FROM work_records w JOIN components c ON c.id=w.component_id WHERE w.session_id=$1 AND w.generation=$2 AND w.work_order_id=$3 ORDER BY c.code', values,
  )).rows;
  const acceptanceChecks = (await db.query(
    "SELECT c.code AS component_code,c.name AS component,a.kind,a.state,a.result,a.details FROM acceptance_checks a JOIN components c ON c.id=a.component_id WHERE a.session_id=$1 AND a.generation=$2 AND a.work_order_id=$3 AND a.kind='visual' ORDER BY c.code", values,
  )).rows;
  const restoration = (await db.query('SELECT confirmed_by,confirmed_at,details FROM restorations WHERE session_id=$1 AND generation=$2 AND work_order_id=$3', values)).rows[0] ?? null;
  const signatures = (await db.query(
    'SELECT party,name,state,details FROM signatures WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 ORDER BY party', values,
  )).rows;
  // 长期门店码签到记录：签到人、时间和门店码编号。
  const checkin = (await db.query<{ trace_code_id: string | null; checked_in_by: string | null; verified_at: string }>(
    'SELECT trace_code_id,checked_in_by,verified_at::text FROM site_verifications WHERE session_id=$1 AND generation=$2 AND work_order_id=$3', values,
  )).rows[0] ?? null;
  const documents = (await db.query(
    'SELECT r.id AS report_id,r.code,r.version,r.status AS report_status,j.kind,j.status,j.error_code FROM report_versions r JOIN document_jobs j ON j.report_id=r.id ' +
    'WHERE r.session_id=$1 AND r.generation=$2 AND r.work_order_id=$3 ORDER BY r.version DESC,j.kind DESC', values,
  )).rows.map(row => ({ ...row, name: documentNames[row.kind as keyof typeof documentNames] }));
  const hazards = (await db.query('SELECT id,code,description,level,state AS status,responsible_party,details FROM hazards WHERE session_id=$1 AND generation=$2 AND work_order_id=$3 ORDER BY code', values)).rows;
  return { order, positions, measurements, media, documents, hazards, siteVerified, checkin, safetyChecklist, workRecords, acceptanceChecks, restoration, signatures };
}

export async function mediaRowFor(db: Database, current: Auth, id: string) {
  const visibility = orderScope(current, 'w', 's', 4);
  return (await db.query<{ derived_key: string; mime: string }>(
    'SELECT m.derived_key,m.mime FROM media_evidence m JOIN work_orders w ON w.session_id=m.session_id AND w.generation=m.generation AND w.id=m.work_order_id JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id ' +
    'WHERE m.session_id=$1 AND m.generation=$2 AND m.id=$3'+visibility.sql,
    [...scope(current), id, ...visibility.values],
  )).rows[0] ?? null;
}

export async function documentRowFor(db: Database, current: Auth, id: string, kind: string) {
  const visibility = orderScope(current, 'w', 's', 5);
  const at = (await db.query<{ code: string; storage_key: string; a4_key: string; label_key: string }>(
    "SELECT r.code,r.storage_key,c.a4_key,c.label_key FROM report_versions r JOIN certificates c ON c.report_id=r.id " +
    "JOIN work_orders w ON w.session_id=r.session_id AND w.generation=r.generation AND w.id=r.work_order_id JOIN sites s ON s.session_id=w.session_id AND s.generation=w.generation AND s.id=w.site_id " +
    "JOIN document_jobs j ON j.report_id=r.id AND j.kind=$4 AND j.status='succeeded' WHERE r.session_id=$1 AND r.generation=$2 AND r.id=$3 AND r.status='issued'"+visibility.sql,
    [...scope(current), id, kind, ...visibility.values],
  )).rows[0];
  const key = kind === 'report' ? at?.storage_key : kind === 'certificate_a4' ? at?.a4_key : at?.label_key;
  if (!key) throw new AppError(404, 'DOCUMENT', '文档尚不可用或已失效');
  return { code: at?.code ?? '', key };
}
