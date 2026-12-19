import {createMcpHandler} from 'agents/mcp/server';
import {createServer} from './server.js';
import {maxInputBytes,maxOutputBytes,policyDocument,sourceRevision} from './evidence.js';
import {page} from './pages.js';
import {readBounded} from './body.js';

const json = (status,message) => new Response(JSON.stringify({error:message}),{status,headers:{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'}});
const allowedOrigins = ['https://chatgpt.com','https://chat.openai.com','https://platform.openai.com'];
export default {
  async fetch(request,env,ctx) {
    try {
      const url = new URL(request.url);
      const hosts = (env.ALLOWED_HOSTS ?? '').split(',').filter(Boolean);
      if (!hosts.includes(url.host)) return json(403,'Host not allowed.');
      if (url.pathname !== '/mcp') {
        if (request.method !== 'GET' && request.method !== 'HEAD') return json(405,'Method not allowed.');
        const response = url.pathname === '/health' ? Response.json({status:'ok',sourceRevision}) : url.pathname === '/policy' ? Response.json(policyDocument()) : page(url.pathname);
        if (!response) return json(404,'Not found.');
        return request.method === 'HEAD' ? new Response(null,{status:response.status,headers:response.headers}) : response;
      }
      const origin = request.headers.get('origin');
      if (origin && ![url.origin,...allowedOrigins].includes(origin)) return json(403,'Origin not allowed.');
      if (!env.RATE_LIMITER) return json(503,'Rate limiter unavailable.');
      const {success} = await env.RATE_LIMITER.limit({key:request.headers.get('cf-connecting-ip') ?? 'unidentified'});
      if (!success) return new Response('Request limit exceeded.',{status:429,headers:{'retry-after':'60','cache-control':'no-store'}});
      if (request.method === 'OPTIONS') return new Response(null,{status:204,headers:{'access-control-allow-origin':origin ?? url.origin,'access-control-allow-methods':'POST, OPTIONS','access-control-allow-headers':'content-type, accept, mcp-protocol-version','vary':'Origin'}});
      if (request.method !== 'POST') return json(405,'Use stateless MCP POST requests.');
      if (request.headers.get('content-encoding') && request.headers.get('content-encoding') !== 'identity') return json(415,'Compressed bodies are unsupported.');
      if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return json(415,'JSON content type required.');
      const length = request.headers.get('content-length');
      if (length && (!/^\d+$/.test(length) || Number(length) > maxInputBytes)) return json(413,'Request exceeds 1 MiB.');
      let bytes;
      try { bytes = await readBounded(request.body,maxInputBytes); } catch { return json(413,'Request exceeds 1 MiB.'); }
      let body;
      try { body = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)); } catch { return json(400,'Malformed JSON.'); }
      if (Array.isArray(body)) return json(400,'JSON-RPC batches are unsupported.');
      const handler = createMcpHandler(createServer, {route:'/mcp',corsOptions:false,allowedHostnames:hosts.map(host => host.split(':')[0]),allowedOriginHostnames:[url.hostname,...allowedOrigins.map(origin => new URL(origin).hostname)],legacy:'stateless',responseMode:'json',maxSubscriptions:0,keepAliveMs:0,maxRequestBodySize:maxInputBytes});
      const headers = new Headers(request.headers); headers.delete('content-length');
      const response = await handler(new Request(request.url,{method:'POST',headers,body:bytes}),env,ctx);
      let output;
      try { output = await readBounded(response.body,maxOutputBytes); } catch { return json(422,'Report exceeds 512 KiB. Use a smaller suite.'); }
      const responseHeaders = new Headers(response.headers);
      responseHeaders.set('cache-control','no-store'); responseHeaders.set('x-content-type-options','nosniff');
      if (origin) { responseHeaders.set('access-control-allow-origin',origin); responseHeaders.set('vary','Origin'); }
      return new Response(output.length ? output : null,{status:response.status,headers:responseHeaders});
    } catch { return json(500,'Evidence service unavailable. No report produced.'); }
  }
};
