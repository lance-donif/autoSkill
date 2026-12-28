import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { apply, Config } from '../plugin/index.js';

test('host values support DSH refs, reject invalid ports and non-loopback endpoints', () => {
  assert.equal(Config({port:{get:()=>9012}}).port,9012);
  assert.equal(Config({port:{get:()=>undefined}}).port,8787);
  assert.throws(()=>Config({port:70000}));
  assert.throws(()=>Config({host:'remote.invalid'}));
});

test('connection route, Skill, occupied port and lifecycle', async t => {
  const server=createServer((req,res)=>{res.writeHead(404);res.end()});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  let route,skill;
  const cleanup=[];
  const ctx={
    effect(fn){cleanup.push(fn())},
    inject([dep],fn){
      const register=dep==='skills'
        ? x=>{skill=x;return ()=>{skill=null}}
        : x=>{route=x;return ()=>{route=null}};
      fn({effect:ctx.effect,[dep]:dep==='skills'?{register}:{fetch:{register}}});
    },
  };
  const request=once(server,'request');
  apply(ctx,{port:server.address().port,workspace:'demo'});
  assert.equal(route.path,'/api/autoskill.host');
  assert.equal(skill.name,'autoskill');
  assert.match(skill.content,/AUTOSKILL_DATA_DIR/);
  await request;
  const status=async()=> (await (await route.fetch()).json()).status;
  for(let i=0;i<30 && await status()==='starting';i++) await delay(10);
  assert.equal(await status(),'occupied');
  for(const dispose of cleanup.reverse()) dispose();
  assert.equal(route,null);
  assert.equal(skill,null);
});

test('falls back to DSH 0.2/0.3 server.get registrar when connection service is absent', () => {
  let registeredPath = null;
  let cleaned = false;
  const cleanup = [];
  const ctx = {
    effect(fn) { cleanup.push(fn()); },
    inject([dep], fn) {
      if (dep === 'server') {
        fn({
          effect: ctx.effect,
          server: {
            get(path, _handler) {
              registeredPath = path;
              return () => { cleaned = true; };
            },
          },
        });
      }
    },
  };
  apply(ctx, { autoStart: false, port: 9123 });
  assert.equal(registeredPath, '/api/autoskill.host');
  for (const dispose of cleanup.reverse()) dispose();
  assert.equal(cleaned, true);
});
