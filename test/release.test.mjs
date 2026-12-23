import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {releaseMetadata,reserveRelease,guardRegistryWrite,publishRelease,verifyRelease} from '../scripts/release-guard.mjs';
const env={GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REPOSITORY:'m1ngshum/alert-lab',GITHUB_REF:'refs/heads/main',GITHUB_SHA:'a'.repeat(40),GH_TOKEN:'synthetic-token',GITHUB_ACTOR:'m1ngshum'};
const version='2.12.34',tag='v'+version;
const metadata={version,tag,notes:`# Alert Lab ${tag}\n\nChanges`};
const draft={id:123,name:`Alert Lab ${tag}`,tag_name:tag,target_commitish:env.GITHUB_SHA,draft:true,prerelease:false,assets:[]};
const mainRun={
  id:1234,run_attempt:2,path:'.github/workflows/ci.yml',event:'push',head_branch:'main',
  head_sha:env.GITHUB_SHA,head_repository:{full_name:env.GITHUB_REPOSITORY},
  repository:{full_name:env.GITHUB_REPOSITORY},status:'completed',conclusion:'success'
};
const requiredJobs=['verify','codeql'].map(name=>({
  name,run_id:mainRun.id,run_attempt:mainRun.run_attempt,head_sha:env.GITHUB_SHA,
  status:'completed',conclusion:'success'
}));
function mock({existing='',status=200,runs=[mainRun],jobs=requiredJobs,reservation=draft,postStatus=201}={}){
  const manifests=[];let writes=0;let registryRequests=0;return {manifests,get writes(){return writes;},get registryRequests(){return registryRequests;},async fetch(url,options){
  assert.equal(options.redirect,'error');
  if(options.method==='POST'){
    assert.equal(url,`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/releases`);
    assert.deepEqual(JSON.parse(options.body),{
      tag_name:tag,target_commitish:env.GITHUB_SHA,name:`Alert Lab ${tag}`,draft:true
    });
    writes++;return Response.json(reservation,{status:postStatus});
  }
  if(url.endsWith('/git/ref/heads/main'))return Response.json({ref:'refs/heads/main',object:{type:'commit',sha:existing==='stale'?'b'.repeat(40):env.GITHUB_SHA}});
  if(url.includes('/actions/workflows/')){
    assert.equal(url,`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${env.GITHUB_SHA}&per_page=1`);
    return Response.json({workflow_runs:runs});
  }
  if(url.includes('/actions/runs/')){
    assert.equal(url,`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/runs/${mainRun.id}/attempts/${mainRun.run_attempt}/jobs?per_page=100`);
    return Response.json({jobs,total_count:jobs.length});
  }
  if(url.includes('/token?')){registryRequests++;assert.ok(url.includes(encodeURIComponent(':pull,push')));return existing==='token-forbidden'?new Response(null,{status:403}):Response.json({token:'scoped-synthetic-token'});}
  if(url.includes('/releases?per_page=100&page=')){
    if(existing==='draft'&&url.endsWith('page=1'))return Response.json(Array(100).fill({tag_name:'v1.0.0'}));
    return Response.json(existing==='draft'?[draft]:[]);
  }
  if(options.method==='HEAD')manifests.push(url);
  return new Response(null,{status:existing&&url.includes(existing)?status:404});
}};}
test('release checks the exact registry tags before reserving the version',async()=>{
  const m=mock();
  assert.equal(await reserveRelease(env,metadata,m.fetch),123);
  const image=`https://ghcr.io/v2/${env.GITHUB_REPOSITORY}/manifests/${version}`;
  assert.deepEqual(m.manifests,[image,image+'-amd64',image+'-arm64',`https://ghcr.io/v2/m1ngshum/charts/alert-lab/manifests/${version}`]);
  assert.equal(m.writes,1);
});
test('release requires completed push CI from the exact repository, workflow and commit',async()=>{
  for(const runs of [[],...[{path:'.github/workflows/other.yml'},{event:'pull_request'},{head_branch:'other'},
    {head_sha:'b'.repeat(40)},{head_repository:{full_name:'example/alert-lab'}},
    {status:'in_progress',conclusion:null},{conclusion:'failure'}].map(change=>[{...mainRun,...change},mainRun])]) {
    const m=mock({runs});
    await assert.rejects(()=>reserveRelease(env,metadata,m.fetch),/Missing successful main push CI/);
    assert.equal(m.registryRequests,0);
    assert.equal(m.writes,0);
  }
});
test('release requires both successful jobs from the same CI attempt',async()=>{
  const [verify,codeql]=requiredJobs;
  for(const jobs of [[verify],[verify,codeql,codeql],...[{run_id:4321},{run_attempt:1},
    {head_sha:'b'.repeat(40)},{status:'in_progress',conclusion:null},{conclusion:'skipped'}]
    .map(change=>[verify,{...codeql,...change}])]) {
    const m=mock({jobs});
    await assert.rejects(()=>reserveRelease(env,metadata,m.fetch),/Missing successful codeql in main CI run 1234, attempt 2/);
    assert.equal(m.registryRequests,0);
    assert.equal(m.writes,0);
  }
});
test('release fails closed on existing artifacts, draft reservations and network errors',async()=>{
  for(const existing of ['releases/tags','git/ref/tags','charts/alert-lab/manifests','draft','token-forbidden','stale',version+'-amd64',version+'-arm64']){const m=mock({existing});await assert.rejects(()=>reserveRelease(env,metadata,m.fetch));assert.equal(m.writes,0);}
  const m=mock({existing:'manifests',status:503});await assert.rejects(()=>reserveRelease(env,metadata,m.fetch));assert.equal(m.writes,0);
  for(const change of [{GITHUB_REF:'refs/heads/feature'},{GITHUB_REPOSITORY:'other/alert-lab'},{GITHUB_EVENT_NAME:'push'}]){
    await assert.rejects(()=>reserveRelease({...env,...change},metadata,mock().fetch),/manual dispatch/);
  }
});

