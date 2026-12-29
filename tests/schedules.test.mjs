import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import test from 'node:test';
import {start} from './support/server.mjs';

test('idle server claims a one-shot only once and records real task and batch outcomes', async t=>{
  const {api}=await start(t);
  let hits=0;
  const server=createServer((q,r)=>{ hits++; r.end('ok'); });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const project_id='p1';
  await api('projects',{id:project_id,name:'demo',base_url:'http://127.0.0.1:'+server.address().port});
  const task={title:'巡检',project_id};
  const manual=await api('tasks',task);
  assert.equal((await api('tasks/'+manual.id+'/run',{},422)).error,'no_cases');
  await api('tasks',{...task,rule:{kind:'weekly',time:'09:00',days:[]}},400);
  for(const [id,expect] of [['good','ok'],['bad','mismatch']]) {
    await api('cases',{id,title:id,project_id,kind:'api',api:{path:'/probe',expect_contains:[expect]}});
  }
  const rule={kind:'at',at:new Date(Date.now()+1000).toISOString()};
  const scheduled=await api('tasks',{...task,case_ids:['good'],rule});
  assert.equal(Date.parse(scheduled.next_due),Date.parse(rule.at));
  // No dashboard polling or service requests until the target receives the scheduled HTTP call.
  await once(server,'request',{signal:AbortSignal.timeout(8500)});
  let done;
  const deadline=Date.now()+3000;
  let items,data_id;
  while(Date.now()<deadline){
    ({items,data_id}=await api('tasks'));
    done=items.find(t=>t.id===scheduled.id);
    if(done && done.last_status==='passed') break;
    await new Promise(r=>setTimeout(r,40));
  }
  assert.equal(hits,1);
  assert.equal(done.enabled,false);
  assert.equal(done.last_status,'passed');
  assert.equal(done.next_due,'');
  const path='tasks/'+scheduled.id;
  await api(path,{enabled:true,expected_revision:scheduled.revision},409,'PATCH');
  const changed=await api(path,{enabled:true,expected_revision:done.revision,rule:{kind:'interval',minutes:15}},200,'PATCH');
  assert.ok(Date.parse(changed.next_due)>Date.now());
  await api(path,{expected_data_id:'wrong',expected_revision:changed.revision},409,'DELETE');
  await api(path,{expected_data_id:data_id,expected_revision:changed.revision},200,'DELETE');
  const batch=await api('runs',{items:[{project_id,case_ids:['good','bad']}]});
  assert.equal(batch.ok,false);
  assert.deepEqual(batch.items.map(r=>r.status),['passed','failed']);
  assert.equal(hits,3);
  const blocked=await api('runs',{items:[{project_id,case_ids:['missing']}]},422);
  assert.equal(blocked.ok,false);
  assert.equal(blocked.id,'');
  assert.equal((await api('runs')).total,3);
});
