// Connexion à la base du suivi. Deux cas :
// - REDIS_URL (Redis branché depuis Vercel, connexion classique), le cas actuel ;
// - KV_REST_API_URL / UPSTASH_REDIS_REST_URL + jeton (Upstash, par API web).
import { createClient } from 'redis';

function rest() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url: url.replace(/\/$/, ''), token } : null;
}

export function redisConfig() {
  return rest() || (process.env.REDIS_URL ? { tcp: process.env.REDIS_URL } : null);
}

let client = null;
async function tcp() {
  if (client && client.isReady) return client;
  client = createClient({ url: process.env.REDIS_URL, socket: { connectTimeout: 4000, reconnectStrategy: false } });
  client.on('error', () => {});
  await client.connect();
  return client;
}

export async function pipeline(cmds) {
  if (!cmds.length) return [];
  const r = rest();
  if (r) {
    const res = await fetch(r.url + '/pipeline', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + r.token, 'content-type': 'application/json' },
      body: JSON.stringify(cmds)
    });
    if (!res.ok) throw new Error('redis ' + res.status);
    return (await res.json()).map(x => (x && 'result' in x ? x.result : null));
  }
  if (!process.env.REDIS_URL) return [];
  try {
    const c = await tcp();
    return await Promise.all(cmds.map(x => c.sendCommand(x.map(String))));
  } catch (e) {
    try { client && client.disconnect(); } catch {}
    client = null;
    throw e;
  }
}

// Jour au format AAAA-MM-JJ, heure de Paris
export function jour(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export const GARDE = 60 * 60 * 24 * 400; // données gardées 400 jours
export const PARCOURS = 60 * 60 * 24 * 400; // parcours détaillés gardés 400 jours
