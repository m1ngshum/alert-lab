import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {lstat,mkdir,open,unlink} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {cases} from '../review/cases.mjs';

const expectedValidationIssues=[
  'suite.cases.0.steps.0.evidence: Unrecognized key: "credentials"',
  'suite.cases.0.steps.0.evidence.cpu: Too big: expected number to be <=100',
];

export async function runSmoke(client,receipt,expected) {
  const negatives=cases.negative.filter(item=>!item.hostOnly);
  assert.equal(cases.positive.length,5,'Expected five positive SDK cases');
  assert.equal(negatives.length,2,'Expected two negative SDK cases');

  function checkIdentity(value,label) {
    if (!expected) return;
    assert.equal(value?.sourceRevision,expected.sourceRevision,`${label}: sourceRevision mismatch`);
    assert.equal(value?.policyVersion,expected.policyVersion,`${label}: policyVersion mismatch`);
  }

  const tools=await client.listTools();
  assert.deepEqual(tools.tools.map(tool=>tool.name).sort(),['compare_replays','replay_evidence']);
  const resources=await client.listResources();
  assert.ok(resources.resources.some(resource=>resource.uri==='alert-lab://policy/current'));
  const policy=await client.readResource({uri:'alert-lab://policy/current'});
  receipt.policy=JSON.parse(policy.contents[0].text);
  checkIdentity(receipt.policy,'Policy resource');
  for (const item of [...cases.positive,...negatives]) {
    const started=performance.now();
    const response=await client.callTool({name:item.tool,arguments:item.input});
    if (item.reject) {
      assert.equal(response.isError,true,item.description);
      const issue=expectedValidationIssues[negatives.indexOf(item)];
      const message=`Input validation error: Invalid arguments for tool ${item.tool}: ${issue}`;
      assert.ok(response.content?.some(part=>part.type==='text' && part.text===message),
        `${item.description} Expected the case-specific SDK input validation error.`);
    } else {
      assert.notEqual(response.isError,true,item.description);
      checkIdentity(response.structuredContent,item.description);
      const actual=item.tool === 'replay_evidence' ? response.structuredContent.report.cases[0].steps[0].decision.kind : response.structuredContent.changes[0].afterDecision.kind;
      assert.equal(actual,item.expectedKind,item.description);
    }
    receipt.checks.push({description:item.description,elapsedMs:Math.round(performance.now()-started),passed:true,input:item.input,response});
  }
  assert.equal(receipt.checks.length,7,'Expected seven completed SDK cases');
}

async function main() {
  const [endpoint,sourceRevision,policyVersion,receiptName,...extra]=process.argv.slice(2);
  const release=process.argv.length>3;
  if (!endpoint || !(/^https:\/\//.test(endpoint) || endpoint==='http://127.0.0.1:8788/mcp')
      || (release && (!/^[a-f0-9]{40}\+sha256:[a-f0-9]{64}$/.test(sourceRevision ?? '')
        || !policyVersion?.trim() || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(receiptName ?? '')
        || receiptName.toLowerCase()==='latest-smoke' || extra.length))) {
    throw new Error('Usage: npm run smoke -- ENDPOINT [SOURCE_REVISION POLICY_VERSION NEW_RECEIPT_NAME]');
  }
  const expected=release ? {sourceRevision,policyVersion} : undefined;
  process.umask(0o077);
  const results=new URL('../results',import.meta.url);
  await mkdir(results,{recursive:true,mode:0o700});
  const directory=await lstat(results);
  if (!directory.isDirectory() || (release && directory.mode & 0o077)) {
    throw new Error('Release smoke requires a private results directory.');
  }
  const path=new URL(`../results/${receiptName ?? 'latest-smoke'}.json`,import.meta.url);
  if (!release) {
    try { await unlink(path); }
    catch (error) { if (error.code!=='ENOENT') throw error; }
  }
  // Reserve a fresh name before connecting. A failed run leaves no passing receipt.
  const output=await open(path,'wx',0o600);
  try {
    const client=new Client({name:'alert-evidence-review-smoke',version:'0.1.0'});
    const receipt={endpoint,startedAt:new Date().toISOString(),expected,checks:[],limits:'Synthetic calls only; no production evidence or secrets. Host-only refusal needs separate skill/host exercise.'};
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(endpoint)));
      await runSmoke(client,receipt,expected);
    } finally {
      await client.close();
    }
    await output.writeFile(JSON.stringify({...receipt,passed:true},null,2)+'\n');
    for (const {description,passed} of receipt.checks) console.log(JSON.stringify({description,passed}));
  } finally {
    await output.close();
  }
}

if (import.meta.main) await main();
