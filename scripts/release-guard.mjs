import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appendFileSync,lstatSync,readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const repo='m1ngshum/alert-lab';
const api=`https://api.github.com/repos/${repo}`;
const chart='charts/alert-lab';
const chartRepo='m1ngshum/charts/alert-lab';
const helm=(...args)=>execFileSync('helm',args,{encoding:'utf8'});
function read(path) {
  if(!lstatSync(path).isFile())throw new Error(`Expected a regular file: ${path}`);
  return readFileSync(path);
}

export function releaseMetadata(file=read,runHelm=helm) {
  const pkg=JSON.parse(file('package.json'));
  const version=pkg.version;
  if(typeof version!=='string'||!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)||
    !version.split('.').every(n=>Number.isSafeInteger(Number(n))))throw new Error('Expected a stable release version.');
  const lock=JSON.parse(file('package-lock.json'));
  if(![pkg,lock,lock.packages?.['']].every(p=>p?.name==='alert-lab'&&p.version===version))throw new Error('Package and lock metadata differ.');
  // Ask the pinned Helm binary for effective metadata and the default runtime image.
  const metadata=runHelm('show','chart',chart).split('\n');
  const rendered=runHelm('template','alert-lab',chart,'--set','credentials.existingSecret=test-only');
  const images=rendered.split('\n').map(line=>line.trim()).filter(line=>line.startsWith('image:'));
  if(!['name: alert-lab',`version: ${version}`,`appVersion: ${version}`].every(line=>metadata.includes(line))||
    images.length!==1||images[0]!==`image: "ghcr.io/${repo}:${version}"`)throw new Error('Chart or image metadata differs.');
  const tag='v'+version;
  const notes=file(`release-notes/${tag}.md`).toString().trim();
  const heading=`# Alert Lab ${tag}\n\n`;
  if(!notes.startsWith(heading)||/^# /m.test(notes.slice(heading.length)))throw new Error('Missing or mismatched release notes.');
  return {version,tag,notes};
}

function client(env,fetchImpl) {
  if(env.GITHUB_EVENT_NAME!=='workflow_dispatch'||env.GITHUB_REPOSITORY!==repo||env.GITHUB_REF!=='refs/heads/main'||
    !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA??'')||!env.GH_TOKEN||!env.GITHUB_ACTOR)throw new Error('Release requires manual dispatch on this repository, main, an exact commit and authentication.');
  const headers={Authorization:`Bearer ${env.GH_TOKEN}`,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'};
  async function request(url,options={}) {return fetchImpl(url,{headers,...options,redirect:'error',signal:AbortSignal.timeout(30000)});}
  async function get(path) {
    const response=await request(`${api}/${path}`);
    if(response.status!==200)throw new Error(`Cannot read ${path}.`);
    return response.json();
  }
  async function requireCurrentRefs(tag) {
    const main=await get('git/ref/heads/main');
    if(main.ref!=='refs/heads/main'||main.object?.type!=='commit'||main.object.sha!==env.GITHUB_SHA)throw new Error('Release commit is no longer main.');
    // The reserved draft may already exist. Check the Git ref independently.
    if((await request(`${api}/git/ref/tags/${tag}`)).status!==404)throw new Error('Tag unavailable or absence cannot be verified.');
  }
  async function requireEmptyDraft(id,tag) {
    const draft=await get(`releases/${id}`);
    assertRelease(draft,tag,env.GITHUB_SHA,id,true);
    if(draft.assets?.length!==0)throw new Error('Draft already contains assets.');
  }
  async function requireUnusedManifests(name,references) {
    const tokenResponse=await request('https://ghcr.io/token?'+new URLSearchParams({service:'ghcr.io',scope:`repository:${name}:pull,push`}),{headers:{Authorization:'Basic '+Buffer.from(`${env.GITHUB_ACTOR}:${env.GH_TOKEN}`).toString('base64')}});
    if(!tokenResponse.ok)throw new Error('Cannot verify registry version absence.');
    const credentials=await tokenResponse.json();const token=credentials.token??credentials.access_token;
    if(!token)throw new Error('Registry did not supply scoped access.');
    for(const reference of references) {
      const response=await request(`https://ghcr.io/v2/${name}/manifests/${reference}`,{method:'HEAD',headers:{Authorization:`Bearer ${token}`,Accept:'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json'}});
      if(response.status!==404)throw new Error('Registry version exists or its absence cannot be verified.');
    }
  }
  return {headers,request,get,requireCurrentRefs,requireUnusedManifests,requireEmptyDraft};
}

