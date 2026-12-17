// Vercel Serverless Function — capture des leads du funnel dans Brevo
// Reçoit le POST envoyé par le funnel (navigator.sendBeacon / fetch) à chaque étape,
// et fait un upsert du contact dans Brevo (liste "Funnel Frontalier").
// Garde aussi les réponses complètes et l'identifiant de visite (pour le parcours détaillé du suivi).
import { pipeline, redisConfig, PARCOURS } from '../lib/redis.js';
import { rejouerBrevo } from '../lib/leads.js';
import { alerteProspect, alerteRappel } from '../lib/telegram.js';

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

  // Prénom / Nom : deux cases séparées dans le tunnel (depuis le 16/12).
  // Ancien champ unique « Prénom et Nom » : on retrouve le prénom au mieux.
  const { prenom, nom } = d.prenom ? { prenom: joliNom(d.prenom), nom: joliNom(d.nom_famille) } : separerNom(d.nom);

  // Codes du funnel -> libellés lisibles dans Brevo
  const LABELS = {
    motivation: { entretien: "A passé un entretien en Suisse", postule_sans_retour: "A postulé en Suisse", cv_adapte: "A adapté son CV au format suisse", renseigne: "S'est renseigné sur la Suisse", rien: "Rien de concret encore", je_commence: "Commence tout juste", comprendre_systeme: "Veut comprendre le système", curiosite: "Découvre par curiosité" },
    situation: { en_poste: "En poste en France", fin_contrat: "Fin de contrat / préavis", recherche_court: "En recherche < 6 mois", recherche_long: "En recherche > 6 mois", en_recherche: "Sans emploi", deja_en_suisse: "Travaille déjà en Suisse" },
    distance: { moins_1h: "Moins d'1 heure", '1_2h': "Entre 1 et 2 heures", loin_pret: "Plus loin, prêt à déménager", loin_fixe: "Plus loin, ne déménage pas" },
    echeance: { moins_3m: "Moins de 3 mois", '3_6m': "3 à 6 mois", '6_12m': "6 à 12 mois", pas_date: "Ne sait pas encore", demarrer: "Veut voir l'accompagnement pour démarrer", infos_marche: "Veut des infos sur le marché", mise_en_relation: "Veut une mise en relation" },
    rdv: { rdv_now: "Consultation payante 50 €", rdv_decouverte: "Appel découverte", rdv_later: "Plus tard, découvrir d'abord", voir_offre: "Page de l'accompagnement", rappel: "Rappel demandé (aucun créneau)" },
    source: { post_li: "Post LinkedIn", newsletter: "Newsletter", dm: "Message direct", facebook: "Groupe Facebook", bouche_oreille: "Bouche-à-oreille", recherche: "Recherche (Google/ChatGPT)", autre: "Autre" },
    segment: { chaud: "Chaud", tiede: "Tiède", date: "A une échéance", froid: "Froid" },
    poste: { cadre: "Cadre avec équipe", specialiste: "Cadre sans équipe", employe: "Non-cadre", junior: "Moins de 2 ans d'expérience" },
    recherche: { accompagnement: "Accompagnement payant", seance: "Séance unique avec un expert", avis: "Un avis d'expert", infos: "Des informations", mise_en_relation: "Contacts avec des recruteurs" }
  };
  const lbl = (f, v) => (v && LABELS[f] && LABELS[f][v]) || v;
  // Profils chauds : « réserver » = appel découverte avec le closer, pas la consultation payante
  const choixRdv = d.rdv === 'rdv_now' && d.segment === 'chaud' ? 'Appel découverte (chaud)' : lbl('rdv', d.rdv);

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
      const champs = ['motivation', 'poste', 'situation', 'distance', 'echeance', 'recherche', 'rdv', 'source', 'segment', 'priorite', 'froid_raison', 'stage', 'nom', 'prenom', 'nom_famille', 'tel', 'news', 'contact', 'c_appel', 'c_msg', 'c_date', 'c_version'];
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
  if (ok) { try { await rejouerBrevo(15); } catch {} }
  // Alerte Telegram (une seule fois) dès qu'un chaud ou un tiède a laissé son numéro
  if (attributes.TELEPHONE && process.env.TELEGRAM_BOT_TOKEN) { try { await alerteProspect(email, { ...attributes, PRIORITE: d.priorite || '', BESOIN: lbl('recherche', d.recherche) }); } catch {} }
  // Alerte dédiée quand le prospect demande à être rappelé (lien sous l'agenda)
  if (d.stage === 'rappel' && process.env.TELEGRAM_BOT_TOKEN) { try { await alerteRappel(email, attributes); } catch {} }
  // On ne renvoie jamais de détail interne (statut/erreur Brevo) au client
  res.status(200).json({ ok });
}

// « Prénom et Nom » tapé dans un seul champ : on retrouve le prénom au mieux.
// Enlève les civilités (M., Mr, Mme…), gère « de Lacropte AURÉLIA » (particule en tête, prénom à la fin)
// et « DUPONT Jean » (nom en majuscules).
export function separerNom(brut) {
  let t = String(brut || '').trim().split(/\s+/).filter(Boolean);
  const CIV = /^(m|mr|mr\.|m\.|mme|mme\.|mlle|monsieur|madame|mademoiselle|dr|dr\.)$/i;
  while (t.length > 1 && CIV.test(t[0])) t.shift();
  if (t.length < 2) return { prenom: t[0] || '', nom: '' };
  const maj = w => w.length > 1 && w === w.toUpperCase() && w !== w.toLowerCase();
  const PART = /^(de|du|des|d'|le|la|van|von|da|di)$/i;
  // Particule en tête : le nom vient d'abord, le prénom est le dernier mot
  if (PART.test(t[0])) return { prenom: t[t.length - 1], nom: t.slice(0, -1).join(' ') };
  // Un seul bloc en majuscules au milieu de mots normaux : c'est le nom
  const nbMaj = t.filter(maj).length;
  if (nbMaj > 0 && nbMaj < t.length && maj(t[0])) {
    const i = t.findIndex(w => !maj(w));
    return { prenom: t.slice(i).join(' '), nom: t.slice(0, i).join(' ') };
  }
  return { prenom: t[0], nom: t.slice(1).join(' ') };
}

// Belle casse si tout est en majuscules ou en minuscules (« AURÉLIA » → « Aurélia »), sinon on garde la saisie
export function joliNom(v) {
  const x = String(v || '').trim().replace(/\s+/g, ' ');
  if (!x) return '';
  if (x !== x.toUpperCase() && x !== x.toLowerCase()) return x;
  return x.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (m, a, c) => a + c.toUpperCase())
    .replace(/(^|\s)(De|Du|Des|Le|La|Van|Von|Der|Den|Del|Della|Da|Di|Dos|Das)(?=\s)/g, (m, a, w) => a + w.toLowerCase());
}
