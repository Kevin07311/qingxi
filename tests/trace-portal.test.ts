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
import { decryptToken, digest, hashPassword, token } from '../src/server/security.js';
import { embedded } from '../scripts/embedded.js';

test('store trace page, reservations, long-term code check-in, store signing and handwritten signatures', async t => {
  const root = await mkdtemp(join(tmpdir(), 'qingxi-trace-portal-'));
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
  async function login() {
    const reply = await post('/login', { role: 'participant', password: password.participant });
    assert.equal(reply.statusCode, 200, reply.body);
    return reply.cookies[0]!.name + '=' + reply.cookies[0]!.value;
  }
  const versionOf = async (orderId: string) => (await db.query<{ version: number }>('SELECT version FROM work_orders WHERE id=$1', [orderId])).rows[0]!.version;
  const staff = await login();

  // 审核通过的门店同时接入施工：场景 E，设备部件按申请时选择的设施确定。
  const application = await post('/contractor/site-applications', {
    requestId: crypto.randomUUID(), storeName: '扫码页门店（测试）', address: '测试市扫码路 8 号',
    contactName: '门店联系人', contactPhone: '13900000000', businessType: '湘菜', facilities: { hood: true, duct: true },
  }, staff);
  const approved = await post('/contractor/site-applications/' + application.json().application.id + '/review', {
    requestId: crypto.randomUUID(), action: 'approve', reviewNote: '',
  }, staff);
  assert.equal(approved.statusCode, 200, approved.body);
  const traceSiteId = approved.json().traceSiteId as string;
  const traceCode = approved.json().trace.traceCode as string;
  const siteId = approved.json().siteId as string;
  assert.ok(siteId);
  const site = (await db.query<{ scenario: string; client_id: string }>('SELECT scenario,client_id FROM sites WHERE id=$1', [siteId])).rows[0]!;
  assert.equal(site.scenario, 'E');
  assert.ok(site.client_id);
  const applicability = (await db.query<{ code: string; applicability: string }>('SELECT code,applicability FROM components WHERE site_id=$1', [siteId])).rows;
  assert.equal(applicability.filter(row => row.applicability === 'applicable').length, 2);
  assert.ok((await get('/contractor/sites', staff)).json().sites.some((row: { id: string }) => row.id === siteId));

  await t.test('public trace page is anonymous and read-only, showing the same store data as the company', async () => {
    const view = await get('/public/trace-sites/' + traceCode);
    assert.equal(view.statusCode, 200, view.body);
    assert.equal(view.json().site.name, '扫码页门店（测试）');
    assert.equal(view.json().site.traceSiteId, traceSiteId);
    assert.deepEqual(view.json().reports, []);
    assert.equal(view.json().lastCleaningDate, null);
    // 演示阶段匿名访客与履约公司看到相同内容：申请联系人电话可见，但没有写接口。
    assert.ok(view.body.includes('13900000000'), 'the store application contact is visible to anonymous visitors');
    assert.deepEqual(view.json().orders, []);
    assert.equal((await get('/public/trace-sites/' + traceCode + '/overview')).json().sites.length, 1);
    for (const value of [token(), 'not-a-code']) {
      const missing = await get('/public/trace-sites/' + value);
      assert.equal(missing.statusCode, 404);
      assert.equal(missing.json().message, '页面不存在');
    }
    assert.equal((await get('/contractor/profile')).statusCode, 401);
    assert.equal((await post('/store/requests', {})).statusCode, 401);
  });

  await t.test('a participant becomes the store manager only by scanning a store code of the own company', async () => {
    const store = await login();
    assert.equal((await post('/session/actor', { actor: 'store' }, store)).statusCode, 400);
    const switched = await post('/session/actor', { actor: 'store', traceCode }, store);
    assert.equal(switched.statusCode, 200, switched.body);
    assert.equal(switched.json().storeTraceSiteId, traceSiteId);
    assert.equal((await get('/session', store)).json().actor, 'store');

    // 门店身份只能办理本店事项。
    assert.equal((await get('/contractor/profile', store)).statusCode, 403);
    assert.equal((await get('/contractor/store-requests', store)).statusCode, 403);
    const seedOrder = (await db.query<{ id: string; version: number }>("SELECT w.id,w.version FROM work_orders w JOIN sites s ON s.id=w.site_id WHERE s.scenario='A'")).rows[0]!;
    assert.equal((await get('/work-orders/' + seedOrder.id, store)).statusCode, 404);
    assert.equal((await post('/work-orders/' + seedOrder.id + '/actions/start_work', { requestId: crypto.randomUUID(), expectedVersion: seedOrder.version }, store)).statusCode, 403);
    const own = await get('/overview', store);
    assert.equal(own.statusCode, 200, own.body);
    assert.deepEqual(own.json().sites.map((row: { id: string }) => row.id), [siteId]);
    assert.deepEqual(own.json().orders, []);

    // 预约清洗：重复提交只保留一条。
    const input = { requestId: crypto.randomUUID(), contactName: '门店联系人', contactPhone: '13900000000', preferredDate: '2027-01-08', note: '节前清洗' };
    const created = await post('/store/requests', input, store);
    assert.equal(created.statusCode, 200, created.body);
    assert.equal(created.json().request.status, 'pending');
    assert.equal(created.json().replayed, false);
    const replay = await post('/store/requests', input, store);
    assert.equal(replay.json().replayed, true);
    assert.equal(replay.json().request.id, created.json().request.id);
    assert.equal((await post('/store/requests', { ...input, note: '另一条' }, store)).statusCode, 409);
    assert.equal((await db.query('SELECT id FROM store_requests')).rowCount, 1);
    const overview = await get('/store/overview', store);
    assert.equal(overview.json().requests.length, 1);
    assert.equal(overview.json().site.id, siteId);

    // 切回施工人员。
    const back = await post('/session/actor', { actor: 'staff' }, store);
    assert.equal(back.json().actor, 'staff');
    assert.equal((await get('/contractor/profile', store)).statusCode, 200);
  });

  await t.test('the company accepts the reservation, creating a work order the staff check in to with the long-term code', async () => {
    const list = await get('/contractor/store-requests', staff);
    assert.equal(list.json().items.length, 1);
    const requestId = list.json().items[0].id as string;
    assert.equal((await post('/contractor/store-requests/' + requestId + '/review', { requestId: crypto.randomUUID(), action: 'reject', reviewNote: '' }, staff)).statusCode, 400);
    const company = (await db.query<{ session_id: string; credit_code: string }>('SELECT s.session_id,c.credit_code FROM sites s JOIN companies c ON c.id=s.company_id WHERE s.id=$1', [siteId])).rows[0]!;
    const assigneeId = crypto.randomUUID();
    await db.query("INSERT INTO accounts(id,session_id,username,display_name,password_hash,account_role,status,company_key) VALUES($1,$2,$3,$4,$5,'staff','active',$6)", [assigneeId, company.session_id, 'test-staff-' + assigneeId, '指定施工员', await hashPassword('test-staff-password'), company.credit_code]);
    const reviewInput = { requestId: crypto.randomUUID(), action: 'accept', reviewNote: '节前安排', responsiblePerson: '演示负责人', assignedAccountId: assigneeId };
    const accepted = await post('/contractor/store-requests/' + requestId + '/review', reviewInput, staff);
    assert.equal(accepted.statusCode, 200, accepted.body);
    assert.equal(accepted.json().status, 'accepted');
    const orderId = accepted.json().workOrderId as string;
    const order = (await db.query<{ execution_state: string; responsible_person: string; site_id: string; planned_date: string }>('SELECT execution_state,responsible_person,site_id,planned_date::text FROM work_orders WHERE id=$1', [orderId])).rows[0]!;
    assert.equal(order.execution_state, 'assigned');
    assert.equal(order.responsible_person, '指定施工员');
    assert.equal(order.site_id, siteId);
    assert.equal(order.planned_date, '2027-01-08');
    const assignment = (await db.query<{ account_id: string; assigned_by: string | null }>('SELECT account_id,assigned_by FROM order_assignments WHERE work_order_id=$1', [orderId])).rows[0]!;
    assert.equal(assignment.account_id, assigneeId);
    assert.equal(assignment.assigned_by, null, 'legacy administrator has no account id but the assignee is still persisted');
    const history = (await db.query<{ previous_account_id: string | null; account_id: string; assigned_by: string | null }>('SELECT previous_account_id,account_id,assigned_by FROM order_assignment_history WHERE work_order_id=$1', [orderId])).rows[0]!;
    assert.equal(history.previous_account_id, null);
    assert.equal(history.account_id, assigneeId);
    assert.equal(history.assigned_by, null);
    assert.equal((await post('/contractor/store-requests/' + requestId + '/review', reviewInput, staff)).json().replayed, true);
    assert.equal((await db.query('SELECT id FROM work_orders')).rowCount, 6);

    // 扫码页的施工人员视图基于公司总览：必须带门店档案编号、工单版本和计划日期，否则无法签到。
    const overviewOrder = (await get('/overview', staff)).json().orders.find((row: { id: string }) => row.id === orderId);
    assert.equal(overviewOrder.trace_site_id, traceSiteId);
    assert.equal(overviewOrder.version, 1);
    assert.equal(overviewOrder.planned_date, '2027-01-08');

    // 门店码与工单门店不一致时不写入签到记录。
    const otherCode = decryptToken(
      (await db.query<{ qr_token_ciphertext: string }>("SELECT qr_token_ciphertext FROM sites WHERE scenario='A'")).rows[0]!.qr_token_ciphertext, config.DOCUMENT_TOKEN_KEY,
    );
    const wrong = await post('/work-orders/' + orderId + '/actions/verify_site', { traceCode: otherCode, checkedInBy: '演示作业员', requestId: crypto.randomUUID(), expectedVersion: await versionOf(orderId) }, staff);
    assert.equal(wrong.statusCode, 400);
    assert.equal((await db.query('SELECT 1 FROM site_verifications WHERE work_order_id=$1', [orderId])).rowCount, 0);
    assert.equal((await post('/work-orders/' + orderId + '/actions/verify_site', { traceCode, requestId: crypto.randomUUID(), expectedVersion: await versionOf(orderId) }, staff)).statusCode, 400);

    const checkedIn = await post('/work-orders/' + orderId + '/actions/verify_site', { traceCode, checkedInBy: '演示作业员', requestId: crypto.randomUUID(), expectedVersion: await versionOf(orderId) }, staff);
    assert.equal(checkedIn.statusCode, 200, checkedIn.body);
    assert.equal(checkedIn.json().executionState, 'preflight');
    const verification = (await db.query<{ checked_in_by: string; trace_code_id: string }>('SELECT checked_in_by,trace_code_id FROM site_verifications WHERE work_order_id=$1', [orderId])).rows[0]!;
    assert.equal(verification.checked_in_by, '演示作业员');
    assert.equal(verification.trace_code_id, approved.json().trace.traceCodeId);
    const detail = await get('/work-orders/' + orderId, staff);
    assert.equal(detail.json().checkin.checked_in_by, '演示作业员');
  });

  await t.test('both parties sign with optional handwritten signature images and the store manager confirms acceptance', async () => {
    const orderId = (await db.query<{ work_order_id: string }>('SELECT work_order_id FROM store_requests')).rows[0]!.work_order_id!;
    await db.query("UPDATE work_orders SET execution_state='pending_signature',acceptance_result='pass' WHERE id=$1", [orderId]);
    await db.query("INSERT INTO restorations(work_order_id,session_id,generation,confirmed_by,details) SELECT id,session_id,generation,'演示负责人','{}' FROM work_orders WHERE id=$1", [orderId]);

    const png = await sharp({ create: { width: 300, height: 120, channels: 3, background: '#ffffff' } }).png().toBuffer();
    const uploaded = await api.inject({ method: 'POST', url: '/api/work-orders/' + orderId + '/signature-image', payload: png, headers: { ...headers, cookie: staff, 'content-type': 'image/png' } });
    assert.equal(uploaded.statusCode, 200, uploaded.body);
    const key = uploaded.json().key as string;
    assert.match(key, /^signatures\/[0-9a-f-]{36}\/g1\/[0-9a-f-]{36}\.png$/);
    const invalid = await api.inject({ method: 'POST', url: '/api/work-orders/' + orderId + '/signature-image', payload: Buffer.from('not an image'), headers: { ...headers, cookie: staff, 'content-type': 'image/png' } });
    assert.equal(invalid.statusCode, 400);
    assert.equal((await get('/work-orders/' + orderId + '/signature-image/11111111-1111-4111-8111-111111111111/1/' + key.split('/')[3]!.slice(0, -4), staff)).statusCode, 404);

    // 清洗方签署并附上手写签名图片。
    const contractor = await post('/work-orders/' + orderId + '/actions/sign', { party: 'contractor', name: '演示负责人', signatureImage: key, requestId: crypto.randomUUID(), expectedVersion: await versionOf(orderId) }, staff);
    assert.equal(contractor.statusCode, 200, contractor.body);
    assert.equal(contractor.json().signatureState, 'contractor_signed');

    const store = await login();
    assert.equal((await post('/session/actor', { actor: 'store', traceCode }, store)).statusCode, 200);
    assert.equal((await get('/work-orders/' + orderId, store)).statusCode, 200, 'store manager reads the own work order');
    assert.equal((await post('/work-orders/' + orderId + '/actions/sign', { party: 'contractor', name: '门店联系人', requestId: crypto.randomUUID(), expectedVersion: await versionOf(orderId) }, store)).statusCode, 403);
    const client = await post('/work-orders/' + orderId + '/actions/sign', { party: 'client', name: '门店验收负责人', requestId: crypto.randomUUID(), expectedVersion: await versionOf(orderId) }, store);
    assert.equal(client.statusCode, 200, client.body);
    assert.equal(client.json().signatureState, 'both_signed');
    const signatures = (await db.query<{ party: string; details: { signatureImage?: string } }>('SELECT party,details FROM signatures WHERE work_order_id=$1 ORDER BY party', [orderId])).rows;
    assert.equal(signatures.find(row => row.party === 'contractor')!.details.signatureImage, key);
    assert.equal(signatures.find(row => row.party === 'client')!.details.signatureImage, null);

    const image = await get('/work-orders/' + orderId + '/signature-image/' + key.split('/')[1] + '/1/' + key.split('/')[3]!.slice(0, -4), store);
    assert.equal(image.statusCode, 200);
    assert.equal(image.headers['content-type'], 'image/png');
    assert.ok((await get('/work-orders/' + orderId, store)).json().signatures.length === 2);
  });

  await t.test('issued reports appear on the public page and the store survives a scene reset', async () => {
    const report = (await db.query<{ id: string; work_order_id: string; code: string }>('SELECT id,work_order_id,code FROM report_versions WHERE work_order_id IN (SELECT work_order_id FROM store_requests)')).rows[0]!;
    assert.equal((await get('/public/trace-sites/' + traceCode)).json().reports.length, 0);
    await db.query("UPDATE report_versions SET status='issued' WHERE id=$1", [report.id]);
    const view = (await get('/public/trace-sites/' + traceCode)).json();
    assert.equal(view.reports.length, 1);
    assert.equal(view.reports[0].code, report.code);
    assert.equal(view.reports[0].result, 'pass');
    assert.equal(view.lastCleaningDate, view.reports[0].date);
    assert.ok(view.suggestedNextDate);
    // 匿名访客与履约公司读取范围相同：本店工单的签署记录可查。
    const detail = await get('/public/trace-sites/' + traceCode + '/work-orders/' + report.work_order_id);
    assert.equal(detail.statusCode, 200, detail.body);
    assert.equal(detail.json().signatures.length, 2, 'anonymous visitors see the signing record of the store work order');
    assert.ok(view.orders.some((row: { id: string }) => row.id === report.work_order_id), 'the issued work order is listed anonymously');

    const organizer = (await post('/login', { role: 'organizer', password: password.organizer })).cookies[0]!;
    const reset = await post('/organizer/reset', { generation: 1, confirmation: '重置演示' }, organizer.name + '=' + organizer.value);
    assert.equal(reset.statusCode, 200, reset.body);
    const carried = (await db.query<{ id: string }>('SELECT id FROM sites WHERE generation=2 AND trace_site_id=$1', [traceSiteId])).rows[0];
    assert.ok(carried, 'approved store is materialized again in the new generation');
    assert.notEqual(carried!.id, siteId);
    assert.equal((await get('/public/trace-sites/' + traceCode)).json().site.name, '扫码页门店（测试）');
    const next = await login();
    assert.equal((await get('/contractor/store-requests', next)).json().items.length, 0);
    assert.equal((await get('/contractor/sites', next)).json().sites.length, 5);
  });
});
