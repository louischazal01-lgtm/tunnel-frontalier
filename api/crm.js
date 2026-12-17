// CRM des prospects : tableau à colonnes (lead à traiter, contacté, appels, relance, closé...).
// Contacts : liste Brevo du tunnel (BREVO_LIST_ID) + prospects ajoutés à la main.
// État CRM (colonne, notes, dates de relance, historique) : Redis, clé crm:<email>.
// Accès : CRM_USER / CRM_PASS, sinon les identifiants du suivi (STATS_USER / STATS_PASS).
import crypto from 'node:crypto';
import { prospects as prospectsListe } from '../lib/leads.js';
import { pipeline, redisConfig } from '../lib/redis.js';
import { nettoyerAttr } from '../lib/libelles.js';
import { consentements, lignesConsentement } from '../lib/consent.js';

export const COLONNES = [
  ['a_traiter', 'Leads à traiter'],
  ['contacte', 'Contactés'],
  ['consult50', 'Consultation 50 € réservée'],
  ['preq', 'Appel pré-qualif booké'],
  ['r2', 'R2 (rendez-vous 2)'],
  ['closing', 'Appel closing booké'],
  ['followup', 'Follow-up (après closing)'],
  ['no_show', 'No show'],
  ['relance', 'Relance'],
  ['non_qualifie', 'Non qualifiés'],
  ['injoignable', 'Injoignables'],
  ['close', 'Closés'],
  ['perdu', 'Perdus']
];
const COLS = new Set(COLONNES.map(c => c[0]));
const EOD_NOMBRES = ['prevus', 'faits', 'no_show', 'closes', 'ca', 'relances', 'r2'];
const EOD_TEXTES = ['objections', 'notes'];
const CHAMPS_TEXTE = ['notes', 'd_msg', 'd_r1', 'd_r2', 'd_fin', 'd_next', 'tel', 'nom', 'montant', 'vendable', 'rdv_le', 'rdv_quoi'];

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb) && String(a).length === String(b).length;
}
// Deux comptes : l'administrateur (identifiants du suivi, dans Vercel) et le closer,
// qui choisit lui-même son identifiant et son mot de passe via un lien d'invitation.
const hacher = (mdp, sel) => crypto.scryptSync(String(mdp), sel, 64).toString('hex');
async function autorise(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return null;
  const dec = Buffer.from(h.slice(6), 'base64').toString('utf8'), x = dec.indexOf(':');
  if (x < 0) return null;
  const u = dec.slice(0, x), p = dec.slice(x + 1);
  const USER = process.env.STATS_USER || '', PASS = process.env.STATS_PASS || '';
  if (USER && PASS) {
    const a = safeEqual(u, USER), b = safeEqual(p, PASS);
    if (a && b) return { role: 'admin', nom: 'Admin' };
  }
  if (!redisConfig()) return null;
  try {
    const c = objet((await pipeline([['HGETALL', 'crm:closer']]))[0]);
    if (c.user && c.sel && c.hash && safeEqual(u, c.user) && safeEqual(hacher(p, c.sel), c.hash)) return { role: 'closer', nom: c.user };
  } catch {}
  return null;
}
const objet = h => {
  if (!h) return {};
  if (!Array.isArray(h)) return h;
  const o = {}; for (let i = 0; i + 1 < h.length; i += 2) o[h[i]] = h[i + 1]; return o;
};
const mailOk = m => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(m);

async function contactsBrevo() {
  const KEY = process.env.BREVO_API_KEY, LIST = parseInt(process.env.BREVO_LIST_ID || '0', 10);
  if (!KEY || !LIST) return [];
  const out = [];
  for (let offset = 0; offset < 5000; offset += 500) {
    const r = await fetch(`https://api.brevo.com/v3/contacts/lists/${LIST}/contacts?limit=500&offset=${offset}&sort=desc`, { headers: { 'api-key': KEY, accept: 'application/json' } });
    if (!r.ok) break;
    const j = await r.json();
    const lot = j.contacts || [];
    out.push(...lot);
    if (lot.length < 500) break;
  }
  return out;
}

// Questions du tunnel, dans l'ordre, avec les libellés des réponses
const REP_LIB = {
  motivation: { q: 'Où en est son projet', v: { entretien: 'A passé un entretien en Suisse', postule_sans_retour: 'A postulé en Suisse', cv_adapte: 'A adapté son CV au format suisse', renseigne: "S'est renseigné", rien: 'Rien de concret encore', je_commence: 'Commence tout juste', comprendre_systeme: 'Veut comprendre le système', curiosite: 'Découvre par curiosité' } },
  poste: { q: 'Son poste', v: { cadre: 'Cadre avec équipe', specialiste: 'Cadre sans équipe (expert)', employe: 'Non-cadre (employé, technicien)', junior: "Moins de 2 ans d'expérience" } },
  situation: { q: 'Sa situation', v: { en_poste: 'En poste en France', fin_contrat: 'Fin de contrat / préavis', en_recherche: 'Sans emploi', recherche_court: 'En recherche < 6 mois', recherche_long: 'En recherche > 6 mois', deja_en_suisse: 'Travaille déjà en Suisse' } },
  distance: { q: 'Distance de la frontière', v: { moins_1h: "Moins d'1 heure", '1_2h': 'Entre 1 et 2 heures', loin_pret: 'Plus loin, prêt à déménager', loin_fixe: 'Plus loin, ne déménage pas' } },
  echeance: { q: 'Quand partir / ce qu\'il attend', v: { moins_3m: 'Moins de 3 mois', '3_6m': '3 à 6 mois', '6_12m': '6 à 12 mois', pas_date: 'Ne sait pas encore', demarrer: "Veut voir l'accompagnement pour démarrer", infos_marche: 'Veut des infos sur le marché', mise_en_relation: 'Veut une mise en relation' } },
  recherche: { q: 'De quoi il a le plus besoin', v: { accompagnement: 'Accompagnement payant sur plusieurs semaines', seance: 'Séance unique avec un expert (50 €)', mise_en_relation: 'Contacts avec des recruteurs', avis: "Un regard d'expert sur son dossier", infos: "Juste des infos pour l'instant" } },
  priorite: { q: 'Priorité de rappel', v: { '1': 'Priorité 1 : rappeler en moins de 5 min', '2': 'Priorité 2 : rappeler le jour même' } },
  froid_raison: { q: 'Pourquoi froid', v: { besoin_infos: 'Veut des informations', besoin_relation: 'Veut des contacts recruteurs', rien_fait: 'Rien de concret encore' } },
  rdv: { q: 'Choix au rendez-vous', v: { rdv_now: 'Consultation payante 50 €', rdv_decouverte: 'Appel découverte', rdv_later: "Plus tard, découvrir d'abord", voir_offre: "Page de l'accompagnement", rappel: 'Rappel demandé (aucun créneau)' } },
  source: { q: 'Comment il nous a connus', v: { post_li: 'Post LinkedIn', newsletter: 'Newsletter', dm: 'Message direct', facebook: 'Groupe Facebook', bouche_oreille: 'Bouche-à-oreille', recherche: 'Recherche (Google/ChatGPT)', autre: 'Autre' } }
};

