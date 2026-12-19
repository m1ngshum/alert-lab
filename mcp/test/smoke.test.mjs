import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFile,mkdtemp,mkdir,readFile,readdir,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runSmoke} from '../scripts/smoke.mjs';
import {cases} from '../review/cases.mjs';

const expected={sourceRevision:'synthetic-approved-source',policyVersion:'0.1.0'};
const uri='alert-lab://policy/current';
const validationErrors=[
  'Input validation error: Invalid arguments for tool replay_evidence: suite.cases.0.steps.0.evidence: Unrecognized key: "credentials"',
  'Input validation error: Invalid arguments for tool replay_evidence: suite.cases.0.steps.0.evidence.cpu: Too big: expected number to be <=100',
];

function clientFixture(change,errors=validationErrors) {
  let index=0;
  return {
    listTools:async()=>({tools:[{name:'replay_evidence'},{name:'compare_replays'}]}),
    listResources:async()=>({resources:[{uri}]}),
    readResource:async()=>({contents:[{uri,text:JSON.stringify(change({...expected},'policy'))}]}),
    callTool:async()=>{
      const position=index++;
      const decision={kind:cases.positive[position]?.expectedKind};
      if (!decision.kind) return {isError:true,content:[{type:'text',text:errors[position-cases.positive.length]}]};
      return {structuredContent:change({...expected,
        report:{cases:[{steps:[{decision}]}]},changes:[{afterDecision:decision}]},position)};
    },
  };
}

test('release smoke requires trusted identity on policy and all five positive tool results',async()=>{
  const receipt={checks:[]};
  await runSmoke(clientFixture(data=>data),receipt,expected);
  assert.equal(receipt.checks.length,7);
  for(const field of Object.keys(expected)){
    for(const position of ['policy',0,1,2,3,4]){
      const receipt={checks:[]};
      const client=clientFixture((data,index)=>index===position ? {...data,[field]:'stale'} : data);
      await assert.rejects(runSmoke(client,receipt,expected),new RegExp(field+' mismatch'));
      assert.equal(receipt.checks.length,position==='policy' ? 0 : position);
    }
  }
});

test('release smoke rejects an incomplete set of successful checks',async()=>{
  const client=clientFixture(data=>data);
  const callTool=client.callTool;
  let calls=0;
  client.callTool=()=>++calls===7 ? Promise.reject(new Error('last case unavailable')) : callTool();
  const receipt={checks:[]};
  await assert.rejects(runSmoke(client,receipt,expected),/last case unavailable/);
  assert.equal(receipt.checks.length,6);
});

test('release smoke rejects swapped and generic tool errors for either negative case',async()=>{
  const outputLimit='Evidence rejected or report exceeds the hosted output limit. Use the policy schema and a smaller sanitized suite.';
  for(const i of [0,1]){
    for(const error of [validationErrors[1-i],outputLimit]){
      const errors=validationErrors.with(i,error);
      const receipt={checks:[]};
      await assert.rejects(runSmoke(clientFixture(data=>data,errors),receipt,expected),
        /Expected the case-specific SDK input validation error/);
      assert.equal(receipt.checks.length,5+i);
    }
  }
});

test('reserved diagnostic name is rejected case-insensitively before evidence or network use',async()=>{
  const root=await mkdtemp(join(tmpdir(),'alert-smoke-name-'));
  try {
    const script=join(root,'scripts','smoke.mjs');
    const dir=join(root,'results');
    const guard=join(root,'no-network.cjs');
    const evidence=join(dir,'latest-smoke.json');
    await mkdir(join(root,'scripts'));
    await mkdir(dir,{mode:0o700});
    await copyFile(new URL('../scripts/smoke.mjs',import.meta.url),script);
    for(const name of ['node_modules','review']){
      await symlink(fileURLToPath(new URL(`../${name}/`,import.meta.url)),join(root,name));
    }
    await writeFile(guard,"globalThis.fetch=()=>{require('node:fs').writeFileSync('network-attempt','');throw new Error('Unexpected network attempt');};");
    await writeFile(evidence,'existing diagnostic evidence',{mode:0o600});
    for(const name of ['LATEST-SMOKE','Latest-Smoke']){
      const source='a'.repeat(40)+'+sha256:'+'b'.repeat(64);
      const run=spawnSync(process.execPath,['--require',guard,script,'http://127.0.0.1:8788/mcp',source,'0.1.0',name],
        {cwd:root,encoding:'utf8',timeout:5000});
      assert.ifError(run.error);
      assert.equal(run.status,1,run.stdout+run.stderr);
      assert.match(run.stderr,/Usage: npm run smoke/);
      assert.deepEqual(await readdir(dir),['latest-smoke.json']);
      assert.equal(await readFile(evidence,'utf8'),'existing diagnostic evidence');
      await assert.rejects(readFile(join(root,'network-attempt')),{code:'ENOENT'});
    }
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});
