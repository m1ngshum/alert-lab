import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,cp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

test('recording rejects a passing receipt from a different source build',async()=>{
  const root=await mkdtemp(join(tmpdir(),'alert-recording-review-'));
  try {
    for(const directory of ['scripts','results','dist']) await mkdir(join(root,directory));
    await cp(new URL('../scripts/record-demo.mjs',import.meta.url),join(root,'scripts/record-demo.mjs'));
    await writeFile(join(root,'results/latest-smoke.json'),JSON.stringify({checks:Array.from({length:7},()=>({passed:true})),policy:{sourceRevision:'older-source'}}));
    await writeFile(join(root,'dist/build.json'),JSON.stringify({sourceRevision:'current-source'}));
    const result=spawnSync(process.execPath,[join(root,'scripts/record-demo.mjs'),'/nonexistent/ffmpeg'],{encoding:'utf8'});
    assert.notEqual(result.status,0);
    assert.match(result.stderr,/receipt does not match the current build/);
  } finally {await rm(root,{recursive:true,force:true});}
});
