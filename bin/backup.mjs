#!/usr/bin/env node
import Database from 'better-sqlite3';
import {lstatSync} from 'node:fs';
import {chmod,link,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
let source=(process.env.DB_PATH??'/data/alert-lab.db').trim();
if(process.env.SQLITE_USE_URI==='1'&&source.startsWith('file:')){
  // SQLite rejects mode=rw on a read-only connection. Preserve relative paths and other URI options.
  source=source.replace(/^([^?#]*\?)([^#]*)/,(_,prefix,query)=>prefix+query.split('&').map(option=>
    new URLSearchParams(option).get('mode')==='rw'?'mode=ro':option
  ).join('&'));
}
const target=process.argv[2];
let staging;
try{
  if(!target||process.argv.length!==3||resolve(source)===resolve(target))throw new Error('Usage: node bin/backup.mjs <new-backup-file>');
  const destination=resolve(target);
  if(lstatSync(destination,{throwIfNoEntry:false}))throw new Error('Backup destination already exists.');
  staging=await mkdtemp(join(dirname(destination),'.alert-lab-backup-'));
  const temporary=join(staging,'snapshot.db');
  await writeFile(temporary,'',{flag:'wx',mode:0o600});
  const db=new Database(source,{readonly:true,fileMustExist:true});
  try {
    db.pragma('trusted_schema = OFF');
    // SQLite can open a temporary URI even with fileMustExist set.
    if (!db.pragma('database_list').find(row=>row.name==='main')?.file) {
      throw new Error('Backup source must be an on-disk SQLite database.');
    }
    await db.backup(temporary);
  } finally {db.close();}
  await chmod(temporary,0o600);
  // Publish the complete snapshot without replacing a concurrent backup.
  await link(temporary,destination);
  console.log('Backup complete.');
}catch(error){console.error(error.message);process.exitCode=1;}
finally{
  if(staging)await rm(staging,{recursive:true,force:true}).catch(error=>console.error('Backup staging cleanup failed:',error.message));
}
