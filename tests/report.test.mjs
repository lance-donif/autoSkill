import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {inflateRawSync, crc32} from 'node:zlib';
import {start} from './support/server.mjs';

test('workbook download matches CLI and contains a single 14-column sheet', async t=>{
  const {api, dir}=await start(t);
  await api('projects',{id:'p',name:'报表测试',base_url:'http://localhost'});
  await api('cases',{project_id:'p',id:'c',title:'未执行用例',kind:'api',api:{path:'/hello',expect_contains:['hello']}});
  await api('projects/unknown/report/xlsx',{},404);
  const {xlsx}=await api('projects/p/report/xlsx',{});
  const bytes=Buffer.from(xlsx,'base64');
  await promisify(execFile)(resolve(process.env.AUTOSKILL_BLOOD_BIN || 'autoskill-blood'),
    ['report','p',dir],{env:{...process.env,AUTOSKILL_DATA_DIR:dir}});
  assert.deepEqual(await readFile(join(dir,'测试用例.xlsx')),bytes);
  const files=new Map();
  let i=0;
  while(bytes.readUInt32LE(i)===0x04034b50) {
    const start=i+30+bytes.readUInt16LE(i+26);
    const end=start+bytes.readUInt32LE(i+18);
    const raw=inflateRawSync(bytes.subarray(start,end));
    assert.equal(crc32(raw),bytes.readUInt32LE(i+14));
    files.set(bytes.toString('utf8',i+30,start),raw.toString());
    i=end;
  }
  assert.equal(bytes.readUInt32LE(i),0x02014b50);
  assert.equal(bytes.readUInt32LE(bytes.length-22),0x06054b50);
  assert.equal(files.get('xl/workbook.xml').match(/<sheet /g).length,1);
  const sheet=files.get('xl/worksheets/sheet1.xml');
  assert.equal(sheet.match(/<c /g).length,28);
  assert.match(sheet,/未执行用例/);
  assert.match(sheet,/关联缺陷/);
});
