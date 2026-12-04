// Petite connexion à Upstash Redis (API REST), sans dépendance.
// Les variables sont ajoutées par Vercel quand on connecte Upstash au projet.
export function redisConfig() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url: url.replace(/\/$/, ''), token } : null;
}

export async function pipeline(cmds) {
  const c = redisConfig();
  if (!c || !cmds.length) return [];
  const r = await fetch(c.url + '/pipeline', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + c.token, 'content-type': 'application/json' },
    body: JSON.stringify(cmds)
  });
  if (!r.ok) throw new Error('redis ' + r.status);
  return (await r.json()).map(x => (x && 'result' in x ? x.result : null));
}

// Jour au format AAAA-MM-JJ, heure de Paris
export function jour(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export const GARDE = 60 * 60 * 24 * 400; // données gardées 400 jours
