import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {readFile, rename, symlink, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join, resolve} from 'node:path';
import {promisify} from 'node:util';
import {start} from './support/server.mjs';

const project = {id:'docs', name:'教程', base_url:'http://localhost'};
const recording = {id:'rec1', project_id:project.id, case_id:'diagram', title:'查看流程图'};

test('dashboard and run list agree while running and after each outcome', async t => {
  const {api} = await start(t);
  await api('projects',project);
  await api('cases',{id:recording.case_id,project_id:project.id,title:recording.title,kind:'ui'});
  for (const [status, phase, outcome] of [['passed','completed','pass'],['failed','completed','fail'],['cancelled','cancelled','not_run']]) {
    const id = 'run_' + status;
    await api('runs/start',{...recording,id,status:'running',reason:''});
    const current = (await api('dashboard')).recent.items[0];
    assert.equal(current.state.phase,'running');
    assert.equal(current.done,0);
    await api('runs/finish',{id,status,reason:''});
    const {recent,failures} = await api('dashboard');
    assert.equal(recent.items[0].state.phase,phase);
    assert.equal(recent.items[0].state.outcome,outcome);
    const item = (await api('runs')).items.find(r=>r.id===id);
    assert.deepEqual(item.state,recent.items[0].state);
    if (status === 'failed') assert.equal(failures.items[0].state.outcome,'fail');
  }
});

test('recording is visible before navigation and exposes only public descriptions', async t => {
  const {api} = await start(t);
  await api('projects',project);
  await api('recordings/start',recording);
  const flow = async () => (await api('dashboard')).flow;
  assert.equal((await flow()).status,'recording');
  assert.deepEqual((await flow()).steps,[]);
  const step = {recording_id:recording.id,action:'screenshot',by:'css',target:'#diagram',value:''};
  await api('recordings/step',{...step,action:'goto',by:'',target:'',value:'http://localhost/?private',label:'查看教程'});
  for (const bad of [{by:'ref'},{target:''},{target:'--filename=bad'},{target:'iframe >> svg'},{value:'bad.png'}]) {
    await api('recordings/step',{...step,...bad},422);
  }
  await api('recordings/step',step);
  assert.deepEqual((await flow()).steps, [{action:'goto',label:'查看教程'},{action:'screenshot',label:''}]);
  await api('recordings/finish',{recording_id:recording.id});
  assert.equal((await flow()).status,'finalized');
  assert.equal((await api('dashboard?projects=other')).flow,null);
});

test('real CLI replay publishes a scoped screenshot, progress, history and report', {
  skip: !process.env.AUTOSKILL_BROWSER_PATH && 'set AUTOSKILL_BROWSER_PATH for Chromium integration',
  timeout: 90000,
}, async t => {
  const {dir,api,base} = await start(t);
  const site = createServer((_req,res) => {
    res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
    res.end('<main><h1>Test page</h1><figure>流程图示</figure></main>');
  });
  site.listen(0,'127.0.0.1');
  await once(site,'listening');
  t.after(()=>site.close());
  const url = 'http://127.0.0.1:' + site.address().port;
  const cli = async (...args) => {
    const {stdout} = await promisify(execFile)(resolve(process.env.AUTOSKILL_BLOOD_BIN || 'autoskill-blood'), args,
      {env:{...process.env,AUTOSKILL_DATA_DIR:dir},timeout:60000});
    return JSON.parse(stdout);
  };
  const run = 'shot_' + process.pid;
  await cli('project','add',project.id,project.name,url);
  await cli('record','start',recording.id,project.id,recording.case_id,recording.title);
  const steps = [
    {action:'goto',by:'',target:'',value:url,label:'打开文档'},
    {action:'screenshot',by:'css',target:'main figure',value:'',label:'保存图示'},
    {action:'assert_text',by:'css',target:'main figure',value:'流程图示',label:'核对标题'},
  ];
  const file = join(dir,'steps.json');
  await writeFile(file,JSON.stringify(steps));
  await cli('record','steps',recording.id,file);
  await cli('record','stop',recording.id);
  // A later recording must not replace the active replay once it has finished.
  await cli('record','start','other',project.id,'different','其他用例');
  const opened = once(site,'request',{signal:AbortSignal.timeout(30000)});
  const replay = cli('replay',project.id,recording.case_id,run);
  const [running,result] = await Promise.all([opened.then(()=>api('dashboard')),replay]);
  assert.equal(running.flow.status,'running');
  assert.equal(result.status,'passed');
  const flow = (await api('dashboard')).flow;
  assert.equal(flow.run_id,run);
  assert.equal(flow.completed_steps,3);
  assert.equal(flow.status,'passed');
  assert.deepEqual((await api('runs/'+run)).flow,flow);
  const path = base+'/api/runs/'+run+'/screenshots/';
  const image = await fetch(path+'2');
  assert.equal(image.headers.get('content-type'),'image/png');
  const shot = join(dir,'screenshots',run,'step-2.png');
  const bytes = await readFile(shot);
  assert.equal(bytes.toString('hex',0,8),'89504e470d0a1a0a');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()),bytes);
  for (const bad of ['0','1','02','3','4','2.png','2/extra']) assert.equal((await fetch(path+bad)).status,404);
  assert.equal((await fetch(path+'2',{headers:{Origin:'https://untrusted.invalid'}})).status,403);
  await cli('report',project.id,dir);
  assert.match(await readFile(join(dir,'测试简报.md'),'utf8'),/通过 \*\*1\*\*/);
  assert.deepEqual(result.screenshots,['screenshots/'+run+'/step-2.png']);
  assert.equal((await api('dashboard')).flow.report_exported,true);
  await cli('record','start','newrecord',project.id,recording.case_id,'新版录制');
  assert.equal((await api('dashboard')).flow.run_id,'');
  assert.equal((await api('runs/'+run)).flow.title,recording.title);
  await writeFile(shot,'invalid image');
  assert.equal((await fetch(path+'2')).status,404);
  if (process.platform !== 'win32') {
    await writeFile(shot,bytes);
    await rename(shot,shot+'.saved');
    await symlink(shot+'.saved',shot);
    assert.equal((await fetch(path+'2')).status,404);
  }
});
