// Render the actual synthetic smoke receipt; this is not a fabricated screen capture.
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const ffmpeg=process.argv[2];
if (!ffmpeg) throw new Error('Usage: node scripts/record-demo.mjs /absolute/path/to/ffmpeg');
const root=fileURLToPath(new URL('..',import.meta.url));
const receipt=JSON.parse(await readFile(`${root}/results/latest-smoke.json`,'utf8'));
const build=JSON.parse(await readFile(`${root}/dist/build.json`,'utf8'));
if (!build.sourceRevision || receipt.policy?.sourceRevision !== build.sourceRevision) throw new Error('Smoke receipt does not match the current build; rerun validation before recording.');
if (receipt.checks.length !== 7 || receipt.checks.some(item=>!item.passed)) throw new Error('A complete passing synthetic smoke receipt is required.');
const wrap=text => String(text).split('\n').flatMap(line=>line.match(/.{1,75}(?:\s|$)|\S{1,75}/g)?.map(value=>value.trim()) ?? ['']).join('\n');
const scenes=[wrap(`Alert Evidence Review\nRecorded SDK calls - rendered walkthrough\n\nEndpoint: ${receipt.endpoint}\nRecorded: ${receipt.startedAt}\nPolicy: ${receipt.policy.policyVersion}\nSource: ${receipt.policy.sourceRevision}\n\n${receipt.endpoint.startsWith('http://127.') ? 'Local workerd validation; remote validation is pending.' : 'Live remote synthetic validation.'}\n\nNarrow illustrative HTTP-400/rejection policy. No live infrastructure, model, operational action or secrets.`)];
for (const item of receipt.checks) {
  const data=item.response.structuredContent;
  let details;
  if (data?.report) {
    const step=data.report.cases[0].steps[0];
    details=`Input: ${JSON.stringify(item.input.suite.cases[0].steps[0].evidence)}\n\nResult: ${step.decision.kind}\nExpected: ${step.expectedKind ?? 'unasserted'}\n${step.decision.reasons.slice(0,3).join('\n')}\n\nReason excerpt; full result is in the smoke receipt.`;
  } else if (data?.changes) {
    const change=data.changes[0];
    details=`Changed evidence: ${JSON.stringify(change.changedFields)}\n\nRecommendation: ${change.beforeDecision.kind} -> ${change.afterDecision.kind}\n\n${data.alignment}`;
  } else details='Unsupported/invalid input rejected by the actual MCP boundary.\nThe skill should request sanitization/correction before transmission.\n\nNo evidence values or schema error details are shown in this recording.';
  scenes.push(wrap(`${item.description}\n\nPASS - ${item.elapsedMs} ms\n\n${details}`));
}
scenes.push(wrap('Interpretation and limits\n\nMissing signals remain unknown. Classifier values and deadlines are simulated. A missing expectation is unasserted, not a pass.\n\nKnown urgent evidence is preserved; a page or security recommendation does not authorize action. The plugin cannot silence alerts or page responders.\n\nNo application evidence storage or body logging. Cloudflare operational metadata and chat-platform retention still apply.\n\nAnonymous reviewers need no account. Directory acceptance remains unproven.'));
await mkdir(`${root}/results/recording`,{recursive:true});
for (let i=0;i<scenes.length;i++) {
  const textPath=`${root}/results/recording/scene-${i}.txt`;
  await writeFile(textPath,scenes[i]);
  const result=spawnSync(ffmpeg,['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','color=c=0x102c32:s=1280x900:r=2','-t','8','-vf',`drawtext=fontfile=/System/Library/Fonts/Menlo.ttc:textfile=${textPath}:expansion=none:fontsize=24:fontcolor=0xe1f4e8:x=48:y=48:line_spacing=8`,'-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p',`${root}/results/recording/scene-${i}.mp4`],{encoding:'utf8'});
  if (result.status !== 0) throw new Error(result.stderr || 'ffmpeg rendering failed.');
}
await writeFile(`${root}/results/recording/concat.txt`,scenes.map((_,i)=>`file 'scene-${i}.mp4'`).join('\n'));
const result=spawnSync(ffmpeg,['-hide_banner','-loglevel','error','-y','-f','concat','-safe','0','-i',`${root}/results/recording/concat.txt`,'-c','copy','-movflags','+faststart',`${root}/results/reviewer-walkthrough.mp4`],{encoding:'utf8'});
if (result.status !== 0) throw new Error(result.stderr || 'ffmpeg concatenation failed.');
console.log(JSON.stringify({recording:`${root}/results/reviewer-walkthrough.mp4`,sourceReceipt:receipt.startedAt,endpoint:receipt.endpoint,durationSeconds:scenes.length*8}));
