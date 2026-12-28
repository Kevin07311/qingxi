import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';

const [baseUrl, credentialFile, outputFile, consent] = process.argv.slice(2);
if (!baseUrl || !credentialFile || !outputFile || consent !== '--reset-scene') {
  throw Error('Usage: node scripts/verify-deployment.mjs HTTPS_URL CREDENTIALS OUTPUT --reset-scene');
}
const base = new URL(baseUrl).origin;
assert.ok(base.startsWith('https://'));
const credentials = JSON.parse(await readFile(credentialFile, 'utf8'));
const cookies = {};
const checks = [];
let resetNeeded = false;
let result = { base, startedAt: new Date().toISOString(), checks };
const record = name => checks.push({ name, passed: true });
async function request(route, { method = 'GET', body, role = 'participant', headers = {}, expected = 200, anonymous = false } = {}) {
  const response = await fetch(base + route, {
    method,
    headers: {
      ...(method === 'POST' ? { origin: base, 'x-qingxi-request': '1', 'content-type': 'application/json' } : {}),
      ...(!anonymous && cookies[role] ? { cookie: cookies[role] } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: Buffer.isBuffer(body) ? body : JSON.stringify(body) }),
  });
  assert.equal(response.status, expected, method + ' ' + route.split('?')[0]);
  return response;
}
const json = async (route, options) => (await request(route, options)).json();
async function login(role) {
  const response = await request('/api/login', { method: 'POST', body: { role, password: credentials[role] }, anonymous: true });
  const cookie = response.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /Secure/i);
  assert.match(cookie, /SameSite=Lax/i);
  cookies[role] = cookie.split(';')[0];
  return response.json();
}
async function reset() {
  const session = await json('/api/session', { role: 'organizer' });
  const response = await request('/api/organizer/reset', { method: 'POST', role: 'organizer', body: { generation: session.generation, confirmation: '重置演示' } });
  cookies.organizer = response.headers.get('set-cookie').split(';')[0];
  await response.json();
  await login('participant');
  const seeded = await json('/api/overview');
  for (const order of seeded.orders.filter(row => ['C', 'D'].includes(row.scenario) && !row.parent_id)) await waitForDocuments(order.id);
}
async function waitForDocuments(orderId) {
  for (let attempt = 0; attempt < 45; attempt++) {
    const detail = await json('/api/work-orders/' + orderId);
    if (detail.documents.length >= 3 && detail.documents.every(row => row.status === 'succeeded')) return detail;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw Error('Document worker did not finish in 45 seconds');
}
const detail = id => json('/api/work-orders/' + id);
async function action(id, name, body, expected = 200, version) {
  const current = await detail(id);
  return json('/api/work-orders/' + id + '/actions/' + name, {
    method: 'POST', expected,
    body: { ...body, requestId: randomUUID(), expectedVersion: version ?? current.order.version },
  });
}
async function start(id, siteId) {
  const qr = await json('/api/sites/' + siteId + '/qr');
  assert.equal(new URL(qr.scanUrl).origin, base);
  assert.equal(new URL(qr.scanUrl).pathname, '/scan');
  const siteToken = new URL(qr.scanUrl).hash.slice(1);
  const scanned = await json('/api/site-scan', { method: 'POST', body: { siteToken } });
  assert.equal(scanned.site.id, siteId);
  await action(id, 'verify_site', { siteToken });
  await action(id, 'preflight', {
    briefedBy: '集成测试交底人（演示）', safetyOfficer: '集成测试安全员（演示）', siteSupervisor: '集成测试负责人（演示）',
    warningSigns: true, combustiblesRemoved: true, gasPowerIsolated: true, fireSystemConfirmed: true,
    extinguisherType: '干粉灭火器', extinguisherCount: 2, openFlameChecked: true, fireSystemRemoved: false,
    fireSystemApprovalName: '', fireSystemApprovalMethod: '', hotWorkRequired: false, hotWorkPermitNumber: '', hotWorkApprover: '',
  });
  await action(id, 'start_work', {});
}
try {
  await request('/api/overview', { anonymous: true, expected: 401 });
  await request('/api/login', { method: 'POST', anonymous: true, body: {}, headers: { origin: 'https://example.invalid' }, expected: 403 });
  await request('/api/login', { method: 'POST', anonymous: true, body: {}, headers: { 'x-qingxi-request': '' }, expected: 403 });
  await login('participant');
  await login('organizer');
  await request('/api/organizer/review', { expected: 403 });
  record('unauthenticated, same-origin, request header, role and secure-cookie checks');
  for (const route of ['/', '/client/dashboard', '/client/sites', '/client/quotation', '/organizer', '/presenter', '/scan']) {
    const response = await request(route);
    assert.match(await response.text(), /<div id="app"><\/div>/);
    assert.match(response.headers.get('x-robots-tag'), /noindex/);
  }
  for (const route of ['/.env', '/data/', '/deploy/', '/migrations/', '/src/', '/node_modules/']) await request(route, { expected: 404 });
  await request('/api/not-found', { expected: 404 });
  record('frontend route responses, noindex and private-path denial');
  await reset();
  resetNeeded = true;
  const initialDashboard = await json('/api/client/dashboard');
  assert.deepEqual(initialDashboard.counts, { orders: 5, pass: 1, fail: 1, incomplete: 0, refused: 1, reclean: 1, due: 3 });
  const overview = await json('/api/overview');
  const order = (scenario, state) => overview.orders.find(row => row.scenario === scenario && (!state || row.execution_state === state));
  const site = scenario => overview.sites.find(row => row.scenario === scenario);
  const a = order('A');
  await start(a.id, site('A').id);
  let current = await detail(a.id);
  const functional = current.positions.find(row => row.code === 'water_wheel');
  const image = await sharp(Buffer.from('<svg width="320" height="240" xmlns="http://www.w3.org/2000/svg"><rect width="320" height="240" fill="#d8ece8"/><text x="30" y="120" font-size="18">AUTOMATED DEMO FIXTURE</text></svg>')).png().toBuffer();
  async function upload(safety, expected = 200, data = image, mime = 'image/png') {
    current = await detail(a.id);
    const query = new URLSearchParams({ componentId: functional.id, position: '旋转状态', phase: 'process', requestId: randomUUID(), expectedVersion: String(current.order.version), capturedBy: '自动化示意图（演示）', functionalSafetyConfirmed: String(safety) });
    return json('/api/work-orders/' + a.id + '/media?' + query, { method: 'POST', body: data, headers: { 'content-type': mime }, expected });
  }
  await upload(false, 400);
  await upload(true, 400, Buffer.from('invalid-image'));
  await upload(true);
  current = await detail(a.id);
  const uploaded = current.media.find(row => row.source === 'native_capture');
  assert.ok(uploaded);
  await request('/api/media/' + uploaded.id, { anonymous: true, expected: 401 });
  assert.match((await request('/api/media/' + uploaded.id)).headers.get('content-type'), /image/);
  await action(a.id, 'work_record', { componentCode: 'hood', methods: ['人工刷洗'], operatorName: '演示作业员', note: '', wasteDisposal: '' }, 409, current.order.version - 1);
  for (const part of current.positions.filter(row => row.applicability === 'applicable')) {
    await action(a.id, 'work_record', { componentCode: part.code, methods: ['拆卸清洗', '高压冲洗'], operatorName: '集成测试作业员（演示）', note: '自动化集成测试', wasteDisposal: '集中收集（演示）' });
  }
  current = await detail(a.id);
  const acceptanceChecks = state => current.positions.filter(row => row.applicability === 'applicable').flatMap(part => ['visual', ...(part.functional.length ? ['functional'] : []), 'quantitative'].map(kind => ({ componentCode: part.code, kind, state, result: state === 'tested' ? 'pass' : null, note: '集成测试（演示）' })));
  assert.equal((await action(a.id, 'acceptance', { examiner: '集成测试验收员（演示）', checks: acceptanceChecks('not_tested') })).acceptanceResult, 'incomplete');
  assert.equal((await action(a.id, 'acceptance', { examiner: '集成测试验收员（演示）', checks: acceptanceChecks('tested') })).acceptanceResult, 'pass');
  await action(a.id, 'restoration', { confirmedBy: '集成测试恢复人（演示）', gasPower: true, removedComponents: true, fireSystem: true, noGasOrPowerReason: '' });
  for (const party of ['contractor', 'client']) await action(a.id, 'sign', { party, name: '集成测试签署人（演示）', refused: false, refusalReason: '' });
  current = await waitForDocuments(a.id);
  assert.equal(current.order.signature_state, 'both_signed');
  const reportId = current.documents[0].report_id;
  assert.ok(reportId);
  for (const kind of ['report', 'certificate_a4', 'certificate_label']) {
    const route = '/api/documents/' + reportId + '/' + kind;
    await request(route, { anonymous: true, expected: 401 });
    const response = await request(route);
    assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
    assert.match(response.headers.get('cache-control'), /no-store/);
  }
  const delivery = await json('/api/reports/' + reportId + '/delivery');
  current = await detail(a.id);
  const postingQuery = new URLSearchParams({ requestId: randomUUID(), expectedVersion: String(current.order.version), recorder: '自动化张贴示意图（演示）' });
  const photo = await json('/api/reports/' + reportId + '/posting-photos?' + postingQuery, { method: 'POST', body: image, headers: { 'content-type': 'image/png' } });
  await request('/api/posting-photos/' + photo.id, { anonymous: true, expected: 401 });
  await request('/api/posting-photos/' + photo.id);
  current = await detail(a.id);
  await json('/api/reports/' + reportId + '/posting', { method: 'POST', body: { requestId: randomUUID(), expectedVersion: current.order.version, state: 'posted', location: '集成测试演示张贴位', recorder: '集成测试记录人（演示）', explanation: '自动化示意图用于联调验收', photoIds: [photo.id] } });
  current = await detail(a.id);
  await json('/api/reports/' + reportId + '/posting', { method: 'POST', body: { requestId: randomUUID(), expectedVersion: current.order.version, state: 'unable_to_post', location: '集成测试演示张贴位', recorder: '集成测试记录人（演示）', explanation: '自动化验证无法张贴分支，现场张贴待实机验收', photoIds: [] } });
  const archiveResponse = await request('/api/reports/' + reportId + '/archive');
  assert.equal(Buffer.from(await archiveResponse.arrayBuffer()).subarray(0, 2).toString(), 'PK');
  record('A workflow, synthetic image upload, safety checks, stale version, incomplete/pass, dual signatures, three PDFs, synthetic posting-photo upload, posted/unable supplements and ZIP');
  const b = order('B');
  await start(b.id, site('B').id);
  assert.equal((await action(b.id, 'measurement', { componentCode: 'hood', pointName: '集油槽边缘', thicknessMm: 4.99, recordedBy: '集成测试（演示）', note: '' })).triggered, false);
  assert.equal((await action(b.id, 'measurement', { componentCode: 'hood', pointName: '集油槽边缘', thicknessMm: 5, recordedBy: '集成测试（演示）', note: '' })).triggered, true);
  const history = await json('/api/client/sites/' + site('C').id + '/history');
  assert.ok(JSON.stringify(history).includes('fail'));
  const c = order('C', 'issued');
  const reclean = order('C', 'assigned');
  assert.equal(reclean.parent_id, c.id);
  const d = await detail(order('D').id);
  assert.equal(d.order.acceptance_result, 'pass');
  assert.equal(d.order.signature_state, 'client_refused');
  record('B threshold boundary, C failed-report/reclean chain and D independent pass/refusal');
  const quote = await json('/api/client/quotation');
  assert.equal(quote.totalFen, 296000);
  await json('/api/organizer/review', { role: 'organizer' });
  await request('/api/organizer/feedback/export', { role: 'organizer' });
  record('client dashboard, site history, fictional quotation and organizer review/export');
  const oldCookie = cookies.participant;
  const oldMedia = uploaded.id;
  await reset();
  resetNeeded = false;
  await request('/api/overview', { headers: { cookie: oldCookie }, expected: 401 });
  await request('/api/media/' + oldMedia, { expected: 404 });
  await request('/api/documents/' + reportId + '/report', { expected: 404 });
  assert.deepEqual((await json('/api/client/dashboard')).counts, initialDashboard.counts);
  record('reset invalidates old login, media and reports and restores A/B/C/D dashboard');
  result.passed = true;
} catch (error) {
  result.passed = false;
  result.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  if (resetNeeded) {
    try { await reset(); result.cleanupReset = true; }
    catch (error) { result.cleanupReset = false; result.cleanupError = error.message; }
  }
  result.finishedAt = new Date().toISOString();
  result.syntheticMedia = true;
  result.browserClickThrough = false;
  result.realPhoneWechat = false;
  result.physicalPrintAndScan = false;
  await writeFile(outputFile, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
}
