import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApi } from '../src/server/api.js';
import { loadConfig } from '../src/server/config.js';
import type { Database } from '../src/server/db.js';

test('Phase 5 forwarded addresses are accepted only from the configured gateway network', async () => {
  const db = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Database;
  const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'unused', DOCUMENT_TOKEN_KEY: '51'.repeat(32), DEMO_PASSWORD_HASH: 'scrypt$unused', ORGANIZER_PASSWORD_HASH: 'scrypt$unused', TRUST_PROXY: '172.31.16.0/28' });
  for (const trust of [undefined, config.TRUST_PROXY]) {
    const api = await makeApi(db, { ...config, TRUST_PROXY: trust });
    api.get('/test-ip', async request => ({ ip: request.ip }));
    try {
      for (const address of ['172.31.16.2', '192.0.2.20']) {
        const response = await api.inject({ url: '/test-ip', remoteAddress: address, headers: { 'x-forwarded-for': '203.0.113.10' } });
        assert.equal(response.json().ip, trust && address === '172.31.16.2' ? '203.0.113.10' : address);
      }
      const response = await api.inject({ url: '/test-ip', remoteAddress: '172.31.16.2', headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.10' } });
      assert.equal(response.json().ip, trust ? '203.0.113.10' : '172.31.16.2');
    } finally { await api.close(); }
  }
});
