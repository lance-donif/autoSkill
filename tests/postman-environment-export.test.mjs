import assert from 'node:assert/strict';
import test from 'node:test';
import { exportPostman } from '../skills/autoskill/app/autoskill/replay/postman.mjs';

test('Postman export omits unused environment data and never copies credential values', () => {
  const [, environment] = exportPostman('模拟项目', [{
    kind: 'api', id: 'TC-API-001', title: '模拟接口', path: '/item', method: 'GET', assertions: { status: 200 },
    params: { color: '{{COLOR}}', region: '{{PUBLIC_ALIAS}}' }, headers: { Authorization: 'Bearer {{PUBLIC_ALIAS}}', 'X-Trace': '{{MOCK_TOKEN}}' },
  }], 'http://127.0.0.1', {
    COLOR: 'green', UNUSED: 'local-only', PUBLIC_ALIAS: 'mock-secret-001', MOCK_TOKEN: 'mock-token-001',
  });
  const values = Object.fromEntries(environment.values.map(({ key, type, value }) => [key, { type, value }]));
  assert.deepEqual(values.COLOR, { type: 'default', value: 'green' });
  assert.equal(values.UNUSED, undefined);
  for (const key of ['PUBLIC_ALIAS', 'MOCK_TOKEN']) assert.deepEqual(values[key], { type: 'secret', value: '' });
  const serialized = JSON.stringify(environment);
  for (const value of ['local-only', 'mock-secret-001', 'mock-token-001']) assert.ok(!serialized.includes(value));
});
