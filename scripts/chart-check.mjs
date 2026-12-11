import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
const run=(...args)=>spawnSync('helm',args,{encoding:'utf8'});
let result=run('lint','charts/alert-lab','--set','credentials.existingSecret=test-only');assert.equal(result.status,0,result.stderr);
result=run('template','alert-lab','charts/alert-lab','--set','credentials.existingSecret=test-only');assert.equal(result.status,0,result.stderr);
for(const text of ['automountServiceAccountToken: false','readOnlyRootFilesystem: true','type: Recreate','helm.sh/resource-policy: keep','fsGroup: 1000'])assert.ok(result.stdout.includes(text));
assert.ok(!/kind: (ClusterRole|RoleBinding|Ingress)/.test(result.stdout));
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
for(const value of ['0','2','1.5'])assert.notEqual(run('template','alert-lab','charts/alert-lab','--set','credentials.existingSecret=test-only','--set','replicaCount='+value).status,0);
assert.notEqual(run('template','alert-lab','charts/alert-lab').status,0);
console.log('Helm rendering and security assertions passed.');
