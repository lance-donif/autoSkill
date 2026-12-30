import assert from 'node:assert/strict';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {start} from './support/server.mjs';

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
    db.exec('PRAGMA busy_timeout = 5000');
    const hasMetaTable=()=>{
      const row=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='autoskill_schema_meta'").get();
      return Boolean(row);
    };
    const readMeta=()=>hasMetaTable()
      ? db.prepare('SELECT schema_version, checkpoint_id FROM autoskill_schema_meta LIMIT 1').get()
      : null;
    assert.equal(hasMetaTable(), true, 'new store must initialize unified schema v4');
    assert.equal(readMeta()?.schema_version, 4);
    assert.equal(Number(db.prepare('PRAGMA user_version').get()?.user_version), 4);
    for (const tbl of ['autoskill_projects', 'autoskill_cases', 'autoskill_runs', 'autoskill_tasks']) {
      const cols = db.prepare(`PRAGMA table_info(${tbl})`).all().map((c) => String(c.name));
      assert.equal(cols.includes('payload_json'), false, `${tbl} must not have payload_json in v4`);
    }
    const beforeTheme = String(db.prepare('SELECT theme FROM autoskill_settings WHERE id = 1').get()?.theme ?? '');
    // Tamper user_version to a future schema version and verify PUT /api/settings fails closed without mutating settings.
    db.exec('PRAGMA user_version = 5');
    await api('settings',{theme:'dark'},503,'PUT');
    const afterTheme = String(db.prepare('SELECT theme FROM autoskill_settings WHERE id = 1').get()?.theme ?? '');
    assert.equal(afterTheme, beforeTheme);
    assert.equal(Number(db.prepare('PRAGMA user_version').get()?.user_version), 5);
  } finally {db.close()}
});

test('restore refuses stale confirmation and does not arm imported tasks', async t=>{
  const {api}=await start(t);
  await api('projects',{id:'p1',name:'demo',base_url:'http://localhost'});
  await api('tasks',{title:'daily',project_id:'p1',rule:{kind:'daily',time:'10:00'}});
  const {data_id,revision}=await api('data/status');
  const body={...await api('data/export'),confirm_replace:true,expected_data_id:data_id,expected_revision:revision};
  await api('settings',{theme:'light'},200,'PUT');
  await api('data/import',body,409);
  await api('data/import',{...body,expected_revision:(await api('data/status')).revision});
  const [task]=(await api('tasks')).items;
  assert.equal(task.enabled,false);
  assert.equal(task.next_due,'');
});
