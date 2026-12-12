import {DatabasePathError,evidenceConfigurationId,loadConfig} from './config.mjs';
import {EvidenceConfigurationError,openStore} from './store.mjs';
import {makeServer} from './http.mjs';
import {startWorker} from './worker.mjs';
const log=event=>console.log(JSON.stringify({...event,time:new Date().toISOString()}));
try {
  const settings=loadConfig();
  // Keep newly created SQLite files private to the service user.
  process.umask(0o077);
  const store=openStore(settings.dbPath);
  try {store.bindEvidenceConfiguration(evidenceConfigurationId(settings));}
  catch(error){store.close();throw error;}
  const server=makeServer({...settings,store,log});
  const worker=startWorker({...settings,store,log});
  let stopping=false;
  async function stop(){if(stopping)return;stopping=true;const closed=new Promise(resolve=>server.close(resolve));server.closeIdleConnections();await worker.stop();await closed;store.close();}
  process.on('SIGTERM',stop);process.on('SIGINT',stop);
  server.on('error',async()=>{log({event:'server_failed'});process.exitCode=1;await stop();});
  server.listen(settings.port,'0.0.0.0',()=>log({event:'listening',port:settings.port,mode:'shadow'}));
} catch(error) {
  const message=error instanceof EvidenceConfigurationError || error instanceof DatabasePathError
    ? error.message : 'Check configuration, credential files and writable database storage.';
  console.error(JSON.stringify({event:'startup_failed',message}));
  process.exitCode=1;
}
