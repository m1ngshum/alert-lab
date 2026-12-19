import test from 'node:test';
import assert from 'node:assert/strict';
import {runSmoke} from '../scripts/smoke.mjs';
import {cases} from '../review/cases.mjs';

const expected={sourceRevision:'synthetic-approved-source',policyVersion:'0.1.0'};
const uri='alert-lab://policy/current';

function clientFixture(change) {
  let index=0;
  return {
    listTools:async()=>({tools:[{name:'replay_evidence'},{name:'compare_replays'}]}),
    listResources:async()=>({resources:[{uri}]}),
    readResource:async()=>({contents:[{uri,text:JSON.stringify(change({...expected},'policy'))}]}),
    callTool:async()=>{
      const position=index++;
      const decision={kind:cases.positive[position]?.expectedKind};
      if (!decision.kind) return {isError:true};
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
