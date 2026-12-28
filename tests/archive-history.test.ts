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

function unzip(source: Buffer) {
  const files = new Map<string, Buffer>();
  const count = source.readUInt16LE(source.length - 12);
  let offset = source.readUInt32LE(source.length - 6);
  for (let index = 0; index < count; index++) {
    const size = source.readUInt32LE(offset + 24);
    const nameSize = source.readUInt16LE(offset + 28);
    const name = source.subarray(offset + 46, offset + 46 + nameSize).toString('utf8');
    const local = source.readUInt32LE(offset + 42);
    const dataStart = local + 30 + source.readUInt16LE(local + 26) + source.readUInt16LE(local + 28);
    files.set(name, source.subarray(dataStart, dataStart + size));
    offset += 46 + nameSize + source.readUInt16LE(offset + 30) + source.readUInt16LE(offset + 32);
  }
  return files;
}

test('archive history keeps report snapshots immutable and appends corrections and baselines', async t => {
  const root = await mkdtemp(join(tmpdir(), 'qingxi-archive-history-'));
  const db = embedded();
  const passwords = { participant: 'history-participant', organizer: 'history-organizer' };
  const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'embedded', DATA_DIR: root, APP_BASE_URL: 'https://qingxi.zhiqubao.cn', DOCUMENT_TOKEN_KEY: '39'.repeat(32), DEMO_PASSWORD_HASH: await hashPassword(passwords.participant), ORGANIZER_PASSWORD_HASH: await hashPassword(passwords.organizer) });
  await migrate(db);
  await seedInitial(db, config);
  const api = await makeApi(db, config);
  t.after(async () => { await api.close(); await db.end(); await rm(root, { recursive: true, force: true }); });
  const headers = { origin: config.APP_BASE_URL, 'x-qingxi-request': '1' };
  const post = (path: string, payload: object, cookie = '') => api.inject({ method: 'POST', url: '/api' + path, payload, headers: { ...headers, cookie } });
  const get = (path: string, cookie = '') => api.inject({ url: '/api' + path, headers: { cookie } });
  const login = await post('/login', { role: 'participant', password: passwords.participant });
  const participant = login.cookies[0]!.name + '=' + login.cookies[0]!.value;
  for (let index = 0; index < 6; index++) assert.equal(await runJob(db, config), true);
  const report = (await db.query("SELECT r.id,r.work_order_id,r.snapshot,r.content_hash,r.file_hash,r.storage_key,w.version FROM report_versions r JOIN work_orders w ON w.id=r.work_order_id JOIN sites s ON s.id=w.site_id WHERE s.scenario='D'")).rows[0]!;
  assert.equal((await get('/reports/' + report.id + '/corrections', participant)).statusCode, 200);
  const correction = { requestId: randomUUID(), expectedVersion: report.version, reason: '门店名称录入补充', content: '现场核对后补充门店备案简称。', summary: '补充门店简称', recordedBy: '演示记录人' };
  const first = await post('/reports/' + report.id + '/corrections', correction, participant);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal((await post('/reports/' + report.id + '/corrections', correction, participant)).statusCode, 200);
  const history = await get('/reports/' + report.id + '/corrections', participant);
  assert.equal(history.statusCode, 200, history.body);
  assert.equal(history.json().corrections.length, 1);
  assert.equal(history.json().corrections[0].reason, correction.reason);
  const after = (await db.query('SELECT snapshot,content_hash,file_hash,storage_key FROM report_versions WHERE id=$1', [report.id])).rows[0]!;
  assert.equal(canonical(after.snapshot), canonical(report.snapshot));
  assert.equal(after.content_hash, report.content_hash);
  assert.equal(after.file_hash, report.file_hash);
  assert.equal(after.storage_key, report.storage_key);
  assert.equal((await db.query('SELECT id FROM acceptance_checks WHERE work_order_id=$1', [report.work_order_id])).rowCount > 0, true);
  assert.equal((await db.query('SELECT id FROM hazards')).rowCount > 0, true);
  const guard = await db.connect();
  try {
    await guard.query('BEGIN');
    await guard.query("UPDATE report_versions SET status='superseded' WHERE id=$1", [report.id]);
    await assert.rejects(guard.query("UPDATE report_versions SET snapshot='{}'::jsonb WHERE id=$1", [report.id]));
  } finally { await guard.query('ROLLBACK'); guard.release(); }
  await db.query("INSERT INTO acceptance_history(id,session_id,generation,work_order_id,event_type,result,checks,recorded_by) SELECT $1,session_id,generation,id,'baseline',acceptance_result,'[]'::jsonb,'测试基线' FROM work_orders WHERE id=$2", [randomUUID(), report.work_order_id]);
  await assert.rejects(db.query("UPDATE acceptance_history SET result='fail' WHERE work_order_id=$1", [report.work_order_id]));
  const archive = await get('/reports/' + report.id + '/archive', participant);
  assert.equal(archive.statusCode, 200, archive.body.slice(0, 100));
  const files = unzip(archive.rawPayload);
  const manifest = JSON.parse(files.get('manifest.json')!.toString());
  assert.equal(manifest.reportContentHash, report.content_hash);
  assert.ok(manifest.factScope.original.includes('report-snapshot.json'));
  assert.ok(manifest.factScope.laterRecords.includes('report-corrections.json'));
  const correctionFile = JSON.parse(files.get('report-corrections.json')!.toString());
  assert.equal(correctionFile.corrections.length, 1);
  assert.equal(correctionFile.originalSnapshotHash, report.content_hash);
});
