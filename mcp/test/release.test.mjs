import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFile,mkdtemp,mkdir,readFile,writeFile,rename,symlink,unlink,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(new URL('../scripts/release.py',import.meta.url));
const identity=data=>({bytes:Buffer.byteLength(data),sha256:createHash('sha256').update(data).digest('hex')});

test('offline capture seals fresh outputs and verifies both targets against a pinned receipt',async()=>{
  const root=await mkdtemp(join(tmpdir(),'alert-release-'));
  try {
    const mcp=join(root,'mcp');
    const results=join(mcp,'results');
    const bin=join(root,'bin');
    const recordingPath=join(root,'inputs','recording');
    const proofPath=join(root,'inputs','proof');
    const recording='synthetic recording';
    const proof='synthetic proof';
    const policyVersion='0.1.0';
    for(const dir of ['mcp/scripts','mcp/plugin','bin','inputs']) await mkdir(join(root,dir),{recursive:true});
    await writeFile(join(root,'.gitignore'),'/bin/\n/inputs/\n/mcp/dist/\n/mcp/results/\n');
    await writeFile(join(root,'tools.lock.json'),JSON.stringify({node:process.versions.node,npm:'12.2.3'}));
    await writeFile(join(mcp,'package.json'),'{"name":"alert-evidence-review"}');
    await writeFile(join(mcp,'package-lock.json'),'{"fixture":true}');
    await writeFile(join(mcp,'plugin','plugin.json'),'{"version":"0.1.0"}');
    await copyFile(script,join(mcp,'scripts','release.py'));
    await writeFile(recordingPath,recording);
    await writeFile(proofPath,proof);
    await writeFile(join(bin,'npm'),`#!/bin/sh
set -eu
case "$*" in
  --version) echo '12.2.3';;
  'ci --offline --ignore-scripts --no-audit --no-fund --include=dev') ;;
  'run build')
    test "$(printenv FAIL_RELEASE_BUILD || true)" != yes
    source="$(git rev-parse HEAD)+sha256:${'b'.repeat(64)}"
    mkdir -p dist
    printf '%s' "$source" > dist/worker.js
    printf '{"sourceRevision":"%s","policyVersion":"${policyVersion}","bytes":%s}' "$source" "$(wc -c < dist/worker.js)" > dist/build.json
    ;;
  'run package') printf '%s' 'synthetic zip' > dist/alert-evidence-review-0.1.0.zip;;
  *) exit 2;;
esac
`,{mode:0o700});

    const env={...process.env,PATH:[bin,dirname(process.execPath),process.env.PATH].join(delimiter),
      GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
      GIT_AUTHOR_DATE:'2000-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2000-01-01T00:00:00Z'};
    function run(command,args,overrides){
      const result=spawnSync(command,args,{cwd:root,env:{...env,...overrides},encoding:'utf8'});
      assert.ifError(result.error);
      return result;
    }
    function success(result){
      assert.equal(result.status,0,result.stdout+result.stderr);
      return result.stdout.trim();
    }
    function rejects(result,message){
      assert.equal(result.status,1,result.stdout+result.stderr);
      assert.match(result.stderr,message);
    }
    success(run('git',['init','-q','--template=']));
    success(run('git',['add','.']));
    success(run('git',['-c','user.name=Release Test','-c','user.email=release@example.invalid',
      '-c','commit.gpgSign=false','-c','core.hooksPath=/dev/null','commit','-qm','fixture']));
    const commit=success(run('git',['rev-parse','HEAD']));
    const release=(args,overrides)=>run('python3',[join(mcp,'scripts','release.py'),...args],overrides);
    function capture(name,proofHash=identity(proof).sha256,overrides){
      return release(['build',name,'--commit',commit,'--recording',recordingPath,
        '--recording-sha256',identity(recording).sha256,'--proof',proofPath,'--proof-sha256',proofHash],overrides);
    }
    rejects(capture('duplicate',identity(recording).sha256),/assets must differ/);
    const {bundle,receipt:receiptPath,receiptSha256,sourceRevision}=JSON.parse(success(capture('candidate')));
    const receipt=await readFile(receiptPath,'utf8');
    assert.equal(receiptSha256,identity(receipt).sha256);
    assert.equal(sourceRevision,commit+'+sha256:'+'b'.repeat(64));
    assert.equal((await stat(receiptPath)).mode & 0o777,0o600);

    rejects(capture('failed',undefined,{FAIL_RELEASE_BUILD:'yes'}),/non-zero exit status/);
    await assert.rejects(stat(join(results,'failed.receipt.json')),{code:'ENOENT'});
    await assert.rejects(stat(join(results,'.release-build')),{code:'ENOENT'});
    await rename(join(mcp,'dist'),join(root,'inputs','former-dist'));

    function verify(target='staging',asset=recordingPath,trusted=receiptPath,sha=receiptSha256){
      return release(['verify',target,bundle,trusted,'--asset',asset,'--commit',commit,'--receipt-sha256',sha]);
    }
    for(const [target,asset] of [['staging',recordingPath],['production',proofPath]]){
      const checked=JSON.parse(success(verify(target,asset)));
      assert.equal(checked.sourceRevision,sourceRevision);
      assert.equal(checked.policyVersion,policyVersion);
      assert.equal(checked.workerSha256,identity(sourceRevision).sha256);
      assert.equal(checked.asset.sha256,identity(await readFile(asset)).sha256);
    }
    rejects(verify('staging',proofPath),/asset SHA256 mismatch/);
    rejects(verify('production',recordingPath),/asset SHA256 mismatch/);
    rejects(verify('staging',join(root,'missing')),/regular file for staging asset/);

    for(const name of ['worker.js','build.json','package-lock.json','plugin.zip']){
      const path=join(bundle,name);
      const bytes=await readFile(path);
      await writeFile(path,'tampered');
      rejects(verify(),/identity mismatch/);
      await writeFile(path,bytes);
    }
    const extra=join(bundle,'extra');
    await writeFile(extra,'extra');
    rejects(verify(),/file set mismatch/);
    await unlink(extra);

    const worker=join(bundle,'worker.js');
    const movedWorker=join(root,'inputs','worker.js');
    await rename(worker,movedWorker);
    rejects(verify(),/file set mismatch/);
    await symlink(movedWorker,worker);
    rejects(verify(),/regular file for worker/);
    await unlink(worker);
    await rename(movedWorker,worker);

    const substituted=receipt.replace(identity(recording).sha256,identity(proof).sha256);
    await writeFile(receiptPath,substituted);
    rejects(verify('staging',proofPath),/receipt SHA256 mismatch/);
    for(const schema of ['true','1.0']){
      const invalid=receipt.replace('"schema": 1',`"schema": ${schema}`);
      await writeFile(receiptPath,invalid);
      rejects(verify('staging',recordingPath,receiptPath,identity(invalid).sha256),/receipt schema/);
    }
    const inBundle=join(bundle,'receipt.json');
    await writeFile(inBundle,receipt);
    rejects(verify('staging',recordingPath,inBundle),/receipt outside/);
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});