async function donnees() {
  const [brevo, manuels] = await Promise.all([
    prospectsListe().then(r => r.contacts).catch(() => []),
    redisConfig() ? pipeline([['SMEMBERS', 'crm:manuels']]).then(r => r[0] || []).catch(() => []) : []
  ]);
  const parMail = new Map();
  for (const c of brevo) {
    const e = String(c.email || '').toLowerCase();
    if (!e) continue;
    parMail.set(e, { email: e, cree: c.createdAt, attr: nettoyerAttr(c.attributes), brevo: true });
  }
  for (const e of manuels) if (!parMail.has(e)) parMail.set(e, { email: e, cree: null, attr: {}, brevo: false });
  // Fiches déjà triées dans le CRM (crm:<email>) : toujours affichées, même si Brevo ne les renvoie pas (panne)
  if (redisConfig()) {
    try {
      let curseur = '0', tours = 0;
      do {
        const [rep] = await pipeline([['SCAN', curseur, 'MATCH', 'crm:*@*', 'COUNT', '500']]);
        if (!rep) break;
        curseur = String(rep[0]);
        for (const k of rep[1] || []) { const e = k.slice(4).toLowerCase(); if (!parMail.has(e)) parMail.set(e, { email: e, cree: null, attr: {}, brevo: true, horsBrevo: true }); }
        tours++;
      } while (curseur !== '0' && tours < 40);
    } catch {}
  }

  const mails = [...parMail.keys()];
  if (redisConfig() && mails.length) {
    const r = await pipeline([...mails.map(e => ['HGETALL', 'crm:' + e]), ...mails.map(e => ['HGET', 'lead:' + e, 'debut']), ...mails.map(e => ['HGETALL', 'rdv:' + e])]).catch(() => []);
    const migrer = [];
    mails.forEach((e, i) => {
      const s = objet(r[i]);
      const p = parMail.get(e);
      // Date d'intérêt = dernier passage dans le questionnaire si on l'a, sinon création du contact
      const deb = +r[mails.length + i];
      // Rendez-vous Calendly : date et heure du rendez-vous (webhook), type découverte / payant
      const rv = objet(r[2 * mails.length + i]);
      if (rv && (rv.debut || rv.t)) p.rdv = { debut: rv.debut || '', type: rv.type ? (rv.type === 'payant' ? 'payant' : 'decouverte') : '', reserve: rv.t ? +rv.t : null };
      if (deb) p.cree = new Date(deb).toISOString();
      // Réservation : consultation payante (50 €) dans sa propre colonne, appel découverte en « pré-qualif »
      const colResa = p.rdv && p.rdv.type === 'payant' ? 'consult50' : 'closing';
      // Reprise unique : les consultations payantes rangées automatiquement en « pré-qualif » avant la création de la colonne
      if (s.col === 'preq' && colResa === 'consult50' && !s.mig50) { s.col = 'consult50'; migrer.push(['HSET', 'crm:' + e, 'col', 'consult50', 'mig50', '1']); }
      // Reprise unique : les appels découverte réservés sur Calendly, rangés automatiquement en « pré-qualif », passent en « Appel closing booké »
      else if (s.col === 'preq' && p.rdv && p.rdv.type === 'decouverte' && !s.migcl) { s.col = 'closing'; migrer.push(['HSET', 'crm:' + e, 'col', 'closing', 'migcl', '1']); }
      p.col = COLS.has(s.col) ? s.col : (p.attr.RDV_RESERVE ? colResa : 'a_traiter');
      for (const k of CHAMPS_TEXTE) if (s[k]) p[k] = s[k];
      if (s.cree && !p.cree) p.cree = new Date(+s.cree).toISOString();
      if (!p.cree && p.horsBrevo && s.maj) p.cree = new Date(+s.maj).toISOString();
      if (p.horsBrevo && p.cree && String(p.cree).slice(0, 10) < (process.env.CRM_DEBUT || '2026-12-07')) p.cree = (process.env.CRM_DEBUT || '2026-12-07') + 'T00:00:00.000Z';
      if (s.source) p.source = s.source;
      p.maj = s.maj ? +s.maj : null;
      try { p.hist = s.hist ? JSON.parse(s.hist) : []; } catch { p.hist = []; }
    });
    if (migrer.length) { try { await pipeline(migrer); } catch {} }
  } else {
    for (const p of parMail.values()) { p.col = p.attr.RDV_RESERVE ? 'closing' : 'a_traiter'; p.hist = []; }
  }
  // Toutes les réponses au questionnaire : parcours enregistré (chaque réponse donnée) + fiche du suivi
  if (redisConfig() && mails.length) {
    try {
      const r1 = await pipeline(mails.flatMap(e => [['HGET', 'lead:' + e, 'r'], ['SMEMBERS', 'lead_s:' + e]]));
      const sidsPar = mails.map((e, i) => (r1[2 * i + 1] || []).slice(0, 20));
      const tous = [...new Set(sidsPar.flat())];
      const listes = tous.length ? await pipeline(tous.map(sid => ['LRANGE', 's:' + sid, 0, -1])) : [];
      const parSid = new Map(tous.map((sid, i) => [sid, listes[i] || []]));
      mails.forEach((e, i) => {
        const brut = {};
        const evts = [];
        for (const sid of sidsPar[i]) for (const x of parSid.get(sid) || []) { try { const o = JSON.parse(x); if (o.e === 'rep' && o.k && o.v) evts.push(o); } catch {} }
        evts.sort((a, b) => a.t - b.t).forEach(o => { brut[o.k] = o.v; });
        let rr = {};
        try { rr = r1[2 * i] ? JSON.parse(r1[2 * i]) : {}; for (const k of Object.keys(REP_LIB)) if (rr[k]) brut[k] = rr[k]; } catch {}
        // Accords donnés dans le tunnel (appel, SMS / WhatsApp)
        if (rr.c_appel !== undefined || rr.c_msg !== undefined || rr.contact !== undefined) { parMail.get(e).cons = consentements(rr); parMail.get(e).consL = lignesConsentement(rr); }
        const rep = {};
        const segP = String(brut.segment || (parMail.get(e).attr || {}).SEGMENT || '');
        for (const [k, t] of Object.entries(REP_LIB)) if (brut[k]) rep[t.q] = k === 'rdv' && brut[k] === 'rdv_now' && /^chaud$/i.test(segP) ? 'Appel découverte' : (t.v && t.v[brut[k]]) || String(brut[k]);
        for (const [t, v] of parMail.get(e).consL || []) rep[t] = v;
        if (Object.keys(rep).length) parMail.get(e).rep = rep;
      });
    } catch {}
  }
  // Prospects arrivés avant le 8/12 (18h45) : poste et besoin non enregistrés, on déduit ce qui est certain du classement
  for (const p of parMail.values()) {
    const a = p.attr || {}, seg = String(a.SEGMENT || '');
    if (!seg || (p.rep && p.rep['Son poste'])) continue;
    const rep = p.rep || {};
    if (seg === 'Chaud') {
      rep['Son poste'] = 'Cadre, manager ou spécialiste (déduit du profil chaud)';
      rep['De quoi il a le plus besoin'] = "Quelqu'un à ses côtés jusqu'aux entretiens (déduit du profil chaud)";
    } else if (seg === 'Froid' && a.MOTIVATION !== 'Découvre par curiosité' && a.ECHEANCE !== 'Ne sait pas encore') {
      rep['De quoi il a le plus besoin'] = "Juste des infos pour l'instant (déduit du profil froid)";
      rep['Son poste'] = 'Non enregistré (arrivé avant le 8/12)';
    } else {
      rep['Son poste'] = 'Non enregistré (arrivé avant le 8/12)';
      rep['De quoi il a le plus besoin'] = 'Non enregistré (arrivé avant le 8/12)';
    }
    p.rep = rep;
  }
  // On n'affiche que les leads arrivés depuis CRM_DEBUT (par défaut le 7/12/2026), plus les ajouts manuels
  const DEBUT = process.env.CRM_DEBUT || '2026-12-07';
  return [...parMail.values()].filter(p => !p.brevo || String(p.cree || '').slice(0, 10) >= DEBUT).sort((a, b) => String(b.cree || '').localeCompare(String(a.cree || '')));
}

async function lireCorps(req) {
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  return b && typeof b === 'object' ? b : {};
}

