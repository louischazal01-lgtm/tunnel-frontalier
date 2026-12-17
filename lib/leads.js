// Liste des prospects, même quand Brevo est en panne.
// 1. On lit la liste Brevo ; si elle répond, on en garde une copie (brevo_cache).
// 2. Si Brevo ne répond pas, on reprend la dernière copie.
// 3. Dans tous les cas, on ajoute les prospects enregistrés par le tunnel lui-même (lead:<email>)
//    qui ne sont pas encore dans Brevo (arrivés pendant la panne).
import { pipeline, redisConfig } from './redis.js';

const LABELS = {
  motivation: { entretien: "A passé un entretien en Suisse", postule_sans_retour: "A postulé en Suisse", cv_adapte: "A adapté son CV au format suisse", renseigne: "S'est renseigné sur la Suisse", rien: "Rien de concret encore", je_commence: "Commence tout juste", comprendre_systeme: "Veut comprendre le système", curiosite: "Découvre par curiosité" },
  situation: { en_poste: "En poste en France", fin_contrat: "Fin de contrat / préavis", recherche_court: "En recherche < 6 mois", recherche_long: "En recherche > 6 mois", en_recherche: "Sans emploi", deja_en_suisse: "Travaille déjà en Suisse" },
  distance: { moins_1h: "Moins d'1 heure", '1_2h': "Entre 1 et 2 heures", loin_pret: "Plus loin, prêt à déménager", loin_fixe: "Plus loin, ne déménage pas" },
  echeance: { moins_3m: "Moins de 3 mois", '3_6m': "3 à 6 mois", '6_12m': "6 à 12 mois", pas_date: "Ne sait pas encore", demarrer: "Veut voir l'accompagnement pour démarrer", infos_marche: "Veut des infos sur le marché", mise_en_relation: "Veut une mise en relation" },
  rdv: { rdv_now: "Consultation payante 50 €", rdv_decouverte: "Appel découverte", rdv_later: "Plus tard, découvrir d'abord", voir_offre: "Page de l'accompagnement", rappel: "Rappel demandé (aucun créneau)" },
  source: { post_li: "Post LinkedIn", newsletter: "Newsletter", dm: "Message direct", facebook: "Groupe Facebook", bouche_oreille: "Bouche-à-oreille", recherche: "Recherche (Google/ChatGPT)", autre: "Autre" },
  segment: { chaud: "Chaud", tiede: "Tiède", froid: "Froid" }
};
const lbl = (f, v) => (v && LABELS[f] && LABELS[f][v]) || v || '';

async function brevoListe() {
  const KEY = process.env.BREVO_API_KEY, LIST = parseInt(process.env.BREVO_LIST_ID || '0', 10);
  if (!KEY || !LIST) return null;
  const out = [];
  for (let off = 0; off < 5000; off += 500) {
    const r = await fetch(`https://api.brevo.com/v3/contacts/lists/${LIST}/contacts?limit=500&offset=${off}&sort=desc`, { headers: { 'api-key': KEY, accept: 'application/json' } });
    if (!r.ok) return null; // panne ou erreur : on ne renvoie pas une liste incomplète
    const lot = (await r.json()).contacts || [];
    out.push(...lot);
    if (lot.length < 500) break;
  }
  return out;
}

// Prospects enregistrés par le tunnel (lead:<email>), au format d'un contact Brevo
async function leadsTunnel() {
  if (!redisConfig()) return [];
  const cles = [];
  let curseur = '0', tours = 0;
  do {
    const [rep] = await pipeline([['SCAN', curseur, 'MATCH', 'lead:*', 'COUNT', '500']]);
    if (!rep) break;
    curseur = String(rep[0]);
    for (const k of rep[1] || []) if (/^lead:[^:]+@/.test(k)) cles.push(k);
    tours++;
  } while (curseur !== '0' && tours < 40);
  if (!cles.length) return [];
  const r = await pipeline(cles.flatMap(k => [['HGET', k, 'r'], ['HGET', k, 'debut'], ['HGET', 'rdv:' + k.slice(5), 't'], ['HGET', k, 'maj']]));
  return cles.map((k, i) => {
    let d = {}; try { d = JSON.parse(r[4 * i] || '{}'); } catch {}
    const parts = d.prenom ? [d.prenom, ...String(d.nom_famille || '').trim().split(/\s+/).filter(Boolean)] : String(d.nom || '').trim().split(/\s+/).filter(Boolean);
    const debut = +r[4 * i + 1] || Date.now();
    const rdvT = +r[4 * i + 2] || 0;
    const maj = +r[4 * i + 3] || debut;
    const choix = d.rdv === 'rdv_now' && d.segment === 'chaud' ? 'Appel découverte (chaud)' : lbl('rdv', d.rdv);
    return {
      email: k.slice(5), createdAt: new Date(debut).toISOString(), dateInteret: new Date(maj).toISOString(), depuisTunnel: true,
      attributes: {
        PRENOM: parts.shift() || '', NOM: parts.join(' '), TELEPHONE: d.tel || '',
        MOTIVATION: lbl('motivation', d.motivation), SITUATION: lbl('situation', d.situation),
        DISTANCE: lbl('distance', d.distance), ECHEANCE: lbl('echeance', d.echeance),
        SEGMENT: lbl('segment', d.segment), SOURCE: lbl('source', d.source), RDV_CHOIX: choix, ETAPE: d.stage || '',
        ...(rdvT ? { RDV_RESERVE: new Date(rdvT).toISOString().slice(0, 10) } : {})
      }
    };
  });
}