test('metadata requires canonical stable versions, matching package, lock, chart, image and versioned notes',()=>{
  function fixture({v=version,lockVersion=v,root=v,chart=v,app=v,image=v,notes=metadata.notes}={}) {
    const name='alert-lab';
    const files={
      'package.json':JSON.stringify({name,version:v}),
      'package-lock.json':JSON.stringify({name,version:lockVersion,packages:{'':{name,version:root}}}),
      [`release-notes/v${v}.md`]:notes
    };
    return releaseMetadata(path=>files[path],command=>command==='show'?
      `name: alert-lab\nversion: ${chart}\nappVersion: ${app}\n`:`  image: "ghcr.io/m1ngshum/alert-lab:${image}"`);
  }
  assert.deepEqual(fixture(),metadata);
  for(const v of ['1.2','v1.2.3','1.02.3','1.0.0-rc.1','1.0.0+meta','1.0.0\nfoo=true','1.0.0$(id)','9007199254740992.1.0',['1.2.3']]){
    assert.throws(()=>fixture({v}),/stable release version/);
  }
  for(const key of ['lockVersion','root','chart','app','image'])assert.throws(()=>fixture({[key]:'1.2.3'}),/differ/);
  for(const notes of ['',null,`# Alert Lab ${tag}\n\n`,'# Alert Lab v1.0.0\n\nChanges',metadata.notes+'\n# Another version'])assert.throws(()=>fixture({notes}));
});

test('reservation must return the exact draft and a usable ID',async()=>{
  for(const change of [{id:0},{id:'123'},{draft:false},{prerelease:true},{tag_name:'other'},{target_commitish:'main'}]){
    const m=mock({reservation:{...draft,...change}});
    await assert.rejects(()=>reserveRelease(env,metadata,m.fetch),/release identity/);
    assert.equal(m.writes,1);
  }
  await assert.rejects(()=>reserveRelease(env,metadata,mock({postStatus:422}).fetch),/Could not reserve/);
});

const inputs={...env,VERSION:version,RELEASE_ID:'123',IMAGE_DIGEST:'sha256:'+'c'.repeat(64)};
const file=name=>Buffer.from(name);
function registry() {
  const release=structuredClone(draft);
  const ref={ref:`refs/tags/${tag}`,object:{type:'commit',sha:env.GITHUB_SHA}};
  const writes=[];
  async function fetch(url,options) {
    assert.equal(options.redirect,'error');
    const {hostname,pathname,searchParams}=new URL(url);
    const prefix=`/repos/${env.GITHUB_REPOSITORY}`;
    if(options.method==='POST'){
      assert.equal(hostname,'uploads.github.com');
      assert.equal(pathname,prefix+'/releases/123/assets');
      const name=searchParams.get('name');
      writes.push(name);
      const digest='sha256:'+createHash('sha256').update(options.body).digest('hex');
      release.assets.push({name,digest,size:options.body.length,state:'uploaded'});
      return Response.json({},{status:201});
    }
    assert.equal(hostname,'api.github.com');
    if(pathname===prefix+'/git/ref/heads/main')return Response.json({ref:'refs/heads/main',object:{type:'commit',sha:env.GITHUB_SHA}});
    if(pathname===prefix+'/git/ref/tags/'+tag)return release.draft?new Response(null,{status:404}):Response.json(ref);
    if(pathname===prefix+'/releases/tags/'+tag)return Response.json(release);
    assert.equal(pathname,prefix+'/releases/123');
    if(options.method==='PATCH'){
      writes.push('publish');
      Object.assign(release,JSON.parse(options.body));
    }
    return Response.json(release);
  }
  return {fetch,release,ref,writes};
}

