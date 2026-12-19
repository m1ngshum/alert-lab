import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {mkdir,writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {cases} from '../review/cases.mjs';

const endpoint=process.argv[2];
if (!endpoint || !(/^https:\/\//.test(endpoint) || /^http:\/\/127\.0\.0\.1:8788\/mcp$/.test(endpoint))) throw new Error('Usage: npm run smoke -- https://HOST/mcp (or the fixed local development endpoint)');
const client=new Client({name:'alert-evidence-review-smoke',version:'0.1.0'});
const receipt={endpoint,startedAt:new Date().toISOString(),checks:[],limits:'Synthetic calls only; no production evidence or secrets. Host-only refusal needs separate skill/host exercise.'};
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint)));
  const tools=await client.listTools();
  assert.deepEqual(tools.tools.map(tool=>tool.name).sort(),['compare_replays','replay_evidence']);
  const policy=await client.readResource({uri:'alert-lab://policy/current'});
  receipt.policy=JSON.parse(policy.contents[0].text);
  for (const item of [...cases.positive,...cases.negative.filter(item=>!item.hostOnly)]) {
    const started=performance.now();
    const response=await client.callTool({name:item.tool,arguments:item.input});
    if (item.reject) assert.equal(response.isError,true,item.description);
    else {
      assert.notEqual(response.isError,true,item.description);
      const actual=item.tool === 'replay_evidence' ? response.structuredContent.report.cases[0].steps[0].decision.kind : response.structuredContent.changes[0].afterDecision.kind;
      assert.equal(actual,item.expectedKind,item.description);
    }
    receipt.checks.push({description:item.description,elapsedMs:Math.round(performance.now()-started),passed:true,input:item.input,response});
    console.log(JSON.stringify({description:item.description,passed:true}));
  }
} finally {
  await client.close();
  await mkdir(new URL('../results/',import.meta.url),{recursive:true});
  await writeFile(new URL('../results/latest-smoke.json',import.meta.url),JSON.stringify(receipt,null,2)+'\n');
}
