// Suivi du tunnel et de la page offre : aucun cookie, aucune adresse IP stockée. Les compteurs sont anonymes ;
// le parcours d'une visite n'est relié à une personne que si elle donne son e-mail dans le test.
// Chaque visite a un identifiant tiré au hasard, gardé seulement le temps de l'onglet.
import { pipeline, jour, GARDE, PARCOURS, redisConfig } from '../lib/redis.js';
import { entretien } from '../lib/leads.js';

const EVENEMENTS = new Set(['visite', 'vue', 'rep', 'retour', 'quitte', 'fin', 'clic', 'scroll', 'rdv_pris']);
const ROBOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|whatsapp|telegram|slack|discord|skype|headless|lighthouse|pagespeed|vercel|curl|wget|python|node-fetch|axios|go-http|java\/|okhttp|scrapy|phantom|puppeteer|playwright|selenium|monitor|uptime|check/i;
const propre = x => String(x || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 40);

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.status(405).end(); return; }
  const ua = String(req.headers['user-agent'] || '');
  if (!ua || ROBOT.test(ua)) { res.status(204).end(); return; }
  if (!redisConfig()) { res.status(204).end(); return; }

  let d = req.body;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch { d = {}; } }
  if (!d || typeof d !== 'object') { res.status(400).end(); return; }

  const e = propre(d.e), k = propre(d.k), v = propre(d.v), s = propre(d.s);
  if (!EVENEMENTS.has(e) || !s) { res.status(400).end(); return; }
  const ms = Math.max(0, Math.min(600000, parseInt(d.ms, 10) || 0));
  const src = propre(d.src) || 'direct', dev = propre(d.dev) || 'inconnu';
  const post = String(d.post || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);

  const j = jour(), H = 'h:' + j;
  const cmds = [];
  const compte = champ => cmds.push(['HINCRBY', H, champ, 1]);
  const unique = nom => { cmds.push(['PFADD', `u:${j}:${nom}`, s]); cmds.push(['EXPIRE', `u:${j}:${nom}`, GARDE]); };

  if (e === 'visite') {
    unique('visite:' + k);
    if (k === 'tunnel') { compte('src:' + src); compte('dev:' + dev); }
    if (k === 'offre') compte('offre_profil:' + (v || 'direct'));
  }
  if (e === 'vue') unique('vue:' + k);
  if (e === 'rep') {
    compte(`rep:${k}:${v}`);
    if (ms) { cmds.push(['HINCRBY', H, 'ms:' + k, ms]); compte('nms:' + k); }
  }
  if (e === 'retour') compte('retour:' + k);
  if (e === 'quitte') compte('quitte:' + k);
  if (e === 'fin') { unique('fin'); unique('fin:' + k); if (v) compte(`fin_rdv:${k}:${v}`); }
  if (e === 'clic') { compte('clic:' + k); unique('clic:' + k); }
  if (e === 'scroll') unique('scroll:' + k);
  if (e === 'rdv_pris') { unique('rdv_pris'); compte('rdv_pris:' + (k || 'inconnu')); }
  // Suivi par post : arrivées, début du test, e-mail, fin (par profil), réservation
  if (post) {
    const etape = e === 'visite' && k === 'tunnel' ? 'visite' : e === 'visite' && k === 'offre' ? 'offre'
      : e === 'vue' && k === 'motivation' ? 'debut' : e === 'vue' && k === 'email' ? 'email'
      : e === 'fin' ? 'fin_' + k : e === 'rdv_pris' ? 'rdv' : '';
    if (etape) { unique(`post:${post}:${etape}`); cmds.push(['SADD', 'posts', post]); }
  }
  cmds.push(['EXPIRE', H, GARDE]);
  // Parcours de la visite (relié à une personne seulement si elle donne son e-mail, voir /api/lead)
  const pg = d.pg === 'offre' ? 'offre' : 'tunnel';
  cmds.push(['RPUSH', 's:' + s, JSON.stringify({ t: Date.now(), pg, e, k, v, ms })]);
  cmds.push(['LTRIM', 's:' + s, -400, -1]);
  cmds.push(['EXPIRE', 's:' + s, PARCOURS]);

  try { await pipeline(cmds); } catch (err) { /* le suivi ne doit jamais bloquer le visiteur */ }
  // Entretien (file Brevo, copie de secours) au plus toutes les 10 minutes, porté par les visites
  if (e === 'visite') { try { await entretien(600); } catch {} }
  res.status(204).end();
}
