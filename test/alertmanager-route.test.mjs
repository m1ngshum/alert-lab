import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {openStore,validateWebhook} from '../server/store.mjs';
import {makeServer} from '../server/http.mjs';

const example=new URL('../examples/alertmanager-shadow.yml',import.meta.url);
const shadowOrigin='http://alert-lab.alert-lab.svc:8080';
const tools=process.env.ALERT_LAB_AM_DIR;
const pause=()=>new Promise(resolve=>setTimeout(resolve,100));
async function until(check){
  const deadline=Date.now()+20000;
  while(Date.now()<deadline){if(await check())return;await pause();}
  throw new Error('Timed out waiting for synthetic notification');
}
async function listen(server){await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return `http://127.0.0.1:${server.address().port}`;}
async function close(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}

test('documented shadow route is separate from primary grouping',()=>{
  const yaml=readFileSync(example,'utf8');
  assert.match(yaml,/group_by: \['\.\.\.'\]/);
  assert.match(yaml,/continue: true/);
  assert.ok(yaml.includes(`- url: ${shadowOrigin}/v1/webhooks/alertmanager\n`));
  assert.match(yaml,/send_resolved: true/);
  assert.match(yaml,/max_alerts: 0/);
});

test('pinned sender preserves primary grouping while shadow rejects oversized and truncated batches',
  {skip:!tools,timeout:90000},async()=>{
  const binary=resolve(tools,'alertmanager'),amtool=resolve(tools,'amtool');
  const pinned=JSON.parse(readFileSync(new URL('../examples/images.lock.json',import.meta.url))).alertmanager.version.slice(1);
  const version=spawnSync(binary,['--version'],{encoding:'utf8'});
  assert.equal(version.status,0);assert.ok((version.stdout+version.stderr).includes(`version ${pinned}`));
  const routingDirectory=mkdtempSync(join(tmpdir(),'alert-route-matching-'));
  try{
    const tokenFile=join(routingDirectory,'token');writeFileSync(tokenFile,'synthetic-route-token',{mode:0o600});
    const template=readFileSync(example,'utf8').replace('/etc/alertmanager/alert-lab.token',tokenFile);
    const specialist='    - receiver: existing-specialist\n      matchers: [service="example-api", namespace="owned"]\n      continue: true\n';
    const receivers=template.slice(template.indexOf('\nreceivers:'))+'\n  - name: existing-specialist\n    webhook_configs:\n      - url: http://127.0.0.1:1/unused\n';
    const original='route:\n  receiver: existing-primary\n  group_by: [alertname]\n  routes:\n'+specialist+receivers;
    const wrapped=template.slice(0,template.indexOf('\nreceivers:')).replace('      routes: []','      routes:\n'+specialist.split('\n').filter(Boolean).map(line=>'    '+line).join('\n'))+receivers;
    const originalFile=join(routingDirectory,'original.yml'),wrappedFile=join(routingDirectory,'wrapped.yml');
    writeFileSync(originalFile,original);writeFileSync(wrappedFile,wrapped);
    for(const [labels,primary,shadowed] of [
      [['alertname=Api400Spike','service=example-api','namespace=owned'],'existing-specialist',true],
      [['alertname=Api400Spike','service=example-api'],'existing-primary',true],
      [['alertname=OtherAlert','service=example-api','namespace=owned'],'existing-specialist',false],
      [['alertname=OtherAlert','service=other-api'],'existing-primary',false]
    ])for(const [file,expected] of [[originalFile,primary],[wrappedFile,(shadowed?'alert-lab-shadow,':'')+primary]]){
      const matched=spawnSync(amtool,['config','routes','test',`--config.file=${file}`,`--verify.receivers=${expected}`,...labels],{encoding:'utf8'});
      assert.equal(matched.status,0,matched.stdout+matched.stderr);
    }
  }finally{rmSync(routingDirectory,{recursive:true,force:true});}
  for(const mode of ['oversized','truncated','bounded']){
    const bounded=mode==='bounded';
    const directory=mkdtempSync(join(tmpdir(),'alert-route-')),store=openStore(join(directory,'state.db'));
    const token='synthetic-route-token-'.repeat(3),headers={Authorization:`Bearer ${token}`};
    const primary=[],shadow=[],config={selector:{alertname:'Api400Spike',service:'example-api'},prometheus:{url:'http://127.0.0.1:1',queries:{}}};
    const service=makeServer({store,config,token});let process;
    const sink=createServer(async(req,res)=>{
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      primary.push(JSON.parse(Buffer.concat(chunks)));res.writeHead(200);res.end();
    });
    service.on('request',(req,res)=>{
      if(req.method!=='POST')return;
      const chunks=[];req.on('data',chunk=>chunks.push(chunk));
      res.on('finish',()=>{
        shadow.push({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks))});
        if(bounded&&res.statusCode===503)store.db.pragma('query_only = OFF');
      });
    });
    try{
      const primaryUrl=await listen(sink),serviceUrl=await listen(service);
      // Reserve an ephemeral loopback port without touching Docker or kubeconfig.
      const reservation=createServer();const amUrl=await listen(reservation);await close(reservation);
      const tokenFile=join(directory,'token');writeFileSync(tokenFile,token,{mode:0o600});
      let yaml=readFileSync(example,'utf8')
        .replace('http://existing-primary:8080/webhook',primaryUrl)
        .replace(shadowOrigin,serviceUrl)
        .replace('/etc/alertmanager/alert-lab.token',tokenFile)
        .replaceAll('group_wait: 30s','group_wait: 1s').replaceAll('group_interval: 5m','group_interval: 1s');
      if(!bounded)yaml=yaml.replace("group_by: ['...']","group_by: ['alertname']");
      if(mode==='truncated')yaml=yaml.replace('max_alerts: 0','max_alerts: 100');
      const file=join(directory,'alertmanager.yml');writeFileSync(file,yaml);
      const checked=spawnSync(amtool,['check-config',file],{encoding:'utf8'});
      assert.equal(checked.status,0,checked.stderr+checked.stdout);
      let logs='';
      process=spawn(binary,[`--config.file=${file}`,`--storage.path=${directory}/am`,`--web.listen-address=${amUrl.slice(7)}`,'--cluster.listen-address='],{stdio:['ignore','pipe','pipe']});
      process.stdout.on('data',chunk=>{logs+=chunk;});process.stderr.on('data',chunk=>{logs+=chunk;});
      await until(async()=>{try{return (await fetch(amUrl+'/-/ready')).ok;}catch{return false;}});
      const start=new Date(Date.now()-5000).toISOString();
      const alerts=Array.from({length:101},(_,i)=>({labels:{alertname:'Api400Spike',service:'example-api',instance:`synthetic-${i}`},startsAt:start,endsAt:new Date(Date.now()+120000).toISOString()}));
      const unrelated={...alerts[0],labels:{alertname:'OtherAlert',service:'example-api'}};
      const post=async input=>assert.equal((await fetch(amUrl+'/api/v2/alerts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)})).status,200);
      const episodes=async()=>{
        const items=[];let cursor='0';
        do{const response=await fetch(`${serviceUrl}/v1/episodes?limit=50&cursor=${cursor}`,{headers});assert.equal(response.status,200);const page=await response.json();items.push(...page.items);cursor=page.nextCursor;}while(cursor);
        return items;
      };
      // One real 503 proves upstream retries; all other notifications can proceed.
      if(bounded)store.db.pragma('query_only = ON');
      await post([...alerts,unrelated]);
      await until(()=>primary.some(b=>b.alerts.length===101&&b.status==='firing'));
      const source=primary.find(b=>b.alerts.length===101&&b.status==='firing');
      assert.equal(new Set(source.alerts.map(a=>a.labels.instance)).size,101);
      const expected=source.alerts.map(a=>validateWebhook({...source,alerts:[a]})[0].id).sort();
      if(!bounded){
        const omitted=mode==='truncated'?1:0;
        const matches=batch=>batch.body.alerts.length===101-omitted&&batch.body.truncatedAlerts===omitted;
        await until(()=>shadow.some(matches));
        const rejected=shadow.find(matches);
        assert.equal(rejected.status,400);
        // The 100 delivered members are valid. Only the omission makes this batch invalid.
        if(omitted)assert.equal(validateWebhook({...rejected.body,truncatedAlerts:0}).length,100);
        await until(()=>/unrecoverable/i.test(logs));
        process.kill('SIGTERM');await once(process,'exit');process=undefined;
        // Earlier smaller snapshots may have arrived before the rejected batch.
        const before=await episodes();assert.ok(before.length<expected.length);
        assert.ok(before.every(a=>expected.includes(a.id)));
        const replay=url=>fetch(url+'/v1/webhooks/alertmanager',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(rejected.body)});
        assert.equal((await replay(serviceUrl)).status,400);
        assert.deepEqual(await episodes(),before);
        if(omitted){
          // A replay against the original store could deduplicate writes from the first rejection.
          const fresh=openStore(':memory:'),receiver=makeServer({store:fresh,config,token});
          try{
            const url=await listen(receiver);
            assert.equal((await replay(url)).status,400);
            assert.equal(fresh.list(0,100).length,0);
          }finally{await close(receiver);fresh.close();}
        }
        continue;
      }
      await until(async()=>(await episodes()).length===101);
      const firing=await episodes();assert.deepEqual(firing.map(a=>a.id).sort(),expected);
      assert.ok(firing.every(a=>a.source_status==='firing'));assert.ok(shadow.some(b=>b.status===503));
      const firstResolutionDelivery=primary.length;
      const end=new Date(Date.now()-100).toISOString();await post([...alerts,unrelated].map(a=>({...a,endsAt:end})));
      await until(async()=>(await episodes()).every(a=>a.source_status==='resolved'));
      await until(()=>{
        const deliveries=primary.slice(firstResolutionDelivery);
        const selected=deliveries.filter(batch=>batch.groupLabels.alertname==='Api400Spike');
        const resolvedIds=new Set(selected.flatMap(batch=>batch.alerts
          .filter(alert=>alert.status==='resolved')
          .map(alert=>validateWebhook({...batch,alerts:[alert]})[0].id)));
        assert.ok(selected.every(batch=>batch.groupKey===source.groupKey));
        assert.ok([...resolvedIds].every(id=>expected.includes(id)));
        return resolvedIds.size===expected.length&&selected.at(-1)?.status==='resolved'
          &&deliveries.some(batch=>batch.alerts.length===1&&batch.alerts[0].labels.alertname==='OtherAlert'&&batch.status==='resolved');
      });
      const resolved=await episodes();assert.deepEqual(resolved.map(a=>a.id).sort(),expected);
      assert.equal(resolved.length,101);assert.ok(resolved.every(a=>a.source_status==='resolved'));
      assert.ok(shadow.every(b=>b.body.alerts.length===1&&b.body.truncatedAlerts===0));
      assert.ok(shadow.every(b=>b.body.alerts[0].labels.alertname==='Api400Spike'));
      for(const status of ['firing','resolved'])assert.equal(new Set(shadow.filter(b=>b.status===202&&b.body.alerts[0].status===status).map(b=>b.body.alerts[0].fingerprint)).size,101);
    }finally{
      if(process&&process.exitCode===null){process.kill('SIGTERM');await once(process,'exit');}
      await close(service);await close(sink);store.close();rmSync(directory,{recursive:true,force:true});
    }
  }
});
