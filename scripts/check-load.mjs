import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
const [baseUrl, credentialFile, outputFile, durationValue = '60', clientValue = '12'] = process.argv.slice(2);
if (!baseUrl || !credentialFile || !outputFile) throw Error('Usage: node scripts/check-load.mjs HTTPS_URL CREDENTIALS OUTPUT [SECONDS] [CLIENTS]');
const base = new URL(baseUrl).origin;
const credentials = JSON.parse(await readFile(credentialFile, 'utf8'));
const login = await fetch(base + '/api/login', { method: 'POST', headers: { origin: base, 'x-qingxi-request': '1', 'content-type': 'application/json' }, body: JSON.stringify({ role: 'participant', password: credentials.participant }) });
assert.equal(login.status, 200);
const cookie = login.headers.get('set-cookie').split(';')[0];
const get = route => fetch(base + route, { headers: { cookie } });
const overview = await (await get('/api/overview')).json();
const order = overview.orders.find(row => row.scenario === 'D');
const detail = await (await get('/api/work-orders/' + order.id)).json();
const report = detail.documents.find(row => row.status === 'succeeded');
assert.ok(report);
const routes = ['/api/client/dashboard', '/api/overview', '/api/work-orders/' + order.id, '/api/client/quotation', '/api/documents/' + report.report_id + '/report', '/api/health'];
const startedAt = new Date().toISOString();
const durationMs = Number(durationValue) * 1000;
const clients = Number(clientValue);
assert.ok(Number.isInteger(clients) && clients > 0 && Number.isFinite(durationMs) && durationMs > 0);
const begin = performance.now();
const end = begin + durationMs;
const samples = [];
const errors = [];
let bytes = 0;
let index = 0;
const coexistence = [];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function client() {
  while (performance.now() < end) {
    const routeIndex = index++ % routes.length;
    const start = performance.now();
    try {
      const response = await get(routes[routeIndex]);
      const data = await response.arrayBuffer();
      if (response.status !== 200) errors.push({ routeIndex, status: response.status });
      else bytes += data.byteLength;
    } catch (error) { errors.push({ routeIndex, error: error.message }); }
    samples.push(performance.now() - start);
    await wait(150);
  }
}
async function otherSites() {
  while (performance.now() < end) {
    for (const site of ['https://zhiqubao.cn/', 'https://xuanpei.zhiqubao.cn/']) {
      const start = performance.now();
      try { const response = await fetch(site); await response.arrayBuffer(); coexistence.push({ site, status: response.status, ms: performance.now() - start }); }
      catch (error) { coexistence.push({ site, error: error.message }); }
    }
    await wait(1000);
  }
}
await Promise.all([...Array.from({ length: clients }, client), otherSites()]);
samples.sort((a, b) => a - b);
const percentile = p => Math.round(samples[Math.max(0, Math.ceil(samples.length * p) - 1)] * 100) / 100;
const result = { startedAt, finishedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - begin), clients, pausePerClientMs: 150, scope: 'authenticated reads, dashboard, work-order detail, quotation, PDF download and health', requests: samples.length, errors, bytes, latencyMs: { median: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: percentile(1) }, coexistence: ['https://zhiqubao.cn/', 'https://xuanpei.zhiqubao.cn/'].map(site => { const values = coexistence.filter(row => row.site === site); return { site, requests: values.length, failures: values.filter(row => row.status !== 200), maxMs: Math.round(Math.max(...values.map(row => row.ms || 0)) * 100) / 100 }; }) };
result.passed = errors.length === 0 && result.coexistence.every(row => row.failures.length === 0);
await writeFile(outputFile, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
if (!result.passed) process.exitCode = 1;
