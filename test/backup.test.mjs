import assert from 'node:assert/strict';
import {fork,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdtempSync,readdirSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath,pathToFileURL} from 'node:url';
import Database from 'better-sqlite3';

const cli=fileURLToPath(new URL('../bin/backup.mjs',import.meta.url));

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'alert-lab-backup-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const env={...process.env,DB_PATH:join(dir,'source.db')};
  const source=new Database(env.DB_PATH);
  t.after(()=>source.close());
  source.pragma('journal_mode = WAL');
  source.exec("CREATE TABLE evidence (value TEXT); INSERT INTO evidence VALUES ('synthetic'); PRAGMA user_version=3;");
  return {dir,env,target:join(dir,'backup.db'),source};
}

const verifySource=new URL('data:text/javascript,'+encodeURIComponent(`
  import assert from 'node:assert/strict';
  import {createRequire} from 'node:module';
  const Database=createRequire(process.argv[1])('better-sqlite3');
  const backup=Database.prototype.backup;
  Database.prototype.backup=function(...args){
    assert.equal(this.readonly,true);
    assert.equal(this.pragma('trusted_schema',{simple:true}),0);
    return backup.apply(this,args);
  };
`));

test('backup publishes a private snapshot and preserves an existing destination',t=>{
  const {dir,env,target,source}=fixture(t);
  const run=()=>spawnSync(process.execPath,['--import',verifySource.href,cli,target],{env,encoding:'utf8'});
  const first=run();
  assert.equal(first.status,0,first.stderr);
  assert.equal(statSync(target).mode&0o777,0o600);
  source.exec("INSERT INTO evidence VALUES ('later');");
  const second=run();
  assert.equal(second.status,1,second.stderr);
  const snapshot=new Database(target,{readonly:true,fileMustExist:true});
  try {
    assert.equal(snapshot.pragma('user_version',{simple:true}),3);
    assert.equal(snapshot.pragma('integrity_check',{simple:true}),'ok');
    assert.deepEqual(snapshot.prepare('SELECT value FROM evidence').pluck().all(),['synthetic']);
  } finally {snapshot.close();}
  assert.equal(readdirSync(dir).some(name=>name.startsWith('.alert-lab-backup-')),false);
});

test('backup accepts on-disk SQLite URIs and rejects temporary sources',t=>{
  const {dir,env,target}=fixture(t);
  const run=DB_PATH=>spawnSync(process.execPath,['--import',verifySource.href,cli,target],{
    cwd:dir,env:{...env,SQLITE_USE_URI:'1',DB_PATH},encoding:'utf8'
  });
  for(const uri of ['file:', 'file:%3Amemory%3A', 'file:volatile?mode=memory']) {
    const backup=run(uri);
    assert.ifError(backup.error);
    assert.equal(backup.status,1,`Unexpected backup result for ${uri}: ${backup.stdout}${backup.stderr}`);
    assert.match(backup.stderr,/Backup source must be an on-disk SQLite database/);
    assert.equal(existsSync(target),false);
    assert.equal(readdirSync(dir).some(name=>name.startsWith('.alert-lab-backup-')),false);
  }
  assert.equal(run('file:missing.db?mode=rw').status,1);
  assert.equal(existsSync(join(dir,'missing.db')),false);
  assert.equal(existsSync(target),false);
  for(const uri of [`${pathToFileURL(env.DB_PATH).href}?mode=ro`,'file:source.db?cache=private&mode=rw','file:source.db?mode=r%77&cache=private']){
    const backup=run(uri);
    assert.ifError(backup.error);
    assert.equal(backup.status,0,backup.stderr);
    const snapshot=new Database(target,{readonly:true,fileMustExist:true});
    try {assert.deepEqual(snapshot.prepare('SELECT value FROM evidence').pluck().all(),['synthetic']);}
    finally {snapshot.close();}
    rmSync(target);
  }
});

test('interrupting the copy leaves the requested backup path absent',{timeout:10000},async t=>{
  const {env,target}=fixture(t);
  const preload=new URL('data:text/javascript,'+encodeURIComponent(`
    import {createRequire} from 'node:module';
    import {writeFile} from 'node:fs/promises';
    const Database=createRequire(process.argv[1])('better-sqlite3');
    Database.prototype.backup=async path=>{
      await writeFile(path,'synthetic partial copy');
      process.send('copy in progress');
      await new Promise(()=>process.on('message',()=>{}));
    };
  `));
  const child=fork(cli,[target],{env,execArgv:['--import',preload.href],stdio:['ignore','ignore','inherit','ipc']});
  const exited=once(child,'exit');
  t.after(async()=>{child.kill('SIGKILL');await exited;});
  const [message]=await Promise.race([once(child,'message'),exited.then(()=>[])]);
  assert.equal(message,'copy in progress');
  const visibleDuringCopy=existsSync(target);
  child.kill('SIGKILL');
  assert.deepEqual(await exited,[null,'SIGKILL']);
  assert.equal(visibleDuringCopy,false);
  assert.equal(existsSync(target),false);
});
