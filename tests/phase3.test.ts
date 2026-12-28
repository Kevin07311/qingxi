import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { embedded } from '../scripts/embedded.js';
import { makeApi } from '../src/server/api.js';
import { loadConfig } from '../src/server/config.js';
import { migrate } from '../src/server/migrate.js';
import { seedInitial } from '../src/server/seed.js';
import { canonical, decryptToken, digest, hashPassword } from '../src/server/security.js';
import { runJob } from '../src/server/worker.js';
import { renderDocument } from '../src/server/pdf.js';
import { renderRecord } from '../src/server/delivery-pdf.js';

function unzip(source: Buffer) {
  assert.equal(source.readUInt32LE(source.length - 22), 0x06054b50);
  const count = source.readUInt16LE(source.length - 12);
  let offset = source.readUInt32LE(source.length - 6);
  const files = new Map<string, Buffer>();
  for (let entry = 0; entry < count; entry++) {
    assert.equal(source.readUInt32LE(offset), 0x02014b50);
    const size = source.readUInt32LE(offset + 24);
    const nameSize = source.readUInt16LE(offset + 28);
    const name = source.subarray(offset + 46, offset + 46 + nameSize).toString('utf8');
    const local = source.readUInt32LE(offset + 42);
    assert.equal(source.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + source.readUInt16LE(local + 26) + source.readUInt16LE(local + 28);
    const data = source.subarray(start, start + size);
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    assert.equal((crc ^ 0xffffffff) >>> 0, source.readUInt32LE(offset + 16), name);
    files.set(name, data);
    offset += 46 + nameSize + source.readUInt16LE(offset + 30) + source.readUInt16LE(offset + 32);
  }
  return files;
}

test('Phase 3 delivery keeps immutable reports, scoped evidence, archive integrity and retry behavior', async t => {
  const root = await mkdtemp(join(tmpdir(), 'qingxi-phase3-'));
  const db = embedded();
  const passwords = { participant: 'delivery-guest', organizer: 'delivery-organizer' };
  const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'embedded', DATA_DIR: root, APP_BASE_URL: 'https://qingxi.zhiqubao.cn', DOCUMENT_TOKEN_KEY: '51'.repeat(32), DEMO_PASSWORD_HASH: await hashPassword(passwords.participant), ORGANIZER_PASSWORD_HASH: await hashPassword(passwords.organizer) });
  await migrate(db);
  await seedInitial(db, config);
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
  const report = (await db.query("SELECT r.*,w.version AS order_version FROM report_versions r JOIN work_orders w ON w.id=r.work_order_id JOIN sites s ON s.id=w.site_id WHERE s.scenario='D'")).rows[0]!;
  const other = (await db.query("SELECT r.*,w.version AS order_version FROM report_versions r JOIN work_orders w ON w.id=r.work_order_id JOIN sites s ON s.id=w.site_id WHERE s.scenario='C'")).rows[0]!;
  const firstJob = (await db.query('SELECT verification_token_ciphertext FROM document_jobs WHERE report_id=$1 LIMIT 1', [report.id])).rows[0]!;
  const value = decryptToken(firstJob.verification_token_ciphertext, config.DOCUMENT_TOKEN_KEY);
  const order = async (id = report.work_order_id) => (await get('/work-orders/' + id, participant)).json().order;
  const postingUrl = '/reports/' + report.id + '/posting';
  let photoId = '';
  let supplementId = '';
  let sequence = 0;

  await t.test('requires scene access and ready documents', async () => {
    assert.equal((await get('/reports/' + report.id + '/delivery')).statusCode, 401);
    assert.equal((await get('/reports/' + report.id + '/archive')).statusCode, 401);
    assert.equal((await post(postingUrl, {}, participant)).statusCode, 400);
    assert.equal((await get('/reports/' + report.id + '/archive', participant)).statusCode, 404);
    for (let count = 0; count < 6; count++) assert.equal(await runJob(db, config), true);
    assert.equal(await runJob(db, config), false);
    const verification = await post('/verify', { value }, participant);
    assert.equal(verification.statusCode, 200, verification.body);
    assert.equal(verification.json().posting.state, 'pending_return');
    assert.equal(verification.json().evidence.demo_count, report.snapshot.media.length);
    assert.equal(verification.json().content_hash, report.content_hash);
    assert.equal(verification.json().evidence.quantitative_status, 'pass');
    for (const forbidden of ['storage_key', 'site', 'address', 'company', 'amount', 'credit_code']) assert.ok(!(forbidden in verification.json()));
  });

  await t.test('photo upload is scoped, watermarked, versioned and idempotent', async () => {
    const image = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#cabca1' } }).png().toBuffer();
    const version = (await order()).version;
    const query = new URLSearchParams({ requestId: randomUUID(), expectedVersion: String(version), recorder: '演示归档员' });
    const upload = () => api.inject({ method: 'POST', url: '/api/reports/' + report.id + '/posting-photos?' + query, payload: image, headers: { ...headers, cookie: participant, 'content-type': 'image/png' } });
    const uploaded = await upload();
    assert.equal(uploaded.statusCode, 200, uploaded.body);
    photoId = uploaded.json().id;
    const duplicate = await upload();
    assert.equal(duplicate.statusCode, 200, duplicate.body);
    assert.deepEqual(duplicate.json(), uploaded.json());
    assert.equal((await order()).version, version + 1);
    assert.equal((await db.query('SELECT id FROM posting_photos WHERE report_id=$1', [report.id])).rowCount, 1);
    assert.equal((await get('/posting-photos/' + photoId)).statusCode, 401);
    const returned = await get('/posting-photos/' + photoId, participant);
    assert.equal(returned.statusCode, 200);
    assert.equal((await sharp(returned.rawPayload).metadata()).format, 'jpeg');
    assert.equal(digest(returned.rawPayload), uploaded.json().sha256);
    const otherInput = { state: 'posted', location: '演示入口', recorder: '演示归档员', photoIds: [photoId], expectedVersion: (await order(other.work_order_id)).version, requestId: randomUUID() };
    assert.equal((await post('/reports/' + other.id + '/posting', otherInput, participant)).statusCode, 400);
  });

  await t.test('unable-to-post and posted supplements append without changing frozen content', async () => {
    const base = { location: '演示厨房入口', recorder: '演示归档员', expectedVersion: (await order()).version, requestId: randomUUID() };
    assert.equal((await post(postingUrl, { ...base, state: 'unable_to_post' }, participant)).statusCode, 400);
    assert.equal((await post(postingUrl, { ...base, state: 'posted', photoIds: [] }, participant)).statusCode, 400);
    const unable = await post(postingUrl, { ...base, state: 'unable_to_post', explanation: '现场墙面正在维护，已向委托方说明。' }, participant);
    assert.equal(unable.statusCode, 200, unable.body);
    const input = { state: 'posted', location: '演示厨房入口', recorder: '演示归档员', photoIds: [photoId], requestId: randomUUID(), expectedVersion: (await order()).version };
    const saved = await post(postingUrl, input, participant);
    assert.equal(saved.statusCode, 200, saved.body);
    supplementId = saved.json().id;
    assert.equal((await post(postingUrl, input, participant)).statusCode, 200);
    assert.equal((await post(postingUrl, { ...input, requestId: randomUUID() }, participant)).statusCode, 409);
    assert.equal((await post(postingUrl, { ...input, requestId: randomUUID(), expectedVersion: (await order()).version }, participant)).statusCode, 400);
    const delivery = (await get('/reports/' + report.id + '/delivery', participant)).json();
    assert.equal(delivery.records.length, 2);
    sequence = delivery.records.at(-1).sequence;
    assert.equal(sequence, 2);
    assert.equal(delivery.photos[0].supplement_id, supplementId);
    assert.equal((await order()).execution_state, 'archived');
    const frozen = (await db.query('SELECT snapshot,content_hash FROM report_versions WHERE id=$1', [report.id])).rows[0]!;
    assert.equal(frozen.content_hash, report.content_hash);
    assert.equal(digest(canonical(frozen.snapshot)), report.content_hash);
    const verified = (await post('/verify', { value }, participant)).json();
    assert.equal(verified.posting.state, 'posted');
    assert.equal(verified.content_hash, report.content_hash);
    assert.notEqual(verified.posting.content_hash, report.content_hash);
    const pdf = await get('/posting-records/' + supplementId + '/pdf', participant);
    assert.equal(pdf.statusCode, 200, pdf.body);
    assert.equal(pdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
  });

  await t.test('archive contains original documents, paired images, supplements and verifiable manifest', async () => {
    const response = await get('/reports/' + report.id + '/archive', participant);
    assert.equal(response.statusCode, 200, response.body.slice(0, 100));
    assert.equal(response.headers['content-type'], 'application/zip');
    assert.ok(String(response.headers['content-disposition']).includes('DEMO-'));
    const files = unzip(response.rawPayload);
    const manifest = JSON.parse(files.get('manifest.json')!.toString());
    assert.equal(manifest.reportContentHash, report.content_hash);
    assert.equal(manifest.postingStatus, 'posted');
    assert.ok(files.has(report.code + '.pdf'));
    assert.ok(files.has('report-snapshot.json'));
    assert.ok(files.has('reinspection-links.json'));
    assert.ok([...files.keys()].some(name => name.startsWith('pairs/')));
    assert.equal([...files.keys()].filter(name => /posting\/.*\.pdf$/.test(name)).length, 2);
    assert.ok(files.has('posting/' + photoId + '.jpg'));
    assert.equal(manifest.files.length, files.size - 1);
    for (const entry of manifest.files) {
      assert.equal(digest(files.get(entry.name)!), entry.sha256, entry.name);
      assert.equal(files.get(entry.name)!.length, entry.size);
      assert.ok(entry.source);
    }
    const media = JSON.parse(files.get('media-index.json')!.toString());
    assert.equal(media.media.length, report.snapshot.media.length);
    assert.ok(media.media.every((item: { sourceLabel: string }) => item.sourceLabel === '演示预置'));
    const document = await get('/documents/' + report.id + '/report', participant);
    assert.deepEqual(files.get(report.code + '.pdf'), document.rawPayload);
  });

  await t.test('failed-report archive retains handover and reclean relationships', async () => {
    const response = await get('/reports/' + other.id + '/archive', participant);
    assert.equal(response.statusCode, 200, response.body.slice(0, 100));
    const files = unzip(response.rawPayload);
    assert.ok([...files.keys()].some(name => name.startsWith('hazards/') && name.endsWith('.pdf')));
    const links = JSON.parse(files.get('reinspection-links.json')!.toString());
    assert.ok(links.links.some((link: { kind: string; parent_code: string }) => link.kind === 'reclean' && link.parent_code));
    const snapshot = JSON.parse(files.get('report-snapshot.json')!.toString());
    assert.equal(snapshot.snapshot.result, 'fail');
  });

  await t.test('corrupt files reject archive before download starts', async () => {
    const row = (await db.query('SELECT storage_key FROM posting_photos WHERE id=$1', [photoId])).rows[0]!;
    const file = join(root, row.storage_key);
    const original = await readFile(file);
    try {
      await writeFile(file, Buffer.from('corrupt'));
      const reply = await get('/reports/' + report.id + '/archive', participant);
      assert.equal(reply.statusCode, 409, reply.body);
      assert.equal(reply.json().code, 'INTEGRITY');
    } finally { await writeFile(file, original); }
  });

  await t.test('terminal document failure can be retried once with legacy token recovery', async () => {
    await db.query("UPDATE document_jobs SET status='failed',attempts=3,error_code='RENDER_FAILED',verification_token_ciphertext=NULL WHERE report_id=$1 AND kind='certificate_label'", [other.id]);
    const pending = await get('/reports/' + other.id + '/archive', participant);
    assert.equal(pending.statusCode, 409, pending.body);
    assert.equal(pending.json().code, 'DOCUMENTS_PENDING');
    const input = { requestId: randomUUID(), expectedVersion: (await order(other.work_order_id)).version, kind: 'certificate_label' };
    const retry = await post('/reports/' + other.id + '/retry', input, participant);
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal((await post('/reports/' + other.id + '/retry', input, participant)).statusCode, 200);
    assert.equal(await runJob(db, config), true);
    assert.equal(await runJob(db, config), false);
    assert.equal((await get('/documents/' + other.id + '/certificate_label', participant)).statusCode, 200);
  });

  await t.test('organizer revocation and reset invalidate old verification and delivery resources', async () => {
    assert.equal((await post('/reports/' + report.id + '/revoke', { reason: '演示撤销' }, participant)).statusCode, 403);
    assert.equal((await post('/reports/' + report.id + '/revoke', { reason: '演示撤销' }, organizer)).statusCode, 200);
    assert.equal((await post('/verify', { value }, participant)).statusCode, 404);
    const reset = await post('/organizer/reset', { generation: 1, confirmation: '重置演示' }, organizer);
    assert.equal(reset.statusCode, 200, reset.body);
    assert.equal((await get('/reports/' + report.id + '/archive', participant)).statusCode, 401);
    const fresh = await login('participant');
    assert.equal((await get('/reports/' + report.id + '/archive', fresh)).statusCode, 404);
    assert.equal((await get('/reports/' + report.id + '/delivery', fresh)).statusCode, 404);
    assert.equal((await get('/posting-photos/' + photoId, fresh)).statusCode, 404);
    assert.equal((await get('/posting-records/' + supplementId + '/pdf', fresh)).statusCode, 404);
  });
});


test('A4 documents keep footers on their content pages', async () => {
  const snapshot = {
    number: 'DEMO-PRINT-REPORT', version: 1, standard: 'DB43/T 300002-2026', ruleVersion: 'demo-rules-v1',
    site: '演示餐饮点位', address: '演示地址', company: '演示清洗单位', businessDate: '2026-12-13',
    generatedAt: '2026-12-13T04:00:00.000Z', result: 'pass' as const, signatureState: 'both_signed' as const,
    reason: '演示合格记录', deadline: '', signers: ['演示甲', '演示乙'], media: [],
  };
  const certificate = await renderDocument('certificate_a4', snapshot, 'DEMO-PRINT-CERT', 'https://example.invalid/verify#sample', 'a'.repeat(64));
  const record = await renderRecord('张贴归档补充记录', 'DEMO-POSTING-001', ['记录人 演示归档员', '位置 演示厨房入口']);
  for (const pdf of [certificate, record]) {
    assert.equal((pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length, 1);
    assert.ok(pdf.toString('latin1').includes('/MediaBox [0 0 595.28 841.89]'));
  }
});
