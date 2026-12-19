import {z} from 'zod';
import {replay, markdown} from '../../web/replay.js';
import {limits, policyVersion} from '../../web/policy.js';

export const maxInputBytes = 1024 * 1024;
export const maxOutputBytes = 512 * 1024;
export const maxSteps = 100;
export const scope = 'Advisory replay of supplied HTTP-400/rejection evidence under an illustrative reference policy. Not live health, root-cause diagnosis, or authorization to page or remediate. Classifier values and deadlines are simulated. Freshness is supplied, not verified.';
export const sourceRevision = typeof __SOURCE_REVISION__ === 'undefined' ? 'development-unbuilt' : __SOURCE_REVISION__;
const kinds = ['observe', 'review', 'security', 'page', 'resolved'];
const percentage = () => z.number().finite().min(0).max(100).optional();
export const evidenceSchema = z.strictObject({
  rate: percentage(), success: percentage(), latency: z.number().finite().min(0).max(10000).optional(),
  cpu: percentage(), memory: percentage(),
  rejection: z.enum(['expected','unexpected','unknown']).optional(),
  downstream: z.enum(['healthy','strained','outage','unknown']).optional(),
  security: z.enum(['none','suspicious','confirmed','unknown']).optional(),
  classifier: z.enum(['normal','uncertain','unavailable','invalid']).optional(),
  consistency: z.enum(['consistent','conflicting']).optional(),
  samples: z.boolean().optional(), logs: z.boolean().optional(), metrics: z.boolean().optional(), journeys: z.boolean().optional(),
  rechecks: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
});
export const suiteSchema = z.strictObject({
  schemaVersion: z.literal(1),
  cases: z.array(z.strictObject({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,199}$/),
    steps: z.array(z.strictObject({evidence: evidenceSchema, expectedKind: z.enum(kinds).optional()})).min(1).max(maxSteps)
  })).min(1).max(maxSteps)
}).superRefine((suite, ctx) => {
  if (new Set(suite.cases.map(item => item.id)).size !== suite.cases.length) ctx.addIssue({code:'custom', message:'Case IDs must be unique.'});
  if (countSteps(suite) > maxSteps) ctx.addIssue({code:'custom', message:'Hosted calls support at most 100 combined steps.'});
});
export const replaySchema = z.strictObject({suite:suiteSchema});
export const compareSchema = z.strictObject({before:suiteSchema, after:suiteSchema}).superRefine((args, ctx) => {
  if (countSteps(args.before) + countSteps(args.after) > maxSteps) ctx.addIssue({code:'custom', message:'Hosted calls support at most 100 combined steps.'});
});
export function countSteps(suite) { return suite.cases.reduce((sum, item) => sum + item.steps.length, 0); }
const receipt = () => ({policyVersion, sourceRevision, scope});
export function replayEvidence(args) {
  const {suite} = replaySchema.parse(args);
  const report = replay(suite);
  return {...receipt(), report, markdown:markdown(report)};
}
export function compareReplays(args) {
  const {before, after} = compareSchema.parse(args);
  const oldReport = replay(before), newReport = replay(after);
  const oldCases = new Map(oldReport.cases.map(item => [item.id,item.steps]));
  const newCases = new Map(newReport.cases.map(item => [item.id,item.steps]));
  const changes = [];
  for (const id of new Set([...oldCases.keys(), ...newCases.keys()])) {
    const oldSteps = oldCases.get(id) ?? [], newSteps = newCases.get(id) ?? [];
    for (let index=0; index<Math.max(oldSteps.length,newSteps.length); index++) {
      const previous = oldSteps[index], next = newSteps[index];
      if (!previous || !next) { changes.push({id, stepIndex:index, kind:previous ? 'removed' : 'added', before:previous ?? null, after:next ?? null}); continue; }
      const changedFields = [...new Set([...Object.keys(previous.evidence),...Object.keys(next.evidence)])].filter(key => previous.evidence[key] !== next.evidence[key]).map(field => ({field, before:previous.evidence[field] ?? null, after:next.evidence[field] ?? null}));
      const decisionChanged = JSON.stringify(previous.decision) !== JSON.stringify(next.decision);
      if (changedFields.length || decisionChanged || previous.expectedKind !== next.expectedKind) changes.push({id, stepIndex:index, kind:'changed', changedFields, beforeDecision:previous.decision, afterDecision:next.decision, beforeExpectation:previous.expectedKind, afterExpectation:next.expectedKind, beforePassed:previous.passed, afterPassed:next.passed});
    }
  }
  return {...receipt(), alignment:'Case ID and zero-based step index; index alignment does not establish chronological equivalence. Reordering steps is treated as changed evidence.', beforeTotals:oldReport.totals, afterTotals:newReport.totals, changes};
}
export function policyDocument() {
  return {...receipt(), limits:{inputBytes:maxInputBytes, outputBytes:maxOutputBytes, combinedSteps:maxSteps}, thresholds:limits,
    units:{rate:'HTTP 400 rate percent',success:'valid-user journey success percent',latency:'valid-request p95 milliseconds',cpu:'percent',memory:'percent',rechecks:'nonnegative integer; caller-supplied simulated/recorded count'},
    unknownHandling:'Omit missing signals; do not substitute healthy defaults. Explicit unknown categories and false availability flags require review unless known urgent evidence takes precedence.',
    classification:'classifier is a caller-supplied simulation, never an actual model response generated by this service.',
    resolution:'Rate <=2% can resolve only after all evidence and policy gates pass. Two or more rechecks with a persistent spike require review.',
    schema:z.toJSONSchema(suiteSchema)
  };
}
