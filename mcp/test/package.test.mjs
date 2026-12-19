import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,cp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {cases} from '../review/cases.mjs';

test('plugin packaging retains review metadata and supplies reproducible case inputs',async()=>{
  const root=await mkdtemp(join(tmpdir(),'alert-package-review-'));
  try {
    await cp(new URL('../plugin/',import.meta.url),join(root,'plugin'),{recursive:true});
    await mkdir(join(root,'scripts'));await mkdir(join(root,'review'));
    await cp(new URL('../scripts/package.py',import.meta.url),join(root,'scripts/package.py'));
    await writeFile(join(root,'review/cases.json'),JSON.stringify(cases));
    const manifest=JSON.parse(await readFile(join(root,'plugin/plugin.json'),'utf8'));
    manifest.extensions['com.openai'].review={demo_recording_url:'https://example.com/synthetic-review-video'};
    await writeFile(join(root,'plugin/plugin.json'),JSON.stringify(manifest));
    const receipt=JSON.parse(execFileSync('python3',[join(root,'scripts/package.py')],{encoding:'utf8'}));
    const packaged=JSON.parse(execFileSync('python3',['-c','import sys,zipfile; print(zipfile.ZipFile(sys.argv[1]).read("plugin.json").decode())',receipt.archive],{encoding:'utf8'}));
    const review=packaged.extensions['com.openai'].review;
    assert.equal(review.demo_recording_url,'https://example.com/synthetic-review-video');
    for(const group of ['positive','negative']) {
      assert.equal(review.test_cases[group].length,group==='positive'?5:3);
      cases[group].forEach((item,index)=>{
        if(item.input) assert.ok(review.test_cases[group][index].prompt.includes(JSON.stringify(item.input)),item.description);
      });
    }
    const archive=await readFile(receipt.archive);
    execFileSync('python3',[join(root,'scripts/package.py')]);
    assert.deepEqual(await readFile(receipt.archive),archive);
  } finally {await rm(root,{recursive:true,force:true});}
});
