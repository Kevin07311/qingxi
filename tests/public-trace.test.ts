import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeApi } from '../src/server/api.js';
import { loadConfig } from '../src/server/config.js';
import { migrate } from '../src/server/migrate.js';
import { seedInitial } from '../src/server/seed.js';
import { decryptToken, digest, canonical, hashPassword, token } from '../src/server/security.js';
import { embedded } from '../scripts/embedded.js';
import { runJob } from '../src/server/worker.js';
import { cycleFor } from '../src/server/public-trace.js';

test('public cycle status uses Beijing natural days and a seven day warning window', () => {
  assert.deepEqual(cycleFor(null, 90, '2026-12-27'), { due: null, status: 'no_record' });
  assert.deepEqual(cycleFor('2026-09-28', 90, '2026-12-27'), { due: '2026-12-27', status: 'due_soon' });
  assert.deepEqual(cycleFor('2026-09-21', 90, '2026-12-27'), { due: '2026-12-20', status: 'overdue' });
  assert.deepEqual(cycleFor('2026-10-07', 90, '2026-12-27'), { due: '2027-01-05', status: 'normal' });
});

test('anonymous public trace mirrors the company read surface for this store and offers no writes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'qingxi-public-trace-'));
  const db = embedded();
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'embedded', DATA_DIR: root, APP_BASE_URL: 'https://qingxi.zhiqubao.cn',
    DOCUMENT_TOKEN_KEY: '49'.repeat(32), DEMO_PASSWORD_HASH: await hashPassword('public-guest'), ORGANIZER_PASSWORD_HASH: await hashPassword('public-organizer'),
  });
  const api = await makeApi(db, config);
  t.after(async () => { await api.close(); await db.end(); await rm(root, { recursive: true, force: true }); });
  await migrate(db);
  await seedInitial(db, config);
  for (let count = 0; count < 6; count++) assert.equal(await runJob(db, config), true);
  const fixture = (await db.query<{ trace_site_id: string; report_code: string; report_id: string; work_order_id: string; trace_ciphertext: string }>(
    "SELECT s.trace_site_id,r.code AS report_code,r.id AS report_id,r.work_order_id,c.token_ciphertext AS trace_ciphertext FROM sites s JOIN work_orders w ON w.site_id=s.id JOIN report_versions r ON r.work_order_id=w.id JOIN site_trace_codes c ON c.trace_site_id=s.trace_site_id AND c.status='active' WHERE s.scenario='D' AND r.status='issued' LIMIT 1",
  )).rows[0]!;
  const traceCode = decryptToken(fixture.trace_ciphertext, config.DOCUMENT_TOKEN_KEY);
  const sourceReport = (await db.query<{ id: string; session_id: string; generation: number; work_order_id: string; snapshot: Record<string, unknown> }>(
    'SELECT id,session_id,generation,work_order_id,snapshot FROM report_versions WHERE id=$1', [fixture.report_id],
  )).rows[0]!;
  let oldestHistoricalCode = '';
  for (let index = 1; index <= 32; index++) {
    const code = index === 1 ? 'HISTORY-1234567890' : 'HISTORY-' + String(index).padStart(2, '0');
    if (index === 1) oldestHistoricalCode = code;
    const snapshot = { ...sourceReport.snapshot, number: code, version: index + 1, businessDate: new Date(Date.UTC(2027, 0, index)).toISOString().slice(0, 10) };
    await db.query(
      "INSERT INTO report_versions(id,session_id,generation,work_order_id,code,version,status,snapshot,content_hash) VALUES($1,$2,$3,$4,$5,$6,'issued',$7,$8)",
      [randomUUID(), sourceReport.session_id, sourceReport.generation, sourceReport.work_order_id, code, index + 1, JSON.stringify(snapshot), digest(canonical(snapshot))],
    );
  }
  const get = (url: string) => api.inject({ method: 'GET', url: url.startsWith('/api/') ? url : '/api' + url });
  const base = '/public/trace-sites/' + traceCode;

  const response = await get(base);
  assert.equal(response.statusCode, 200, response.body);
  const view = response.json();
  assert.equal(view.standard, 'DB43/T 300002-2026', 'the standard identifier must remain readable');
  assert.equal(view.site.traceSiteId, fixture.trace_site_id);
  assert.ok(view.company?.name, 'the serving company is shown to anonymous visitors');
  assert.ok(view.orders.length > 0, 'every work order of the store is listed, not only issued reports');
  assert.ok(view.orders.every((row: { site_name: string }) => row.site_name === view.site.name));
  assert.equal(view.cycleStatus, 'normal', 'the issued passing report supersedes the seed baseline');
  assert.equal(view.reports.length, 33);
  const oldestHistorical = view.reports.find((row: { code: string }) => row.code === oldestHistoricalCode);
  assert.ok(oldestHistorical, 'the 32nd ranked report remains in the public history list');
  assert.equal(oldestHistorical.code, 'HISTORY-1234567890', 'a report code with ten digits is not mistaken for a phone number');
  assert.deepEqual(oldestHistorical.documents, [], 'history rows without generated documents expose no download links');

  const record = view.reports.find((row: { code: string }) => row.code === fixture.report_code);
  assert.ok(record);
  assert.deepEqual(record.documents.map((row: { kind: string }) => row.kind).sort(), ['certificate_a4', 'certificate_label', 'report'], 'the issued report links the full report and both certificates');
  assert.ok(record.media.length > 0, 'the issued report links its cleaning images');
  for (const document of record.documents) {
    const pdf = await get(document.url);
    assert.equal(pdf.statusCode, 200, pdf.body);
    assert.equal(pdf.headers['content-type'], 'application/pdf');
    const bytes = pdf.rawPayload.toString('latin1');
    assert.ok(bytes.startsWith('%PDF-'));
    assert.ok(!bytes.includes('公开摘要'), 'anonymous visitors get the original report, not the redacted summary');
  }
  const imageUrl = record.media[0].url;
  const image = await get(imageUrl);
  assert.equal(image.statusCode, 200, image.body);
  assert.match(String(image.headers['content-type']), /^image\//);
  assert.ok(Buffer.isBuffer(image.rawPayload) && image.rawPayload.length > 0);
  const archive = await get(base + '/reports/' + fixture.report_id + '/archive');
  assert.equal(archive.statusCode, 200, archive.body);
  assert.equal(archive.headers['content-type'], 'application/zip');

  const detail = await get(base + '/work-orders/' + fixture.work_order_id);
  assert.equal(detail.statusCode, 200, detail.body);
  const detailView = detail.json();
  assert.equal(detailView.order.id, fixture.work_order_id);
  assert.ok(detailView.media.length > 0 && detailView.documents.length > 0, 'anonymous visitors see the full work-order record');
  assert.equal((await get(base + '/reports/' + fixture.report_id + '/delivery')).statusCode, 200);
  assert.equal((await get(base + '/reports/' + fixture.report_id + '/corrections')).json().corrections.length, 0);

  const otherOrder = (await db.query<{ id: string }>(
    'SELECT w.id FROM work_orders w JOIN sites s ON s.id=w.site_id WHERE s.session_id=$1 AND s.generation=$2 AND s.trace_site_id<>$3 LIMIT 1',
    [sourceReport.session_id, sourceReport.generation, fixture.trace_site_id],
  )).rows[0]!;
  assert.equal((await get(base + '/work-orders/' + otherOrder.id)).statusCode, 404, "another store's work order stays invisible");
  const otherMedia = (await db.query<{ id: string }>('SELECT m.id FROM media_evidence m WHERE m.work_order_id=$1 LIMIT 1', [otherOrder.id])).rows[0];
  if (otherMedia) assert.equal((await get(base + '/media/' + otherMedia.id)).statusCode, 404, "another store's image stays invisible");
  assert.equal((await get(base + '/media/00000000-0000-4000-8000-000000000000')).statusCode, 404);

  // 匿名镜像只有读取接口：写操作落到不存在的路由。
  const write = await api.inject({ method: 'POST', url: '/api' + base + '/work-orders/' + fixture.work_order_id + '/actions/sign', headers: { origin: config.APP_BASE_URL, 'x-qingxi-request': '1' }, payload: { party: 'client', name: '匿名', requestId: randomUUID(), expectedVersion: 1 } });
  assert.equal(write.statusCode, 404);
  for (const value of [token(), 'not-a-code']) assert.equal((await get('/public/trace-sites/' + value + '/overview')).statusCode, 404);

  const codeId = (await db.query<{ id: string }>("SELECT id FROM site_trace_codes WHERE trace_site_id=$1 AND status='active' LIMIT 1", [fixture.trace_site_id])).rows[0]!.id;
  await db.query("UPDATE site_trace_codes SET status='revoked',revoked_at=now(),reason='test' WHERE id=$1", [codeId]);
  assert.equal((await get(base)).statusCode, 404);
  assert.equal((await get(base + '/work-orders/' + fixture.work_order_id)).statusCode, 404);
});
