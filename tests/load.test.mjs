import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {resolve} from 'node:path';
import {promisify} from 'node:util';
import test from 'node:test';
import {start} from './support/server.mjs';

test('Blood load executes saved assertions concurrently, scopes history and refuses unsafe plans', async t=>{
  let count=0, active=0, peak=0;
  const target=createServer((req,res)=>{
    const ok=++count % 2;
    peak=Math.max(peak,++active);
    const finish=()=>{ --active; res.end(ok?'expected':'wrong'); };
    if (active===1 && count===1) {
      const guard=setTimeout(finish,1500);
      target.once('overlap',()=>{clearTimeout(guard);finish();});
    } else {
      target.emit('overlap');
      finish();
    }
  });
  target.listen(0,'127.0.0.1');
  await once(target,'listening');
  t.after(()=>target.close());
  const {dir,api}=await start(t);
  const base_url='http://127.0.0.1:'+target.address().port;
  for(const id of ['p1','p2']) await api('projects',{id,name:id,base_url});
  const plan={project_id:'p1',case_id:'probe',requests:6,concurrency:2};
  for(const [id,method] of [['probe','GET'],['unsafe','POST']]) {
    await api('cases',{id,project_id:'p1',title:id,kind:'api',api:{path:'/probe',method,expect_contains:['expected']}});
  }
  for (const invalid of [{requests:0},{requests:101},{concurrency:5},{concurrency:0},{case_id:'unsafe'}]) {
    await api('load-tests',{...plan,...invalid},400);
  }
  assert.equal(count,0);
  const result=await api('load-tests',plan);
  assert.equal(count,6);
  assert.equal(peak,2);
  assert.equal(result.passed,3);
  assert.equal(result.failed,3);
  assert.equal(result.first_error,'api_body_missing_expected');
  assert.ok(result.mean_us>0 && result.max_us===result.p95_us);
  assert.deepEqual((await api('load-tests?projects=p2%2Cp1')).items,[result]);
  for(const key of ['load-tests','cases']) assert.equal((await api(key+'?projects=p2')).total,0);
  assert.equal((await api('dashboard?projects=p2')).cases,0);
  await assert.rejects(promisify(execFile)(resolve(process.env.AUTOSKILL_BLOOD_BIN || 'autoskill-blood'),
    ['load','p1','probe','2','1'],{env:{...process.env,AUTOSKILL_DATA_DIR:dir}}),
    err=>err.code===1 && JSON.parse(err.stdout).failed===1);
  assert.equal(count,8);
  assert.equal((await api('load-tests')).total,2);
});
