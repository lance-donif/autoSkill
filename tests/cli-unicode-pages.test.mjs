import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixtures/cli-regression-project.mjs';

test('CLI-026: each Unicode text page is valid and returned offsets resume exactly at the next code point', async (t) => {
  const { cli } = await fixture(t);
  const text = 'A🧪B𠮷C';
  assert.equal((await cli(['knowledge', 'write', 'qa', 'unicode.md', '--file', '-'], text)).code, 0);
  const read = (args) => cli(['knowledge', 'read', 'qa', 'unicode.md', ...args]);
  const all = (await read(['--all'])).body;
  assert.equal(all.content, text);
  let next = 0;
  const parts = [];
  do {
    const { code, body } = await read(['--offset', String(next), '--length', '2', '--revision', all.content_revision]);
    assert.equal(code, 0);
    assert.equal(body.content.isWellFormed(), true);
    assert.equal(body.offset, next);
    assert.equal(body.total_length, 5);
    assert.ok(body.next_offset === null || body.next_offset > next);
    parts.push(body.content);
    next = body.next_offset;
  } while (next !== null);
  assert.deepEqual(parts, ['A🧪', 'B𠮷', 'C']);
  assert.equal(parts.join(''), text);
});
