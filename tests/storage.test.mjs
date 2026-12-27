import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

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

test('restore checks identity, shape, confirmation and preserves UTF-8 across reads', async t=>{
  const {api}=await start(t);
  const {api: other}=await start(t);
  const id=(await api('data/status')).data_id;
  const wrong=(await other('data/status')).data_id;
  assert.notEqual(id,wrong);
  await api('settings',{theme:'dark'},200,'PUT');
  await api('data/clear',{include_projects:true,expected_data_id:wrong},409);
  await api('settings',{expected_data_id:wrong,theme:'light'},409,'PUT');
  const snapshot=await api('data/export');
  await api('data/import',{...snapshot,expected_data_id:id},409);
  const confirm={expected_data_id:id,confirm_replace:true};
  await api('data/import',{note:'projects',...confirm},400);
  assert.deepEqual(await api('data/export'),snapshot);
  const large={id:'p1',name:'大'.repeat(30000),base_url:'http://localhost'};
  await api('data/import',{...snapshot,projects:[large],...confirm});
  const restored=await api('data/export');
  assert.equal(restored.projects[0].name,large.name);
  assert.equal(restored.settings.theme,'dark');
  assert.equal(restored.revision,snapshot.revision+1);
});

test('invalid stored state cannot be overwritten by settings', async t=>{
  const {api,dir}=await start(t);
  await api('projects',{id:'p1',name:'demo',base_url:'http://localhost'});
  const db=new DatabaseSync(join(dir,'autoskill.db'));
  try {
    const read=()=>db.prepare("SELECT value FROM autoskill_kv WHERE key='state'").get().value;
    const data=JSON.parse(read());
    data.settings.browser={mode:'unexpected'};
    const bad=JSON.stringify(data);
    db.prepare("UPDATE autoskill_kv SET value=? WHERE key='state'").run(bad);
    await api('settings',{theme:'dark'},500,'PUT');
    assert.equal(read(),bad);
  } finally {db.close()}
});
