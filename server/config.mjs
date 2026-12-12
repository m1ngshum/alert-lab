import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {queryEndpoint} from './prometheus.mjs';

export const fields = ['rate','success','latency','cpu','memory','rejection','downstream','security','consistency','samples','logs','metrics','journeys'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function validOrigin(value) {
  // Check the literal form before URL parsing can normalize away paths or empty userinfo.
  return typeof value === 'string' && /^https?:\/\/(?:[a-z0-9._-]+|\[[a-f0-9:.]+\])(?::\d+)?$/i.test(value) && URL.canParse(value);
}
export class DatabasePathError extends Error {
  constructor() {super('DB_PATH must be a filesystem path to a persistent SQLite database.');}
}
export function validateConfig(config) {
  if (!object(config) || !object(config.selector) || !Object.keys(config.selector).length || !Object.entries(config.selector).every(([k,v]) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k) && typeof v === 'string' && v.length <= 200)) throw new Error('A nonempty exact-match label selector is required.');
  const origins = config.absoluteFormOrigins;
  if (origins !== undefined && (!Array.isArray(origins) || !origins.length || !origins.every(validOrigin))) {
    throw new Error('absoluteFormOrigins must be a nonempty array of HTTP(S) origins without paths or wildcards.');
  }
  if (!object(config.prometheus) || !object(config.prometheus.queries)) throw new Error('Prometheus URL and query mappings are required.');
  if (typeof config.prometheus.url !== 'string') throw new Error('Prometheus URL must be a string.');
  const url = new URL(config.prometheus.url);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Prometheus URL must be HTTP(S), without credentials, query or fragment.');
  for (const [field,mapping] of Object.entries(config.prometheus.queries)) {
    if (!fields.includes(field) || !object(mapping) || ![mapping.query,mapping.freshnessQuery].every(q => typeof q === 'string' && q.trim() && q.length <= 8000) || !Number.isFinite(mapping.maxAgeSeconds) || mapping.maxAgeSeconds < 1 || mapping.maxAgeSeconds > 3600) throw new Error('Each evidence mapping needs a known field, query, freshnessQuery and maxAgeSeconds (1–3600).');
    if (mapping.values !== undefined && (!object(mapping.values) || !Object.values(mapping.values).every(v => ['string','boolean'].includes(typeof v)))) throw new Error('Mapped values must be strings or booleans.');
  }
  return config;
}
export function loadConfig(env = process.env) {
  if (!env.CONFIG_PATH || !env.SERVICE_TOKEN_FILE) throw new Error('CONFIG_PATH and SERVICE_TOKEN_FILE are required.');
  const config = validateConfig(JSON.parse(readFileSync(env.CONFIG_PATH,'utf8')));
  const token = readFileSync(env.SERVICE_TOKEN_FILE,'utf8').trim();
  if (!/^[\x21-\x7e]{32,512}$/.test(token)) throw new Error('Service token must contain 32–512 visible non-whitespace ASCII characters.');
  const prometheusToken = env.PROMETHEUS_TOKEN_FILE ? readFileSync(env.PROMETHEUS_TOKEN_FILE,'utf8').trim() : null;
  if (env.PROMETHEUS_TOKEN_FILE !== undefined && !prometheusToken) throw new Error('PROMETHEUS_TOKEN_FILE must point to a file containing a nonempty Prometheus token.');
  if (prometheusToken !== null && !/^[\x21-\x7e]+$/.test(prometheusToken)) throw new Error('PROMETHEUS_TOKEN_FILE must contain only visible non-whitespace ASCII characters.');
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT.');
  const dbPath = (env.DB_PATH ?? '/data/alert-lab.db').trim();
  if (!dbPath || dbPath === ':memory:') throw new DatabasePathError();
  return {config,token,prometheusToken,port,dbPath};
}

export function evidenceConfigurationId({config, prometheusToken}) {
  const {selector, prometheus:{url,queries}} = config;
  // Query order affects which fields can finish within the shared collection timeout.
  const mappings = Object.entries(queries).map(([field,{query,freshnessQuery,maxAgeSeconds,values}]) =>
    [field,query,freshnessQuery,maxAgeSeconds,values]);
  const material = {selector, endpoint:queryEndpoint(url).href, mappings, prometheusToken:prometheusToken || null};
  const canonical = JSON.stringify(material, (_key, value) =>
    object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key,value[key]])) : value);
  return createHash('sha256').update(canonical).digest('hex');
}