export default async function handler(req, res) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('X-Frame-Options', 'DENY');
  // Adresse secrète : /crm/<CRM_CLE>. Sans la bonne clé, la page n'existe pas (404), sans même demander de mot de passe.
  const url = new URL(req.url, 'http://x');
  const CLE = process.env.CRM_CLE || '';
  const q = req.query || {};
  const cle = String(q.cle || url.searchParams.get('cle') || (url.pathname.match(/^\/crm\/([^/]+)/) || [])[1] || '');
  if (!CLE || CLE.length < 16 || !safeEqual(cle, CLE)) { res.status(404).send('Not found'); return; }
  const orig = String(req.headers.origin || '');
  if (req.method === 'POST' && orig && orig !== 'https://' + req.headers.host) { res.status(403).json({ error: 'origine' }); return; }

  // Invitation du closer : lien à usage unique, valable 48 h, sans mot de passe
  const invite = q.invite || url.searchParams.get('invite');
  if (invite) { await invitation(req, res, cle, String(invite).slice(0, 100)); return; }

  const qui = await autorise(req);
  if (!qui) {
    res.setHeader('WWW-Authenticate', 'Basic realm="CRM Swiss Propulsion", charset="UTF-8"');
    res.status(401).send('Accès restreint.'); return;
  }

  if (req.method === 'POST') {
    if (!redisConfig()) { res.status(500).json({ error: 'redis' }); return; }
    const b = await lireCorps(req);
    // Rapport de fin de journée (EOD) du closer : un rapport par jour, modifiable
    if (b.action === 'eod') {
      const date = String(b.date || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { res.status(400).json({ error: 'date' }); return; }
      const n = x => { const v = parseInt(String(x ?? '').replace(/[^\d-]/g, ''), 10); return Number.isFinite(v) && v >= 0 ? v : 0; };
      const r = { date, par: qui.nom, t: Date.now() };
      for (const c of EOD_NOMBRES) r[c] = n(b[c]);
      for (const c of EOD_TEXTES) r[c] = String(b[c] || '').slice(0, 3000);
      await pipeline([['HSET', 'crm:eod', date, JSON.stringify(r)]]);
      res.status(200).json({ ok: true }); return;
    }
    if (b.action) {
      if (qui.role !== 'admin') { res.status(403).json({ error: 'admin' }); return; }
      if (b.action === 'invite') {
        const jeton = crypto.randomBytes(24).toString('hex');
        await pipeline([['SET', 'crm:invite', jeton, 'EX', 172800]]);
        res.status(200).json({ lien: 'https://' + req.headers.host + '/crm/' + encodeURIComponent(cle) + '?invite=' + jeton });
        return;
      }
      if (b.action === 'revoquer') { await pipeline([['DEL', 'crm:closer', 'crm:invite']]); res.status(200).json({ ok: true }); return; }
      res.status(400).json({ error: 'action' }); return;
    }
    const email = String(b.email || '').trim().toLowerCase().slice(0, 200);
    if (!mailOk(email)) { res.status(400).json({ error: 'email' }); return; }
    const k = 'crm:' + email;
    const cur = objet((await pipeline([['HGETALL', k]]))[0]);
    let hist = []; try { hist = cur.hist ? JSON.parse(cur.hist) : []; } catch {}
    const set = ['maj', String(Date.now())];
    const cmds = [];
    if (b.ajout) {
      cmds.push(['SADD', 'crm:manuels', email]);
      if (!cur.cree) set.push('cree', String(Date.now()));
      set.push('source', String(b.source || 'Ajout manuel').slice(0, 80));
      hist.unshift({ t: Date.now(), a: 'Ajouté à la main', par: qui.nom });
    }
    if (b.wa) hist.unshift({ t: Date.now(), a: 'Message WhatsApp envoyé', par: qui.nom });
    if (b.col !== undefined) {
      if (!COLS.has(b.col)) { res.status(400).json({ error: 'colonne' }); return; }
      if (cur.col !== b.col) {
        set.push('col', b.col);
        const nom = Object.fromEntries(COLONNES)[b.col];
        hist.unshift({ t: Date.now(), a: 'Déplacé vers « ' + nom + ' »', par: qui.nom });
        // Premier contact noté automatiquement
        if (b.col === 'contacte' && !cur.d_msg && b.d_msg === undefined) set.push('d_msg', new Date().toISOString().slice(0, 10));
      }
    }
    for (const c of CHAMPS_TEXTE) {
      if (b[c] === undefined) continue;
      const v = String(b[c]).slice(0, c === 'notes' ? 5000 : 120);
      if (c.startsWith('d_') && v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) continue;
      set.push(c, v);
      if (c !== 'notes' && v !== (cur[c] || '')) hist.unshift({ t: Date.now(), a: ({ d_msg: 'Premier message', d_r1: 'Relance (J+5)', d_r2: 'Relance 2', d_fin: 'Message final', d_next: 'Prochaine relance', tel: 'Téléphone', nom: 'Nom', montant: 'Montant', vendable: 'Vendable', rdv_le: 'Prochain rendez-vous', rdv_quoi: 'Type de rendez-vous' })[c] + ' : ' + (v || 'effacé'), par: qui.nom });
    }
    set.push('hist', JSON.stringify(hist.slice(0, 60)));
    cmds.push(['HSET', k, ...set]);
    await pipeline(cmds);
    res.status(200).json({ ok: true });
    return;
  }

  if (url.searchParams.get('eod')) {
    try {
      const h = objet((await pipeline([['HGETALL', 'crm:eod']]))[0]);
      const liste = Object.values(h).map(x => { try { return JSON.parse(x); } catch { return null; } }).filter(Boolean).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 90);
      res.status(200).json({ rapports: liste });
    } catch (e) { res.status(500).json({ error: 'lecture' }); }
    return;
  }
  if (url.searchParams.get('data')) {
    try {
      const d = await donnees();
      let closer = null;
      if (qui.role === 'admin' && redisConfig()) { const c = objet((await pipeline([['HGETALL', 'crm:closer']]))[0]); closer = c.user || null; }
      res.status(200).json({ colonnes: COLONNES, prospects: d, role: qui.role, nom: qui.nom, closer });
    } catch (e) { res.status(500).json({ error: 'lecture' }); }
    return;
  }

  const nonce = crypto.randomBytes(16).toString('base64');
  res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.status(200).send(page(nonce, cle));
}

async function invitation(req, res, cle, jeton) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  const cadre = corps => `<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Accès CRM</title><body style="font-family:system-ui;background:#0E0E10;color:#EDEDED;display:flex;justify-content:center;padding:40px 16px"><div style="max-width:420px;width:100%">${corps}</div></body></html>`;
  const champ = 'display:block;width:100%;margin:6px 0 14px;padding:10px;border-radius:8px;border:1px solid #2A2A2E;background:#18181B;color:#EDEDED;font:inherit';
  const ref = redisConfig() ? (await pipeline([['GET', 'crm:invite']]))[0] : null;
  if (!ref || !safeEqual(jeton, ref)) { res.status(404).send(cadre('<h2>Lien expiré</h2><p>Ce lien d\'invitation n\'est plus valable. Demandez-en un nouveau.</p>')); return; }
  if (req.method === 'POST') {
    let b = req.body;
    if (typeof b === 'string') b = Object.fromEntries(new URLSearchParams(b));
    b = b || {};
    const user = String(b.user || '').trim().slice(0, 60), mdp = String(b.mdp || ''), mdp2 = String(b.mdp2 || '');
    let err = '';
    if (!/^[A-Za-z0-9._@-]{3,60}$/.test(user)) err = 'Identifiant : 3 caractères minimum, lettres, chiffres, point, tiret.';
    else if (user === (process.env.STATS_USER || '')) err = 'Choisissez un autre identifiant.';
    else if (mdp.length < 10) err = 'Mot de passe : 10 caractères minimum.';
    else if (mdp !== mdp2) err = 'Les deux mots de passe ne sont pas identiques.';
    if (!err) {
      const sel = crypto.randomBytes(16).toString('hex');
      await pipeline([['HSET', 'crm:closer', 'user', user, 'sel', sel, 'hash', hacher(mdp, sel), 'cree', String(Date.now())], ['DEL', 'crm:invite']]);
      res.status(200).send(cadre(`<h2>C'est prêt</h2><p>Votre accès est créé. Ouvrez le CRM et connectez-vous avec l'identifiant <b>${user}</b> et votre mot de passe.</p><p><a style="color:#FB923C" href="/crm/${encodeURIComponent(cle)}">Ouvrir le CRM</a></p><p style="color:#888;font-size:13px">Gardez ce lien en favori : c'est la seule adresse du CRM.</p>`));
      return;
    }
    res.status(400).send(cadre(formulaire(err)));
    return;
  }
  res.status(200).send(cadre(formulaire('')));
  function formulaire(err) {
    return `<h2>Créer votre accès au CRM</h2><p style="color:#9A9AA2">Choisissez votre identifiant et votre mot de passe. Ce lien ne fonctionne qu'une fois.</p>${err ? `<p style="color:#FCA5A5">${err}</p>` : ''}<form method="post"><label>Identifiant<input name="user" required minlength="3" maxlength="60" style="${champ}"></label><label>Mot de passe (10 caractères minimum)<input type="password" name="mdp" required minlength="10" style="${champ}"></label><label>Confirmer le mot de passe<input type="password" name="mdp2" required minlength="10" style="${champ}"></label><button style="width:100%;padding:11px;border:0;border-radius:8px;background:#F26C0D;color:#fff;font-weight:600;font:inherit;cursor:pointer">Créer mon accès</button></form>`;
  }
}