test('publish only by reservation ID and verify the exact public release without writing',async()=>{
  const r=registry();
  await publishRelease(inputs,metadata,r.fetch,file);
  assert.equal(r.writes.length,13);
  assert.equal(r.writes.at(-1),'publish');
  assert.ok(r.release.body.includes(inputs.IMAGE_DIGEST));
  assert.ok(r.release.body.includes(metadata.notes));
  assert.ok(r.writes.includes(`alert-lab-${version}.tgz`));
  await verifyRelease(inputs,metadata,r.fetch,file);
  for(const change of [{id:456},{draft:true},{target_commitish:'main'},{body:'wrong'},{assets:[]},{assets:[...r.release.assets,{}]}]){
    const saved=structuredClone(r.release);
    Object.assign(r.release,change);
    await assert.rejects(()=>verifyRelease(inputs,metadata,r.fetch,file));
    Object.assign(r.release,saved);
  }
  r.ref.object.sha='d'.repeat(40);
  await assert.rejects(()=>verifyRelease(inputs,metadata,r.fetch,file),/Published tag/);
  r.ref.object.sha=env.GITHUB_SHA;
  r.release.assets[1].digest=r.release.assets[0].digest;
  await assert.rejects(()=>verifyRelease(inputs,metadata,r.fetch,file),/assets/);
  assert.equal(r.writes.length,13);
});

test('publication refuses reused or changed drafts and failed uploads',async()=>{
  for(const change of [{id:456},{draft:false},{assets:[{}]}]){
    const r=registry();
    Object.assign(r.release,change);
    await assert.rejects(()=>publishRelease(inputs,metadata,r.fetch,file));
    assert.equal(r.writes.length,0);
  }
  const r=registry();
  await assert.rejects(()=>publishRelease(inputs,metadata,(url,opts)=>opts.method==='POST'?new Response(null,{status:422}):r.fetch(url,opts),file),/upload failed/);
  assert.equal(r.release.draft,true);
});

const refFailures=[
  ['/git/ref/heads/main',()=>Response.json({ref:'refs/heads/main',object:{type:'commit',sha:'b'.repeat(40)}}),/no longer main/],
  ['/git/ref/heads/main',()=>new Response(null,{status:503}),/Cannot read/],
  ['/git/ref/tags/'+tag,()=>Response.json({object:{sha:env.GITHUB_SHA}}),/Tag unavailable/],
  ['/git/ref/tags/'+tag,()=>new Response(null,{status:403}),/Tag unavailable/]
];
function race(fetch,when,[path,response]) {
  return (url,options)=>when()&&url.endsWith(path)?response():fetch(url,options);
}

test('late ref changes after preflight block reservation, and after reservation block handoff to registry',async()=>{
  for(const writes of [0,1])for(const failure of refFailures){
    const m=mock();
    const fetch=race(m.fetch,()=>m.manifests.length===4&&m.writes===writes,failure);
    await assert.rejects(()=>reserveRelease(env,metadata,fetch),failure[2]);
    assert.equal(m.writes,writes);
  }
});

test('late ref changes stop the next upload or final publication',async()=>{
  for(const writes of [0,1,12])for(const failure of refFailures){
    const r=registry();
    const fetch=race(r.fetch,()=>r.writes.length===writes,failure);
    await assert.rejects(()=>publishRelease(inputs,metadata,fetch,file),failure[2]);
    assert.equal(r.writes.length,writes);
    assert.equal(r.release.draft,true);
  }
});

test('registry writes require the reserved empty draft, current refs and unused destination',async()=>{
  const image=`https://ghcr.io/v2/${env.GITHUB_REPOSITORY}/manifests/${version}`;
  for(const [target,url] of Object.entries({
    amd64:image+'-amd64',arm64:image+'-arm64',index:image,
    chart:`https://ghcr.io/v2/m1ngshum/charts/alert-lab/manifests/${version}`,attestation:null
  })){
    const m=mock(),r=registry();
    const fetch=(url,options)=>url.startsWith('https://ghcr.io/')?m.fetch(url,options):r.fetch(url,options);
    await guardRegistryWrite(inputs,metadata,target,fetch);
    assert.deepEqual(m.manifests,url?[url]:[]);
    for(const failure of refFailures){
      await assert.rejects(()=>guardRegistryWrite(inputs,metadata,target,race(fetch,()=>true,failure)),failure[2]);
    }
    if(url)for(const status of [200,503]){
      const occupied=(path,options)=>path===url?new Response(null,{status}):fetch(path,options);
      await assert.rejects(()=>guardRegistryWrite(inputs,metadata,target,occupied),/Registry version/);
    }
    r.release.id++;
    await assert.rejects(()=>guardRegistryWrite(inputs,metadata,target,fetch),/release identity/);
    assert.equal(r.writes.length,0);
    assert.equal(m.writes,0);
  }
});