// Renvoie { contacts, brevoOk } : brevoOk = false si la liste vient de la copie de secours
export async function prospects() {
  let liste = null, brevoOk = true;
  try { liste = await brevoListe(); } catch { liste = null; }
  if (liste && redisConfig()) {
    try { await pipeline([['SET', 'brevo_cache', JSON.stringify(liste)]]); } catch {}
  }
  if (!liste) {
    brevoOk = false;
    liste = [];
    if (redisConfig()) { try { const [c] = await pipeline([['GET', 'brevo_cache']]); liste = c ? JSON.parse(c) : []; } catch {} }
  }
  const vus = new Set(liste.map(c => String(c.email || '').toLowerCase()));
  let tunnel = [];
  try { tunnel = await leadsTunnel(); } catch {}
  const parMail = new Map(liste.map(c => [String(c.email || '').toLowerCase(), c]));
  for (const t of tunnel) {
    const c = parMail.get(t.email);
    if (!c) { liste.push(t); continue; }
    // Dernier passage dans le questionnaire (un contact déjà connu peut le refaire plus tard)
    if (t.dateInteret > (c.dateInteret || c.createdAt || '')) c.dateInteret = t.dateInteret;
    c.attributes = c.attributes || {};
    for (const [k, v] of Object.entries(t.attributes)) if (v && !c.attributes[k]) c.attributes[k] = v;
  }
  return { contacts: liste, brevoOk };
}

// Envois Brevo restés en attente pendant une panne : on les rejoue (au plus n)
export async function rejouerBrevo(n = 30) {
  const KEY = process.env.BREVO_API_KEY;
  if (!KEY || !redisConfig()) return { rejoues: 0, restants: 0 };
  let rejoues = 0;
  for (let i = 0; i < n; i++) {
    const [x] = await pipeline([['LPOP', 'brevo_retry']]);
    if (!x) break;
    const r = await fetch('https://api.brevo.com/v3/contacts', { method: 'POST', headers: { 'api-key': KEY, 'Content-Type': 'application/json', accept: 'application/json' }, body: x }).catch(() => null);
    if (r && (r.ok || r.status === 204)) { rejoues++; continue; }
    if (!r || r.status >= 500 || r.status === 429) { await pipeline([['LPUSH', 'brevo_retry', x]]); break; } // toujours en panne
    // autre erreur (donnée refusée) : on l'écarte pour ne pas bloquer la file
    await pipeline([['RPUSH', 'brevo_rejetes', x], ['LTRIM', 'brevo_rejetes', -200, -1]]);
  }
  const [restants] = await pipeline([['LLEN', 'brevo_retry']]);
  return { rejoues, restants: +restants || 0 };
}

// Entretien : rejoue la file et rafraîchit la copie de secours. Verrou pour ne pas tourner plus d'une fois par période.
export async function entretien(periodeSec = 600) {
  if (!redisConfig()) return { skipped: true };
  const [pris] = await pipeline([['SET', 'entretien_lock', '1', 'NX', 'EX', String(periodeSec)]]);
  if (!pris) return { skipped: true };
  const out = await rejouerBrevo(30);
  try { const liste = await brevoListe(); if (liste) { await pipeline([['SET', 'brevo_cache', JSON.stringify(liste)], ['SET', 'brevo_ok', String(Date.now())]]); out.cache = liste.length; } else out.cache = 'brevo_hs'; } catch { out.cache = 'erreur'; }
  return out;
}
