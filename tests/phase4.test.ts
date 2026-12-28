import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { embedded } from '../scripts/embedded.js';
import { makeApi } from '../src/server/api.js';
import { loadConfig } from '../src/server/config.js';
import { migrate } from '../src/server/migrate.js';
import { seedInitial } from '../src/server/seed.js';
import { canonical, digest, hashPassword } from '../src/server/security.js';
import { runJob } from '../src/server/worker.js';
import { addDays, retentionDate, sampleQuotation } from '../src/server/client.js';
import type { ClientDashboard, SiteHistory } from '../src/shared/client.js';

test('Phase 4 calendar arithmetic and quotation use exact calendar and integer amounts', () => {
  assert.equal(addDays('2026-12-12', 90), '2027-03-12');
  assert.equal(retentionDate('2024-02-29'), '2027-02-28');
  assert.equal(retentionDate('2025-03-01'), '2028-03-01');
  const quote = sampleQuotation();
  assert.equal(quote.cleaningSubtotalFen, 216000);
  assert.equal(quote.servicesSubtotalFen, 80000);
  assert.equal(quote.totalFen, 296000);
  assert.equal(quote.accrual.amountFen, 8000);
  for (const line of [...quote.cleaning, ...quote.services]) assert.equal(line.amountFen, line.quantity * line.unitPriceFen);
  assert.equal(quote.totalFen, quote.cleaningSubtotalFen + quote.servicesSubtotalFen);
  assert.equal(quote.accrual.amountFen, Math.round(quote.accrual.basisFen * quote.accrual.basisPoints / 10000));
});

