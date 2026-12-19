import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {replay} from '../../web/replay.js';
import {presets} from '../../web/policy.js';
import {replayEvidence,compareReplays,policyDocument,replaySchema,compareSchema,maxInputBytes} from '../src/evidence.js';
import worker from '../src/worker.js';
import {readBounded} from '../src/body.js';
import {toolResult} from '../src/server.js';

const evidence = () => structuredClone(presets[0].data);
const suite = (value=evidence(),expectedKind) => ({schemaVersion:1,cases:[{id:'sanitized-case',steps:[{evidence:value,...(expectedKind ? {expectedKind} : {})}]}]});
const env = {ALLOWED_HOSTS:'localhost',RATE_LIMITER:{limit:async()=>({success:true})}};
const request = (body,headers={}) => new Request('https://localhost/mcp',{method:'POST',headers:{host:'localhost','content-type':'application/json',accept:'application/json, text/event-stream',...headers},body:typeof body === 'string' ? body : JSON.stringify(body)});

test('hosted replay matches shared evaluator for arbitrary suites and keeps missing evidence', () => {
  for (const data of [...presets.map(item=>item.data), {rechecks:0}, {...evidence(),security:'confirmed',metrics:false}, {...evidence(),consistency:'conflicting'}]) {
    const input=suite(data);
    assert.deepEqual(replayEvidence({suite:input}).report,replay(input));
  }
  const result=replayEvidence({suite:suite({rechecks:0})});
  assert.deepEqual(result.report.cases[0].steps[0].evidence,{rechecks:0});
  assert.equal(result.report.totals.unasserted,1);
  assert.equal(result.report.cases[0].steps[0].decision.kind,'review');
  assert.equal(replayEvidence({suite:suite(evidence(),'page')}).report.totals.failed,1);
});
test('strict schema rejects invalid values, sensitive extensions, IDs and combined size',()=>{
  for (const input of [suite({...evidence(),cpu:101}),suite({...evidence(),logs:'yes'}),suite({...evidence(),security:'trusted'}),suite({...evidence(),token:'secret'}),suite({...evidence(),rechecks:-1})]) assert.equal(replaySchema.safeParse({suite:input}).success,false);
  const input=suite(); input.cases[0].id='https://private.example/path';
  assert.equal(replaySchema.safeParse({suite:input}).success,false);
  input.cases[0].id='<script>alert(1)</script>';
  assert.equal(replaySchema.safeParse({suite:input}).success,false);
  const many=suite(); many.cases[0].steps=Array.from({length:51},()=>({evidence:evidence()}));
  assert.equal(compareSchema.safeParse({before:many,after:many}).success,false);
  assert.equal(replaySchema.safeParse({suite:{...suite(),unknown:'x'}}).success,false);
  const repeated=suite(); repeated.cases.push(structuredClone(repeated.cases[0]));
  assert.equal(replaySchema.safeParse({suite:repeated}).success,false);
});
test('comparison tracks exact changes, additions, removals, reordering and expectations',()=>{
  const before=suite(evidence(),'observe');
  before.cases[0].steps.push({evidence:{...evidence(),cpu:94}});
  const after=structuredClone(before); after.cases[0].steps.reverse(); after.cases[0].steps[0].expectedKind='page';
  after.cases.push({id:'new-case',steps:[{evidence:{rechecks:0}}]});
  const result=compareReplays({before,after});
  assert.equal(result.changes.length,3);
  assert.equal(result.changes[0].stepIndex,0);
  assert.deepEqual(result.changes[0].changedFields,[{field:'cpu',before:35,after:94}]);
  assert.equal(result.changes[0].afterDecision.kind,'page');
  assert.equal(result.changes[2].kind,'added');
  assert.equal(compareReplays({before:after,after:before}).changes[2].kind,'removed');
  assert.deepEqual(compareReplays({before,after:before}).changes,[]);
  assert.match(result.alignment,/does not establish chronological equivalence/);
});
test('stream reader cancels oversized input before parsing',async()=>{
  let cancelled=false;
  const stream=new ReadableStream({start(controller){controller.enqueue(new Uint8Array(8));},cancel(){cancelled=true;}});
  await assert.rejects(readBounded(stream,7)); assert.equal(cancelled,true);
});
test('HTTP boundary rejects bad hosts, origins, unavailable limiter, malformed and oversized bodies',async()=>{
  assert.equal((await worker.fetch(request('{}'),{...env,ALLOWED_HOSTS:'elsewhere'})).status,403);
  assert.equal((await worker.fetch(request('{}',{origin:'https://evil.example'}),env)).status,403);
  assert.equal((await worker.fetch(request('{}'),{ALLOWED_HOSTS:'localhost'})).status,503);
  assert.equal((await worker.fetch(request('{}'),{...env,RATE_LIMITER:{limit:async()=>({success:false})}})).status,429);
  const malformed=await worker.fetch(request('{private-secret'),env);
  assert.equal(malformed.status,400); assert.doesNotMatch(await malformed.text(),/private-secret/);
  assert.equal((await worker.fetch(request('[]'),env)).status,400);
  assert.equal((await worker.fetch(request('{}',{'content-length':String(maxInputBytes+1)}),env)).status,413);
  assert.equal((await worker.fetch(request(' '.repeat(maxInputBytes+1)),env)).status,413);
  assert.equal((await worker.fetch(request('{}',{'content-encoding':'gzip'}),env)).status,415);
  const preflight=await worker.fetch(new Request('https://localhost/mcp',{method:'OPTIONS',headers:{origin:'https://chatgpt.com'}}),env);
  assert.equal(preflight.status,204); assert.equal(preflight.headers.get('access-control-allow-origin'),'https://chatgpt.com');
});
test('actual MCP client discovers and invokes both tools and reads policy',async()=>{
  const client=new Client({name:'alert-evidence-test',version:'1.0.0'});
  const transport=new StreamableHTTPClientTransport(new URL('https://localhost/mcp'),{fetch:(input,init)=>{
    const req=new Request(input,init); req.headers.set('host','localhost');
    return worker.fetch(req,env,{waitUntil(){}});
  }});
  try {
    await client.connect(transport);
    const tools=await client.listTools();
    assert.deepEqual(tools.tools.map(tool=>tool.name).sort(),['compare_replays','replay_evidence']);
    assert.ok(tools.tools.every(tool=>tool.annotations.readOnlyHint));
    const resources=await client.listResources(); assert.equal(resources.resources[0].uri,'alert-lab://policy/current');
    const policy=await client.readResource({uri:'alert-lab://policy/current'});
    assert.equal(JSON.parse(policy.contents[0].text).policyVersion,policyDocument().policyVersion);
    const result=await client.callTool({name:'replay_evidence',arguments:{suite:suite(evidence(),'observe')}});
    assert.equal(result.isError,undefined); assert.equal(result.structuredContent.report.totals.passed,1);
    const changed=suite({...evidence(),cpu:94});
    const compared=await client.callTool({name:'compare_replays',arguments:{before:suite(),after:changed}});
    assert.equal(compared.structuredContent.changes[0].afterDecision.kind,'page');
    const bad=await client.callTool({name:'replay_evidence',arguments:{suite:suite({...evidence(),credentials:'do-not-echo'})}});
    assert.equal(bad.isError,true); assert.doesNotMatch(JSON.stringify(bad),/do-not-echo/);
  } finally {await client.close();}
});
test('oversized tool output returns an explicit error without partial results',()=>{
  const bounded=toolResult(()=>({privateValue:'x'.repeat(512*1024)}),{});
  assert.equal(bounded.isError,true); assert.match(bounded.content[0].text,/output limit/);
  assert.equal(bounded.structuredContent,undefined);
});
test('public pages disclose scope and retention without scripts',async()=>{
  for (const path of ['/','/privacy','/support','/terms','/policy','/health']) {
    const response=await worker.fetch(new Request(`https://localhost${path}`),env);
    assert.equal(response.status,200);
    assert.doesNotMatch(await response.text(),/<script/i);
  }
  const source=await readFile(new URL('../src/worker.js',import.meta.url),'utf8');
  assert.doesNotMatch(source,/console\.|\.put\(|\.insert\(/);
});
