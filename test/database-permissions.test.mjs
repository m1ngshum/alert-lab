import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('service creates private SQLite files under an inherited 022 mask',{
  skip:process.platform==='win32'
},t=>{
  const dir=mkdtempSync(join(tmpdir(),'alert-lab-db-mode-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const env={...process.env,CONFIG_PATH:join(dir,'config.json'),
    SERVICE_TOKEN_FILE:join(dir,'token'),DB_PATH:join(dir,'alert-lab.db'),PORT:'8080'};
  delete env.PROMETHEUS_TOKEN_FILE;
  writeFileSync(env.CONFIG_PATH,JSON.stringify({
    selector:{alertname:'Synthetic'},prometheus:{url:'http://prometheus:9090',queries:{}}
  }));
  writeFileSync(env.SERVICE_TOKEN_FILE,'synthetic-service-token-'.repeat(2));

  const startup=`
    import {statSync} from 'node:fs';
    import {Server} from 'node:http';
    process.umask(0o022);
    // Observe the live database just before the application would open a socket.
    Server.prototype.listen=function(){
      const modes=['','-wal','-shm'].map(suffix=>statSync(process.env.DB_PATH+suffix).mode&0o777);
      console.log(JSON.stringify(modes));
    };
    await import('./server/main.mjs');
  `;
  const child=spawnSync(process.execPath,['--input-type=module','--eval',startup],{
    cwd:new URL('..',import.meta.url),env,encoding:'utf8',timeout:5000
  });
  assert.ifError(child.error);
  assert.equal(child.status,0,child.stderr);
  assert.deepEqual(JSON.parse(child.stdout),[0o600,0o600,0o600]);
});
