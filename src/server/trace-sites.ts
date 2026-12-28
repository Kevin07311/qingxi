import { randomUUID } from 'node:crypto';
import { components, DEMO_RULES } from '../shared/domain.js';
import type { Config } from './config.js';
import type { Connection } from './db.js';
import { digest, encryptToken, token } from './security.js';

export interface TraceSiteRecord { id: string; name: string; address: string; business_type: string }

// 申请表里的设施选项与设备部件一一对应，仅运水风轮的键名不同。
const facilityKeyOf = (code: string) => code === 'water_wheel' ? 'waterWheel' : code;

// 为长期门店档案在当前代次建立可施工的门店、委托方和设备部件。同一代次内重复调用不会重复建档。
export async function materializeTraceSite(
  connection: Connection,
  config: Config,
  scope: { sessionId: string; generation: number; companyId: string },
  traceSite: TraceSiteRecord,
  facilities: Record<string, unknown>,
  contactName: string,
) {
  const { sessionId, generation, companyId } = scope;
  const existing = (await connection.query<{ id: string }>(
    'SELECT id FROM sites WHERE trace_site_id=$1 AND session_id=$2 AND generation=$3', [traceSite.id, sessionId, generation],
  )).rows[0];
  if (existing) return { siteId: existing.id, created: false };
  const clientId = randomUUID();
  const siteId = randomUUID();
  const qr = token();
  const code = 'DEMO-G' + generation + '-AP-' + traceSite.id.replaceAll('-', '').slice(0, 12).toUpperCase();
  await connection.query(
    'INSERT INTO clients(id,session_id,generation,name,contact_name) VALUES($1,$2,$3,$4,$5)',
    [clientId, sessionId, generation, traceSite.name, contactName],
  );
  await connection.query(
    'INSERT INTO sites(id,session_id,generation,client_id,company_id,trace_site_id,scenario,code,name,address,manager,business_type,duct_ownership,cleaning_scope,cycle_days,qr_token_hash,qr_token_ciphertext) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)',
    [siteId, sessionId, generation, clientId, companyId, traceSite.id, 'E', code, traceSite.name, traceSite.address, contactName, traceSite.business_type, '自用', '厨房及自用排油烟设施', DEMO_RULES.maxCycleDays, digest(qr), encryptToken(qr, config.DOCUMENT_TOKEN_KEY)],
  );
  for (const template of components) {
    const applicable = facilities[facilityKeyOf(template.code)] === true;
    await connection.query(
      'INSERT INTO components(id,session_id,generation,site_id,code,name,applicability,reason,confirmed_by,template_version,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
      [randomUUID(), sessionId, generation, siteId, template.code, template.name, applicable ? 'applicable' : 'not_applicable', applicable ? null : '申请时未选择该设施', applicable ? null : contactName, 'positions-v1', JSON.stringify({ positions: template.positions, functional: template.functional, isDemo: true })],
    );
  }
  return { siteId, created: true };
}

// 场次重建后，已审核通过的申请门店沿续长期档案，在新代次重新接入施工。
export async function ensureAppliedSites(connection: Connection, config: Config, sessionId: string, generation: number) {
  const pending = (await connection.query<{ trace_site_id: string; name: string; address: string; business_type: string; facilities: Record<string, unknown>; company_name: string; contact_name: string }>(
    "SELECT a.trace_site_id,t.name,t.address,t.business_type,a.facilities,c.name AS company_name,a.contact_name FROM site_applications a " +
    'JOIN trace_sites t ON t.id=a.trace_site_id JOIN companies c ON c.session_id=a.session_id AND c.generation=a.generation AND c.id=a.company_id ' +
    "WHERE a.status='approved' AND NOT EXISTS(SELECT 1 FROM sites s WHERE s.trace_site_id=a.trace_site_id AND s.session_id=$1 AND s.generation=$2) " +
    'ORDER BY a.created_at,a.id',
    [sessionId, generation],
  )).rows;
  // 履约公司按代次重建，沿用上一代同名的公司；找不到时退回排序第一的公司。
  for (const row of pending) {
    const named = (await connection.query<{ id: string }>(
      'SELECT id FROM companies WHERE session_id=$1 AND generation=$2 AND name=$3', [sessionId, generation, row.company_name],
    )).rows[0];
    const company = named ?? (await connection.query<{ id: string }>(
      'SELECT id FROM companies WHERE session_id=$1 AND generation=$2 ORDER BY name,id LIMIT 1', [sessionId, generation],
    )).rows[0]!;
    await materializeTraceSite(connection, config, { sessionId, generation, companyId: company.id },
      { id: row.trace_site_id, name: row.name, address: row.address, business_type: row.business_type }, row.facilities, row.contact_name);
  }
}
