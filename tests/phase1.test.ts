import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeApi } from '../src/server/api.js';
import { loadConfig } from '../src/server/config.js';
import { migrate } from '../src/server/migrate.js';
import { resetSession, seedInitial } from '../src/server/seed.js';
import { decryptToken, hashPassword } from '../src/server/security.js';
import { runJob } from '../src/server/worker.js';
import { renderDocument } from '../src/server/pdf.js';
import { embedded } from '../scripts/embedded.js';

test('Phase 1 initial state, protected files, verification, jobs, and reset', async t => {
  const root = await mkdtemp(join(tmpdir(), 'qingxi-test-'));
  const db = embedded();
  const password = { participant: 'test-guest', organizer: 'test-organizer' };
  const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'embedded', DATA_DIR: root,
    DOCUMENT_TOKEN_KEY: '47'.repeat(32), DEMO_PASSWORD_HASH: await hashPassword(password.participant), ORGANIZER_PASSWORD_HASH: await hashPassword(password.organizer),
  });
  const api = await makeApi(db, config);
  t.after(async () => { await api.close(); await db.end(); await rm(root, { recursive: true, force: true }); });
  const headers = { origin: config.APP_BASE_URL, 'x-qingxi-request': '1' };
  const get = (url: string, cookie?: string) => api.inject({ url: '/api' + url, headers: { cookie: cookie ?? '' } });
  const post = (url: string, payload: object, cookie?: string) => api.inject({ method: 'POST', url: '/api' + url, payload, headers: { ...headers, cookie: cookie ?? '' } });
  async function login(role: keyof typeof password) {
    const reply = await post('/login', { role, password: password[role] });
    assert.equal(reply.statusCode, 200, reply.body);
    return reply.cookies[0]!.name + '=' + reply.cookies[0]!.value;
  }
  await t.test('migration and seed are repeatable with four scenarios and one reclean order', async () => {
    await migrate(db); await migrate(db);
    await seedInitial(db, config); await seedInitial(db, config);
    assert.equal((await db.query('SELECT * FROM schema_migrations')).rowCount, 9);
    assert.equal((await db.query('SELECT * FROM media_evidence')).rowCount, 174);
    assert.deepEqual((await db.query('SELECT scenario FROM sites ORDER BY scenario')).rows.map(row => row.scenario), ['A','B','C','D']);
    assert.equal((await db.query('SELECT id FROM work_orders')).rowCount, 5);
    assert.equal((await db.query("SELECT id FROM work_orders WHERE source_inspection_id IS NOT NULL AND priority='high'")).rowCount, 1);
    assert.equal((await db.query("SELECT id FROM work_orders WHERE parent_id IS NOT NULL AND kind='reclean'")).rowCount, 1);
    assert.equal((await db.query('SELECT work_order_id FROM site_verifications')).rowCount, 2);
    assert.deepEqual((await db.query("SELECT s.scenario FROM site_verifications v JOIN sites s ON s.session_id=v.session_id AND s.generation=v.generation AND s.id=v.site_id ORDER BY s.scenario")).rows.map(row => row.scenario), ['C', 'D']);
    assert.equal((await db.query("SELECT id FROM work_orders WHERE signature_state='client_refused' AND acceptance_result='pass'")).rowCount, 1);
  });
  let visitor: string;
  let organizer: string;
  const first = (await db.query("SELECT report_id,verification_token_ciphertext FROM document_jobs WHERE kind='report' ORDER BY id LIMIT 1")).rows[0]!;
  const value = decryptToken(first.verification_token_ciphertext, config.DOCUMENT_TOKEN_KEY);
  const download = '/documents/' + first.report_id + '/report';
  const beforeMedia = (await db.query('SELECT id FROM media_evidence LIMIT 1')).rows[0]!.id;
  const beforeOrder = (await db.query('SELECT id FROM work_orders LIMIT 1')).rows[0]!.id;
  await t.test('same-origin guard, password and organizer boundaries, private files, and whitelisted verification', async () => {
    assert.equal((await get('/health')).statusCode, 200);
    assert.equal((await get('/overview')).statusCode, 401);
    assert.equal((await get('/media/' + beforeMedia)).statusCode, 401);
    assert.equal((await get(download)).statusCode, 401);
    assert.equal((await api.inject({ method:'POST', url:'/api/login', payload:{ password:password.participant } })).statusCode, 403);
    assert.equal((await post('/login', { password: 'incorrect' })).statusCode, 401);
    visitor = await login('participant'); organizer = await login('organizer');
    assert.equal((await post('/organizer/reset', { generation: 1, confirmation:'重置演示' }, visitor)).statusCode, 403);
    assert.equal((await get('/work-orders/' + beforeOrder, visitor)).statusCode, 200);
    assert.equal((await get('/media/' + beforeMedia, visitor)).statusCode, 200);
    assert.equal((await post('/verify', { value }, visitor)).statusCode, 404);
  });
  await t.test('failed render retries, successful jobs cannot run twice, and documents download', async () => {
    assert.equal(await runJob(db, config, async () => { throw Error('Simulated failure'); }), true);
    assert.equal((await db.query("SELECT id FROM document_jobs WHERE attempts=1 AND status='queued' AND error_code='RENDER_FAILED'")).rowCount, 1);
    await db.query('UPDATE document_jobs SET next_attempt_at=now()');
    for (let i=0; i<6; i++) assert.equal(await runJob(db, config), true);
    assert.equal(await runJob(db, config), false);
    assert.equal((await db.query("SELECT id FROM document_jobs WHERE status='succeeded' AND verification_token_ciphertext IS NULL")).rowCount, 6);
    const result = await post('/verify', { value }, visitor);
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(Object.keys(result.json()).sort(), ['business_date','code','content_digest','content_hash','deadline','evidence','generated_at','notice','posting','reason','report_notice','report_status','result','signature_state','signatures','version']);
    const file = await get(download, visitor);
    assert.equal(file.statusCode, 200);
    assert.equal(file.rawPayload.subarray(0, 5).toString(), '%PDF-');
  });
  await t.test('reset rejects a stale tenant generation and cannot publish an in-flight worker result', async () => {
    const moved = await post('/organizer/date', { generation:1, date:'2027-01-13' }, organizer);
    assert.equal(moved.statusCode, 200);
    const pending = (await db.query("SELECT id FROM document_jobs WHERE kind='certificate_label' LIMIT 1")).rows[0]!;
    await db.query("UPDATE document_jobs SET status='queued',verification_token_ciphertext=(SELECT $2::text),attempts=0 WHERE id=$1", [pending.id, first.verification_token_ciphertext]);
    let workerReady!: () => void;
    let workerResume!: () => void;
    const reached = new Promise<void>(resolve => { workerReady = resolve; });
    const resume = new Promise<void>(resolve => { workerResume = resolve; });
    const worker = runJob(db, config, async () => { workerReady(); await resume; return Buffer.from('%PDF- test'); });
    let reset;
    try {
      await reached;
      reset = await post('/organizer/reset', { generation:1, confirmation:'重置演示' }, organizer);
      assert.equal(reset.statusCode, 200, reset.body);
    } finally { workerResume(); await worker; }
    assert.equal(reset.json().generation, 2);
    assert.equal(reset.json().business_date, '2027-01-13');
    await assert.rejects(() => resetSession(db, config, 1), { code: 'GENERATION_CHANGED' });
    assert.equal((await get('/overview', visitor)).statusCode, 401);
    const replacement = await login('participant');
    assert.equal((await post('/verify', { value }, replacement)).statusCode, 404);
    assert.equal((await get(download, replacement)).statusCode, 404);
    assert.equal((await get('/media/' + beforeMedia, replacement)).statusCode, 404);
    assert.equal((await get('/work-orders/' + beforeOrder, replacement)).statusCode, 404);
    assert.equal((await db.query('SELECT status FROM document_jobs WHERE id=$1', [pending.id])).rows[0]!.status, 'cancelled');
    assert.equal((await get('/overview', replacement)).json().orders.length, 5);
  });
});


test('100 × 150 mm certificate label stays on one page with long fields', async () => {
  const longText = '长文本测试字段'.repeat(240);
  const pdf = await renderDocument('certificate_label', {
    number: longText, version: 12, standard: longText, ruleVersion: 'demo-rules-v1',
    site: longText, address: longText, company: longText, businessDate: '2026-12-12',
    generatedAt: '2026-12-12T12:00:00.000Z', result: 'incomplete',
    signatureState: 'client_refused', reason: longText, deadline: '2027-01-12',
    signers: [longText, longText], media: [],
  }, longText, 'https://qingxi.zhiqubao.cn/verify#' + 'a'.repeat(43), 'b'.repeat(64));
  const source = pdf.toString('latin1');
  assert.ok(source.includes('/MediaBox [0 0 283.464567 425.19685]'));
  assert.equal((source.match(/\/Type \/Page\b/g) ?? []).length, 1);
});

