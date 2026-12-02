import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

function startupFileModes(t,prepareDirectory) {
  const dir=mkdtempSync(join(tmpdir(),'alert-lab-db-mode-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  prepareDirectory?.(dir);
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
  return JSON.parse(child.stdout);
}

test('service creates private SQLite files under an inherited 022 mask',{
  skip:process.platform==='win32'
},t=>{
  assert.deepEqual(startupFileModes(t),[0o600,0o600,0o600]);
});

test('Linux default ACL cannot broaden permissions on new SQLite files',{
  skip:process.platform!=='linux'
},t=>{
  const modes=startupFileModes(t,dir=>{
    // Python is already available in CI and the image builder. The Linux
    // POSIX ACL xattr uses a version-2 header and user, group, other entries.
    const acl=spawnSync('python3',['-c',`
import os, struct, sys

directory = sys.argv[1]
acl = struct.pack('<I', 2) + b''.join(
    struct.pack('<HHI', tag, permissions, 0xffffffff)
    for tag, permissions in ((1, 7), (4, 5), (32, 0))
)
os.setxattr(directory, 'system.posix_acl_default', acl)
os.umask(0o077)
probe = os.path.join(directory, 'acl-probe')
os.close(os.open(probe, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644))
assert os.stat(probe).st_mode & 0o777 == 0o640
os.unlink(probe)
    `,dir],{encoding:'utf8',timeout:5000});
    assert.ifError(acl.error);
    assert.equal(acl.status,0,acl.stderr);
  });
  assert.deepEqual(modes,[0o600,0o600,0o600]);
});
