import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

export async function start(t) {
  const dir = await mkdtemp(join(tmpdir(), 'autoSkill 测试 '));
  const child = spawn(resolve(process.env.AUTOSKILL_BLOOD_BIN || 'autoskill-blood'), ['serve','0','0',dir], {
    env: {...process.env, AUTOSKILL_DATA_DIR: dir, AUTOSKILL_HOST_TOKEN: ''}, stdio: ['ignore','pipe','inherit'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.pid && child.kill()) await once(child, 'close');
    await rm(dir, {recursive:true, force:true});
  });
  const lines = createInterface({input: child.stdout});
  const [line] = await once(lines, 'line', {signal: AbortSignal.timeout(8000)});
  const base = 'http://127.0.0.1:' + JSON.parse(line).port;
  async function api(path,body,code=200,method=body?'POST':'GET') {
    const res = await fetch(base+'/api/'+path,{method,body:JSON.stringify(body),headers:{'content-type':'application/json'},signal:AbortSignal.timeout(15000)});
    const data = await res.json();
    assert.equal(res.status,code,JSON.stringify(data).slice(0,200));
    return data;
  }
  return {dir, api, base};
}
