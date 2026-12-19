import {McpServer} from '@modelcontextprotocol/server';
import {replaySchema, compareSchema, replayEvidence, compareReplays, policyDocument, maxOutputBytes} from './evidence.js';

export function toolResult(run, args) {
  try {
    const data = run(args);
    const reply = {content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data};
    if (new TextEncoder().encode(JSON.stringify(reply)).length > maxOutputBytes - 1024) throw new Error('Output limit');
    return reply;
  } catch {
    return {isError:true,content:[{type:'text',text:'Evidence rejected or report exceeds the hosted output limit. Use the policy schema and a smaller sanitized suite.'}]};
  }
}
export function createServer() {
  const server = new McpServer({name:'alert-evidence-review',version:'0.1.0'});
  const annotations = {readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false};
  server.registerTool('replay_evidence', {
    description:'Replay supplied sanitized HTTP-400/rejection evidence under a disclosed illustrative policy. Returns deterministic reasons and expectation results, not live health or permission to act. Missing signals must remain omitted. No URLs, logs, or credentials.',
    inputSchema:replaySchema, annotations
  }, args => toolResult(replayEvidence,args));
  server.registerTool('compare_replays', {
    description:'Compare two sanitized evidence suites under the same HTTP-400 reference policy. Aligns case IDs and zero-based step indices, not timestamps. Reports evidence, recommendation and expectation changes. At most 100 combined steps.',
    inputSchema:compareSchema, annotations
  }, args => toolResult(compareReplays,args));
  server.registerResource('current_policy','alert-lab://policy/current', {
    description:'Schema, thresholds, units, versions, missing-evidence rules and advisory limitations of the current HTTP-400 reference policy.',mimeType:'application/json'
  }, uri => ({contents:[{uri:uri.href,mimeType:'application/json',text:JSON.stringify(policyDocument())}]}));
  return server;
}
