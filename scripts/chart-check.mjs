import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
const run=(...args)=>spawnSync('helm',args,{encoding:'utf8'});
let result=run('lint','charts/alert-lab','--set','credentials.existingSecret=test-only');assert.equal(result.status,0,result.stderr);
result=run('template','alert-lab','charts/alert-lab','--set','credentials.existingSecret=test-only');assert.equal(result.status,0,result.stderr);
for(const text of ['automountServiceAccountToken: false','readOnlyRootFilesystem: true','type: Recreate','helm.sh/resource-policy: keep','fsGroup: 1000'])assert.ok(result.stdout.includes(text));
assert.ok(!/kind: (ClusterRole|RoleBinding|Ingress)/.test(result.stdout));
assert.doesNotMatch(result.stdout,/^kind: NetworkPolicy$/m);
assert.match(result.stdout,/^            - \{name: tmp, mountPath: \/tmp\}$/m);
assert.match(result.stdout,/^        - name: tmp\n          emptyDir:\n            sizeLimit: 64Mi$/m);
assert.match(result.stdout,/^        - name: auth\n          secret:\n            defaultMode: 288(?: #[^\n]*)?\n            secretName: "test-only"$/m);
assert.doesNotMatch(result.stdout,/^        - name: prometheus-auth$/m);
result=run('template','alert-lab','charts/alert-lab',
  '--set','credentials.existingSecret=test-only','--set','prometheusCredentials.existingSecret=prom-test-only');
assert.equal(result.status,0,result.stderr);
assert.match(result.stdout,/^        - name: prometheus-auth\n          secret:\n            defaultMode: 288(?: #[^\n]*)?\n            secretName: "prom-test-only"$/m);
// A valid release name can also be a YAML boolean or null when unquoted.
for (const name of ['true','null']) {
  const manifest=run('template',name,'charts/alert-lab','--set','credentials.existingSecret=test-only');
  assert.equal(manifest.status,0,manifest.stderr);
  for (const kind of ['ServiceAccount','Service','Deployment']) {
    assert.match(manifest.stdout,new RegExp(`^kind: ${kind}\\nmetadata:\\n  name: "${name}"$`,'m'));
  }
  const instances=manifest.stdout.match(/^ +app\.kubernetes\.io\/instance: .+$/gm)??[];
  assert.deepEqual(instances.map(line=>line.trim()),Array(3).fill(`app.kubernetes.io/instance: "${name}"`));
  assert.ok(manifest.stdout.includes(`\n      serviceAccountName: "${name}"\n`));
}
const renderPolicy=(...args)=>run('template','true','charts/alert-lab','--set','credentials.existingSecret=test-only',
  '--set-json','networkPolicy.enabled=true','--show-only','templates/networkpolicy.yaml',...args);
result=renderPolicy();
assert.equal(result.status,0,result.stderr);
assert.match(result.stdout,/^apiVersion: networking\.k8s\.io\/v1\nkind: NetworkPolicy\nmetadata:\n  name: "true"$/m);
assert.match(result.stdout,/^  podSelector:\n    matchLabels:\n      app\.kubernetes\.io\/instance: "true"$/m);
assert.match(result.stdout,/^  policyTypes: \[Ingress, Egress\]\n  ingress: \[\]\n  egress: \[\]$/m);
result=run('template','alert-lab','charts/alert-lab','--set','credentials.existingSecret=test-only',
  '--set-json','networkPolicy=null');
assert.equal(result.status,0,result.stderr);
assert.doesNotMatch(result.stdout,/^kind: NetworkPolicy$/m);
const peer=(namespace,app)=>({
  namespaceSelector:{matchLabels:{'kubernetes.io/metadata.name':namespace}},
  podSelector:{matchLabels:{'app.kubernetes.io/name':app}}
});
const ingress=[{from:[peer('monitoring','alertmanager')],ports:[{protocol:'TCP',port:8080}]}];
const egress=[
  {to:[peer('monitoring','prometheus')],ports:[{protocol:'TCP',port:9090}]},
  {to:[peer('kube-system','coredns')],ports:[{protocol:'UDP',port:53},{protocol:'TCP',port:53}]}
];
result=renderPolicy('--set-json','networkPolicy.ingress='+JSON.stringify(ingress),
  '--set-json','networkPolicy.egress='+JSON.stringify(egress));
assert.equal(result.status,0,result.stderr);
for(const [direction,rules] of Object.entries({ingress,egress})){
  const rendered=result.stdout.match(new RegExp(`^  ${direction}: (.+)$`,'m'));
  assert.deepEqual(JSON.parse(rendered?.[1]),rules);
}
for(const invalid of ['networkPolicy.enabled="true"','networkPolicy.ingress={}','networkPolicy.egress=["invalid"]',
  'networkPolicy.ingres=[]']){
  result=renderPolicy('--set-json',invalid);
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/networkPolicy/);
}
for(const value of ['0','2','1.5'])assert.notEqual(run('template','alert-lab','charts/alert-lab','--set','credentials.existingSecret=test-only','--set','replicaCount='+value).status,0);
assert.notEqual(run('template','alert-lab','charts/alert-lab').status,0);
console.log('Helm rendering and security assertions passed.');