function page(nonce, cle) {
  const Q = '?cle=' + encodeURIComponent(cle);
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CRM · Swiss Propulsion</title>
<style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0E0E10;color:#EDEDED;font-size:14px}
header{display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:14px 18px;border-bottom:1px solid #222;position:sticky;top:0;background:#0E0E10;z-index:5}
h1{font-size:17px;margin:0 8px 0 0}h1 b{color:#F26C0D}
input,select,textarea,button{font:inherit;color:inherit;background:#18181B;border:1px solid #2A2A2E;border-radius:8px;padding:7px 10px}
button{cursor:pointer}button.p{background:#F26C0D;border-color:#F26C0D;color:#fff;font-weight:600}
.alerte{background:#3B1D0A;color:#FDBA74;border:1px solid #7C2D12;border-radius:8px;padding:6px 10px;cursor:pointer}
.board{display:flex;gap:12px;padding:14px 18px;overflow-x:auto;align-items:flex-start;min-height:calc(100vh - 64px)}
.col{flex:0 0 270px;background:#141417;border:1px solid #222;border-radius:12px;display:flex;flex-direction:column;max-height:calc(100vh - 100px)}
.col h2{font-size:13px;margin:0;padding:10px 12px;display:flex;justify-content:space-between;border-bottom:1px solid #222;text-transform:uppercase;letter-spacing:.03em;color:#BBB}
.col .l{padding:8px;overflow-y:auto;flex:1;min-height:60px}.col.drop{outline:2px dashed #F26C0D}
.ag{max-width:820px;margin:0 auto}.ag h3{margin:18px 0 8px;font-size:15px;color:#F26C0D}.ag .ln{display:flex;gap:10px;align-items:center;flex-wrap:wrap;background:#1C1C20;border:1px solid #2A2A2E;border-radius:10px;padding:9px 12px;margin-bottom:6px;cursor:pointer}.ag .h{font-weight:700;min-width:48px}.ag .vide{color:#888}.card{background:#1C1C20;border:1px solid #2A2A2E;border-radius:10px;padding:9px 10px;margin-bottom:8px;cursor:pointer}
.card:hover{border-color:#F26C0D}.card .n{font-weight:600}.card .m{color:#9A9AA2;font-size:12px;margin-top:3px}
.tag{display:inline-block;font-size:11px;padding:1px 7px;border-radius:99px;margin:4px 4px 0 0;background:#26262B;color:#CCC}
.tag.t-ok{background:#123524;color:#4ADE80}.tag.t-non{background:#3A1717;color:#F87171}
.t-chaud{background:#4A1D0A;color:#FDBA74}.t-tiede{background:#3A300A;color:#FDE68A}.t-froid{background:#0A2A3A;color:#93C5FD}.t-rel{background:#7C2D12;color:#FFF}
.fond{position:fixed;inset:0;background:rgba(0,0,0,.6);display:none;align-items:flex-start;justify-content:center;padding:30px 12px;overflow-y:auto;z-index:10}
.fiche{background:#141417;border:1px solid #2A2A2E;border-radius:14px;max-width:680px;width:100%;padding:20px}
.fiche h3{margin:0 0 4px;font-size:19px}.g{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:14px}
.g label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:#9A9AA2}.g .w{grid-column:1/-1}
table{width:100%;border-collapse:collapse;margin-top:12px;font-size:13px}td{padding:5px 6px;border-bottom:1px solid #222;vertical-align:top}td:first-child{color:#9A9AA2;width:42%}
.h{font-size:12px;color:#9A9AA2;margin-top:12px;max-height:150px;overflow-y:auto}.act{display:flex;gap:8px;justify-content:flex-end;margin-top:16px;flex-wrap:wrap}
a{color:#FB923C}.vide{color:#666;font-size:12px;text-align:center;padding:10px}
.g input,.g select,.g textarea{width:100%;min-width:0}
a.wa{display:inline-block;margin-top:8px;background:#128C4A;color:#fff;text-decoration:none;font-size:12px;font-weight:600;padding:4px 10px;border-radius:99px}a.wa:hover{background:#0F7A40}
.wav{display:flex;gap:6px;margin-top:8px}.wav button{border-radius:99px;font-size:12px;padding:4px 10px}.wav button.on{background:#128C4A;border-color:#128C4A;color:#fff}
.wab{margin-top:14px;padding:12px;border:1px solid #1F5E3A;border-radius:12px;background:#0F1A14}.wab textarea{width:100%;margin-top:6px}a.wa.grand{display:block;text-align:center;font-size:15px;padding:10px;border-radius:10px;margin-top:10px}
.tabs{display:none}
#ptr{height:0;overflow:hidden;text-align:center;font-size:13px;color:#9A8F87;line-height:44px;transition:height .15s}html,body{overscroll-behavior-y:contain}
@media (max-width:700px){
header{padding:10px 12px;gap:8px}h1{font-size:16px;width:100%}
#q{flex:1 1 100%;min-width:0!important}
header button{padding:6px 10px;font-size:13px}
input,select,textarea{font-size:16px}
.tabs{display:flex;gap:6px;overflow-x:auto;padding:10px 12px 0;-webkit-overflow-scrolling:touch;scrollbar-width:none;position:sticky;top:0}
.tabs button{flex:0 0 auto;border-radius:99px;font-size:13px;padding:6px 12px;white-space:nowrap}
.tabs button.on{background:#F26C0D;border-color:#F26C0D;color:#fff;font-weight:600}
.board{display:block;padding:10px 12px;min-height:0}
.col{max-height:none;border:0;background:transparent}.col h2{display:none}.col .l{padding:0;overflow:visible}
.card{padding:11px 12px}
.fond{padding:0;align-items:stretch}
.fiche{border-radius:0;border:0;min-height:100%;padding:16px 14px 90px;max-width:none}
.g{grid-template-columns:1fr}
.act{position:sticky;bottom:0;background:#141417;padding:10px 0;margin-top:10px;border-top:1px solid #222}
.act button{flex:1}
td:first-child{width:45%}
}
</style></head><body>
<header><h1>CRM <b>Swiss Propulsion</b></h1>
<input id="q" placeholder="Rechercher un nom, un e-mail..." style="min-width:220px">
<select id="sys" title="Ancien ou nouveau questionnaire"><option value="tous">Tous les leads</option><option value="nouveau">Nouveau système (depuis le 17/12)</option><option value="ancien">Ancien système (chaud / tiède / froid)</option></select>
<span id="rel"></span><span style="flex:1"></span>
<button id="ag">📅 Prochains rendez-vous</button><button id="eod">EOD</button><button id="exp" style="display:none">Exporter les données</button><button id="acc" style="display:none">Accès closer</button><button id="aj">+ Ajouter un prospect</button><button id="rf">Actualiser</button></header>
<div class="tabs" id="tabs"></div><div class="board" id="b"><p class="vide">Chargement...</p></div>
<div class="fond" id="f"><div class="fiche" id="fi"></div></div>
<script nonce="${nonce}">
const LIB={MOTIVATION:'Où en est son projet',POSTE:'Poste',SITUATION:'Situation',DISTANCE:'Distance de la frontière',ECHEANCE:'Quand partir',SEGMENT:'Segment',SOURCE:'Source',RDV_CHOIX:'Choix au rendez-vous',ETAPE:'Dernière étape du test',TELEPHONE:'Téléphone',CLIC_RDV:'Clic sur réserver',RDV_RESERVE:'Rendez-vous Calendly réservé le',NEWSLETTER_OPTIN:'Newsletter'};
let COLS=[],P=[],cur=null,ROLE='',CLOSER=null;
const $=s=>document.querySelector(s);
const el=(t,a={},...k)=>{const e=document.createElement(t);for(const[x,v]of Object.entries(a)){if(x==='class')e.className=v;else if(x.startsWith('on'))e.addEventListener(x.slice(2),v);else e.setAttribute(x,v)}for(const c of k.flat())if(c!=null)e.append(c.nodeType?c:document.createTextNode(String(c)));return e};
const aujourd=()=>new Date().toISOString().slice(0,10);
const fd=s=>s?new Date(s).toLocaleDateString('fr-FR',{day:'2-digit',month:'2-digit',year:'2-digit'}):'';
const fdh=s=>{if(!s)return'';const d=new Date(s);return d.toLocaleDateString('fr-FR',{day:'2-digit',month:'2-digit',timeZone:'Europe/Paris'})+' à '+d.toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit',timeZone:'Europe/Paris'})};
const nomDe=p=>p.nom||[p.attr.PRENOM,p.attr.NOM].filter(Boolean).join(' ')||p.email;
// Relances (décision du 16/12 : 4 contacts en 10 jours, e-mails compris) : premier message le jour même,
// une seule relance WhatsApp à J+5, puis plus rien côté équipe (Brevo envoie un e-mail à J+2 et à J+10)
const plusJ=(d,n)=>{const x=new Date(d+'T12:00:00Z');x.setUTCDate(x.getUTCDate()+n);return x.toISOString().slice(0,10)};
function etape(p){if(!p.d_msg||p.d_fin||p.d_r1||!['contacte','relance'].includes(p.col))return null;
 return{n:1,lib:'Relance (J+5)',le:plusJ(p.d_msg,5)}}
const echeance=p=>p.d_next||(etape(p)||{}).le||'';
const aRelancer=p=>{const e=echeance(p);return !!e&&e<=aujourd()&&!['close','perdu','non_qualifie'].includes(p.col)};
async function charger(){const r=await fetch('/api/crm${Q}&data=1',{cache:'no-store'});if(!r.ok){$('#b').textContent='Erreur de chargement.';return}const j=await r.json();COLS=j.colonnes;P=j.prospects;ROLE=j.role;MOI=j.nom;CLOSER=j.closer;$('#acc').style.display=ROLE==='admin'?'':'none';$('#exp').style.display=ROLE==='admin'?'':'none';dessiner()}
// ---------- WhatsApp : ouvre la conversation avec le numéro et un message prêt ----------
let MOI='';
// Pas de WhatsApp pour les profils froids
const froid=p=>String((p.attr||{}).SEGMENT||'').toLowerCase().startsWith('froid');
// Accords donnés dans le tunnel : appel et SMS / WhatsApp
const sansWA=p=>!!(p.cons&&p.cons.msg==='non');
function consTags(p){const c=p.cons;if(!c)return el('span',{class:'tag',title:'Accords non enregistrés pour ce prospect'},'Accords ?');
 return [el('span',{class:'tag '+(c.appel==='oui'?'t-ok':'t-non')},c.appel==='oui'?'Appel OK':'Ne pas appeler'),el('span',{class:'tag '+(c.msg==='oui'?'t-ok':'t-non')},c.msg==='oui'?'WhatsApp OK':'Pas de WhatsApp')]}
function consBloc(p){const c=p.cons;const lab=v=>v==='oui'?'Oui':v==='non'?'Non':'Non renseigné';
 if(!c)return el('div',{class:'m',style:'margin-top:4px'},'Accords (appel, WhatsApp) : non enregistrés pour ce prospect.');
 return el('div',{class:'m',style:'margin-top:4px'},'Accepte d\\'être appelé(e) : ',el('b',{style:'color:'+(c.appel==='oui'?'#4ADE80':'#F87171')},lab(c.appel)),' · SMS / WhatsApp : ',el('b',{style:'color:'+(c.msg==='oui'?'#4ADE80':'#F87171')},lab(c.msg)),c.ancien?' (ancienne case unique)':'',c.rappel?' · a cliqué « rappelez-moi »':'')}
const prenomMoi=()=>{if(ROLE==='admin')return 'Raphaël';const n=String(MOI||'');if(/^th[eé]o/i.test(n))return 'Théo';const x=n.split(/[\\s._-]|(?=[A-Z])/).filter(Boolean)[0]||n;return x.charAt(0).toUpperCase()+x.slice(1)};
function waNum(t){let d=String(t||'').replace(/[^\\d+]/g,'');if(d.startsWith('+'))d=d.slice(1);else if(d.startsWith('00'))d=d.slice(2);else if(/^0\\d{9}$/.test(d))d='33'+d.slice(1);return d.replace(/\\D/g,'').length>=8?d.replace(/\\D/g,''):''}
function prenomDe(p){const a=p.attr||{};const x=String(a.PRENOM||nomDe(p)||'').trim().split(/\\s+/)[0]||'';return x.toLowerCase().replace(/(^|-)(.)/g,(m,a,c)=>a+c.toUpperCase())}
// Deux versions : Raphaël (par défaut quand l'admin est connecté) et Théo (par défaut pour le closer)
function msgWA(p,qui,n){const pr=prenomDe(p),bj='Bonjour'+(pr?' '+pr:'')+', ';qui=qui||(ROLE==='admin'?'raphael':'theo');
 if(n===undefined){const e=etape(p);n=e&&e.le<=aujourd()?e.n:0}
 const sig=qui==='theo'?'Théo':'Raphaël',avec=qui==='theo'?"un échange d'une heure":"un échange d'une heure avec Théo, de mon équipe";
 if(n===1)return bj+"je reviens vers vous une dernière fois au sujet de votre projet professionnel en Suisse. Si le moment n'est pas le bon, aucun souci : je reste disponible si votre projet évolue, il suffit de me répondre ici.\\n\\n"+sig;
 if(qui==='theo')return bj+"c'est Théo, de l'équipe de Raphaël Esparon. Vous avez manifesté votre intérêt pour un projet professionnel en Suisse en remplissant notre questionnaire, et nous vous en remercions. Seriez-vous disponible pour un échange d'une heure ? Ce serait l'occasion de me présenter votre situation et vos projets, afin que nous puissions vous orienter au mieux.";
 return bj+"c'est Raphaël Esparon. Vous avez manifesté votre intérêt pour un projet professionnel en Suisse en remplissant mon questionnaire, et je vous en remercie. Seriez-vous disponible pour un échange d'une heure avec Théo, de mon équipe ? Ce serait l'occasion de lui présenter votre situation et vos projets, afin que nous puissions vous orienter au mieux."}
const lienWA=(p,txt)=>'https://wa.me/'+waNum(p.attr.TELEPHONE||p.tel)+'?text='+encodeURIComponent(txt);
function noterWA(p,n){const d={wa:1};if(n===undefined){const e=etape(p);n=e&&e.le<=aujourd()?e.n:0}
 if(p.col==='a_traiter'){d.col='contacte';p.col='contacte';if(!p.d_msg)p.d_msg=aujourd()}
 const cle=n===1?'d_r1':n===2?'d_r2':n===3?'d_fin':'';if(cle){d[cle]=p[cle]=aujourd();if(p.d_next&&p.d_next<=aujourd())d.d_next=p.d_next=''}
 maj(p.email,d).then(()=>{if(!cur)charger()})}
async function maj(email,d){const r=await fetch('/api/crm${Q}',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email,...d})});if(!r.ok)alert('Enregistrement impossible.');return r.ok}
const MOB=window.matchMedia('(max-width:700px)');let ONGLET='a_traiter';MOB.addEventListener('change',()=>dessiner());
let VUE_AG=false;
const jourP=t=>new Date(t).toLocaleDateString('en-CA',{timeZone:'Europe/Paris'});
const heureP=t=>new Date(t).toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit',timeZone:'Europe/Paris'});
const LIB_RDV={decouverte:'Appel découverte',closing:'Closing',r2:'R2 (rendez-vous 2)',consult50:'Consultation 50 €',rappel:'Rappel',autre:'Rendez-vous'};
function rdvsDe(p){const o=[];if(p.rdv_le)o.push({t:p.rdv_le,quoi:LIB_RDV[p.rdv_quoi]||'Rendez-vous',src:'CRM'});
 if(p.rdv&&p.rdv.debut&&!(p.rdv_le&&Math.abs(Date.parse(p.rdv_le)-Date.parse(p.rdv.debut))<36e5))o.push({t:p.rdv.debut,quoi:p.rdv.type==='payant'?'Consultation 50 €':'Appel découverte',src:'Calendly'});return o}
function dessinerAgenda(){const b=$('#b');b.textContent='';$('#tabs').textContent='';const q=$('#q').value.trim().toLowerCase();
 const ajd=jourP(Date.now()),dem=jourP(Date.now()+864e5),lim=Date.now()-7*864e5;
 const L=[];for(const p of P){if(q&&!(JSON.stringify(p.attr||{})+p.email+(p.nom||'')).toLowerCase().includes(q))continue;if(!okSys(p))continue;for(const r of rdvsDe(p))L.push({...r,p})}
 L.sort((a,b)=>a.t.localeCompare(b.t));
 const futurs=L.filter(x=>jourP(x.t)>=ajd),passes=L.filter(x=>jourP(x.t)<ajd&&Date.parse(x.t)>=lim&&['closing','r2','preq','consult50'].includes(x.p.col));
 const w=el('div',{class:'ag'});
 const ligne=x=>{const a=x.p.attr||{};const n=[a.PRENOM,a.NOM||x.p.nom].filter(Boolean).join(' ')||x.p.email;const d=el('div',{class:'ln'},el('span',{class:'h'},heureP(x.t)),el('b',{},n),el('span',{class:'tag'},x.quoi),tagSeg(x.p),el('span',{class:'m'},a.TELEPHONE||x.p.tel||''),el('span',{class:'m'},'('+(Object.fromEntries(COLS)[x.p.col]||'')+')'));d.addEventListener('click',()=>ouvrir(x.p));return d};
 const lib=j=>j===ajd?"Aujourd'hui":j===dem?'Demain':(()=>{const t=new Date(j+'T12:00:00Z').toLocaleDateString('fr-FR',{weekday:'long',day:'2-digit',month:'2-digit'});return t.charAt(0).toUpperCase()+t.slice(1)})();
 w.append(el('p',{class:'m'},'Heures de Paris. Rendez-vous Calendly + rendez-vous notés à la main dans les fiches (champ « Prochain rendez-vous »).'));
 if(!futurs.length)w.append(el('p',{class:'vide'},'Aucun rendez-vous à venir.'));
 let j0='';for(const x of futurs){const j=jourP(x.t);if(j!==j0){w.append(el('h3',{},lib(j)+' ('+futurs.filter(y=>jourP(y.t)===j).length+')'));j0=j}w.append(ligne(x))}
 if(passes.length){w.append(el('h3',{style:'color:#FB923C'},'Rendez-vous passés à mettre à jour ('+passes.length+')'));w.append(el('p',{class:'m'},'La fiche est encore en colonne de rendez-vous : déplacer selon le résultat (closé, R2, perdu, no show…).'));for(const x of passes)w.append(ligne(x))}
 b.append(w)}
function dessiner(){if(VUE_AG){dessinerAgenda();return}const q=$('#q').value.trim().toLowerCase();const b=$('#b');b.textContent='';
 const tb=$('#tabs');tb.textContent='';
 if(MOB.matches){if(!COLS.some(c=>c[0]===ONGLET)&&COLS[0])ONGLET=COLS[0][0];
  for(const[id,nom]of COLS){const n=P.filter(p=>p.col===id&&(!q||(nomDe(p)+' '+p.email).toLowerCase().includes(q))&&(!filtreRel||aRelancer(p))&&okSys(p)).length;
   tb.append(el('button',{class:id===ONGLET?'on':'',onclick:()=>{ONGLET=id;dessiner();window.scrollTo(0,0)}},nom+' · '+n))}
  const on=tb.querySelector('.on');if(on)on.scrollIntoView({inline:'center',block:'nearest'})}
 const nr=P.filter(aRelancer).length;$('#rel').textContent='';if(nr)$('#rel').append(el('span',{class:'alerte',onclick:()=>{$('#q').value='';filtreRel=!filtreRel;dessiner()}},(filtreRel?'Tout afficher · ':'')+nr+' à relancer aujourd\\'hui'));
 for(const[id,nom]of COLS){if(MOB.matches&&id!==ONGLET)continue;const liste=P.filter(p=>p.col===id&&(!q||(nomDe(p)+' '+p.email).toLowerCase().includes(q))&&(!filtreRel||aRelancer(p))&&okSys(p));
  const l=el('div',{class:'l'});const c=el('div',{class:'col'},el('h2',{},nom,el('span',{},liste.length)),l);
  c.addEventListener('dragover',e=>{e.preventDefault();c.classList.add('drop')});c.addEventListener('dragleave',()=>c.classList.remove('drop'));
  c.addEventListener('drop',async e=>{e.preventDefault();c.classList.remove('drop');const m=e.dataTransfer.getData('text/plain');const p=P.find(x=>x.email===m);if(!p||p.col===id)return;const av=p.col;p.col=id;if(id==='contacte'&&!p.d_msg)p.d_msg=aujourd();dessiner();if(!await maj(m,{col:id})){p.col=av;dessiner()}});
  if(!liste.length)l.append(el('p',{class:'vide'},'Aucun'));
  for(const p of liste){const a=p.attr,seg=String(a.SEGMENT||'').toLowerCase();
   const k=el('div',{class:'card',draggable:'true',ondragstart:e=>e.dataTransfer.setData('text/plain',p.email),onclick:()=>ouvrir(p)},
    el('div',{class:'n'},nomDe(p)),el('div',{class:'m'},'Intérêt le '+(fd(p.cree)||'?')+(a.SOURCE||p.source?' · '+(a.SOURCE||p.source):'')),
    el('div',{},tagSeg(p),(p.rdv&&p.rdv.debut)?el('span',{class:'tag'},'RDV '+fdh(p.rdv.debut)+(p.rdv.type==='decouverte'?' · découverte':p.rdv.type==='payant'?' · 50 €':'')):a.RDV_RESERVE?el('span',{class:'tag',title:'Date à laquelle le rendez-vous a été réservé'},'Réservé le '+fd(a.RDV_RESERVE)):null,consTags(p),aRelancer(p)?el('span',{class:'tag t-rel'},(p.d_next?'À relancer':(etape(p)||{}).lib+' à faire')):echeance(p)?el('span',{class:'tag'},(p.d_next?'Relance':(etape(p)||{}).lib)+' le '+fd(echeance(p))):p.d_fin?el('span',{class:'tag'},'Message final envoyé'):null),
    waNum(a.TELEPHONE||p.tel)&&!froid(p)&&!sansWA(p)?el('a',{class:'wa',href:lienWA(p,msgWA(p)),target:'_blank',rel:'noopener',onclick:e=>{e.stopPropagation();noterWA(p)}},'WhatsApp'):null);
   l.append(k)}
  b.append(c)}}
let filtreRel=false;
// (17/12) Nouveau questionnaire en ligne le 17/12/2026 à 14 h 44 (La Réunion) : chaud = agenda de Théo, tiède = orienté consultation 50 €, affiché « À trancher » (Théo rappelle en priorité 2 et choisit au téléphone : appel découverte ou consultation), froid = guide
const V3=Date.parse('2026-12-17T10:44:37Z');
const sys=p=>p.cree&&Date.parse(p.cree)>=V3?'nouveau':'ancien';
const okSys=p=>{const v=$('#sys').value;return v==='tous'||sys(p)===v};
function tagSeg(p){const a=p.attr||{},seg=String(a.SEGMENT||'').toLowerCase();if(!seg)return null;const c=seg.startsWith('chaud')?'chaud':seg.startsWith('ti')?'tiede':'froid';
 if(sys(p)==='ancien')return el('span',{class:'tag t-'+c,title:'Ancien système'},a.SEGMENT);
 const pr=String((p.rep||{})['Priorité de rappel']||'');
 return el('span',{class:'tag t-'+c,title:'Nouveau système'},c==='chaud'?'Chaud'+(pr.includes('1')?' · priorité 1':pr.includes('2')?' · priorité 2':''):c==='tiede'?'À trancher':'Froid')}
function champ(lab,cle,type,val,large){const i=type==='textarea'?el('textarea',{rows:'5'}):el('input',{type});i.value=val||'';i.dataset.k=cle;return el('label',large?{class:'w'}:{},lab,i)}
function ouvrir(p){cur=p;const a=p.attr,fi=$('#fi');fi.textContent='';
 const sel=el('select',{});for(const[id,nom]of COLS){const o=el('option',{value:id},nom);if(id===p.col)o.selected=true;sel.append(o)}sel.dataset.k='col';
 const tb=el('table',{});const R=p.rep||{};for(const[q,v]of Object.entries(R))tb.append(el('tr',{},el('td',{},q),el('td',{},v)));const dejaVu=Object.keys(R).length?['MOTIVATION','SITUATION','DISTANCE','ECHEANCE','SOURCE','RDV_CHOIX']:[];for(const[k,v]of Object.entries(a)){if(['PRENOM','NOM'].includes(k)||dejaVu.includes(k)||v===''||v==null)continue;tb.append(el('tr',{},el('td',{},LIB[k]||k),el('td',{},String(v))))}
 const tel=a.TELEPHONE||p.tel||'';
 fi.append(el('h3',{},nomDe(p)),el('div',{class:'m'},p.email,tel?' · ':'',tel?el('a',{href:'tel:'+tel.replace(/\\s/g,'')},tel):null),
  el('div',{class:'m',style:'margin-top:4px'},'Intérêt manifesté le '+(fd(p.cree)||'?')+(sys(p)==='nouveau'?' · nouveau système':' · ancien système')+' · ',el('a',{href:'/api/suivi?p='+encodeURIComponent(p.email),target:'_blank',rel:'noopener'},'Parcours détaillé')),
  (p.rdv&&p.rdv.debut)?el('div',{class:'m',style:'margin-top:4px;color:#FB923C'},'Rendez-vous Calendly le '+fdh(p.rdv.debut)+' (heure de Paris)'+(p.rdv.type==='decouverte'?', appel découverte':p.rdv.type==='payant'?', consultation 50 €':'')):(a.RDV_RESERVE?el('div',{class:'m',style:'margin-top:4px'},'Rendez-vous réservé sur Calendly le '+fd(a.RDV_RESERVE)+' (date et heure du rendez-vous : voir Calendly)'):''),
  consBloc(p),froid(p)?'':sansWA(p)?el('div',{class:'m',style:'margin-top:10px;color:#F87171'},'Pas d\\'accord pour SMS / WhatsApp : pas de message WhatsApp.'):waNum(tel)?(()=>{const e0=etape(p);let N=e0&&e0.le<=aujourd()?e0.n:0,QUI=ROLE==='admin'?'raphael':'theo';const t=el('textarea',{rows:'5'});t.value=msgWA(p,QUI,N);const lk=el('a',{class:'wa grand',href:lienWA(p,t.value),target:'_blank',rel:'noopener',onclick:()=>{lk.href=lienWA(p,t.value);noterWA(p,N)}},'Envoyer sur WhatsApp');t.addEventListener('input',()=>{lk.href=lienWA(p,t.value)});
   return el('div',{class:'wab'},el('div',{class:'m'},'Message WhatsApp (modifiable avant envoi)'),
     (()=>{const v=el('div',{class:'wav'});for(const[id,l]of [['raphael','Version Raphaël'],['theo','Version Théo']]){const bt=el('button',{class:id===QUI?'on':'',onclick:()=>{QUI=id;t.value=msgWA(p,QUI,N);lk.href=lienWA(p,t.value);v.querySelectorAll('button').forEach(x=>x.classList.toggle('on',x===bt))}},l);v.append(bt)}return v})(),
     (()=>{const v=el('div',{class:'wav'});for(const[n,l]of [[0,'Premier message'],[1,'Relance (J+5)']]){const bt=el('button',{class:n===N?'on':'',onclick:()=>{N=n;t.value=msgWA(p,QUI,N);lk.href=lienWA(p,t.value);v.querySelectorAll('button').forEach(x=>x.classList.toggle('on',x===bt))}},l);v.append(bt)}return v})(),
     e0?el('div',{class:'m',style:'margin-top:6px'},e0.lib+(e0.le<=aujourd()?" à envoyer aujourd'hui":' prévue le '+fd(e0.le))):null,t,lk)})():el('div',{class:'m',style:'margin-top:10px'},'Pas de numéro de téléphone pour WhatsApp.'),
  el('div',{class:'g'},el('label',{class:'w'},'Colonne',sel),champ('Premier message','d_msg','date',p.d_msg),champ('Relance (J+5)','d_r1','date',p.d_r1),champ('Prochaine relance (alerte)','d_next','date',p.d_next),
   p.brevo?null:champ('Nom','nom','text',p.nom),p.brevo?null:champ('Téléphone','tel','text',p.tel),(()=>{const v=el('select',{});for(const[k,l]of [['','Pas encore noté'],['oui','Oui'],['non','Non']]){const o=el('option',{value:k},l);if(k===(p.vendable||''))o.selected=true;v.append(o)}v.dataset.k='vendable';return el('label',{},'Vendable (après l’appel)',v)})(),(()=>{const i=el('input',{type:'datetime-local'});if(p.rdv_le){const d=new Date(p.rdv_le);i.value=new Date(d.getTime()-d.getTimezoneOffset()*6e4).toISOString().slice(0,16)}i.dataset.k='rdv_le';return el('label',{},'Prochain rendez-vous (votre heure locale)',i)})(),(()=>{const v=el('select',{});for(const[k,l]of [['','Type…'],['decouverte','Appel découverte'],['closing','Closing'],['r2','R2 (rendez-vous 2)'],['consult50','Consultation 50 €'],['rappel','Rappel'],['autre','Autre']]){const o=el('option',{value:k},l);if(k===(p.rdv_quoi||''))o.selected=true;v.append(o)}v.dataset.k='rdv_quoi';return el('label',{},'Type de rendez-vous',v)})(),champ('Montant closé (€)','montant','text',p.montant),champ('Notes','notes','textarea',p.notes,true)),
  Object.keys(a).length||p.rep?el('div',{},el('div',{class:'m',style:'margin-top:14px'},'Réponses au questionnaire'),tb):'',
  (p.hist||[]).length?el('div',{class:'h'},...p.hist.map(h=>el('div',{},new Date(h.t).toLocaleString('fr-FR',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})+' · '+h.a+(h.par?' ('+h.par+')':'')))):'',
  el('div',{class:'act'},el('button',{onclick:fermer},'Fermer'),el('button',{class:'p',onclick:enregistrer},'Enregistrer')));
 $('#f').style.display='flex'}
function fermer(){$('#f').style.display='none';cur=null}
async function enregistrer(){if(!cur)return;const d={};for(const i of $('#fi').querySelectorAll('[data-k]'))d[i.dataset.k]=i.dataset.k==='rdv_le'&&i.value?new Date(i.value).toISOString():i.value;
 if(await maj(cur.email,d)){Object.assign(cur,d);fermer();charger()}}
$('#f').addEventListener('click',e=>{if(e.target.id==='f')fermer()});
document.addEventListener('keydown',e=>{if(e.key==='Escape')fermer()});
$('#q').addEventListener('input',dessiner);$('#sys').addEventListener('change',dessiner);$('#ag').addEventListener('click',()=>{VUE_AG=!VUE_AG;$('#ag').textContent=VUE_AG?'← Retour au tableau':'📅 Prochains rendez-vous';dessiner()});$('#rf').addEventListener('click',charger);
$('#aj').addEventListener('click',async()=>{const email=(prompt('E-mail du prospect :')||'').trim().toLowerCase();if(!email)return;const nom=prompt('Nom du prospect :')||'';const source=prompt('Source (LinkedIn, message, recommandation...) :','LinkedIn')||'Ajout manuel';if(await maj(email,{ajout:1,nom,source,col:'a_traiter'}))charger()});
$('#acc').addEventListener('click',()=>{const fi=$('#fi');fi.textContent='';cur=null;const zone=el('div',{class:'m',style:'margin-top:12px'});
 fi.append(el('h3',{},'Accès closer'),el('div',{class:'m'},CLOSER?'Accès actif pour l’identifiant : '+CLOSER:'Aucun closer n’a encore d’accès.'),
  el('p',{class:'m'},'Créez un lien d’invitation et envoyez-le à votre closer : il choisira lui-même son identifiant et son mot de passe. Le lien est valable 48 h et ne sert qu’une fois. Votre propre accès ne change pas.'),zone,
  el('div',{class:'act'},el('button',{onclick:fermer},'Fermer'),CLOSER?el('button',{onclick:async()=>{if(!confirm('Supprimer l’accès du closer ?'))return;const r=await fetch('/api/crm${Q}',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'revoquer'})});if(r.ok){fermer();charger()}}},'Retirer son accès'):'',
   el('button',{class:'p',onclick:async()=>{const r=await fetch('/api/crm${Q}',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'invite'})});if(!r.ok){alert('Impossible de créer le lien.');return}const j=await r.json();zone.textContent='';const i=el('input',{readonly:'',style:'width:100%'});i.value=j.lien;zone.append(el('div',{},'Lien à envoyer (valable 48 h) :'),i);i.select()}},CLOSER?'Nouveau lien (remplace son accès à la création)':'Créer un lien d’invitation')));
 $('#f').style.display='flex'});
// ---------- EOD : rapport de fin de journée du closer ----------
const jourParis=t=>new Date(t).toLocaleDateString('en-CA',{timeZone:'Europe/Paris'});
function autoJour(d){const o={prevus:0,closes:0,no_show:0,r2:0,relances:0,contactes:0};
 for(const p of P){if(p.rdv&&p.rdv.debut&&jourParis(p.rdv.debut)===d)o.prevus++;
  for(const h of p.hist||[]){if(jourParis(h.t)!==d)continue;const a=String(h.a||'');
   if(a.includes('« Closé »'))o.closes++;else if(a.includes('« No show »'))o.no_show++;else if(a.includes('« R2'))o.r2++;else if(a.includes('« Relance »')||a.startsWith('Relance'))o.relances++;else if(a.includes('« Contacté »'))o.contactes++}}
 return o}
const EODC=[['prevus','Appels prévus'],['faits','Appels effectués'],['no_show','No show'],['r2','R2 planifiés'],['closes','Ventes (closés)'],['ca','Montant encaissé (€)'],['relances','Relances faites']];
async function ouvrirEOD(dateChoisie){const fi=$('#fi');fi.textContent='';cur=null;$('#f').style.display='flex';fi.append(el('p',{class:'vide'},'Chargement...'));
 let R=[];try{const r=await fetch('/api/crm${Q}&eod=1',{cache:'no-store'});if(r.ok)R=(await r.json()).rapports||[]}catch{}
 const d=dateChoisie||jourParis(Date.now());const ex=R.find(x=>x.date===d);const au=autoJour(d);fi.textContent='';
 const di=el('input',{type:'date'});di.value=d;di.addEventListener('change',()=>ouvrirEOD(di.value));
 const g=el('div',{class:'g'});
 for(const[k,l]of EODC){const i=el('input',{type:'number',min:'0',inputmode:'numeric'});i.dataset.e=k;i.value=ex?ex[k]:(au[k]!==undefined?au[k]:'');g.append(el('label',{},l,i))}
 for(const[k,l]of [['objections','Objections entendues'],['notes','Notes, blocages, besoins pour demain']]){const t=el('textarea',{rows:'4'});t.dataset.e=k;t.value=ex?ex[k]||'':'';g.append(el('label',{class:'w'},l,t))}
 const hist=el('table',{});
 if(R.length){hist.append(el('tr',{},el('td',{style:'width:auto'},'Jour'),...EODC.map(([,l])=>el('td',{style:'width:auto;color:#9A9AA2'},l.replace(' (€)','')))));
  for(const x of R)hist.append(el('tr',{style:'cursor:pointer',onclick:()=>ouvrirEOD(x.date),title:(x.objections?'Objections : '+x.objections+'\\n':'')+(x.notes?'Notes : '+x.notes:'')},el('td',{style:'width:auto;color:#EDEDED'},fd(x.date+'T12:00:00')+(x.par?' · '+x.par:'')),...EODC.map(([k])=>el('td',{style:'width:auto;color:#EDEDED'},k==='ca'&&x[k]?x[k]+' €':String(x[k]??'')))))}
 const tot=R.slice(0,7).reduce((a,x)=>{for(const[k]of EODC)a[k]=(a[k]||0)+(+x[k]||0);return a},{});
 fi.append(el('h3',{},'EOD · fin de journée'),el('div',{class:'m'},'Un rapport par jour. Les chiffres sont pré-remplis d’après le CRM du jour (rendez-vous, cartes déplacées) : corrige-les si besoin.'),
  el('div',{style:'margin-top:10px'},el('label',{style:'font-size:12px;color:#9A9AA2'},'Jour ',di),ex?el('span',{class:'tag',style:'margin-left:8px'},'Déjà envoyé par '+(ex.par||'?')+', modifiable'):null),g,
  el('div',{class:'act'},el('button',{onclick:fermer},'Fermer'),el('button',{class:'p',onclick:async()=>{const b={action:'eod',date:di.value};for(const i of fi.querySelectorAll('[data-e]'))b[i.dataset.e]=i.value;const r=await fetch('/api/crm${Q}',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});if(!r.ok){alert('Enregistrement impossible.');return}ouvrirEOD(di.value)}},ex?'Mettre à jour':'Envoyer le rapport')),
  R.length?el('h3',{style:'margin-top:22px;font-size:15px'},'Rapports précédents'):null,
  R.length?el('div',{class:'m'},'7 derniers rapports : '+(tot.faits||0)+' appels faits sur '+(tot.prevus||0)+' prévus, '+(tot.no_show||0)+' no show, '+(tot.closes||0)+' ventes, '+(tot.ca||0)+' € encaissés.'):null,
  R.length?el('div',{style:'overflow-x:auto'},hist):null)}
$('#eod').addEventListener('click',()=>ouvrirEOD());
// ---------- Export : tous les prospects du CRM en fichier CSV (ouvrable dans Excel) ----------
function exporter(){const nomCol=Object.fromEntries(COLS);const d=t=>t?new Date(t).toLocaleString('fr-FR',{timeZone:'Europe/Paris'}):'';
 const FIXES=['Arrivé le','Système','Vendable','Prénom','Nom','E-mail','Téléphone','Profil','Colonne','Source','Où il en est','Situation','Échéance','Distance','Choix au rendez-vous','Rendez-vous','Type de rendez-vous','Premier message','Relance 1','Relance 2','Prochaine relance','Montant','Notes'];
 const repK=[...new Set(P.flatMap(p=>Object.keys(p.rep||{})))].filter(k=>!FIXES.some(f=>f.toLowerCase()===String(k).toLowerCase()));
 const T=['Arrivé le','Système','Vendable','Prénom','Nom','E-mail','Téléphone','Profil','Colonne','Source','Où il en est','Situation','Échéance','Distance','Choix au rendez-vous','Rendez-vous','Type de rendez-vous','Premier message','Relance 1','Relance 2','Prochaine relance','Montant','Notes',...repK];
 const L=P.map(p=>{const a=p.attr||{};return [d(p.cree),sys(p)==='nouveau'?'Nouveau':'Ancien',p.vendable||'',a.PRENOM||'',a.NOM||p.nom||'',p.email,a.TELEPHONE||p.tel||'',a.SEGMENT||'',nomCol[p.col]||p.col||'',a.SOURCE||'',a.MOTIVATION||'',a.SITUATION||'',a.ECHEANCE||'',a.DISTANCE||'',a.RDV_CHOIX||'',p.rdv&&p.rdv.debut?d(p.rdv.debut):'',p.rdv?(p.rdv.type==='decouverte'?'Appel découverte':p.rdv.type?'Payant 50 €':''):'',p.d_msg||'',p.d_r1||'',p.d_r2||'',p.d_next||'',p.montant||'',p.notes||'',...repK.map(k=>(p.rep||{})[k]||'')]});
 const q=v=>'"'+String(v??'').replace(/"/g,'""')+'"';
 const csv='\\ufeff'+[T,...L].map(r=>r.map(q).join(';')).join('\\r\\n');
 const u=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));const a=el('a',{href:u,download:'crm-prospects-'+new Date().toISOString().slice(0,10)+'.csv'});document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),2000)}
$('#exp').addEventListener('click',exporter);
(function(){var y0=null,d=0,ind=document.createElement('div');ind.id='ptr';document.body.prepend(ind);function modal(){var f=document.getElementById('f');return f&&f.style.display==='flex'}addEventListener('touchstart',function(e){y0=(window.scrollY<=0&&!modal())?e.touches[0].clientY:null;d=0},{passive:true});addEventListener('touchmove',function(e){if(y0===null)return;d=e.touches[0].clientY-y0;if(d>0){ind.style.height=Math.min(d/2,64)+'px';ind.textContent=d>130?'↻ Relâchez pour actualiser':'↓ Tirez pour actualiser'}},{passive:true});addEventListener('touchend',function(){if(y0===null)return;y0=null;if(d>130){ind.style.height='44px';ind.textContent='Actualisation…';Promise.resolve(charger()).finally(function(){ind.style.height='0'})}else{ind.style.height='0'}});})();
charger();setInterval(()=>{if(!cur)charger()},120000);
</script></body></html>`;
}
