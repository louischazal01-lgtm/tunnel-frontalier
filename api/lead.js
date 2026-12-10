// Vercel Serverless Function — capture des leads du funnel dans Brevo
// Reçoit le POST envoyé par le funnel (navigator.sendBeacon / fetch) à chaque étape,
// et fait un upsert du contact dans Brevo (liste "Funnel Frontalier").
// Garde aussi les réponses complètes et l'identifiant de visite (pour le parcours détaillé du suivi).
import { pipeline, redisConfig, PARCOURS } from '../lib/redis.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }

  // Le corps peut arriver en objet (parsé par Vercel) ou en texte brut (sendBeacon Blob)
  let d = req.body;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch { d = {}; } }
  if (!d || typeof d !== 'object') d = {};

  const email = String(d.email || '').trim().toLowerCase();
  if (!email) { res.status(200).json({ ok: true, skipped: 'no_email' }); return; }

  const KEY = process.env.BREVO_API_KEY;
  const LIST = parseInt(process.env.BREVO_LIST_ID || '0', 10);
  const NEWS_LIST = parseInt(process.env.BREVO_NEWSLETTER_LIST_ID || '0', 10);
  if (!KEY) { res.status(500).json({ error: 'brevo_key_missing' }); return; }

  // Prénom / Nom depuis le champ unique "Prénom et Nom"
  const parts = String(d.nom || '').trim().split(/\s+/).filter(Boolean);
  const prenom = parts.shift() || '';
  const nom = parts.join(' ');

  // Codes du funnel -> libellés lisibles dans Brevo
  const LABELS = {
    motivation: { postule_sans_retour: "A postulé en Suisse, sans retour", je_commence: "Commence tout juste", comprendre_systeme: "Veut comprendre le système", curiosite: "Découvre par curiosité" },
    situation: { en_poste: "En poste en France", fin_contrat: "Fin de contrat / préavis", recherche_court: "En recherche < 6 mois", recherche_long: "En recherche > 6 mois", en_recherche: "En recherche d'emploi", deja_en_suisse: "Déjà en Suisse — changement de poste/canton" },
    distance: { moins_1h: "Moins d'1 heure", '1_2h': "Entre 1 et 2 heures", loin_pret: "Plus loin, prêt à déménager", loin_fixe: "Plus loin, ne déménage pas" },
    echeance: { moins_3m: "Moins de 3 mois", '3_6m': "3 à 6 mois", '6_12m': "6 à 12 mois", pas_date: "Ne sait pas encore" },
    rdv: { rdv_now: "Consultation payante 50 €", rdv_decouverte: "Appel découverte gratuit", rdv_later: "Plus tard, découvrir d'abord", voir_offre: "Page de l'accompagnement" },
    source: { post_li: "Post LinkedIn", newsletter: "Newsletter", dm: "Message direct", facebook: "Groupe Facebook", bouche_oreille: "Bouche-à-oreille", recherche: "Recherche (Google/ChatGPT)", autre: "Autre" },
    segment: { chaud: "Chaud", tiede: "Tiède", date: "A une échéance", froid: "Froid" },
    poste: { cadre: "Cadre ou manager", specialiste: "Spécialiste expérimenté", employe: "Employé ou technicien", junior: "Jeune diplômé ou moins de 3 ans" },
    recherche: { accompagnement: "Être accompagné", avis: "Un avis d'expert", infos: "Des informations" }
  };
  const lbl = (f, v) => (v && LABELS[f] && LABELS[f][v]) || v;
  // Profils chauds : « réserver » = appel gratuit avec le closer, pas la consultation payante
  const choixRdv = d.rdv === 'rdv_now' && d.segment === 'chaud' ? 'Appel gratuit (chaud)' : lbl('rdv', d.rdv);

  const attributes = {
    PRENOM: prenom,
    NOM: nom,
    TELEPHONE: d.tel || '',
    MOTIVATION: lbl('motivation', d.motivation),
    SITUATION: lbl('situation', d.situation),
    DISTANCE: lbl('distance', d.distance),
    ECHEANCE: lbl('echeance', d.echeance),
    SEGMENT: lbl('segment', d.segment),
    SOURCE: lbl('source', d.source),
    RDV_CHOIX: choixRdv,
    ETAPE: d.stage || ''
  };
  // Compteurs de clic internes : on horodate le bouton cliqué (visible/comptable dans Brevo)
  const today = new Date().toISOString().slice(0, 10);
  if (d.click === 'rdv') attributes.CLIC_RDV = today;
  if (d.click === 'decouvre') attributes.CLIC_DECOUVRE = today;
  if (d.click === 'decouvre_cal') attributes.CLIC_DECOUVRE_CAL = today;

  // On n'envoie jamais de valeur vide -> évite d'écraser une donnée déjà remplie
  for (const k of Object.keys(attributes)) {
    if (attributes[k] === '' || attributes[k] == null) delete attributes[k];
  }

  const listIds = [];
  if (LIST) listIds.push(LIST);
  if (NEWS_LIST && d.news) listIds.push(NEWS_LIST);

  // Réponses complètes + parcours relié (affichés dans /api/suivi, fiche de la personne)
  if (redisConfig()) {
    try {
      const champs = ['motivation', 'poste', 'situation', 'distance', 'echeance', 'recherche', 'rdv', 'source', 'segment', 'stage', 'nom', 'tel', 'news'];
      const rep = {}; for (const c of champs) if (d[c] !== undefined && d[c] !== '') rep[c] = String(d[c]).slice(0, 200);
      const sid = String(d.sid || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 40);
      const k = 'lead:' + email;
      // Fusion avec les réponses déjà enregistrées : un appel partiel (clic sur un bouton) n'efface rien
      if (Object.keys(rep).length) {
        try {
          const [ancien] = await pipeline([['HGET', k, 'r']]);
          if (ancien) { const a = JSON.parse(ancien); for (const c of Object.keys(a)) if (!(c in rep)) rep[c] = a[c]; }
        } catch (e) {}
      }
      const cmds = Object.keys(rep).length
        ? [['HSET', k, 'r', JSON.stringify(rep), 'maj', String(Date.now())], ['HSETNX', k, 'debut', String(Date.now())], ['EXPIRE', k, PARCOURS]]
        : [['HSETNX', k, 'debut', String(Date.now())], ['EXPIRE', k, PARCOURS]];
      if (sid) cmds.push(['SADD', 'lead_s:' + email, sid], ['EXPIRE', 'lead_s:' + email, PARCOURS]);
      await pipeline(cmds);
    } catch (e) { /* ne bloque jamais l'enregistrement Brevo */ }
  }

  const payload = { email, attributes, updateEnabled: true };
  if (listIds.length) payload.listIds = listIds;

  const envoi = body => fetch('https://api.brevo.com/v3/contacts', {
    method: 'POST',
    headers: { 'api-key': KEY, 'Content-Type': 'application/json', 'accept': 'application/json' },
    body: JSON.stringify(body)
  });
  let ok = false;
  try {
    const r = await envoi(payload);
    ok = r.ok || r.status === 204;
    // Brevo en panne (5xx, 429) : on garde l'envoi de côté pour le refaire plus tard
    if (!ok && (r.status >= 500 || r.status === 429)) throw new Error('brevo ' + r.status);
  } catch (e) {
    if (redisConfig()) { try { await pipeline([['RPUSH', 'brevo_retry', JSON.stringify(payload)], ['LTRIM', 'brevo_retry', -2000, -1]]); } catch {} }
  }
  // Brevo répond : on renvoie quelques envois restés en attente pendant une panne
  if (ok && redisConfig()) {
    try {
      for (let n = 0; n < 15; n++) {
        const [x] = await pipeline([['LPOP', 'brevo_retry']]);
        if (!x) break;
        const r2 = await envoi(JSON.parse(x)).catch(() => null);
        if (!r2 || !(r2.ok || r2.status === 204)) { if (!r2 || r2.status >= 500 || r2.status === 429) { await pipeline([['LPUSH', 'brevo_retry', x]]); break; } }
      }
    } catch {}
  }
  // On ne renvoie jamais de détail interne (statut/erreur Brevo) au client
  res.status(200).json({ ok });
}