function assertRelease(release,tag,sha,id,draft) {
  if(!Number.isSafeInteger(id)||id<1||release.id!==id||release.tag_name!==tag||release.target_commitish!==sha||
    release.name!==`Alert Lab ${tag}`||release.draft!==draft||release.prerelease!==false)throw new Error('Unexpected release identity.');
}

export async function reserveRelease(env,{version,tag},fetchImpl=fetch) {
  const {headers,request,get,requireCurrentRefs,requireUnusedManifests}=client(env,fetchImpl);
  await requireCurrentRefs(tag);
  const filters=new URLSearchParams({event:'push',branch:'main',head_sha:env.GITHUB_SHA,per_page:'1'});
  const workflow=await get(`actions/workflows/ci.yml/runs?${filters}`);
  const run=workflow.workflow_runs?.[0];
  if(!run||run.path!=='.github/workflows/ci.yml'||run.event!=='push'||run.head_branch!=='main'||
    run.head_sha!==env.GITHUB_SHA||run.head_repository?.full_name!==repo||run.repository?.full_name!==repo||
    run.status!=='completed'||run.conclusion!=='success'||!Number.isSafeInteger(run.id)||run.id<1||
    !Number.isSafeInteger(run.run_attempt)||run.run_attempt<1) {
    throw new Error('Missing successful main push CI workflow for this commit.');
  }
  const {jobs,total_count}=await get(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  if(!Array.isArray(jobs)||jobs.length!==total_count)throw new Error('Incomplete job list for the successful main CI attempt.');
  for(const name of ['verify','codeql']) {
    const matching=jobs.filter(job=>job.name===name);
    const [job]=matching;
    if(matching.length!==1||job.run_id!==run.id||job.run_attempt!==run.run_attempt||
      job.head_sha!==env.GITHUB_SHA||job.status!=='completed'||job.conclusion!=='success') {
      throw new Error(`Missing successful ${name} in main CI run ${run.id}, attempt ${run.run_attempt}.`);
    }
  }
  if((await request(`${api}/releases/tags/${tag}`)).status!==404)throw new Error('Version already exists or its absence cannot be verified.');
  // Drafts can lack a Git tag. Never forward the token to a pagination URL.
  for(let page=1;;page++) {
    const releases=await get(`releases?per_page=100&page=${page}`);
    if(!Array.isArray(releases)||releases.some(r=>!r.tag_name||r.tag_name===tag))throw new Error('Release version is already reserved or unavailable.');
    if(releases.length<100)break;
  }
  await requireUnusedManifests(repo,[version,version+'-amd64',version+'-arm64']);
  await requireUnusedManifests(chartRepo,[version]);
  await requireCurrentRefs(tag);
  const body={tag_name:tag,target_commitish:env.GITHUB_SHA,name:`Alert Lab ${tag}`,draft:true};
  const response=await request(`${api}/releases`,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(response.status!==201)throw new Error('Could not reserve the release version.');
  const release=await response.json();
  assertRelease(release,tag,env.GITHUB_SHA,release.id,true);
  if(release.assets?.length!==0)throw new Error('Expected a new empty draft.');
  await requireCurrentRefs(tag);
  return release.id;
}

function reservationId(env,version) {
  const id=Number(env.RELEASE_ID);
  if(!Number.isSafeInteger(id)||id<1||String(id)!==env.RELEASE_ID||env.VERSION!==version)throw new Error('Invalid reservation inputs.');
  return id;
}

export async function guardRegistryWrite(env,{version,tag},target,fetchImpl=fetch) {
  const {requireCurrentRefs,requireUnusedManifests,requireEmptyDraft}=client(env,fetchImpl);
  const id=reservationId(env,version);
  if(!['amd64','arm64','index','chart','attestation'].includes(target))throw new Error('Unknown registry target.');
  // Provenance attaches to the index we just published, without a new version tag.
  if(target!=='attestation'){
    const reference=target==='amd64'||target==='arm64'?version+'-'+target:version;
    await requireUnusedManifests(target==='chart'?chartRepo:repo,[reference]);
  }
  await requireEmptyDraft(id,tag);
  await requireCurrentRefs(tag);
}

function publication(env,{version,tag,notes},file) {
  const id=reservationId(env,version);
  if(!/^sha256:[a-f0-9]{64}$/.test(env.IMAGE_DIGEST))throw new Error('Invalid publication inputs.');
  const body=[notes,`Image: \`ghcr.io/${repo}@${env.IMAGE_DIGEST}\``,`Chart: \`oci://ghcr.io/m1ngshum/charts/alert-lab\`, version \`${version}\`.`].join('\n\n');
  const names=[`alert-lab-${version}.tgz`,'chart-sbom.cdx.json'];
  for(const arch of ['amd64','arm64'])names.push(`image-sbom-${arch}.cdx.json`,`node-build-${arch}.json`,
    `runtime-libraries-${arch}.json`,`scan-${arch}.json`,`security-${arch}.md`);
  const assets=names.map(name=>{
    const bytes=file('release/'+name);
    if(!bytes.length)throw new Error('Empty release asset.');
    return {name,bytes,digest:'sha256:'+createHash('sha256').update(bytes).digest('hex')};
  });
  function check(release,draft) {
    assertRelease(release,tag,env.GITHUB_SHA,id,draft);
    if(!Array.isArray(release.assets)||release.assets.length!==assets.length||
      !assets.every(a=>release.assets.some(r=>r.name===a.name&&r.state==='uploaded'&&r.size===a.bytes.length&&r.digest===a.digest)))throw new Error('Unexpected release assets.');
  }
  return {id,assets,body,check};
}

export async function publishRelease(env,metadata,fetchImpl=fetch,file=read) {
  const {headers,request,get,requireCurrentRefs,requireEmptyDraft}=client(env,fetchImpl);
  const {id,assets,body,check}=publication(env,metadata,file);
  const path=`releases/${id}`;
  await requireEmptyDraft(id,metadata.tag);
  for(const asset of assets) {
    await requireCurrentRefs(metadata.tag);
    const url=`https://uploads.github.com/repos/${repo}/${path}/assets?name=${asset.name}`;
    const response=await request(url,{method:'POST',headers:{...headers,'Content-Type':'application/octet-stream'},body:asset.bytes});
    if(response.status!==201)throw new Error('Release asset upload failed.');
  }
  check(await get(path),true);
  await requireCurrentRefs(metadata.tag);
  const response=await request(`${api}/${path}`,{method:'PATCH',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({draft:false,body})});
  if(response.status!==200)throw new Error('Could not publish reserved release.');
}

export async function verifyRelease(env,metadata,fetchImpl=fetch,file=read) {
  const {get}=client(env,fetchImpl);
  const {body,check}=publication(env,metadata,file);
  const release=await get(`releases/tags/${metadata.tag}`);
  check(release,false);
  const ref=await get(`git/ref/tags/${metadata.tag}`);
  if(ref.ref!==`refs/tags/${metadata.tag}`||ref.object?.type!=='commit'||ref.object.sha!==env.GITHUB_SHA||
    release.body?.replaceAll('\r\n','\n')!==body)throw new Error('Published tag or notes differ.');
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try {
    const metadata=releaseMetadata();
    switch(process.argv[2]) {
      case 'check': console.log(`Verified metadata for ${metadata.tag}.`);break;
      case 'reserve': {
        const id=await reserveRelease(process.env,metadata);
        appendFileSync(process.env.GITHUB_OUTPUT,`version=${metadata.version}\nrelease_id=${id}\n`);
        break;
      }
      case 'registry': await guardRegistryWrite(process.env,metadata,process.argv[3]);break;
      case 'publish': await publishRelease(process.env,metadata);break;
      case 'verify': await verifyRelease(process.env,metadata);break;
      default: throw new Error('Expected check, reserve, registry, publish or verify.');
    }
  } catch(error){console.error(error.message);process.exitCode=1;}
}
