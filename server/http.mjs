import {isUtf8} from 'node:buffer';
import {createServer} from 'node:http';
import {createHash,timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {LegacyTimestampConflict,validateWebhook} from './store.mjs';
import {validateSuite} from '../web/replay.js';

const MAX_BODY_BYTES = 1048576;
function isOversizedDeclaredBody(req) {
  return !req.headers['transfer-encoding'] && /^\d+$/.test(req.headers['content-length'] ?? '') && Number(req.headers['content-length']) > MAX_BODY_BYTES;
}
function body(req) {
  if (isOversizedDeclaredBody(req)) {
    req.resume();
    return Promise.reject(Object.assign(new Error(),{status:413}));
  }
  return new Promise((resolve,reject)=>{
    let size=0;const chunks=[];
    const cleanup=()=>{
      req.off('data',onData);req.off('end',onEnd);req.off('error',onError);req.off('close',onClose);
      chunks.length=0;
    };
    const fail=status=>{cleanup();reject(Object.assign(new Error(),{status}));};
    const onData=chunk=>{
      size+=chunk.length;
      if(size>MAX_BODY_BYTES){fail(413);return;}
      chunks.push(chunk);
    };
    const onEnd=()=>{
      try {
        const data=Buffer.concat(chunks);
        cleanup();
        if (!isUtf8(data)) throw new Error('Invalid UTF-8');
        resolve(JSON.parse(data.toString('utf8')));
      } catch {fail(400);}
    };
    const onError=()=>fail(400);
    const onClose=()=>{if(!req.complete)fail(400);};
    req.on('data',onData);
    req.on('end',onEnd);
    req.on('error',onError);
    req.on('close',onClose);
  });
}
function parseRequestUrl(target) {
  // Reject syntax that URL would strip or reinterpret before routing.
  if (typeof target !== 'string' || !target || /[\\#]/.test(target)) return null;
  if (target === '*') return new URL('/*', 'http://localhost');
  if (target.startsWith('/')) {
    if (target.startsWith('//')) return null;
    try {
      const url = new URL(target, 'http://localhost');
      return url.origin === 'http://localhost' ? url : null;
    } catch { return null; }
  }
  const authority = /^https?:\/\/([^/?]+)/i.exec(target)?.[1];
  if (!authority || authority.includes('@')) return null;
  try {
    const url = new URL(target);
    return !url.username && !url.password ? url : null;
  } catch { return null; }
}
function validHost(req, maxHeaders) {
  let host = null;
  const rawHeaders = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
  // Fail closed at maxHeaders so parser truncation cannot hide a duplicate Host.
  if (maxHeaders > 0 && rawHeaders.length >= maxHeaders * 2) return false;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() !== 'host') continue;
    if (host !== null) return false;
    host = rawHeaders[i + 1];
  }
  if (host === null) return req.httpVersionMajor === 1 && req.httpVersionMinor === 0;
  // RFC 9112 §3.2 / RFC 9110 §7.2 / RFC 3986 §3.2.2: uri-host [":" port].
  if (!/^(?:\[[0-9A-Fa-f:.]+\]|(?:[A-Za-z0-9\-._~!$&'()*+,;=]|%[0-9A-Fa-f]{2})+)(?::\d+)?$/.test(host)) return false;
  try {
    const url = new URL(`http://${host}`);
    return !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
  } catch { return false; }
}
export function makeServer({store,config,token,log=()=>{}}) {
  const digest=value=>createHash('sha256').update(value).digest();
  const expected=digest(token);
  const absoluteFormOrigins=config.absoluteFormOrigins && new Set(config.absoluteFormOrigins.map(origin=>new URL(origin).origin));
  const files={'/':'index.html','/index.html':'index.html','/styles.css':'styles.css','/app.js':'app.js','/policy.js':'policy.js','/replay.js':'replay.js','/replay-ui.js':'replay-ui.js','/examples.json':'examples.json'};
  const handleRequest=async(req,res,expectContinue=false)=>{
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    const hasUnreadBody=()=>!req.complete&&(
      req.headers['transfer-encoding']!==undefined||
      (req.headers['content-length']!==undefined&&!/^0+$/.test(req.headers['content-length']))
    );
    const send=(status,value)=>{
      const headers={'Content-Type':'application/json'};
      // RFC 9112 §9.6: tear down connections when rejecting oversized or unread request bodies.
      if(status===413||hasUnreadBody())headers.Connection='close';
      res.writeHead(status,headers);
      res.end(JSON.stringify(value));
    };
    try {
      if(!validHost(req,server.maxHeadersCount))return send(400,{error:'Invalid host header'});
      const url=parseRequestUrl(req.url);
      if(!url)return send(400,{error:'Invalid request target'});
      // RFC 9112 §3.2.2: the absolute URI supplies the authority even if Host differs.
      if(absoluteFormOrigins && !req.url.startsWith('/') && req.url!=='*' && !absoluteFormOrigins.has(url.origin)){
        return send(421,{error:'Misdirected request'});
      }
      if(req.method==='GET'&&url.pathname==='/healthz')return send(200,{status:'ok'});
      if(req.method==='GET'&&url.pathname==='/readyz') {try{store.healthy();return send(200,{status:'ready'});}catch{return send(503,{status:'unavailable'});}}
      if(req.method==='GET'&&files[url.pathname]) {
        const file=files[url.pathname];const ext=file.split('.').at(-1);
        const data=await readFile(new URL('../web/'+file,import.meta.url));
        const headers={'Content-Type':{html:'text/html; charset=utf-8',js:'text/javascript; charset=utf-8',css:'text/css; charset=utf-8',json:'application/json'}[ext]};
        if(hasUnreadBody())headers.Connection='close';
        res.writeHead(200,headers);return res.end(data);
      }
      const credentials=/^Bearer +(\S+)$/i.exec(req.headers.authorization??'');
      if(!credentials||!timingSafeEqual(digest(credentials[1]),expected)) {
        res.setHeader('WWW-Authenticate','Bearer realm="alert-lab"');
        return send(401,{error:'Unauthorized'});
      }
      if(req.method==='POST'&&url.pathname==='/v1/webhooks/alertmanager') {
        if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']??''))return send(415,{error:'Expected application/json'});
        if(isOversizedDeclaredBody(req)){req.resume();return send(413,{error:'Invalid or incomplete webhook batch'});}
        // Only invite the body upload after target, Content-Type, and declared Content-Length pass.
        if(expectContinue)res.writeContinue();
        let alerts;try{alerts=validateWebhook(await body(req));}catch(error){return send(error.status??400,{error:'Invalid or incomplete webhook batch'});}
        try {return send(202,{mode:'shadow',...store.ingest(alerts,config.selector,Date.now())});}
        catch (error) {
          if (error instanceof LegacyTimestampConflict) {
            log({event:'legacy_timestamp_conflict'});
            return send(409,{error:'Start time conflicts with a legacy millisecond episode. Reconcile the source identity before replaying the batch.'});
          }
          log({event:'storage_write_failed'});return send(503,{error:'Storage unavailable or episode capacity reached'});
        }
      }
      if(req.method==='GET'&&url.pathname==='/v1/episodes') {
        const cursor=url.searchParams.get('cursor')??'0',limit=url.searchParams.get('limit')??'50';
        if(!/^\d+$/.test(cursor)||!/^\d+$/.test(limit)||!Number.isSafeInteger(Number(cursor))||Number(limit)<1||Number(limit)>100)return send(400,{error:'Invalid pagination'});
        const items=store.list(Number(cursor),Number(limit));return send(200,{mode:'shadow',items,nextCursor:items.length===Number(limit)?String(items.at(-1).seq):null});
      }
      const match=url.pathname.match(/^\/v1\/episodes\/([a-f0-9]{64})(\/replay)?$/);
      if(req.method==='GET'&&match) {
        const episode=store.detail(match[1]);if(!episode)return send(404,{error:'Episode not found'});
        if(!match[2])return send(200,{mode:'shadow',...episode});
        if(!episode.decisions.length)return send(409,{error:'No decisions recorded yet'});
        const suite={schemaVersion:1,cases:[{id:episode.id,steps:episode.decisions.map(row=>({evidence:row.evidence,expectedKind:row.decision.kind}))}]};
        validateSuite(suite);return send(200,suite);
      }
      return send(404,{error:'Not found'});
    } catch {log({event:'request_failed'});if(!res.headersSent)send(503,{error:'Service unavailable'});else res.end();}
  };
  const server=createServer({
    // Validate headersTimeout < requestTimeout at construction; keep Slowloris header bound tighter than total request bound.
    headersTimeout:5000,
    requestTimeout:10000,
    // Poll connections every 1s (instead of Node's 30s default) so configured timeouts fire near their bounds.
    connectionsCheckingInterval:1000
  },(req,res)=>handleRequest(req,res,false));
  server.on('checkContinue',(req,res)=>handleRequest(req,res,true));
  // Node's Server constructor resets maxHeadersCount to null after option validation, so assign it on the instance.
  server.maxHeadersCount=100;
  return server;
}
