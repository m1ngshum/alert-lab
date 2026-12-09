import {test} from 'node:test';
import assert from 'node:assert/strict';
import {reserveRelease} from '../scripts/release-guard.mjs';
const env={GITHUB_REPOSITORY:'m1ngshum/alert-lab',GITHUB_REF:'refs/heads/main',GITHUB_SHA:'a'.repeat(40),GH_TOKEN:'synthetic-token',GITHUB_ACTOR:'m1ngshum'};
const mainRun={
  id:1234,run_attempt:2,path:'.github/workflows/ci.yml',event:'push',head_branch:'main',
  head_sha:env.GITHUB_SHA,head_repository:{full_name:env.GITHUB_REPOSITORY},
  repository:{full_name:env.GITHUB_REPOSITORY},status:'completed',conclusion:'success'
};
const requiredJobs=['verify','codeql'].map(name=>({
  name,run_id:mainRun.id,run_attempt:mainRun.run_attempt,head_sha:env.GITHUB_SHA,
  status:'completed',conclusion:'success'
}));
function mock({existing='',status=200,runs=[mainRun],jobs=requiredJobs}={}){
  let writes=0;let registryRequests=0;return {get writes(){return writes;},get registryRequests(){return registryRequests;},async fetch(url,options){
  assert.equal(options.redirect,'error');
  if(options.method==='POST'){
    assert.equal(url,`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/releases`);
    assert.deepEqual(JSON.parse(options.body),{
      tag_name:'v0.1.7',target_commitish:env.GITHUB_SHA,name:'Alert Lab v0.1.7',draft:true
    });
    writes++;return Response.json({id:123},{status:201});
  }
  if(url.includes('/actions/workflows/')){
    assert.equal(url,`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${env.GITHUB_SHA}&per_page=1`);
    return Response.json({workflow_runs:runs});
  }
  if(url.includes('/actions/runs/')){
    assert.equal(url,`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/runs/${mainRun.id}/attempts/${mainRun.run_attempt}/jobs?per_page=100`);
    return Response.json({jobs});
  }
  if(url.includes('/token?')){registryRequests++;assert.ok(url.includes(encodeURIComponent(':pull,push')));return existing==='token-forbidden'?new Response(null,{status:403}):Response.json({token:'scoped-synthetic-token'});}
  if(url.endsWith('/releases?per_page=100'))return Response.json(existing==='draft'?[{tag_name:'v0.1.7'}]:[]);
  return new Response(null,{status:existing&&url.includes(existing)?status:404});
}};}
test('release reserves only after checking GitHub and both registry versions',async()=>{const m=mock();assert.equal(await reserveRelease(env,m.fetch),123);assert.equal(m.writes,1);});
test('release requires completed push CI from the exact repository, workflow and commit',async()=>{
  for(const runs of [[],...[{path:'.github/workflows/other.yml'},{event:'pull_request'},{head_branch:'other'},
    {head_sha:'b'.repeat(40)},{head_repository:{full_name:'example/alert-lab'}},
    {status:'in_progress',conclusion:null},{conclusion:'failure'}].map(change=>[{...mainRun,...change},mainRun])]) {
    const m=mock({runs});
    await assert.rejects(()=>reserveRelease(env,m.fetch),/Missing successful main push CI/);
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
    await assert.rejects(()=>reserveRelease(env,m.fetch),/Missing successful codeql in main CI run 1234, attempt 2/);
    assert.equal(m.registryRequests,0);
    assert.equal(m.writes,0);
  }
});
test('release fails closed on existing artifacts, draft reservations and network errors',async()=>{
  for(const existing of ['releases/tags','git/ref','manifests','draft','token-forbidden','0.1.7-amd64','0.1.7-arm64']){const m=mock({existing});await assert.rejects(()=>reserveRelease(env,m.fetch));assert.equal(m.writes,0);}
  const m=mock({existing:'manifests',status:503});await assert.rejects(()=>reserveRelease(env,m.fetch));assert.equal(m.writes,0);
  await assert.rejects(()=>reserveRelease({...env,GITHUB_REF:'refs/heads/feature'},mock().fetch));
});
