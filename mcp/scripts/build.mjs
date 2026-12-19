import {build} from 'esbuild';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFile,readdir,mkdir,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {policyVersion} from '../../web/policy.js';
process.chdir(fileURLToPath(new URL('..',import.meta.url)));
const files=[...(await readdir('src')).filter(name=>name.endsWith('.js')).map(name=>`src/${name}`),'../web/policy.js','../web/replay.js','package-lock.json','cloudflare.config.ts','vite.config.ts','scripts/build.mjs'];
const hash=createHash('sha256');
for (const file of files.sort()) {hash.update(file);hash.update(await readFile(file));}
const sourceRevision=`${execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()}+sha256:${hash.digest('hex')}`;
await mkdir('dist',{recursive:true});
const result=await build({entryPoints:['src/worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',outfile:'dist/worker.js',metafile:true,define:{__SOURCE_REVISION__:JSON.stringify(sourceRevision)},external:['cloudflare:*','node:*'],conditions:['workerd','worker','browser']});
const inputs=Object.keys(result.metafile.inputs);
if (inputs.some(path=>/better-sqlite3|\/server\/(?:db|main|worker|http)|webhook/i.test(path))) throw new Error('Private-service dependency in Worker bundle.');
await writeFile('dist/build.json',JSON.stringify({sourceRevision,policyVersion,inputs,bytes:result.metafile.outputs['dist/worker.js'].bytes},null,2)+'\n');
console.log(JSON.stringify({sourceRevision,bytes:result.metafile.outputs['dist/worker.js'].bytes}));
