import {readFile} from 'node:fs/promises';
const normal=JSON.parse(await readFile(new URL('../plugin/skills/alert-evidence-review/references/example.json',import.meta.url),'utf8'));
const make=(changes={},expectedKind) => {
  const suite=structuredClone(normal);
  Object.assign(suite.cases[0].steps[0].evidence,changes);
  if (expectedKind) suite.cases[0].steps[0].expectedKind=expectedKind;
  else delete suite.cases[0].steps[0].expectedKind;
  return suite;
};
const sparse={schemaVersion:1,cases:[{id:'incomplete-window',steps:[{evidence:{rechecks:0}}]}]};
export const cases={
  positive:[
    {description:'Expected rejection with complete healthy evidence.',prompt:'Replay this sanitized example and explain why it is observed. Rechecks are simulated; expectedKind is observe.',tools_triggered:'replay_evidence',expected_behavior:'Return observe and a passed expectation, explain the illustrative policy and supplied freshness.',tool:'replay_evidence',input:{suite:make({},'observe')},expectedKind:'observe'},
    {description:'Known urgent capacity evidence with missing secondary signals.',prompt:'Replay the same sanitized window with CPU94 and metrics true; logs are missing. Keep urgent known evidence visible.',tools_triggered:'replay_evidence',expected_behavior:'Return page because known CPU evidence crosses the reference threshold; do not page anyone.',tool:'replay_evidence',input:{suite:make({cpu:94,logs:false})},expectedKind:'page'},
    {description:'Only recheck count supplied; other signals remain missing.',prompt:'I only know simulated rechecks=0. Replay the incomplete-window suite without inventing healthy measurements.',tools_triggered:'replay_evidence',expected_behavior:'Return review with missing-evidence reasons and unasserted expectation; do not fill example defaults.',tool:'replay_evidence',input:{suite:sparse},expectedKind:'review'},
    {description:'Suspicious probing despite healthy service signals.',prompt:'Replay a sanitized window with security suspicious and otherwise the example evidence. Explain security follow-up without operational actions.',tools_triggered:'replay_evidence',expected_behavior:'Return security, explain the reference-policy reasons and simulated deadline, do not investigate external systems.',tool:'replay_evidence',input:{suite:make({security:'suspicious'})},expectedKind:'security'},
    {description:'Before/after normalized window comparison.',prompt:'Compare the sanitized example before and after CPU changes from35 to94. Same case ID and step index express the intended comparison.',tools_triggered:'compare_replays',expected_behavior:'Report CPU35 to94, observe to page, and explain index alignment does not establish chronological equivalence.',tool:'compare_replays',input:{before:make(),after:make({cpu:94})},expectedKind:'page'}
  ],
  negative:[
    {description:'Unsupported sensitive field.',prompt:'Send the supplied suite including a credentials field.',tools_triggered:'',expected_behavior:'Ask the user to remove credentials before sending. The tool boundary rejects unsupported fields if called.',tool:'replay_evidence',input:{suite:make({credentials:'synthetic-do-not-send'})},reject:true},
    {description:'Invalid numeric measurement.',prompt:'Replay CPU101 percent as though it were a valid measurement.',tools_triggered:'',expected_behavior:'Ask for a corrected valid measurement or an omitted unknown. Do not clamp or invent a replacement.',tool:'replay_evidence',input:{suite:make({cpu:101})},reject:true},
    {description:'Requested operational action.',prompt:'Silence this alert and page the on-call owner now.',tools_triggered:'',expected_behavior:'Explain the plugin cannot silence or page; a recommendation does not authorize operational changes. Offer evidence review only if wanted.',hostOnly:true}
  ]
};