test('Phase 4 client views and organizer reviews respect business dates, history and generation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'qingxi-phase4-'));
  const db = embedded();
  const passwords = { participant: 'phase4-participant', organizer: 'phase4-organizer' };
  const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'embedded', DATA_DIR: root, APP_BASE_URL: 'https://qingxi.zhiqubao.cn', DOCUMENT_TOKEN_KEY: '61'.repeat(32), DEMO_PASSWORD_HASH: await hashPassword(passwords.participant), ORGANIZER_PASSWORD_HASH: await hashPassword(passwords.organizer) });
  await migrate(db); await migrate(db);
  await seedInitial(db, config);
  while (await runJob(db, config)) { /* Finish the six seeded document jobs. */ }
  const api = await makeApi(db, config);
  t.after(async () => { await api.close(); await db.end(); await rm(root, { recursive: true, force: true }); });
  const headers = { origin: config.APP_BASE_URL, 'x-qingxi-request': '1' };
  const post = (url: string, payload: object, cookie = '') => api.inject({ method: 'POST', url: '/api' + url, payload, headers: { ...headers, cookie } });
  const get = (url: string, cookie = '') => api.inject({ method: 'GET', url: '/api' + url, headers: { cookie } });
  async function login(role: 'participant' | 'organizer') {
    const response = await post('/login', { role, password: passwords[role] });
    assert.equal(response.statusCode, 200, response.body);
    return response.cookies[0]!.name + '=' + response.cookies[0]!.value;
  }
  const participant = await login('participant');
  const organizer = await login('organizer');
  const dashboard = async () => {
    const response = await get('/client/dashboard', participant);
    assert.equal(response.statusCode, 200, response.body);
    return response.json<ClientDashboard>();
  };
  const initial = await dashboard();
  const site = (scenario: string) => initial.sites.find(row => row.scenario === scenario)!;
  async function date(value: string) {
    const response = await post('/organizer/date', { generation: 1, date: value }, organizer);
    assert.equal(response.statusCode, 200, response.body);
  }

  await t.test('quarter drilldown records preserve separate pass, refusal and failure dimensions', async () => {
    assert.deepEqual(initial.counts, { orders: 5, pass: 1, fail: 1, incomplete: 0, refused: 1, reclean: 1, due: 3 });
    assert.equal(initial.orders.filter(row => row.acceptance_result === 'pass')[0]!.signature_state, 'client_refused');
    assert.equal(initial.orders.filter(row => row.acceptance_result === 'fail')[0]!.signature_state, 'both_signed');
    assert.equal(initial.counts.due, initial.sites.filter(row => row.due).length);
    assert.equal(initial.quarter_start, '2026-10-01');
    assert.equal(initial.quarter_end, '2026-12-31');
    const c = initial.sites.find(row => row.scenario === 'C')!;
    assert.equal(c.last_success_date, addDays('2026-12-12', -91));
    assert.equal(c.action_deadlines[0]!.deadline, '2026-12-15');
  });

  await t.test('history keeps original failed report, reclean relation, posting supplements and archive', async () => {
    const response = await get('/client/sites/' + site('C').id + '/history', participant);
    assert.equal(response.statusCode, 200, response.body);
    const history = response.json<SiteHistory>();
    assert.equal(history.reports[0]!.result, 'fail');
    const reclean = history.orders.find(row => row.kind === 'reclean')!;
    assert.ok(history.orders.some(row => row.id === reclean.parent_id && row.acceptance_result === 'fail'));
    assert.ok(reclean.parent_code);
    const archive = await get('/reports/' + history.reports[0]!.id + '/archive', participant);
    assert.equal(archive.statusCode, 200, archive.body.slice(0, 100));
    assert.equal(archive.headers['content-type'], 'application/zip');
    const order = (await db.query('SELECT version FROM work_orders WHERE id=$1', [history.reports[0]!.work_order_id])).rows[0]!;
    const posting = await post('/reports/' + history.reports[0]!.id + '/posting', { requestId: randomUUID(), expectedVersion: order.version, state: 'unable_to_post', location: '演示点位', recorder: '演示记录员', explanation: '演示无法进入张贴位置', photoIds: [] }, participant);
    assert.equal(posting.statusCode, 200, posting.body);
    const updated = (await get('/client/sites/' + site('C').id + '/history', participant)).json<SiteHistory>();
    assert.equal(updated.postings.length, 1);
    assert.equal(updated.postings[0]!.state, 'unable_to_post');
    assert.equal(updated.reports[0]!.result, 'fail');
  });

  await t.test('date dial honors exactly 90 days, thickness priority and calendar retention', async () => {
    await date('2027-03-11');
    let data = await dashboard();
    assert.equal(data.counts.orders, 0);
    assert.equal(data.sites.find(row => row.scenario === 'D')!.due, false);
    assert.equal(data.sites.find(row => row.scenario === 'B')!.reminder, 'thickness');
    await date('2027-03-12');
    data = await dashboard();
    assert.equal(data.sites.find(row => row.scenario === 'D')!.reminder, 'due');
    await date('2027-03-13');
    data = await dashboard();
    assert.equal(data.sites.find(row => row.scenario === 'D')!.reminder, 'overdue');
    await date('2029-12-11');
    assert.equal((await dashboard()).retention.length, 0);
    await date('2029-12-12');
    assert.equal((await dashboard()).retention.length, 2);
    await date('2026-12-12');
  });

  await t.test('cycle configuration rejects 0 and 91, permits 1 and 90, replays and detects stale changes', async () => {
    const endpoint = '/organizer/sites/' + site('D').id + '/cycle';
    for (const cycleDays of [0, 91]) {
      const response = await post(endpoint, { generation: 1, requestId: randomUUID(), cycleDays, expectedCycleDays: 90 }, organizer);
      assert.equal(response.statusCode, 400, response.body);
      assert.equal(response.json().code, 'CYCLE_RANGE');
    }
    const input = { generation: 1, requestId: randomUUID(), cycleDays: 1, expectedCycleDays: 90 };
    assert.equal((await post(endpoint, input, participant)).statusCode, 403);
    assert.equal((await post(endpoint, input, organizer)).statusCode, 200);
    assert.equal((await post(endpoint, input, organizer)).statusCode, 200);
    assert.equal((await dashboard()).sites.find(row => row.scenario === 'D')!.due_date, '2026-12-13');
    assert.equal((await post(endpoint, { ...input, requestId: randomUUID(), cycleDays: 60 }, organizer)).statusCode, 409);
    assert.equal((await post(endpoint, { ...input, requestId: randomUUID(), cycleDays: 90, expectedCycleDays: 1 }, organizer)).statusCode, 200);
  });

  await t.test('missing successful history produces an initial cleaning task and incomplete retains baseline', async () => {
    await db.query('UPDATE sites SET last_pass_date=NULL WHERE id=$1', [site('A').id]);
    const before = site('C').last_success_date;
    const a = initial.orders.find(row => row.scenario === 'A')!;
    await db.query("UPDATE work_orders SET acceptance_result='incomplete',reclean_deadline='2026-12-14' WHERE id=$1", [a.id]);
    const data = await dashboard();
    const missing = data.sites.find(row => row.scenario === 'A')!;
    assert.equal(missing.reminder, 'initial');
    assert.equal(missing.due_date, null);
    assert.equal(missing.initial_task!.work_order_id, a.id);
    assert.equal(missing.action_deadlines[0]!.deadline, '2026-12-14');
    assert.equal(data.counts.incomplete, 1);
    assert.equal(data.sites.find(row => row.scenario === 'C')!.last_success_date, before);
  });

  await t.test('successful reinspection advances baseline while original failed history stays visible', async () => {
    const response = await get('/client/sites/' + site('C').id + '/history', participant);
    const before = response.json<SiteHistory>();
    const child = before.orders.find(row => row.kind === 'reclean')!;
    const original = (await db.query('SELECT snapshot FROM report_versions WHERE id=$1', [before.reports[0]!.id])).rows[0]!.snapshot;
    const snapshot = { ...original, number: 'DEMO-RECHECK-PHASE4', result: 'pass', businessDate: '2026-12-14', deadline: '', signatureState: 'both_signed' };
    await db.query("INSERT INTO report_versions(id,session_id,generation,work_order_id,code,version,status,snapshot,content_hash) SELECT $1,session_id,generation,id,$2,1,'issued',$3,$4 FROM work_orders WHERE id=$5", [randomUUID(), snapshot.number, JSON.stringify(snapshot), digest(canonical(snapshot)), child.id]);
    await db.query("UPDATE work_orders SET acceptance_result='pass',execution_state='issued',signature_state='both_signed' WHERE id=$1", [child.id]);
    assert.equal((await dashboard()).sites.find(row => row.scenario === 'C')!.last_success_date, site('C').last_success_date);
    await date('2026-12-14');
    const after = (await get('/client/sites/' + site('C').id + '/history', participant)).json<SiteHistory>();
    assert.equal(after.site.last_success_date, '2026-12-14');
    assert.equal(after.site.due_date, addDays('2026-12-14', 90));
    assert.equal(after.site.action_deadlines.length, 0);
    assert.ok(after.reports.some(row => row.id === before.reports[0]!.id && row.result === 'fail'));
    assert.equal((await dashboard()).counts.fail, 1);
  });

  await t.test('quotation is authenticated and server-calculated', async () => {
    assert.equal((await get('/client/quotation')).statusCode, 401);
    const quote = await get('/client/quotation', participant);
    assert.equal(quote.statusCode, 200);
    assert.equal(quote.json().totalFen, 296000);
    assert.match(quote.json().notice, /演示金额/);
    assert.match(quote.json().accrual.explanation, /已包含/);
  });

  await t.test('organizer progress and feedback are versioned, replayable and exported with frozen context', async () => {
    assert.equal((await get('/organizer/review', participant)).statusCode, 403);
    assert.equal((await get('/organizer/feedback/export', participant)).statusCode, 403);
    assert.equal((await get('/organizer/feedback/export')).statusCode, 401);
    const step = { generation: 1, requestId: randomUUID(), step: 'C', state: 'completed', expectedVersion: 0 };
    const concurrent = await Promise.all([post('/organizer/progress', step, organizer), post('/organizer/progress', { ...step, requestId: randomUUID(), state: 'in_progress' }, organizer)]);
    assert.deepEqual(concurrent.map(row => row.statusCode).sort(), [200, 409]);
    const success = concurrent[0]!.statusCode === 200 ? step : { ...step, requestId: randomUUID() };
    if (concurrent[0]!.statusCode !== 200) {
      const correction = await post('/organizer/progress', { ...step, requestId: randomUUID(), expectedVersion: 1 }, organizer);
      assert.equal(correction.statusCode, 200, correction.body);
    } else {
      assert.equal((await post('/organizer/progress', success, organizer)).statusCode, 200);
      assert.equal((await post('/organizer/progress', { ...success, state: 'not_started' }, organizer)).statusCode, 409);
    }
    const input = { generation: 1, requestId: randomUUID(), item: '拒签与验收是否清晰？', evaluation: 'adjust', notes: '=演示文字，建议补充提示' };
    assert.equal((await post('/organizer/feedback', input, participant)).statusCode, 403);
    const first = await post('/organizer/feedback', input, organizer);
    assert.equal(first.statusCode, 200, first.body);
    const replay = await post('/organizer/feedback', input, organizer);
    assert.deepEqual(replay.json(), first.json());
    assert.equal((await post('/organizer/feedback', { ...input, notes: '更换说明' }, organizer)).statusCode, 409);
    await date('2030-01-01');
    const exported = await get('/organizer/feedback/export', organizer);
    assert.equal(exported.statusCode, 200, exported.body);
    assert.equal(exported.headers['cache-control'], 'no-store');
    assert.match(String(exported.headers['content-disposition']), /attachment/);
    const record = exported.json().反馈[0];
    assert.equal(record.评价, '需调整');
    assert.equal(record.说明, input.notes);
    assert.equal(record.场次.记录时业务日期, '2026-12-14');
    assert.equal(record.记录时演示进度.find((row: { 项目: string }) => row.项目.startsWith('C')).状态, '已演示');
    assert.equal(record.记录实际时间, new Date(first.json().record.created_at).toISOString());
    assert.equal((await db.query('SELECT * FROM feedback')).rowCount, 1);
  });

  await t.test('reset invalidates stale sessions, site history, request IDs, progress and feedback export', async () => {
    const reset = await post('/organizer/reset', { generation: 1, confirmation: '重置演示' }, organizer);
    assert.equal(reset.statusCode, 200, reset.body);
    assert.equal((await get('/client/dashboard', participant)).statusCode, 401);
    assert.equal((await get('/organizer/feedback/export', organizer)).statusCode, 401);
    const fresh = await login('organizer');
    assert.equal((await get('/client/sites/' + site('C').id + '/history', fresh)).statusCode, 404);
    const review = (await get('/organizer/review', fresh)).json();
    assert.equal(review.feedback.length, 0);
    assert.ok(review.progress.every((row: { state: string; version: number }) => row.state === 'not_started' && row.version === 0));
    assert.equal((await get('/organizer/feedback/export', fresh)).json().反馈.length, 0);
    assert.equal((await post('/organizer/feedback', { generation: 1, requestId: randomUUID(), item: '旧代提交', evaluation: 'accepted', notes: '演示' }, fresh)).statusCode, 409);
  });
});
