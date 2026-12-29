import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { makeApi } from '../src/server/api.js';
import { loadConfig } from '../src/server/config.js';
import { migrate } from '../src/server/migrate.js';
import { seedInitial } from '../src/server/seed.js';
import { decryptToken, hashPassword } from '../src/server/security.js';
import { runJob } from '../src/server/worker.js';
import { embedded } from '../scripts/embedded.js';
import { STANDARD } from '../src/shared/domain.js';

test('Phase 2 fieldwork workflow preserves evidence and report snapshot', async t => {
  const root = await mkdtemp(join(tmpdir(), 'qingxi-phase2-'));
  const db = embedded();
  const password = { participant: 'test-guest', organizer: 'test-organizer' };
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'embedded', DATA_DIR: root, APP_BASE_URL: 'https://qingxi.zhiqubao.cn',
    DOCUMENT_TOKEN_KEY: '47'.repeat(32), DEMO_PASSWORD_HASH: await hashPassword(password.participant), ORGANIZER_PASSWORD_HASH: await hashPassword(password.organizer),
  });
  const api = await makeApi(db, config);
  t.after(async () => { await api.close(); await db.end(); await rm(root, { recursive: true, force: true }); });
  await migrate(db);
  await seedInitial(db, config);
  const requestHeaders = { origin: config.APP_BASE_URL, 'x-qingxi-request': '1' };
  const post = (url: string, payload: object, cookie = '') => api.inject({ method: 'POST', url: '/api' + url, payload, headers: { ...requestHeaders, cookie } });
  const get = (url: string, cookie = '') => api.inject({ method: 'GET', url: '/api' + url, headers: { cookie } });
  async function login() {
    const reply = await post('/login', { role: 'participant', password: password.participant });
    assert.equal(reply.statusCode, 200, reply.body);
    return reply.cookies[0]!.name + '=' + reply.cookies[0]!.value;
  }
  const cookie = await login();
  const seeded = (await db.query<{ id: string; qr_token_ciphertext: string }>(
    "SELECT w.id,s.qr_token_ciphertext FROM work_orders w JOIN sites s ON s.id=w.site_id WHERE s.scenario='A'",
  )).rows[0]!;
  const orderId = seeded.id;
  const siteToken = decryptToken(seeded.qr_token_ciphertext, config.DOCUMENT_TOKEN_KEY);
  const action = (name: string, payload: Record<string, unknown>, version: number) => post(`/work-orders/${orderId}/actions/${name}`, { ...payload, requestId: crypto.randomUUID(), expectedVersion: version }, cookie);
  const detail = async () => (await get('/work-orders/' + orderId, cookie)).json() as any;

  let state = await detail();
  assert.equal(state.order.execution_state, 'assigned');
  assert.equal(state.order.version, 1);
  const initialMeasurements = state.measurements.length;
  const unverifiedMeasurement = await action('measurement', { componentCode: 'hood', pointName: '集油槽边缘', thicknessMm: 4.99, recordedBy: '未核点测厚员', note: '核点前不得写入' }, 1);
  assert.equal(unverifiedMeasurement.statusCode, 409, unverifiedMeasurement.body);
  assert.equal(unverifiedMeasurement.json().code, 'SITE_NOT_VERIFIED');
  state = await detail();
  assert.equal(state.order.version, 1);
  assert.equal(state.order.priority, 'normal');
  assert.equal(state.measurements.length, initialMeasurements);

  const wrongSite = await action('verify_site', { siteToken: 'wrong-site-token' }, 1);
  assert.equal(wrongSite.statusCode, 400);
  const verifyRequestId = crypto.randomUUID();
  const verifyPayload = { siteToken, requestId: verifyRequestId, expectedVersion: 1 };
  const verified = await post(`/work-orders/${orderId}/actions/verify_site`, verifyPayload, cookie);
  assert.equal(verified.statusCode, 200, verified.body);
  assert.equal(verified.json().executionState, 'preflight');
  const repeated = await post(`/work-orders/${orderId}/actions/verify_site`, verifyPayload, cookie);
  assert.equal(repeated.statusCode, 200, repeated.body);
  assert.deepEqual(repeated.json(), verified.json());

  state = await detail();
  const preflight = await action('preflight', {
    briefedBy: '现场交底人', safetyOfficer: '现场安全员', siteSupervisor: '现场负责人',
    warningSigns: true, combustiblesRemoved: true, gasPowerIsolated: true, fireSystemConfirmed: true,
    extinguisherType: '干粉灭火器', extinguisherCount: 2, openFlameChecked: true,
    fireSystemRemoved: false, fireSystemApprovalName: '', fireSystemApprovalMethod: '', hotWorkRequired: false,
    hotWorkPermitNumber: '', hotWorkApprover: '',
  }, state.order.version);
  assert.equal(preflight.statusCode, 200, preflight.body);
  state = await detail();
  const started = await action('start_work', {}, state.order.version);
  assert.equal(started.statusCode, 200, started.body);
  state = await detail();

  const thin = await action('measurement', { componentCode: 'hood', pointName: '集油槽边缘', thicknessMm: 4.99, recordedBy: '测厚员', note: '低于阈值' }, state.order.version);
  assert.equal(thin.statusCode, 200, thin.body);
  assert.equal(thin.json().triggered, false);
  state = await detail();
  const trigger = await action('measurement', { componentCode: 'hood', pointName: '导油板下沿', thicknessMm: 5.00, recordedBy: '测厚员', note: '达到阈值' }, state.order.version);
  assert.equal(trigger.statusCode, 200, trigger.body);
  assert.equal(trigger.json().triggered, true);
  state = await detail();
  const stale = await action('work_record', { componentCode: 'hood', methods: ['人工刷洗'], operatorName: '作业员', note: '', wasteDisposal: '' }, state.order.version - 1);
  assert.equal(stale.statusCode, 409);

  const waterWheel = state.positions.find((part: any) => part.code === 'water_wheel');
  assert.ok(waterWheel);
  const png = await sharp({ create: { width: 240, height: 180, channels: 3, background: '#d8ece8' } }).png().toBuffer();
  const upload = (componentId: string, position: string, phase: string, safetyConfirmed: boolean, version: number) => {
    const query = new URLSearchParams({ componentId, position, phase, requestId: crypto.randomUUID(), expectedVersion: String(version), capturedBy: '现场拍摄人', functionalSafetyConfirmed: String(safetyConfirmed) });
    return api.inject({ method: 'POST', url: `/api/work-orders/${orderId}/media?${query}`, headers: { ...requestHeaders, cookie, 'content-type': 'image/png' }, payload: png });
  };
  // 简化后每个部件只有一个机位（「整体」），清洗前、清洗后各一张。
  const whole = waterWheel.positions[0];
  assert.equal(whole, '整体');
  const safeProcess = await upload(waterWheel.id, whole, 'before', false, state.order.version);
  assert.equal(safeProcess.statusCode, 200, safeProcess.body);
  state = await detail();
  // 同一部件、同一阶段重新上传时替换上一张，列表里只保留一张当前影像。
  const rotated = () => state.media.filter((row: any) => row.component_code === 'water_wheel' && row.position === whole && row.phase === 'before');
  assert.equal(rotated().length, 1);
  const again = await upload(waterWheel.id, whole, 'before', false, state.order.version);
  assert.equal(again.statusCode, 200, again.body);
  assert.equal(again.json().replaced, 1);
  state = await detail();
  assert.equal(rotated().length, 1);
  assert.equal(rotated()[0].source, 'native_capture');
  assert.equal(rotated()[0].details.replaces.length, 1);
  const unknownPosition = await upload(waterWheel.id, '旋转状态', 'before', false, state.order.version);
  assert.equal(unknownPosition.statusCode, 400, 'old machine positions are no longer offered');

  for (const part of state.positions.filter((row: any) => row.applicability === 'applicable')) {
    const record = await action('work_record', { componentCode: part.code, methods: ['拆卸清洗', '高压冲洗'], operatorName: '现场作业员', note: '现场记录', wasteDisposal: '集中收集' }, state.order.version);
    assert.equal(record.statusCode, 200, record.body);
    state = await detail();
  }
  const incompleteChecks = state.positions.filter((row: any) => row.applicability === 'applicable').map((part: any) => ({ componentCode: part.code, kind: 'visual', state: 'not_tested', result: null, note: '' }));
  const incomplete = await action('acceptance', { examiner: '验收员', checks: incompleteChecks }, state.order.version);
  assert.equal(incomplete.statusCode, 200, incomplete.body);
  assert.equal(incomplete.json().acceptanceResult, 'incomplete');
  assert.equal(incomplete.json().executionState, 'in_progress');
  state = await detail();

  const checks = state.positions.filter((row: any) => row.applicability === 'applicable').map((part: any) => ({ componentCode: part.code, kind: 'visual', state: 'tested', result: 'pass', note: '验收通过' }));
  assert.equal(checks.length, 7, 'order A has all seven components applicable');
  const legacyKind = await action('acceptance', { examiner: '验收员', checks: [...checks, { componentCode: 'fan', kind: 'functional', state: 'tested', result: 'pass', note: '' }] }, state.order.version);
  assert.equal(legacyKind.statusCode, 400, 'functional sub-checks are no longer accepted');
  const accepted = await action('acceptance', { examiner: '验收员', checks }, state.order.version);
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal(accepted.json().acceptanceResult, 'pass');
  assert.equal(accepted.json().executionState, 'pending_restoration');
  state = await detail();

  const hazard = await action('hazard', { mode: 'create', description: '风机接线盒需要加固', level: 'medium', responsibleParty: '场所负责人' }, state.order.version);
  assert.equal(hazard.statusCode, 200, hazard.body);
  state = await detail();
  const hazardId = state.hazards.find((row: any) => row.status === 'open').id;
  const blockedRestore = await action('restoration', { confirmedBy: '恢复确认人', gasPower: true, removedComponents: true, fireSystem: true, noGasOrPowerReason: '' }, state.order.version);
  assert.equal(blockedRestore.statusCode, 409, blockedRestore.body);
  const rectified = await action('hazard', { mode: 'rectified', hazardId, confirmedBy: '整改确认人', rectificationNote: '已完成加固' }, state.order.version);
  assert.equal(rectified.statusCode, 200, rectified.body);
  state = await detail();
  const restored = await action('restoration', { confirmedBy: '恢复确认人', gasPower: true, removedComponents: true, fireSystem: true, noGasOrPowerReason: '' }, state.order.version);
  assert.equal(restored.statusCode, 200, restored.body);
  state = await detail();
  const contractor = await action('sign', { party: 'contractor', name: '清洗方签署人', refused: false, refusalReason: '' }, state.order.version);
  assert.equal(contractor.statusCode, 200, contractor.body);
  state = await detail();
  const client = await action('sign', { party: 'client', name: '委托方签署人', refused: false, refusalReason: '' }, state.order.version);
  assert.equal(client.statusCode, 200, client.body);
  assert.equal(client.json().signatureState, 'both_signed');

  const report = (await db.query<{ id: string; snapshot: unknown }>("SELECT id,snapshot FROM report_versions WHERE work_order_id=$1", [orderId])).rows[0]!;
  const snapshot = typeof report.snapshot === 'string' ? JSON.parse(report.snapshot) : report.snapshot as any;
  assert.equal(snapshot.standard, STANDARD);
  assert.equal(snapshot.fieldwork.safetyChecklist.briefedBy, '现场交底人');
  assert.equal(snapshot.fieldwork.measurements.length, 4);
  assert.ok(snapshot.fieldwork.workRecords.length >= 1);
  assert.equal(snapshot.fieldwork.hazards[0].state, 'rectified');
  assert.equal(snapshot.fieldwork.restoration.confirmed_by, '恢复确认人');
  assert.deepEqual(snapshot.signatures.map((row: any) => row.state), ['signed', 'signed']);
  assert.ok(snapshot.media.some((row: any) => row.source === 'native_capture'));

  await db.query('DELETE FROM document_jobs WHERE report_id<>$1', [report.id]);
  for (let attempt = 0; attempt < 10; attempt++) {
    const status = (await db.query<{ status: string }>('SELECT status FROM report_versions WHERE id=$1', [report.id])).rows[0]?.status;
    if (status === 'issued') break;
    await db.query("UPDATE document_jobs SET next_attempt_at=now() WHERE report_id=$1 AND status='queued'", [report.id]);
    if (!await runJob(db, config)) break;
  }
  const reportStatus = (await db.query<{ status: string }>('SELECT status FROM report_versions WHERE id=$1', [report.id])).rows[0]?.status;
  const documentJobs = (await db.query('SELECT kind,status,attempts,error_code FROM document_jobs WHERE report_id=$1 ORDER BY kind', [report.id])).rows;
  assert.equal(reportStatus, 'issued', JSON.stringify({ reportStatus, documentJobs }));
  const document = await get('/documents/' + report.id + '/report', cookie);
  assert.equal(document.statusCode, 200, document.body);
  assert.equal(document.rawPayload.subarray(0, 5).toString(), '%PDF-');
});

