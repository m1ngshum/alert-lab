import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {connect} from 'node:net';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceConfigurationError,openStore,validateWebhook} from '../server/store.mjs';
import {collect} from '../server/prometheus.mjs';
import {evidenceConfigurationId,loadConfig,validateConfig} from '../server/config.mjs';
import {makeServer} from '../server/http.mjs';
import {startWorker} from '../server/worker.mjs';
import {presets,evaluate} from '../web/policy.js';
import {replay} from '../web/replay.js';
const config={selector:{alertname:'AlertLabSpike'},prometheus:{url:'http://prometheus:9090',queries:{}}};
const alert=(status='firing',fingerprint='0123456789abcdef')=>({status,fingerprint,startsAt:'2026-11-06T00:00:00Z',labels:{alertname:'AlertLabSpike',service:'synthetic',private:'DO_NOT_STORE'},annotations:{secret:'DO_NOT_STORE'}});
const batch=(...alerts)=>({version:'4',truncatedAlerts:0,alerts});
const normalized=(...alerts)=>validateWebhook(batch(...alerts));
test('episode listing returns a usable cursor and a distinct terminal page',async()=>{
 const store=openStore(':memory:');
 const token='synthetic-pagination-test-token-'.repeat(2);
 const server=makeServer({store,config,token});
 const episodes=normalized(...Array.from({length:51},(_,i)=>alert('firing',i.toString(16).padStart(16,'0'))));
 try {
  store.ingest(episodes,config.selector,1);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const get=async query=>{
   const response=await fetch(`http://127.0.0.1:${server.address().port}/v1/episodes${query}`,{headers:{Authorization:'Bearer '+token}});
   assert.equal(response.status,200);
   return response.json();
  };
  const first=await get('');
  assert.equal(first.items.length,50);
  assert.match(first.nextCursor,/^[0-9]+$/);
  const second=await get('?'+new URLSearchParams({cursor:first.nextCursor}));
  assert.equal(second.items.length,1);
  assert.equal(second.nextCursor,null);
  assert.deepEqual([...first.items,...second.items].map(row=>row.id),episodes.map(row=>row.id));
 } finally {
  if(server.listening)await new Promise(resolve=>server.close(resolve));
  store.close();
 }
});
test('config rejects arbitrary destinations and malformed mappings',()=>{
  assert.equal(validateConfig(structuredClone(config)).selector.alertname,'AlertLabSpike');
  for(const url of ['file:///etc/passwd','https://user:pass@example.com','http://example.com/?query=bad'])assert.throws(()=>validateConfig({...config,prometheus:{url,queries:{}}}));
  assert.throws(()=>validateConfig({...config,selector:{}}));
  assert.throws(()=>validateConfig({...config,prometheus:{...config.prometheus,queries:{cpu:{query:'vector(1)'}}}}));
});
test('absolute-form origin configuration rejects empty lists and non-origin entries',()=>{
  for(const value of [null,[],'http://lab.test',[42],['http://lab.test','*'],['http://*.test'],
    ['ftp://lab.test'],['http://@lab.test'],['http://lab.test:65536'],['http://lab.test/path/..'],
    ['https://lab.test?'],['https://lab.test#'],['http:///lab.test'],['http://lab.test\\other']]){
    assert.throws(()=>validateConfig({...config,absoluteFormOrigins:value}),/absoluteFormOrigins/,JSON.stringify(value));
  }
});
test('config rejects array-valued Prometheus URLs',()=>{
  const url=['http://example.test/prometheus','other'];
  assert.throws(()=>validateConfig({...config,prometheus:{...config.prometheus,url}}),
    /Prometheus URL must be a string/);
});
test('configured Prometheus credentials cannot silently become anonymous',t=>{
  const dir=mkdtempSync(join(tmpdir(),'alert-lab-config-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const env={CONFIG_PATH:join(dir,'config.json'),SERVICE_TOKEN_FILE:join(dir,'service-token')};
  writeFileSync(env.CONFIG_PATH,JSON.stringify(config));
  writeFileSync(env.SERVICE_TOKEN_FILE,'synthetic-service-token-'.repeat(2));
  assert.equal(loadConfig(env).prometheusToken,null);

  const path=join(dir,'prometheus-token');
  const configured={...env,PROMETHEUS_TOKEN_FILE:path};
  for (const contents of ['', ' \t\r\n']) {
    writeFileSync(path,contents);
    assert.throws(()=>loadConfig(configured),/nonempty Prometheus token/);
  }
  assert.throws(()=>loadConfig({...env,PROMETHEUS_TOKEN_FILE:''}),/nonempty Prometheus token/);

  writeFileSync(path,'synthetic-prometheus-token\n');
  assert.equal(loadConfig(configured).prometheusToken,'synthetic-prometheus-token');
});
test('configured Bearer credentials reject whitespace, control and non-ASCII characters before listening',t=>{
  const dir=mkdtempSync(join(tmpdir(),'alert-lab-token-syntax-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const env={CONFIG_PATH:join(dir,'config.json'),SERVICE_TOKEN_FILE:join(dir,'service-token'),PROMETHEUS_TOKEN_FILE:join(dir,'prometheus-token')};
  const validService='synthetic-service-token-'.repeat(2);
  writeFileSync(env.CONFIG_PATH,JSON.stringify(config));

  for (const badService of [
    `${validService} extra`,
    `${validService}\nline2`,
    `${validService}\x00`,
    `${validService}\x7f`,
    `${validService}é`,
    Buffer.concat([Buffer.from(validService),Buffer.from([0xff])])
  ]) {
    writeFileSync(env.SERVICE_TOKEN_FILE,badService);
    writeFileSync(env.PROMETHEUS_TOKEN_FILE,'synthetic-prometheus-token\n');
    assert.throws(()=>loadConfig(env),/visible non-whitespace ASCII/);
  }

  writeFileSync(env.SERVICE_TOKEN_FILE,`${validService}\n`);
  for (const badPrometheus of [
    'Bearer synthetic-prometheus-token\n',
    'first-line\nsecond-line',
    'token\tvalue',
    'token\x00value',
    'token\x7fvalue',
    'token–value',
    Buffer.from('token-\xff-value')
  ]) {
    writeFileSync(env.PROMETHEUS_TOKEN_FILE,badPrometheus);
    assert.throws(()=>loadConfig(env),/visible non-whitespace ASCII/);
  }

  writeFileSync(env.PROMETHEUS_TOKEN_FILE,'  prom_tok:abc-123.+/=~  \n');
  assert.equal(loadConfig(env).prometheusToken,'prom_tok:abc-123.+/=~');

  const startup=`
    import {Server} from 'node:http';
    Server.prototype.listen=()=>{console.log('listened');};
    await import(process.argv[1]);
  `;
  const leaked='SECRET_BEARER_SHOULD_NOT_LOG';
  writeFileSync(env.PROMETHEUS_TOKEN_FILE,`Bearer ${leaked}\n`);
  const child=spawnSync(process.execPath,['--input-type=module','--eval',startup,new URL('../server/main.mjs',import.meta.url).href],{
    cwd:dir,env:{...process.env,...env,DB_PATH:join(dir,'state.db'),PORT:'8080'},encoding:'utf8',timeout:5000
  });
  assert.ifError(child.error);
  assert.equal(child.status,1);
  assert.equal(child.stdout,'');
  assert.equal(child.stderr.includes(leaked),false);
  assert.equal(JSON.parse(child.stderr).event,'startup_failed');
});
test('service accepts file-backed SQLite paths and refuses temporary ones before listening',t=>{
  const dir=mkdtempSync(join(tmpdir(),'alert-lab-db-path-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const settings={CONFIG_PATH:join(dir,'config.json'),SERVICE_TOKEN_FILE:join(dir,'service-token')};
  writeFileSync(settings.CONFIG_PATH,JSON.stringify(config));
  writeFileSync(settings.SERVICE_TOKEN_FILE,'synthetic-service-token-'.repeat(2));
  assert.equal(loadConfig(settings).dbPath,'/data/alert-lab.db');
  const file=join(dir,'state.db');
  assert.equal(loadConfig({...settings,DB_PATH:file}).dbPath,file);

  const env={...process.env,...settings,PORT:'8080',SQLITE_USE_URI:'1'};
  delete env.PROMETHEUS_TOKEN_FILE;
  const startup=`
    import {Server} from 'node:http';
    Server.prototype.listen=()=>{console.log('listened');};
    await import(process.argv[1]);
  `;
  const entry=new URL('../server/main.mjs',import.meta.url).href;
  const start=DB_PATH=>{
    const child=spawnSync(process.execPath,['--input-type=module','--eval',startup,entry],{
      cwd:dir,env:{...env,DB_PATH},encoding:'utf8',timeout:5000
    });
    assert.ifError(child.error);
    return child;
  };
  openStore(file).close();
  const uri='file:state.db?mode=rw';
  const started=start(uri);
  assert.equal(started.status,0,started.stderr);
  assert.equal(started.stdout.trim(),'listened');
  assert.equal(existsSync(join(dir,uri)),false);
  const persisted=openStore(file);
  try {assert.ok(persisted.db.prepare('SELECT digest FROM evidence_configuration').get()?.digest);}
  finally {persisted.close();}

  for (const DB_PATH of ['', ' \t ', ' :memory: ', 'file:volatile?mode=memory', 'file:%3Amemory%3A']) {
    const child=start(DB_PATH);
    assert.equal(child.status,1,`DB_PATH=${JSON.stringify(DB_PATH)}: ${child.stdout}${child.stderr}`);
    assert.equal(child.stdout,'');
    const failure=JSON.parse(child.stderr);
    assert.equal(failure.event,'startup_failed');
    assert.match(failure.message,/DB_PATH must be a filesystem path/);
  }
});
test('validate whole webhook, reject truncation and malformed identities',()=>{
  for(const b of [null,batch(),{...batch(alert()),truncatedAlerts:1},batch(alert(),{...alert(),fingerprint:'bad'}),batch({...alert(),labels:null})])assert.throws(()=>validateWebhook(b));
});
test('precise timestamp identity and legacy history survive service restarts',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'alert-timestamp-')),path=join(dir,'state.db');
  const token='synthetic-timestamp-test-token-'.repeat(2);
  let store=openStore(path),server,base;
  const identity=evidenceConfigurationId({config});
  const start=async()=>{
    store.bindEvidenceConfiguration(identity);
    server=makeServer({store,config,token});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    base='http://127.0.0.1:'+server.address().port;
  };
  const stop=async()=>{
    if(server){await new Promise(resolve=>server.close(resolve));server=null;}
  };
  const get=path=>fetch(base+'/v1/episodes'+path,{headers:{Authorization:'Bearer '+token}});
  const post=(...rows)=>fetch(base+'/v1/webhooks/alertmanager',{method:'POST',
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(batch(...rows))});
  const at=(startsAt,status='firing',fingerprint=alert().fingerprint)=>({...alert(status,fingerprint),startsAt});
  const legacy=at('2026-11-06T00:00:00.124Z');
  const legacyId=createHash('sha256').update(legacy.fingerprint+'\n'+legacy.startsAt).digest('hex');
  try {
    // Recreate the schema-2 writer's millisecond row and configuration metadata.
    store.bindEvidenceConfiguration(identity);
    store.db.pragma('user_version=2');
    assert.equal(normalized(legacy)[0].id,legacyId);
    store.ingest([{...normalized(legacy)[0],startsAt:legacy.startsAt}],config.selector,1);
    store.complete(store.due(1),{evidence:presets[0].data,errors:[]},1);
    const schema=store.db.prepare('SELECT * FROM sqlite_schema').all();
    await assert.rejects(start(),{message:/Resolve all firing episodes/});
    assert.equal(store.db.pragma('user_version',{simple:true}),2);
    store.ingest(normalized({...legacy,status:'resolved'}),config.selector,2);
    const history=store.detail(legacyId);
    await start();
    assert.equal(store.db.pragma('user_version',{simple:true}),3);
    assert.deepEqual(store.db.prepare('SELECT * FROM sqlite_schema').all(),schema);
    assert.deepEqual(store.detail(legacyId),history);
    assert.equal((await (await post(legacy)).json()).duplicates,1);
    const early=at('2026-11-06T00:00:00.123100001Z','resolved');
    const late=at('2026-11-06T00:00:00.123900001Z');
    const oneNanosecondLater=at('2026-11-06T00:00:00.123900002Z');
    const aligned=at('2026-11-06T00:00:00.123Z');
    assert.equal((await (await post(aligned,early,late,oneNanosecondLater)).json()).accepted,4);
    assert.equal((await (await post({...aligned,startsAt:'2026-11-05T18:30:00.123000000-05:30'})).json()).duplicates,1);
    assert.equal((await (await post({...late,startsAt:'2026-11-06T08:00:00.123900001+08:00'})).json()).duplicates,1);
    assert.equal((await (await post(late)).json()).duplicates,1);
    const conflicting=at('2026-11-06T00:00:00.124100001Z','resolved');
    const independent=at('2026-11-06T00:00:00.125100001Z','resolved');
    assert.equal((await post(independent,conflicting)).status,409);
    assert.equal((await get('/'+normalized(independent)[0].id)).status,404);
    for (const bad of ['2026-02-30T00:00:00Z','2026-11-06T00:00:00.1230000001Z','2026-11-06T00:00:00','2026-11-06T00:00:00Z\n']) {
      assert.equal((await post(independent,at(bad))).status,400);
    }
    await stop();store.close();store=openStore(path);await start();
    assert.equal(store.db.pragma('user_version',{simple:true}),3);
    const list=await (await get('')).json();
    assert.deepEqual(list.items.map(row=>row.starts_at),[
      legacy.startsAt,early.startsAt,'2026-11-06T00:00:00.123000000Z',late.startsAt,oneNanosecondLater.startsAt,
    ]);
    assert.equal(list.items[0].id,legacyId);
    assert.equal(list.items[0].source_status,'resolved');
    assert.equal(list.items[3].source_status,'firing');
    assert.equal((await (await get('/'+normalized(late)[0].id)).json()).starts_at,late.startsAt);
    assert.equal(replay(await (await get('/'+legacyId+'/replay')).json()).totals.failed,0);
    assert.equal((await (await post({...legacy,status:'resolved'})).json()).duplicates,1);
    assert.equal((await post(conflicting)).status,409);
    assert.equal((await (await post(independent)).json()).accepted,1);
  } finally {await stop();store.close();rmSync(dir,{recursive:true,force:true});}
});
test('retained database refuses an evidence configuration change while an episode is firing',()=>{
  const dir=mkdtempSync(join(tmpdir(),'alert-config-')),path=join(dir,'state.db');
  let store=openStore(path);
  const mapping={query:'cpu_a',freshnessQuery:'age_a',maxAgeSeconds:30,values:{'1':true}};
  const original={...config,prometheus:{...config.prometheus,queries:{cpu:mapping}}};
  const id=evidenceConfigurationId({config:original,prometheusToken:'original'});
  const different=[
    {config:{...original,selector:{alertname:'AnotherAlert'}},prometheusToken:'original'},
    {config:{...original,prometheus:{...original.prometheus,url:'http://new-prometheus:9090'}},prometheusToken:'original'},
    {config:{...original,prometheus:{...original.prometheus,queries:{cpu:{...mapping,query:'cpu_b'}}}},prometheusToken:'original'},
    {config:original,prometheusToken:'different'},
  ].map(evidenceConfigurationId);
  const active=normalized(alert())[0].id;
  function restart(){store.close();store=openStore(path);}
  try {
    store.ingest(normalized(alert()),config.selector,1000);
    restart();
    assert.throws(()=>store.bindEvidenceConfiguration(id),{message:/previous version/});
    assert.equal(store.db.pragma('user_version',{simple:true}),1);
    store.complete(store.due(1000),{evidence:presets[0].data,errors:[]},1000);
    store.ingest(normalized(alert('resolved')),config.selector,1001);
    const history=store.detail(active);
    restart();
    store.bindEvidenceConfiguration(id);
    assert.equal(store.db.pragma('user_version',{simple:true}),3);
    assert.deepEqual(store.detail(active),history);
    const another='1111111111111111';
    store.ingest(normalized(alert('firing',another)),config.selector,1002);
    restart();
    const reordered={prometheus:{queries:{cpu:{values:{'1':true},maxAgeSeconds:30,freshnessQuery:'age_a',query:'cpu_a',description:'CPU evidence'}},url:'http://PROMETHEUS:9090/'},selector:original.selector};
    store.bindEvidenceConfiguration(evidenceConfigurationId({config:reordered,prometheusToken:'original',token:'rotated inbound credential'}));
    assert.equal(evidenceConfigurationId({config:reordered,prometheusToken:''}),evidenceConfigurationId({config:original,prometheusToken:null}));
    for(const changed of different)assert.throws(()=>store.bindEvidenceConfiguration(changed),EvidenceConfigurationError);
    const due=store.due(1002);
    assert.equal(due.id,normalized(alert('firing',another))[0].id);
    store.complete(due,{evidence:presets.find(item=>item.id==='saturated').data,errors:[]},1002);
    assert.equal(store.detail(due.id).next_due,null);
    assert.throws(()=>store.bindEvidenceConfiguration(different[0]),EvidenceConfigurationError);
    store.ingest(normalized(alert('resolved',another)),config.selector,1003);
    restart();
    store.bindEvidenceConfiguration(different[0]);
    assert.deepEqual(store.detail(active),history);
    const suite={schemaVersion:1,cases:[{id:active,steps:history.decisions.map(row=>({evidence:row.evidence,expectedKind:row.decision.kind}))}]};
    assert.equal(replay(suite).totals.failed,0);
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});
test('durable dedup, bounded rechecks, resolution precedence and retention',()=>{
  const dir=mkdtempSync(join(tmpdir(),'alert-store-')),path=join(dir,'state.db');let store=openStore(path),now=1000;
  try {
    assert.equal(store.db.pragma('trusted_schema',{simple:true}),0);
    assert.equal(store.ingest(normalized(alert()),config.selector,now).accepted,1);
    assert.equal(store.ingest(normalized(alert()),config.selector,now).duplicates,1);
    const id=normalized(alert())[0].id;
    for(let rechecks=0;rechecks<=2;rechecks++){
      const due=store.due(now);assert.equal(due.rechecks,rechecks);
      assert.equal(store.complete(due,{evidence:{...presets[0].data,rechecks},errors:[]},now),true);
      assert.equal(store.complete(due,{evidence:presets[0].data,errors:[]},now),false);
      store.close();store=openStore(path);now+=300000;
      assert.equal(store.db.pragma('trusted_schema',{simple:true}),0);
    }
    assert.equal(store.due(now),undefined);const detail=store.detail(id);assert.equal(detail.decisions.length,3);assert.equal(detail.decisions.at(-1).decision.kind,'review');assert.equal(detail.labels.private,undefined);assert.ok(!JSON.stringify(detail).includes('DO_NOT_STORE'));
    const suite={schemaVersion:1,cases:[{id,steps:detail.decisions.map(d=>({evidence:d.evidence,expectedKind:d.decision.kind}))}]};assert.equal(replay(suite).totals.failed,0);
    store.ingest(normalized(alert('resolved')),config.selector,now);store.ingest(normalized(alert()),config.selector,now);assert.equal(store.detail(id).source_status,'resolved');assert.equal(store.due(now),undefined);
    store.prune(now+8*86400000);assert.equal(store.detail(id),null);
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});
test('resolved events invalidate in-flight collection, including reordered delivery',()=>{
  const store=openStore(':memory:');try{
    store.ingest(normalized(alert()),config.selector,1);const due=store.due(1);store.ingest(normalized(alert('resolved')),config.selector,2);
    assert.equal(store.complete(due,{evidence:presets[0].data,errors:[]},3),false);
    store.ingest(normalized(alert('resolved','fedcba9876543210')),config.selector,4);store.ingest(normalized(alert('firing','fedcba9876543210')),config.selector,5);assert.equal(store.due(6),undefined);
  }finally{store.close();}
});
test('batch storage failure rolls back every change',()=>{
  const store=openStore(':memory:');try{
    const original=store.db.prepare("CREATE TRIGGER fail_second BEFORE INSERT ON episodes WHEN NEW.id='"+normalized(alert('firing','fedcba9876543210'))[0].id+"' BEGIN SELECT RAISE(ABORT,'injected'); END");original.run();
    assert.throws(()=>store.ingest(normalized(alert(),alert('firing','fedcba9876543210')),config.selector,1));assert.equal(store.list(0,100).length,0);
  }finally{store.close();}
});
test('mixed batches free capacity before admitting firing episodes',()=>{
  const store=openStore(':memory:');try{
    for(let i=0;i<1000;i+=100)store.ingest(normalized(...Array.from({length:100},(_,j)=>alert('firing',(i+j).toString(16).padStart(16,'0')))),config.selector,1);
    const old=alert('resolved','0000000000000000'),fresh=alert('firing','ffffffffffffffff');
    assert.equal(store.ingest(normalized(fresh,old),config.selector,2).accepted,2);
    assert.equal(store.detail(normalized(old)[0].id).source_status,'resolved');assert.equal(store.detail(normalized(fresh)[0].id).source_status,'firing');
    assert.equal(store.ingest(normalized(alert('resolved','eeeeeeeeeeeeeeee')),config.selector,3).accepted,1);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM episodes WHERE source_status='firing'").get().n,1000);
  }finally{store.close();}
});
test('Prometheus freshness and explicit decoding; errors remain unknown',async()=>{
  const queries={};for(const [key,value]of Object.entries(presets[0].data))if(!['rechecks','classifier'].includes(key))queries[key]={query:key,freshnessQuery:'age',maxAgeSeconds:120,...(typeof value==='string'?{values:{'1':value}}:{})};
  const fetchImpl=async(_url,options)=>{
    assert.equal(options.redirect,'error');const query=options.body.get('query');const value=query==='age'?0:presets[0].data[query];
    return Response.json({status:'success',data:{resultType:'vector',result:[{metric:{},value:[1000,String(typeof value==='number'?value:1)]}]}});
  };
  let r=await collect({...config.prometheus,queries},null,0,{fetchImpl,now:1000000});assert.equal(r.errors.length,0);assert.equal(evaluate(r.evidence).kind,'observe');
  const bad=async()=>Response.json({status:'success',data:{resultType:'vector',result:[]}});
  r=await collect({...config.prometheus,queries},null,0,{fetchImpl:bad,now:1000000});assert.equal(evaluate(r.evidence).kind,'review');assert.equal(r.evidence.logs,false);assert.equal(r.evidence.security,'unknown');
  const stale=async()=>Response.json({status:'success',data:{resultType:'scalar',result:[1000,'121']}});
  r=await collect({...config.prometheus,queries:{cpu:queries.cpu}},null,0,{fetchImpl:stale,now:1000000});assert.deepEqual(r.errors,['cpu']);
  const warnings=async()=>Response.json({status:'success',warnings:['partial'],data:{resultType:'scalar',result:[1000,'0']}});
  r=await collect({...config.prometheus,queries:{cpu:queries.cpu}},null,0,{fetchImpl:warnings,now:1000000});assert.deepEqual(r.errors,['cpu']);
  for(const value of [null,'',true,'NaN','Inf']){
    const invalid=async()=>Response.json({status:'success',data:{resultType:'scalar',result:[1000,value]}});
    r=await collect({...config.prometheus,queries:{cpu:queries.cpu}},null,0,{fetchImpl:invalid,now:1000000});assert.deepEqual(r.errors,['cpu']);
  }
});
test('malformed Prometheus responses leave the affected measurement unknown',async()=>{
 const queries={rate:{query:'rate',freshnessQuery:'age',maxAgeSeconds:120}};
 const scalar=value=>({status:'success',data:{resultType:'scalar',result:[1000,value]}});
 const vector=result=>({status:'success',data:{resultType:'vector',result}});
 const sample={metric:{},value:[1000,'0']};
 const result=async payload=>collect({...config.prometheus,queries},null,0,{
  now:1000000,
  fetchImpl:async (_url,{body})=>Response.json(body.get('query')==='age'?scalar('0'):payload)
 });
 for(const [name,payload] of [
  ['hex',scalar('0x0')],['binary',scalar('0b0')],['whitespace',scalar(' 0 ')],
  ['overflow',scalar('1e999')],
  ['malformed vector',vector({length:1,0:sample})],
  ['histogram',vector([{metric:{},histogram:[1000,{count:'1',sum:'1',buckets:[]}]}])],
  ['mixed sample',vector([{...sample,histogram:[1000,{count:'1',sum:'1',buckets:[]}]}])],
  ['wrong annotation shape',{...scalar('0'),warnings:{message:'partial'}}],
  ['query info',{...scalar('0'),infos:['partial']}]
 ]) {
  const {evidence,errors}=await result(payload);
  assert.deepEqual(errors,['rate'],name);
  assert.equal(evidence.rate,undefined,name);
  assert.equal(evaluate({...presets[0].data,rate:evidence.rate}).kind,'review',name);
 }
 for(const [payload,expected] of [
  [scalar('0'),0],
  [vector([{metric:{service:'synthetic'},value:[1000,'1.25e+1']}]),12.5],
  [{...scalar('2.5'),warnings:[],infos:[]},2.5]
 ]) {
  const {evidence,errors}=await result(payload);
  assert.deepEqual(errors,[]);
  assert.equal(evidence.rate,expected);
 }
 const requested=[];
 const malformedAge=await collect({...config.prometheus,queries},null,0,{
  now:1000000,fetchImpl:async (_url,{body})=>{
   requested.push(body.get('query'));
   return Response.json(scalar('0x0'));
  }
 });
 assert.deepEqual(malformedAge.errors,['rate']);
 assert.deepEqual(requested,['age']);
});
test('Prometheus collection rejects malformed UTF-8 responses and preserves valid multi-byte labels',async()=>{
  const queries={rate:{query:'rate',freshnessQuery:'age',maxAgeSeconds:120}};
  const ageResponse=()=>Response.json({status:'success',data:{resultType:'scalar',result:[1000,'0']}});
  const label='合成資料';
  const valid=Buffer.from(JSON.stringify({status:'success',data:{resultType:'vector',result:[{metric:{service:label},value:[1000,'42']}]}}));
  const labelStart=valid.indexOf(label);
  const invalidByte=Buffer.from(valid);
  invalidByte[labelStart]=0xff;
  const truncatedUtf8=Buffer.from(valid);
  truncatedUtf8[labelStart+2]=0x41;
  const withBom=Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),valid]);

  for (const [name,bytes] of [
    ['invalid byte',invalidByte],
    ['truncated multi-byte sequence',truncatedUtf8],
    ['UTF-8 BOM',withBom]
  ]) {
    const {evidence,errors}=await collect({...config.prometheus,queries},null,0,{
      now:1000000,
      fetchImpl:async (_url,{body})=>body.get('query')==='age'
        ? ageResponse()
        : new Response(bytes,{headers:{'Content-Type':'application/json'}})
    });
    assert.deepEqual(errors,['rate'],name);
    assert.equal(evidence.rate,undefined,name);
    assert.equal(evaluate({...presets[0].data,rate:evidence.rate}).kind,'review',name);
  }

  const requested=[];
  const badAge=await collect({...config.prometheus,queries},null,0,{
    now:1000000,
    fetchImpl:async (_url,{body})=>{
      requested.push(body.get('query'));
      const ageBytes=Buffer.from(JSON.stringify({status:'success',data:{resultType:'vector',result:[{metric:{service:label},value:[1000,'0']}]}}));
      ageBytes[ageBytes.indexOf(label)]=0xff;
      return new Response(ageBytes,{headers:{'Content-Type':'application/json'}});
    }
  });
  assert.deepEqual(badAge.errors,['rate']);
  assert.equal(badAge.evidence.rate,undefined);
  assert.deepEqual(requested,['age']);

  const splitAt=labelStart+1;
  const chunked=new ReadableStream({
    start(controller){
      controller.enqueue(valid.subarray(0,splitAt));
      controller.enqueue(valid.subarray(splitAt));
      controller.close();
    }
  });
  const ok=await collect({...config.prometheus,queries},null,0,{
    now:1000000,
    fetchImpl:async (_url,{body})=>body.get('query')==='age'
      ? ageResponse()
      : new Response(chunked,{headers:{'Content-Type':'application/json'}})
  });
  assert.deepEqual(ok.errors,[]);
  assert.equal(ok.evidence.rate,42);
});
test('Prometheus queries fit a bounded request line and preserve the complete form',async()=>{
  const query=`example_rate{service="${'合'.repeat(1000)}"}`;
  const freshnessQuery='vector(0)';
  const token='synthetic-prometheus-token';
  const requests=[];
  const server=createServer({maxHeaderSize:8192},(req,res)=>{
    req.setEncoding('utf8');
    let body='';
    req.on('data',chunk=>{body+=chunk;});
    req.on('end',()=>{
      requests.push({url:req.url,method:req.method,headers:req.headers,form:new URLSearchParams(body)});
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({status:'success',data:{resultType:'scalar',result:[1000,requests.length===1?'0':'42']}}));
    });
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url=`http://127.0.0.1:${server.address().port}/prometheus`;
  try {
    const prometheus={url,queries:{rate:{query,freshnessQuery,maxAgeSeconds:120}}};
    const validated=validateConfig({...config,prometheus:{...prometheus,url:`  ${url}  `}});
    const {evidence,errors}=await collect(validated.prometheus,token,0,{now:1000000});
    assert.deepEqual(errors,[]);
    assert.equal(evidence.rate,42);
    assert.deepEqual(requests.map(request=>Object.fromEntries(request.form)),[
      {query:freshnessQuery,time:'1000',timeout:'5s'},
      {query,time:'1000',timeout:'5s'}
    ]);
    for (const request of requests) {
      assert.equal(request.method,'POST');
      assert.equal(request.url,'/prometheus/api/v1/query');
      assert.match(request.headers['content-type'],/^application\/x-www-form-urlencoded(?:;|$)/);
      assert.equal(request.headers.authorization,`Bearer ${token}`);
    }
    assert.equal(evidenceConfigurationId({config:validated,prometheusToken:token}),
      evidenceConfigurationId({config:{...config,prometheus},prometheusToken:token}));
  } finally {await new Promise(resolve=>server.close(resolve));}
});
test('discarded Prometheus responses are canceled without reading their bodies',async()=>{
  const queries={rate:{query:'rate',freshnessQuery:'age',maxAgeSeconds:120}};
  for (const [name,options] of [
    ['HTTP error',{status:503}],
    ['oversized body',{headers:{'content-length':'65537'}}]
  ]) {
    let canceled=0,reads=0;
    const body=new ReadableStream({
      pull(controller){reads++;controller.close();},
      cancel(){canceled++;}
    },{highWaterMark:0});
    const requested=[];
    const {evidence,errors}=await collect({...config.prometheus,queries},null,0,{
      now:1000000,
      fetchImpl:async (_url,{body:form})=>{
        requested.push(form.get('query'));
        return new Response(body,options);
      }
    });
    assert.deepEqual(errors,['rate'],name);
    assert.equal(evidence.rate,undefined,name);
    assert.deepEqual(requested,['age'],name);
    assert.equal(reads,0,name);
    assert.equal(canceled,1,name);
    assert.equal(body.locked,false,name);
  }
});
test('worker serializes collection and resumes durable due work',async()=>{
  const store=openStore(':memory:');let release,calls=0;const blocked=new Promise(resolve=>release=resolve);
  store.ingest(normalized(alert()),config.selector,1);
  const worker=startWorker({store,config,interval:100000,now:()=>1,collectEvidence:async()=>{calls++;await blocked;return {evidence:presets[0].data,errors:[]};}});
  await worker.tick();assert.equal(calls,1);release();await worker.stop();assert.equal(store.detail(normalized(alert())[0].id).decisions.length,1);store.close();
});
test('HTTP auth, grouped delivery, pagination, export and storage errors',async()=>{
  const store=openStore(':memory:');const token='synthetic-test-token-'.repeat(3);const server=makeServer({store,config,token});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}`;
  const headers={Authorization:`Bearer ${token}`,'Content-Type':'application/json'};
  try{
    assert.equal((await fetch(base+'/healthz')).status,200);
    const episodes=base+'/v1/episodes';
    for (const authorization of [undefined,`Basic ${token}`,`Bearer ${token.toUpperCase()}`,`Bearer\t${token}`]) {
      const response=await fetch(episodes,{headers:authorization?{Authorization:authorization}:{}});
      assert.equal(response.status,401);
      assert.equal(response.headers.get('www-authenticate'),'Bearer realm="alert-lab"');
    }
    assert.equal((await fetch(episodes,{headers:{Authorization:`bEaReR  ${token}`}})).status,200);
    const incomplete={...batch(alert(),alert('firing','fedcba9876543210')),truncatedAlerts:null};
    assert.equal((await fetch(base+'/v1/webhooks/alertmanager',{method:'POST',headers,body:JSON.stringify(incomplete)})).status,400);
    assert.deepEqual(store.list(0,100),[]);
    assert.equal((await fetch(base+'/v1/webhooks/alertmanager',{method:'POST',headers,body:JSON.stringify(batch(alert(),alert('firing','fedcba9876543210')))})).status,202);
    const response=await fetch(base+'/v1/episodes?limit=1',{headers});const page=await response.json();assert.equal(page.items.length,1);assert.ok(page.nextCursor);
    assert.equal((await (await fetch(base+'/v1/episodes?cursor='+page.nextCursor,{headers})).json()).items.length,1);
    const due=store.due(Date.now());store.complete(due,{evidence:presets[0].data,errors:[]},Date.now());
    const suite=await (await fetch(base+'/v1/episodes/'+due.id+'/replay',{headers})).json();assert.equal(replay(suite).totals.failed,0);
    assert.equal((await fetch(base+'/v1/episodes?limit=1000',{headers})).status,400);
    store.db.pragma('query_only = ON');assert.equal((await fetch(base+'/readyz')).status,503);
    assert.equal((await fetch(base+'/v1/webhooks/alertmanager',{method:'POST',headers,body:JSON.stringify(batch(alert('firing','1111111111111111')))})).status,503);
  }finally{await new Promise(resolve=>server.close(resolve));store.close();}
});

test('HTTP rejects malformed UTF-8 before ingesting any alert in the batch',async()=>{
  const store=openStore(':memory:');const token='synthetic-test-token-'.repeat(3);const server=makeServer({store,config,token});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${server.address().port}`;
  const headers={Authorization:`Bearer ${token}`,'Content-Type':'application/json'};
  const post=body=>fetch(base+'/v1/webhooks/alertmanager',{method:'POST',headers,body});
  const first=alert();
  const second=alert('firing','fedcba9876543210');
  second.labels.service='合成資料';
  const valid=Buffer.from(JSON.stringify(batch(first,second)));
  const malformed=Buffer.from(valid);
  malformed[valid.indexOf(second.labels.service)]=0xff;
  try {
    assert.equal((await post(malformed)).status,400);
    assert.deepEqual(store.list(0,100),[]);
    assert.equal((await post(valid)).status,202);
    assert.equal(store.list(0,100).length,2);
    assert.equal(store.detail(normalized(second)[0].id).labels.service,second.labels.service);
  } finally {await new Promise(resolve=>server.close(resolve));store.close();}
});

function sendRawHttp(port, request) {
  return new Promise((resolve,reject)=>{
    const socket=connect(port,'127.0.0.1',()=>socket.write(request));
    const chunks=[];
    socket.on('data',chunk=>chunks.push(chunk));
    socket.on('error',reject);
    socket.on('end',()=>{
      const raw=Buffer.concat(chunks).toString('utf8');
      const sep=raw.indexOf('\r\n\r\n');
      const head=raw.slice(0,sep),rest=raw.slice(sep+4);
      const [statusLine,...headerLines]=head.split('\r\n');
      const status=Number(statusLine.split(' ')[1]);
      const isChunked=headerLines.some(line=>/^transfer-encoding:\s*chunked$/i.test(line));
      let body=rest;
      if(isChunked){
        let out='',i=0;
        while(i<rest.length){
          const lineEnd=rest.indexOf('\r\n',i);if(lineEnd===-1)break;
          const size=Number.parseInt(rest.slice(i,lineEnd),16);if(!size)break;
          out+=rest.slice(lineEnd+2,lineEnd+2+size);i=lineEnd+2+size+2;
        }
        body=out;
      }
      resolve({status,body:body?JSON.parse(body):null});
    });
  });
}

test('HTTP rejects malformed or authority-confused request-targets with 400 without logging request_failed',async()=>{
  const store=openStore(':memory:');
  const token='synthetic-test-token-'.repeat(3);
  const logs=[];
  const server=makeServer({store,config,token,log:entry=>logs.push(entry)});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;
  const rawRequest=(target,headers={})=>{
    const extra=Object.entries(headers).map(([k,v])=>`${k}: ${v}\r\n`).join('');
    return sendRawHttp(port,`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${extra}Connection: close\r\n\r\n`);
  };
  try {
    for (const target of [
      'http://[bad/healthz',
      '//[bad/healthz',
      '/\\[bad/healthz',
      'http://localhost:99999/healthz',
      '//evil.com/healthz',
      '/\\evil.com/healthz',
      '///healthz',
      'http://user:pass@localhost/healthz',
      'http://@localhost/healthz',
      'ftp://localhost/healthz',
      '/healthz#fragment',
      'http://localhost/healthz#fragment',
      '/healthz\\..\\healthz',
      'http://localhost/healthz\\..\\healthz',
      'http:///localhost/healthz',
      'https:////localhost/healthz',
    ]) {
      const response=await rawRequest(target);
      assert.equal(response.status,400,target);
      assert.deepEqual(response.body,{error:'Invalid request target'},target);
    }
    assert.deepEqual(await rawRequest('/healthz'),{status:200,body:{status:'ok'}});
    assert.deepEqual(await rawRequest('/healthz?q=%23%5C'),{status:200,body:{status:'ok'}});
    assert.deepEqual(await rawRequest('http://localhost/healthz'),{status:200,body:{status:'ok'}});
    assert.deepEqual(await rawRequest('*'),{status:401,body:{error:'Unauthorized'}});
    assert.deepEqual(await rawRequest('*',{Authorization:`Bearer ${token}`}),{status:404,body:{error:'Not found'}});
    assert.deepEqual(await rawRequest('/v1/episodes'),{status:401,body:{error:'Unauthorized'}});
    assert.deepEqual(await rawRequest('/v1/episodes',{Authorization:`Bearer ${token}`}),{status:200,body:{mode:'shadow',items:[],nextCursor:null}});
    assert.deepEqual(logs,[]);

    store.close();
    assert.deepEqual(await rawRequest('/v1/episodes',{Authorization:`Bearer ${token}`}),{status:503,body:{error:'Service unavailable'}});
    assert.deepEqual(logs,[{event:'request_failed'}]);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    try{store.close();}catch{}
  }
});

test('HTTP checks configured absolute-form origins before routing or inviting a webhook upload',async()=>{
  const store=openStore(':memory:');
  const token='synthetic-test-token-'.repeat(3);
  const logs=[];
  const restricted=validateConfig({...config,absoluteFormOrigins:['HTTP://Lab.test:80','https://[::1]:8443']});
  const server=makeServer({store,config:restricted,token,log:entry=>logs.push(entry)});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;
  const get=(target,host='Host: lab.test\r\n')=>sendRawHttp(port,
    `GET ${target} HTTP/1.1\r\n${host}X-Forwarded-Host: lab.test\r\nConnection: close\r\n\r\n`);
  try {
    for(const target of ['http://other.test/healthz','http://lab.test.other.test/','https://lab.test/healthz',
      'http://lab.test:8080/v1/episodes','http://other.test/healthz?next=http://lab.test']){
      assert.deepEqual(await get(target),{status:421,body:{error:'Misdirected request'}},target);
    }
    for(const target of ['/healthz','http://LAB.test/healthz','https://[0:0:0:0:0:0:0:1]:8443/healthz']){
      assert.equal((await get(target,'Host: proxy.test\r\n')).status,200,target);
    }
    assert.equal((await get('http://lab.test/v1/episodes')).status,401);
    assert.equal((await get('*')).status,401);
    assert.equal((await get('http://lab.test/healthz','')).status,400);
    assert.equal((await get('http://other.test/healthz','Host: a\r\nHost: b\r\n')).status,400);
    assert.equal((await get('http://user@lab.test/healthz')).status,400);
    const payload=JSON.stringify(batch(alert()));
    const post=host=>sendRawSequence(port,
      `POST http://${host}/v1/webhooks/alertmanager HTTP/1.1\r\nHost: lab.test\r\nAuthorization: Bearer ${token}\r\nExpect: 100-continue\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n`,
      payload+'GET /healthz HTTP/1.1\r\nHost: lab.test\r\nConnection: close\r\n\r\n');
    const rejected=await post('other.test');
    assert.equal(rejected.timedOut,false);
    assert.deepEqual(rejected.responses.map(r=>r.status),[421]);
    assert.equal(rejected.responses[0].headers.connection,'close');
    assert.deepEqual(store.list(0,100),[]);
    const accepted=await post('lab.test');
    assert.deepEqual(accepted.responses.map(r=>r.status),[100,202,200]);
    assert.equal(store.list(0,100).length,1);
    assert.deepEqual(logs,[]);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    store.close();
  }
});

test('HTTP rejects duplicate or malformed Host headers with 400 without logging request_failed',async()=>{
  const store=openStore(':memory:');
  const token='synthetic-test-token-'.repeat(3);
  const logs=[];
  const server=makeServer({store,config,token,log:entry=>logs.push(entry)});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;
  const send=(version,hostLines,path='/healthz')=>sendRawHttp(
    port,
    `GET ${path} HTTP/${version}\r\n${hostLines.map(line=>`${line}\r\n`).join('')}Connection: close\r\n\r\n`
  );
  try {
    for (const [name,version,hostLines] of [
      ['duplicate Host headers','1.1',['Host: localhost','Host: evil.com']],
      ['duplicate Host headers with identical value and mixed case','1.1',['Host: localhost','host: localhost']],
      ['empty Host header','1.1',['Host: ']],
      ['whitespace in Host header','1.1',['Host: bad host']],
      ['tab in Host header','1.1',['Host: bad\thost']],
      ['non-ASCII in Host header','1.1',['Host: \u00e9.example']],
      ['userinfo in Host header','1.1',['Host: user@localhost']],
      ['at-sign in Host header','1.1',['Host: @localhost']],
      ['path in Host header','1.1',['Host: localhost/healthz']],
      ['query in Host header','1.1',['Host: localhost?a=1']],
      ['fragment in Host header','1.1',['Host: localhost#frag']],
      ['backslash in Host header','1.1',['Host: localhost\\path']],
      ['empty port in Host header','1.1',['Host: localhost:']],
      ['empty port after IPv6 literal','1.1',['Host: [::1]:']],
      ['out-of-range port in Host header','1.1',['Host: localhost:65536']],
      ['non-numeric port in Host header','1.1',['Host: localhost:abc']],
      ['malformed IPv6 literal in Host header','1.1',['Host: [bad']],
      ['trailing data after IPv6 literal','1.1',['Host: [::1]extra']],
      ['percent-encoded forbidden host delimiter','1.1',['Host: localhost%2f']],
      ['double quote in Host header','1.1',['Host: bad"host']],
      ['backtick in Host header','1.1',['Host: bad`host']],
      ['angle bracket in Host header','1.1',['Host: bad<host']],
      ['caret in Host header','1.1',['Host: bad^host']],
      ['braces and pipe in Host header','1.1',['Host: bad{host']],
      ['pipe in Host header','1.1',['Host: bad|host']],
      ['incomplete percent escape in Host header','1.1',['Host: bad%zzhost']],
      ['HTTP/1.0 duplicate Host headers','1.0',['Host: localhost','Host: evil.com']],
      ['HTTP/1.0 malformed Host header','1.0',['Host: user@localhost']],
    ]) {
      const response=await send(version,hostLines);
      assert.equal(response.status,400,name);
      assert.deepEqual(response.body,{error:'Invalid host header'},name);
    }

    const filler=count=>Array.from({length:count},(_,i)=>`X-Filler-${i}: v`);
    assert.deepEqual(await send('1.1',['Host: localhost',...filler(97)]),{status:200,body:{status:'ok'}});
    assert.deepEqual(await send('1.1',['Host: localhost',...filler(98)]),{status:400,body:{error:'Invalid host header'}});
    const beyondLimit=await send('1.1',['Host: localhost',...filler(100),'Host: evil.com']);
    assert.ok([400,431].includes(beyondLimit.status),`unexpected status ${beyondLimit.status}`);

    for (const [name,version,hostLines] of [
      ['hostname','1.1',['Host: localhost']],
      ['IPv4 with port','1.1',[`Host: 127.0.0.1:${port}`]],
      ['IPv6 literal with port','1.1',[`Host: [::1]:${port}`]],
      ['cluster service FQDN with port','1.1',['Host: alert-lab.monitoring.svc.cluster.local:8080']],
      ['surrounding HTTP OWS','1.1',['Host:  localhost  ']],
      ['HTTP/1.0 without Host header','1.0',[]],
      ['HTTP/1.0 with valid Host header','1.0',['Host: localhost']],
    ]) {
      const response=await send(version,hostLines);
      assert.deepEqual(response,{status:200,body:{status:'ok'}},name);
    }
    assert.deepEqual(logs,[]);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    store.close();
  }
});

function decodeHttpResponses(raw) {
  const responses=[];
  let offset=0;
  while(offset<raw.length){
    const sep=raw.indexOf('\r\n\r\n',offset);
    if(sep===-1)break;
    const head=raw.slice(offset,sep);
    const [statusLine,...headerLines]=head.split('\r\n');
    const status=Number(statusLine.split(' ')[1]);
    const headers=Object.fromEntries(headerLines.map(line=>{
      const idx=line.indexOf(':');
      return [line.slice(0,idx).toLowerCase(),line.slice(idx+1).trim()];
    }));
    offset=sep+4;
    let body='';
    if(/^chunked$/i.test(headers['transfer-encoding']??'')){
      while(offset<raw.length){
        const lineEnd=raw.indexOf('\r\n',offset);
        if(lineEnd===-1)break;
        const size=Number.parseInt(raw.slice(offset,lineEnd),16);
        offset=lineEnd+2;
        if(!size){
          offset+=2;
          break;
        }
        body+=raw.slice(offset,offset+size);
        offset+=size+2;
      }
    }else if(headers['content-length']!==undefined){
      const length=Number(headers['content-length']);
      body=raw.slice(offset,offset+length);
      offset+=length;
    }
    responses.push({
      status,
      headers,
      body:body&&(headers['content-type']??'').includes('application/json')?JSON.parse(body):body||null
    });
  }
  return responses;
}

function sendRawSequence(port, firstRequest, followUpRequest) {
  return new Promise((resolve,reject)=>{
    const socket=connect(port,'127.0.0.1',()=>socket.write(firstRequest));
    const chunks=[];
    let sentFollowUp=false;
    let timedOut=false;
    socket.setTimeout(1500,()=>{timedOut=true;socket.destroy();});
    socket.on('data',chunk=>{
      chunks.push(chunk);
      if(followUpRequest&&!sentFollowUp&&Buffer.concat(chunks).includes('\r\n\r\n')){
        sentFollowUp=true;
        if(!socket.destroyed&&socket.writable)socket.write(followUpRequest);
      }
    });
    socket.on('error',error=>{
      if(!['EPIPE','ECONNRESET'].includes(error.code))reject(error);
    });
    socket.on('close',()=>resolve({
      timedOut,
      responses:decodeHttpResponses(Buffer.concat(chunks).toString('utf8'))
    }));
  });
}

test('HTTP tears down 413 and unread-body rejections with Connection: close while preserving keep-alive for read bodies',async()=>{
  const store=openStore(':memory:');
  const token='synthetic-test-token-'.repeat(3);
  const logs=[];
  const server=makeServer({store,config,token,log:entry=>logs.push(entry)});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;
  const auth=`Authorization: Bearer ${token}\r\n`;
  const healthz='GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n';
  try {
    const oversizedDeclared=await sendRawSequence(
      port,
      `POST /v1/webhooks/alertmanager HTTP/1.1\r\nHost: localhost\r\n${auth}Content-Type: application/json\r\nContent-Length: 2097152\r\n\r\n{"partial":true}`,
      healthz
    );
    assert.equal(oversizedDeclared.timedOut,false);
    assert.deepEqual(oversizedDeclared.responses.map(r=>r.status),[413]);
    assert.equal(oversizedDeclared.responses[0].headers.connection,'close');
    assert.deepEqual(oversizedDeclared.responses[0].body,{error:'Invalid or incomplete webhook batch'});

    const oversizedChunked=await sendRawSequence(
      port,
      `POST /v1/webhooks/alertmanager HTTP/1.1\r\nHost: localhost\r\n${auth}Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n100001\r\n${'x'.repeat(1048577)}\r\n`,
      healthz
    );
    assert.equal(oversizedChunked.timedOut,false);
    assert.deepEqual(oversizedChunked.responses.map(r=>r.status),[413]);
    assert.equal(oversizedChunked.responses[0].headers.connection,'close');
    assert.deepEqual(oversizedChunked.responses[0].body,{error:'Invalid or incomplete webhook batch'});

    for (const [name,rawRequest,expectedStatus] of [
      ['415 unread body',`POST /v1/webhooks/alertmanager HTTP/1.1\r\nHost: localhost\r\n${auth}Content-Type: text/plain\r\nContent-Length: 100\r\n\r\nhello`,415],
      ['401 unread body','POST /v1/webhooks/alertmanager HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\nhello',401],
      ['404 unread body',`POST /unknown HTTP/1.1\r\nHost: localhost\r\n${auth}Content-Length: 100\r\n\r\nhello`,404],
      ['200 static with unread body','GET /index.html HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\nhello',200],
    ]) {
      const result=await sendRawSequence(port,rawRequest,healthz);
      assert.equal(result.timedOut,false,name);
      assert.deepEqual(result.responses.map(r=>r.status),[expectedStatus],name);
      assert.equal(result.responses[0].headers.connection,'close',name);
    }

    // Exact 1 MiB valid payload still succeeds and preserves keep-alive for follow-up requests.
    const basePayload=batch(alert('firing','0000000000000001'));
    basePayload.alerts[0].annotations={pad:''};
    const baseBytes=Buffer.byteLength(JSON.stringify(basePayload));
    basePayload.alerts[0].annotations.pad='a'.repeat(1048576-baseBytes);
    const exactBody=JSON.stringify(basePayload);
    assert.equal(Buffer.byteLength(exactBody),1048576);
    const exactResult=await sendRawSequence(
      port,
      `POST /v1/webhooks/alertmanager HTTP/1.1\r\nHost: localhost\r\n${auth}Content-Type: application/json\r\nContent-Length: 1048576\r\n\r\n${exactBody}`,
      healthz
    );
    assert.equal(exactResult.timedOut,false);
    assert.deepEqual(exactResult.responses.map(r=>r.status),[202,200]);
    assert.equal(exactResult.responses[0].headers.connection,'keep-alive');
    assert.deepEqual(exactResult.responses[1].body,{status:'ok'});

    // Complete invalid-JSON POST still consumes the body and preserves keep-alive.
    const invalidJsonResult=await sendRawSequence(
      port,
      `POST /v1/webhooks/alertmanager HTTP/1.1\r\nHost: localhost\r\n${auth}Content-Type: application/json\r\nContent-Length: 3\r\n\r\nbad`,
      healthz
    );
    assert.equal(invalidJsonResult.timedOut,false);
    assert.deepEqual(invalidJsonResult.responses.map(r=>r.status),[400,200]);
    assert.equal(invalidJsonResult.responses[0].headers.connection,'keep-alive');
    assert.deepEqual(invalidJsonResult.responses[1].body,{status:'ok'});

    assert.equal(store.list(0,100).length,1);
    assert.deepEqual(logs,[]);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    store.close();
  }
});

test('HTTP authenticates and validates Expect: 100-continue before calling writeContinue',async()=>{
  const store=openStore(':memory:');
  const token='synthetic-test-token-'.repeat(3);
  const logs=[];
  const server=makeServer({store,config,token,log:entry=>logs.push(entry)});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;
  const auth=`Authorization: Bearer ${token}\r\n`;
  const healthz='GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n';
  try {
    for (const [name,extraHeaders] of [
      ['missing auth',''],
      ['invalid auth','Authorization: Bearer wrong-token\r\n'],
    ]) {
      const unauth=await sendRawSequence(
        port,
        `POST /v1/webhooks/alertmanager HTTP/1.1\r\nHost: localhost\r\n${extraHeaders}Expect: 100-continue\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n`,
        healthz
      );
      assert.equal(unauth.timedOut,false,name);
      assert.deepEqual(unauth.responses.map(r=>r.status),[401],name);
      assert.equal(unauth.responses[0].headers['www-authenticate'],'Bearer realm="alert-lab"',name);
      assert.equal(unauth.responses[0].headers.connection,'close',name);
      assert.equal(unauth.responses[0].headers['x-content-type-options'],'nosniff',name);
      assert.deepEqual(unauth.responses[0].body,{error:'Unauthorized'},name);
    }

    const wrongType=await sendRawSequence(
      port,
      `POST /v1/webhooks/alertmanager HTTP/1.1\r\nHost: localhost\r\n${auth}Expect: 100-continue\r\nContent-Type: text/plain\r\nContent-Length: 100\r\n\r\n`,
      healthz
    );
    assert.equal(wrongType.timedOut,false);
    assert.deepEqual(wrongType.responses.map(r=>r.status),[415]);
    assert.equal(wrongType.responses[0].headers.connection,'close');
    assert.equal(wrongType.responses[0].headers['x-content-type-options'],'nosniff');
    assert.deepEqual(wrongType.responses[0].body,{error:'Expected application/json'});

    const badHost=await sendRawSequence(
      port,
      `POST /v1/webhooks/alertmanager HTTP/1.1\r\nHost: bad host\r\n${auth}Expect: 100-continue\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n`,
      healthz
    );
    assert.equal(badHost.timedOut,false);
    assert.deepEqual(badHost.responses.map(r=>r.status),[400]);
    assert.equal(badHost.responses[0].headers.connection,'close');
    assert.deepEqual(badHost.responses[0].body,{error:'Invalid host header'});

    const oversizedDeclared=await sendRawSequence(
      port,
      `POST /v1/webhooks/alertmanager HTTP/1.1\r\nHost: localhost\r\n${auth}Expect: 100-continue\r\nContent-Type: application/json\r\nContent-Length: 1048577\r\n\r\n`,
      healthz
    );
    assert.equal(oversizedDeclared.timedOut,false);
    assert.deepEqual(oversizedDeclared.responses.map(r=>r.status),[413]);
    assert.equal(oversizedDeclared.responses[0].headers.connection,'close');
    assert.equal(oversizedDeclared.responses[0].headers['x-content-type-options'],'nosniff');
    assert.deepEqual(oversizedDeclared.responses[0].body,{error:'Invalid or incomplete webhook batch'});

    for (const [name,rawRequest,expectedStatus] of [
      ['404 unknown path',`POST /unknown HTTP/1.1\r\nHost: localhost\r\n${auth}Expect: 100-continue\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n`,404],
      ['404 wrong method',`PUT /v1/webhooks/alertmanager HTTP/1.1\r\nHost: localhost\r\n${auth}Expect: 100-continue\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n`,404],
      ['200 GET with unread body',`GET /v1/episodes HTTP/1.1\r\nHost: localhost\r\n${auth}Expect: 100-continue\r\nContent-Length: 100\r\n\r\n`,200],
      ['200 GET without body',`GET /v1/episodes HTTP/1.1\r\nHost: localhost\r\n${auth}Expect: 100-continue\r\n\r\n`,200],
    ]) {
      const result=await sendRawSequence(port,rawRequest,healthz);
      assert.equal(result.timedOut,false,name);
      assert.deepEqual(result.responses.map(r=>r.status),[expectedStatus],name);
      assert.equal(result.responses[0].headers.connection,'close',name);
    }

    const exactPayload=batch(alert('firing','100c000000000002'));
    exactPayload.alerts[0].annotations={pad:''};
    exactPayload.alerts[0].annotations.pad='a'.repeat(1048576-Buffer.byteLength(JSON.stringify(exactPayload)));
    const exactBody=JSON.stringify(exactPayload);
    assert.equal(Buffer.byteLength(exactBody),1048576);
    const exactAccepted=await sendRawSequence(
      port,
      `POST /v1/webhooks/alertmanager HTTP/1.1\r\nHost: localhost\r\n${auth}Expect: 100-continue\r\nContent-Type: application/json\r\nContent-Length: 1048576\r\n\r\n`,
      `${exactBody}${healthz}`
    );
    assert.equal(exactAccepted.timedOut,false);
    assert.deepEqual(exactAccepted.responses.map(r=>r.status),[100,202,200]);
    assert.equal(exactAccepted.responses[1].body.accepted,1);
    assert.equal(exactAccepted.responses[1].headers.connection,'keep-alive');
    assert.deepEqual(exactAccepted.responses[2].body,{status:'ok'});

    const oversizedChunked=await sendRawSequence(
      port,
      `POST /v1/webhooks/alertmanager HTTP/1.1\r\nHost: localhost\r\n${auth}Expect: 100-continue\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`,
      `100001\r\n${'x'.repeat(1048577)}\r\n${healthz}`
    );
    assert.equal(oversizedChunked.timedOut,false);
    assert.deepEqual(oversizedChunked.responses.map(r=>r.status),[100,413]);
    assert.equal(oversizedChunked.responses[1].headers.connection,'close');
    assert.deepEqual(oversizedChunked.responses[1].body,{error:'Invalid or incomplete webhook batch'});

    const validBody=JSON.stringify(batch(alert('firing','100c000000000001')));
    const accepted=await sendRawSequence(
      port,
      `POST /v1/webhooks/alertmanager HTTP/1.1\r\nHost: localhost\r\n${auth}Expect: 100-continue\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(validBody)}\r\n\r\n`,
      `${validBody}${healthz}`
    );
    assert.equal(accepted.timedOut,false);
    assert.deepEqual(accepted.responses.map(r=>r.status),[100,202,200]);
    assert.equal(accepted.responses[1].body.accepted,1);
    assert.equal(accepted.responses[1].headers.connection,'keep-alive');
    assert.deepEqual(accepted.responses[2].body,{status:'ok'});

    const invalidJson=await sendRawSequence(
      port,
      `POST /v1/webhooks/alertmanager HTTP/1.1\r\nHost: localhost\r\n${auth}Expect: 100-continue\r\nContent-Type: application/json\r\nContent-Length: 3\r\n\r\n`,
      `bad${healthz}`
    );
    assert.equal(invalidJson.timedOut,false);
    assert.deepEqual(invalidJson.responses.map(r=>r.status),[100,400,200]);
    assert.equal(invalidJson.responses[1].headers.connection,'keep-alive');
    assert.deepEqual(invalidJson.responses[1].body,{error:'Invalid or incomplete webhook batch'});
    assert.deepEqual(invalidJson.responses[2].body,{status:'ok'});

    assert.equal(store.list(0,100).length,2);
    assert.deepEqual(logs,[]);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    store.close();
  }
});

function sendSlowHeaders(port, initial, {trickleLine=null,trickleMs=1000,timeoutMs=9500}={}) {
  return new Promise((resolve,reject)=>{
    const startedAt=Date.now();
    const chunks=[];
    let timedOut=false;
    let trickleTimer=null;
    const stopTrickle=()=>{if(trickleTimer){clearInterval(trickleTimer);trickleTimer=null;}};
    const socket=connect(port,'127.0.0.1',()=>{
      socket.write(initial);
      if(trickleLine){
        trickleTimer=setInterval(()=>{
          if(!socket.destroyed&&socket.writable)socket.write(trickleLine);
        },trickleMs);
      }
    });
    socket.setTimeout(timeoutMs,()=>{timedOut=true;stopTrickle();socket.destroy();});
    socket.on('data',chunk=>chunks.push(chunk));
    socket.on('error',error=>{
      stopTrickle();
      if(!['EPIPE','ECONNRESET'].includes(error.code))reject(error);
    });
    socket.on('close',()=>{
      stopTrickle();
      resolve({
        timedOut,
        elapsedMs:Date.now()-startedAt,
        responses:decodeHttpResponses(Buffer.concat(chunks).toString('utf8'))
      });
    });
  });
}

test('HTTP configures headersTimeout < requestTimeout and closes incomplete or slow headers with 408',async()=>{
  const store=openStore(':memory:');
  const token='synthetic-test-token-'.repeat(3);
  const logs=[];
  const server=makeServer({store,config,token,log:entry=>logs.push(entry)});
  assert.ok(server.headersTimeout>0);
  assert.ok(server.requestTimeout>0);
  assert.ok(server.headersTimeout<server.requestTimeout);
  assert.equal(server.headersTimeout,5000);
  assert.equal(server.requestTimeout,10000);
  assert.equal(server.connectionsCheckingInterval,1000);
  assert.equal(server.maxHeadersCount,100);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;
  const maxWaitMs=server.headersTimeout+server.connectionsCheckingInterval+2500;
  try {
    const [incomplete,trickled]=await Promise.all([
      sendSlowHeaders(port,'GET /healthz HTTP/1.1\r\nHost: localhost\r\n',{timeoutMs:maxWaitMs+1000}),
      sendSlowHeaders(port,'GET /healthz HTTP/1.1\r\nHost: localhost\r\n',{trickleLine:'X-Slow: 1\r\n',trickleMs:1000,timeoutMs:maxWaitMs+1000})
    ]);
    for (const [name,result] of [['incomplete headers',incomplete],['slow-trickle headers',trickled]]) {
      assert.equal(result.timedOut,false,name);
      assert.ok(result.elapsedMs<=maxWaitMs,`${name} took ${result.elapsedMs}ms (limit ${maxWaitMs}ms)`);
      assert.equal(result.responses.length,1,name);
      assert.equal(result.responses[0].status,408,name);
      assert.equal(result.responses[0].headers.connection,'close',name);
    }
    assert.deepEqual(logs,[]);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    store.close();
  }
});
