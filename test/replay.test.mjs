import {test} from 'node:test';
import assert from 'node:assert/strict';
import {constants,readFileSync,mkdtempSync,writeFileSync,symlinkSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {parseSuite,replay,markdown,maxBytes} from '../web/replay.js';
import {presets} from '../web/policy.js';
const example=readFileSync(new URL('../web/examples.json',import.meta.url),'utf8');
test('bundled ordered scenarios are deterministic and pass',()=>{
  const report=replay(parseSuite(example));assert.equal(report.totals.failed,0);assert.equal(report.totals.steps,8);assert.deepEqual(replay(parseSuite(example)),report);
  assert.equal(report.cases.at(-1).steps.at(-1).decision.kind,'review');
});
test('unasserted, mismatched and hostile case text',()=>{
  const suite={schemaVersion:1,cases:[{id:'<script>alert(1)</script>',steps:[{evidence:presets[0].data},{evidence:presets[0].data,expectedKind:'page'}]}]};
  const report=replay(suite);assert.deepEqual(report.totals,{steps:2,passed:0,failed:1,unasserted:1});assert.ok(!markdown(report).includes('<script>'));
});
test('reject malformed suites before evaluating',()=>{
  for(const text of ['null','{}','[]','{',JSON.stringify({schemaVersion:2,cases:[]}),JSON.stringify({schemaVersion:1,cases:[{id:'x',steps:[{evidence:{rechecks:0}}]},{id:'x',steps:[]}]}),' '.repeat(1048577)])assert.throws(()=>parseSuite(text));
  const step={evidence:{rechecks:0}};
  assert.throws(()=>replay({schemaVersion:1,cases:[{id:'x',steps:Array(1001).fill(step)}]}));
  assert.throws(()=>replay({schemaVersion:1,cases:[{id:'x',steps:[{evidence:{}}]}]}));
});
test('replay names are local to each object and compared exactly after decoding',()=>{
  const evidence={rechecks:0,'é':1,'e\u0301':2,'Rechecks':3,'a"\\':'},"rechecks":0,{"a":"\\'};
  const suite={schemaVersion:1,cases:[{id:'x',steps:Array(1000).fill({evidence})}]};
  const text=JSON.stringify(suite);
  assert.deepEqual(parseSuite(text),suite);
  const full=text+' '.repeat(maxBytes-Buffer.byteLength(text));
  assert.equal(parseSuite(full).cases[0].steps.length,1000);
  assert.throws(()=>parseSuite(full+' '),/1 MiB/);
  assert.throws(()=>parseSuite(text.replace('"rechecks"', '"😀":1,"\\ud83d\\ude00":1,"rechecks"')),/Duplicate/);
  assert.throws(()=>parseSuite('{"x":1,"x":2,}'),SyntaxError);
  assert.throws(()=>parseSuite('{"x":[{"x":1}],"x" \n:2}'),/Duplicate/);
  assert.throws(()=>parseSuite(example.replace('"client"','"rejected"')),/Case IDs must be unique/);
  assert.throws(()=>parseSuite('['.repeat(20000)+'{"x":1,"x":2}'+']'.repeat(20000)),/Duplicate/);
});
test('CLI formats and exit codes',()=>{
  const dir=mkdtempSync(join(tmpdir(),'alert-replay-'));
  const run=(...args)=>spawnSync(process.execPath,['bin/replay.mjs',...args],{encoding:'utf8',cwd:new URL('..',import.meta.url)});
  try {
    const file=join(dir,'input.json');writeFileSync(file,example);
    let r=run(file);assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).totals.failed,0);
    r=run(file,'--format','markdown');assert.equal(r.status,0);assert.match(r.stdout,/Alert Lab replay/);
    const suite=parseSuite(example);suite.cases[0].steps[0].expectedKind='page';writeFileSync(file,JSON.stringify(suite));assert.equal(run(file).status,1);
    writeFileSync(file,'null');assert.equal(run(file).status,2);assert.equal(run(file,'--format','html').status,2);
    writeFileSync(file,' '.repeat(1048577));assert.equal(run(file).status,2);

    const unicode=JSON.stringify({schemaVersion:1,cases:[{id:'café',steps:[{evidence:presets[0].data}]}]});
    const malformed=Buffer.from(unicode);
    malformed[malformed.indexOf('é')+1]=0x20;
    writeFileSync(file,malformed);
    r=run(file);assert.equal(r.status,2);assert.match(r.stderr,/UTF-8/i);assert.equal(r.stdout,'');
    const bom='\uFEFF'+unicode;
    const full=bom+' '.repeat(maxBytes-Buffer.byteLength(bom));
    writeFileSync(file,full);
    r=run(file);assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).cases[0].id,'café');
    writeFileSync(file,full+' ');assert.equal(run(file).status,2);
    for(const [key,alias,value] of [
      ['schemaVersion','\\u0073chemaVersion',1],
      ['expectedKind','expected\\u004bind','"page"'],
      ['rechecks','recheck\\u0073',0]
    ]){
      for(const name of [key,alias]){
        writeFileSync(file,example.replace('"'+key+'"','"'+name+'":'+value+',"'+key+'"'));
        r=run(file);assert.equal(r.status,2,name);assert.equal(r.stdout,'');
        assert.equal(r.stderr.trim(),'Duplicate replay field name.');
      }
    }
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('CLI rejects a named pipe without a writer and follows regular-file symlinks',{
  skip:process.platform==='win32'||constants.O_NONBLOCK===undefined
},()=>{
  const dir=mkdtempSync(join(tmpdir(),'alert-replay-'));
  const run=path=>spawnSync(process.execPath,['bin/replay.mjs',path],{
    encoding:'utf8',cwd:new URL('..',import.meta.url),timeout:2000
  });
  try {
    const pipe=join(dir,'input.fifo');
    const created=spawnSync('mkfifo',[pipe],{encoding:'utf8'});
    assert.ifError(created.error);
    assert.equal(created.status,0,created.stderr);
    const rejected=run(pipe);
    assert.ifError(rejected.error);
    assert.equal(rejected.status,2,rejected.stderr);
    assert.match(rejected.stderr,/Input must be a regular file/);

    const file=join(dir,'input.json');
    const link=join(dir,'linked.json');
    writeFileSync(file,example);
    symlinkSync(file,link);
    const accepted=run(link);
    assert.ifError(accepted.error);
    assert.equal(accepted.status,0,accepted.stderr);
    assert.equal(JSON.parse(accepted.stdout).totals.steps,8);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
