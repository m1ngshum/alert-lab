import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,rename,symlink,unlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(new URL('../scripts/release.py',import.meta.url));
const commit='a'.repeat(40);
const sourceRevision=commit+'+sha256:'+'b'.repeat(64);
const identity=data=>({bytes:Buffer.byteLength(data),sha256:createHash('sha256').update(data).digest('hex')});

test('release verification requires the approved receipt, exact artifacts and target asset',async()=>{
  const root=await mkdtemp(join(tmpdir(),'alert-release-'));
  try {
    const bundle=join(root,'bundle');
    const receiptPath=join(root,'trusted.json');
    await mkdir(bundle);
    const files={ 'worker.js':'synthetic bundle','build.json':'{}','package-lock.json':'{}','plugin.zip':'synthetic zip' };
    const recording='synthetic recording';
    const proof='synthetic proof';
    const assets={
      staging:{path:'/reviewer-walkthrough.mp4',contentType:'video/mp4',...identity(recording)},
      production:{path:'/.well-known/openai-apps-challenge',contentType:'text/plain',...identity(proof)},
    };
    const receipt=JSON.stringify({schema:1,sourceRevision,pluginVersion:'0.1.0',
      files:Object.fromEntries(Object.entries(files).map(([name,data])=>[name,identity(data)])),assets});
    for(const [name,data] of Object.entries(files)) await writeFile(join(bundle,name),data);
    await writeFile(receiptPath,receipt);
    const recordingPath=join(root,'recording');
    const proofPath=join(root,'proof');
    await writeFile(recordingPath,recording);
    await writeFile(proofPath,proof);

    function verify(target='staging',asset=recordingPath,expectedCommit=commit,trusted=receiptPath,sha=identity(receipt).sha256){
      const result=spawnSync('python3',[script,'verify',target,bundle,trusted,'--asset',asset,
        '--commit',expectedCommit,'--receipt-sha256',sha],{encoding:'utf8'});
      assert.ifError(result.error);
      return result;
    }
    function rejects(message,...args){
      const result=verify(...args);
      assert.equal(result.status,1,result.stdout+result.stderr);
      assert.match(result.stderr,message);
    }
    for(const [target,asset] of [['staging',recordingPath],['production',proofPath]]){
      const result=verify(target,asset);
      assert.equal(result.status,0,result.stderr);
      assert.deepEqual(JSON.parse(result.stdout).asset,assets[target]);
      assert.equal(JSON.parse(result.stdout).workerSha256,identity(files['worker.js']).sha256);
    }
    rejects(/asset SHA256 mismatch/,'staging',proofPath);
    rejects(/asset SHA256 mismatch/,'production',recordingPath);
    rejects(/regular file for staging asset/,'staging',join(root,'missing'));
    rejects(/source revision/,'staging',recordingPath,'c'.repeat(40));

    for(const [name,data] of Object.entries(files)){
      const path=join(bundle,name);
      await writeFile(path,data+'!');
      rejects(/identity mismatch/);
      await writeFile(path,data);
    }
    const worker=join(bundle,'worker.js');
    await rename(worker,join(root,'worker.js'));
    rejects(/file set mismatch/);
    await symlink(join(root,'worker.js'),worker);
    rejects(/regular file for worker/);
    await unlink(worker);
    await rename(join(root,'worker.js'),worker);

    await writeFile(receiptPath,receipt.replace(identity(recording).sha256,identity(proof).sha256));
    rejects(/receipt SHA256 mismatch/,'staging',proofPath);
    const inBundle=join(bundle,'receipt.json');
    await writeFile(inBundle,receipt);
    rejects(/receipt outside/,'staging',recordingPath,commit,inBundle);
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});
