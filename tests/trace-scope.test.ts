import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeApi } from '../src/server/api.js';
import { loadConfig } from '../src/server/config.js';
import { migrate } from '../src/server/migrate.js';
import { seedInitial } from '../src/server/seed.js';
import { decryptToken, digest, hashPassword, token } from '../src/server/security.js';
import { embedded } from '../scripts/embedded.js';

test('company scope, long-term trace codes and site applications', async t => {
  const root = await mkdtemp(join(tmpdir(), 'qingxi-trace-scope-'));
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
  const headers = { origin: config.APP_BASE_URL, 'x-qingxi-request': '1' };
  const get = (url: string, cookie = '') => api.inject({ method: 'GET', url: '/api' + url, headers: { cookie } });
  const post = (url: string, payload: object, cookie = '') => api.inject({ method: 'POST', url: '/api' + url, payload, headers: { ...headers, cookie } });
  async function login(role: keyof typeof password) {
    const reply = await post('/login', { role, password: password[role] });
    assert.equal(reply.statusCode, 200, reply.body);
    return reply.cookies[0]!.name + '=' + reply.cookies[0]!.value;
  }

  const participant = await login('participant');
  const organizer = await login('organizer');
  const session = (await db.query<{ id: string; generation: number }>('SELECT id,generation FROM demo_sessions')).rows[0]!;
  const firstCompany = (await db.query<{ company_id: string }>(
    'SELECT company_id FROM auth_sessions WHERE token_hash=$1',
    [digest(participant.split('=')[1]!)],
  )).rows[0]!.company_id;
  assert.ok(firstCompany);
  const profile = await get('/contractor/profile', participant);
  assert.equal(profile.statusCode, 200, profile.body);
  assert.equal(profile.json().company.id, firstCompany);
  assert.match(profile.json().company.name, /清洗服务公司/);
  assert.equal((await db.query("SELECT id FROM site_trace_codes WHERE status='active'")).rowCount, 4);
  assert.equal((await get('/contractor/sites', organizer)).statusCode, 403);

  const secondCompany = crypto.randomUUID();
  await db.query(
    'INSERT INTO companies(id,session_id,generation,name,credit_code,qualification) VALUES($1,$2,$3,$4,$5,$6)',
    [secondCompany, session.id, session.generation, '第二家清洗公司（测试）', 'TEST-COMPANY-2', '跨公司隔离测试'],
  );
  await db.query("UPDATE sites SET company_id=$1 WHERE scenario='D'", [secondCompany]);
  const secondToken = token();
  await db.query(
    "INSERT INTO auth_sessions(token_hash,session_id,generation,role,company_id,expires_at) VALUES($1,$2,$3,'participant',$4,now()+interval '1 hour')",
    [digest(secondToken), session.id, session.generation, secondCompany],
  );
  const second = 'qingxi_demo=' + secondToken;
  const other = (await db.query<{ site_id: string; trace_site_id: string; order_id: string; report_id: string; qr_token_ciphertext: string }>(
    "SELECT s.id AS site_id,s.trace_site_id,w.id AS order_id,r.id AS report_id,s.qr_token_ciphertext FROM sites s JOIN work_orders w ON w.site_id=s.id JOIN report_versions r ON r.work_order_id=w.id WHERE s.scenario='D'",
  )).rows[0]!;
  const otherMedia = (await db.query<{ id: string }>(
    'SELECT m.id FROM media_evidence m JOIN work_orders w ON w.id=m.work_order_id WHERE w.id=$1 LIMIT 1',
    [other.order_id],
  )).rows[0]!.id;

  await t.test('participant reads and writes only the bound company while organizer retains full demo access', async () => {
    const firstOverview = (await get('/overview', participant)).json();
    const secondOverview = (await get('/overview', second)).json();
    const organizerOverview = (await get('/overview', organizer)).json();
    assert.equal(firstOverview.sites.length, 3);
    assert.equal(firstOverview.orders.length, 4);
    assert.equal(secondOverview.sites.length, 1);
    assert.equal(secondOverview.orders.length, 1);
    assert.equal(secondOverview.sites[0].id, other.site_id);
    assert.equal(organizerOverview.sites.length, 4);
    assert.equal(organizerOverview.orders.length, 5);

    assert.equal((await get('/work-orders/' + other.order_id, participant)).statusCode, 404);
    assert.equal((await get('/work-orders/' + other.order_id, second)).statusCode, 200);
    assert.equal((await get('/media/' + otherMedia, participant)).statusCode, 404);
    assert.equal((await get('/media/' + otherMedia, second)).statusCode, 200);
    assert.equal((await get('/reports/' + other.report_id + '/delivery', participant)).statusCode, 404);
    assert.equal((await get('/reports/' + other.report_id + '/delivery', second)).statusCode, 200);
    assert.equal((await get('/sites/' + other.site_id + '/qr', participant)).statusCode, 404);
    assert.equal((await get('/sites/' + other.site_id + '/qr', second)).statusCode, 200);
    assert.equal((await get('/client/sites/' + other.site_id + '/history', participant)).statusCode, 404);
    assert.equal((await get('/client/sites/' + other.site_id + '/history', second)).statusCode, 200);

    const siteToken = decryptToken(other.qr_token_ciphertext, config.DOCUMENT_TOKEN_KEY);
    assert.equal((await post('/site-scan', { siteToken }, participant)).statusCode, 404);
    assert.equal((await post('/site-scan', { siteToken }, second)).statusCode, 200);
    const mutation = await post('/work-orders/' + other.order_id + '/actions/start_work', {
      requestId: crypto.randomUUID(), expectedVersion: 1,
    }, participant);
    assert.equal(mutation.statusCode, 404, mutation.body);
    assert.equal((await db.query('SELECT version FROM work_orders WHERE id=$1', [other.order_id])).rows[0]!.version, 1);

    const firstHistory = (await get('/client/history?includePending=1', participant)).json();
    const secondHistory = (await get('/client/history?includePending=1', second)).json();
    assert.ok(firstHistory.sites.every((row: { id: string }) => row.id !== other.site_id));
    assert.ok(firstHistory.orders.every((row: { id: string }) => row.id !== other.order_id));
    assert.ok(firstHistory.reports.every((row: { id: string }) => row.id !== other.report_id));
    assert.equal(secondHistory.sites.length, 1);
    assert.equal(secondHistory.orders.length, 1);
    assert.equal(secondHistory.reports.length, 1);

    const consultationInput = {
      generation: session.generation, requestId: crypto.randomUUID(), category: 'fault', message: '第二家公司门店咨询',
      siteId: other.site_id, workOrderId: other.order_id,
    };
    const consultation = await post('/consultations', consultationInput, second);
    assert.equal(consultation.statusCode, 200, consultation.body);
    const code = consultation.json().receipt.code;
    assert.equal((await get('/consultations/' + code, participant)).statusCode, 404);
    assert.equal((await get('/consultations/' + code, second)).statusCode, 200);
    assert.equal((await post('/consultations', { ...consultationInput, siteId: other.site_id }, participant)).statusCode, 404);
  });

  let approvedTraceSiteId: string;
  let approvedTraceCode: string;
  await t.test('site application approval issues a company-scoped long-term code and supports replay and rotation', async () => {
    const input = {
      requestId: crypto.randomUUID(), storeName: '新申请门店（测试）', address: '测试市测试路 1 号',
      contactName: '门店联系人', contactPhone: '13800000000', businessType: '湘菜', facilities: { hood: true, purifier: true },
    };
    const created = await post('/contractor/site-applications', input, participant);
    assert.equal(created.statusCode, 200, created.body);
    assert.equal(created.json().application.status, 'pending');
    assert.equal(created.json().replayed, false);
    const applicationId = created.json().application.id as string;
    const replay = await post('/contractor/site-applications', input, participant);
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.json().application.id, applicationId);
    assert.equal(replay.json().replayed, true);
    assert.equal((await post('/contractor/site-applications', { ...input, storeName: '另一门店' }, participant)).statusCode, 409);
    assert.equal((await get('/contractor/site-applications', second)).json().items.length, 0);
    assert.equal((await post('/contractor/site-applications/' + applicationId + '/review', {
      requestId: crypto.randomUUID(), action: 'approve', reviewNote: '',
    }, second)).statusCode, 404);

    const reviewInput = { requestId: crypto.randomUUID(), action: 'approve', reviewNote: '测试审核通过' };
    const approved = await post('/contractor/site-applications/' + applicationId + '/review', reviewInput, participant);
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal(approved.json().status, 'approved');
    approvedTraceSiteId = approved.json().traceSiteId;
    approvedTraceCode = approved.json().trace.traceCode;
    assert.match(approvedTraceCode, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(approved.json().trace.scanUrl, 'https://qingxi.zhiqubao.cn/s/' + approvedTraceCode);
    assert.match(approved.json().trace.image, /^data:image\/png;base64,/);
    const readableCode = await get('/contractor/trace-sites/' + approvedTraceSiteId + '/trace-code', participant);
    assert.equal(readableCode.statusCode, 200);
    assert.equal(readableCode.json().trace.traceCode, approvedTraceCode);
    assert.match(readableCode.json().trace.image, /^data:image\/png;base64,/);
    const approvedReplay = await post('/contractor/site-applications/' + applicationId + '/review', reviewInput, participant);
    assert.equal(approvedReplay.statusCode, 200, approvedReplay.body);
    assert.equal(approvedReplay.json().replayed, true);
    assert.equal(approvedReplay.json().trace.traceCode, approvedTraceCode);
    assert.equal((await get('/contractor/trace-sites/' + approvedTraceSiteId + '/trace-code', second)).statusCode, 404);
    assert.equal((await get('/contractor/trace-sites/' + approvedTraceSiteId + '/trace-code', participant)).json().trace.traceCode, approvedTraceCode);

    const rotated = await post('/contractor/trace-sites/' + approvedTraceSiteId + '/trace-code/rotate', { reason: '测试换码' }, participant);
    assert.equal(rotated.statusCode, 200, rotated.body);
    assert.notEqual(rotated.json().trace.traceCode, approvedTraceCode);
    assert.equal((await db.query("SELECT id FROM site_trace_codes WHERE trace_site_id=$1 AND status='active'", [approvedTraceSiteId])).rowCount, 1);
    assert.equal((await db.query("SELECT id FROM site_trace_codes WHERE trace_site_id=$1 AND status='revoked' AND reason='测试换码'", [approvedTraceSiteId])).rowCount, 1);
    approvedTraceCode = rotated.json().trace.traceCode;

    const rejectedInput = { ...input, requestId: crypto.randomUUID(), storeName: '待驳回门店（测试）' };
    const rejectedCreate = await post('/contractor/site-applications', rejectedInput, participant);
    const rejectedId = rejectedCreate.json().application.id;
    assert.equal((await post('/contractor/site-applications/' + rejectedId + '/review', {
      requestId: crypto.randomUUID(), action: 'reject', reviewNote: '',
    }, participant)).statusCode, 400);
    const rejected = await post('/contractor/site-applications/' + rejectedId + '/review', {
      requestId: crypto.randomUUID(), action: 'reject', reviewNote: '资料不完整',
    }, participant);
    assert.equal(rejected.statusCode, 200, rejected.body);
    assert.equal(rejected.json().status, 'rejected');
    assert.equal(rejected.json().trace, null);
  });

  await t.test('scene reset keeps stable trace site identity and active long-term codes', async () => {
    const before = (await db.query<{ trace_site_id: string; id: string; token_hash: string }>(
      "SELECT s.trace_site_id,c.id,c.token_hash FROM sites s JOIN site_trace_codes c ON c.trace_site_id=s.trace_site_id AND c.status='active' WHERE s.scenario='A' AND s.generation=1",
    )).rows[0]!;
    const reset = await post('/organizer/reset', { generation: 1, confirmation: '重置演示' }, organizer);
    assert.equal(reset.statusCode, 200, reset.body);
    const after = (await db.query<{ trace_site_id: string; id: string; token_hash: string }>(
      "SELECT s.trace_site_id,c.id,c.token_hash FROM sites s JOIN site_trace_codes c ON c.trace_site_id=s.trace_site_id AND c.status='active' WHERE s.scenario='A' AND s.generation=2",
    )).rows[0]!;
    assert.deepEqual(after, before);
    assert.equal((await get('/contractor/trace-sites/' + approvedTraceSiteId + '/trace-code', participant)).statusCode, 401);
    const replacement = await login('participant');
    const sites = (await get('/contractor/sites', replacement)).json().sites;
    // 四个种子门店，加上审核通过后接入施工的申请门店。
    assert.equal(sites.length, 5);
    assert.ok(sites.every((row: { has_trace_code: boolean }) => row.has_trace_code));
    assert.ok(sites.some((row: { trace_site_id: string; scenario: string }) => row.trace_site_id === approvedTraceSiteId && row.scenario === 'E'));
    const approved = (await db.query<{ token_ciphertext: string }>(
      "SELECT token_ciphertext FROM site_trace_codes WHERE trace_site_id=$1 AND status='active'",
      [approvedTraceSiteId],
    )).rows[0]!;
    assert.equal(decryptToken(approved.token_ciphertext, config.DOCUMENT_TOKEN_KEY), approvedTraceCode);
  });
});
