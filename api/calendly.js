// Webhook Calendly : marque le contact comme « a réservé » dans Brevo.
// Sert à sortir le contact de la séquence de relance dès qu'il réserve un appel.
// Variables Vercel : CALENDLY_SIGNING_KEY (clé de signature du webhook), BREVO_API_KEY.
// Attribut Brevo à créer (type Date) : RDV_RESERVE.
import crypto from 'node:crypto';
import { pipeline, redisConfig } from '../lib/redis.js';

export const config = { api: { bodyParser: false } };

async function corpsBrut(req) {
  const chunks = [];
  for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
  return Buffer.concat(chunks).toString('utf8');
}

// En-tête Calendly-Webhook-Signature : "t=<horodatage>,v1=<hmac sha256 de t.corps>"
// Renvoie '' si la signature est bonne, sinon la raison du refus (sans aucun secret)
function verifSignature(entete, brut, cle) {
  if (!cle) return 'cle_absente';
  if (!entete) return 'entete_absent';
  if (!brut) return 'corps_vide';
  const parts = Object.fromEntries(String(entete).split(',').map(p => p.split('=').map(s => s.trim())));
  const t = parts.t, v1 = parts.v1;
  if (!t || !v1) return 'entete_invalide';
  // Refuse les appels de plus de 10 minutes (rejeu)
  if (Math.abs(Date.now() / 1000 - Number(t)) > 600) return 'trop_ancien';
  const attendu = crypto.createHmac('sha256', cle).update(`${t}.${brut}`).digest('hex');
  const a = Buffer.from(attendu), b = Buffer.from(String(v1));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? '' : 'signature_differente';
}

// Clé de signature du webhook de Théo : dérivée de son jeton Calendly (CALENDLY_TOKEN_THEO), rien d'autre à régler
function cleTheo() {
  if (process.env.CALENDLY_SIGNING_KEY_THEO) return process.env.CALENDLY_SIGNING_KEY_THEO.trim();
  const t = (process.env.CALENDLY_TOKEN_THEO || '').trim();
  return t ? crypto.createHash('sha256').update('calendly-sig:' + t).digest('hex') : '';
}

// Branchement du webhook de Théo, une seule fois : ouvrir /api/calendly?brancher=<CRM_CLE>
async function brancherTheo(req, res) {
  const cle = process.env.CRM_CLE || '';
  const a = Buffer.from(String(req.query?.brancher || '')), b = Buffer.from(cle);
  if (!cle || a.length !== b.length || !crypto.timingSafeEqual(a, b)) { res.status(404).send('Introuvable'); return; }
  const token = (process.env.CALENDLY_TOKEN_THEO || '').trim();
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  if (!token) { res.status(200).send("Il manque la variable CALENDLY_TOKEN_THEO sur Vercel (puis redéployer)."); return; }
  const H = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  try {
    const me = await fetch('https://api.calendly.com/users/me', { headers: H }).then(r => r.json());
    const user = me?.resource?.uri, org = me?.resource?.current_organization;
    if (!user || !org) { res.status(200).send("Jeton refusé par Calendly : vérifier le jeton de Théo."); return; }
    const url = 'https://deviens-frontalier.com/api/calendly';
    const liste = await fetch('https://api.calendly.com/webhook_subscriptions?scope=user&organization=' + encodeURIComponent(org) + '&user=' + encodeURIComponent(user), { headers: H }).then(r => r.json()).catch(() => ({}));
    const deja = (liste.collection || []).find(w => w.callback_url === url && w.state === 'active');
    if (deja) { res.status(200).send("Déjà branché : les réservations de Théo arrivent sur le tunnel."); return; }
    const r = await fetch('https://api.calendly.com/webhook_subscriptions', {
      method: 'POST', headers: H,
      body: JSON.stringify({ url, events: ['invitee.created', 'invitee.canceled'], organization: org, user, scope: 'user', signing_key: cleTheo() })
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) { res.status(200).send("C'est branché : chaque réservation chez Théo arrive maintenant dans Brevo, le suivi et le CRM."); return; }
    res.status(200).send("Calendly a refusé le branchement (" + r.status + ") : " + String(j.message || j.title || '').slice(0, 200));
  } catch (e) {
    res.status(200).send("Calendly ne répond pas, réessayer dans quelques minutes.");
  }
}

export default async function handler(req, res) {
  if (req.method === 'GET' && req.query && req.query.brancher) { await brancherTheo(req, res); return; }
  if (req.method !== 'POST') { res.status(405).json({ error: 'method_not_allowed' }); return; }

  const brut = await corpsBrut(req);
  // Deux comptes Calendly : Raphaël (consultation 50 €) et Théo (appel découverte), chacun avec sa clé de signature
  const sig = req.headers['calendly-webhook-signature'];
  let refus = verifSignature(sig, brut, (process.env.CALENDLY_SIGNING_KEY || '').trim());
  if (refus && cleTheo()) { const r2 = verifSignature(sig, brut, cleTheo()); if (!r2) refus = ''; }
  if (refus) {
    console.log('calendly refus:', refus);
    res.status(401).json({ error: refus }); return;
  }

  let d = {};
  try { d = JSON.parse(brut); } catch { res.status(400).json({ error: 'json' }); return; }
  if (d.event !== 'invitee.created') { res.status(200).json({ ok: true, ignored: d.event || '' }); return; }

  const email = String(d.payload?.email || '').trim().toLowerCase();
  const KEY = process.env.BREVO_API_KEY;
  if (!email || !KEY) { res.status(200).json({ ok: true, skipped: true }); return; }

  const today = new Date().toISOString().slice(0, 10);
  try {
    // Met à jour le contact s'il existe, le crée sinon (réservation sans passer par le questionnaire)
    const r = await fetch('https://api.brevo.com/v3/contacts', {
      method: 'POST',
      headers: { 'api-key': KEY, 'Content-Type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ email, attributes: { RDV_RESERVE: today }, updateEnabled: true })
    }).catch(() => null);
    // Brevo en panne : l'envoi sera rejoué au prochain lead qui passe (voir /api/lead)
    if ((!r || r.status >= 500 || r.status === 429) && redisConfig()) {
      try { await pipeline([['RPUSH', 'brevo_retry', JSON.stringify({ email, attributes: { RDV_RESERVE: today }, updateEnabled: true })]]); } catch {}
    }
    // Détail du rendez-vous (type découverte / payant, date) pour le suivi
    if (redisConfig()) {
      try {
        const ev = d.payload?.scheduled_event || {};
        const nom = String(ev.name || '').slice(0, 120);
        const type = /information|d[ée]couverte|pr[ée]sentation/i.test(nom) ? 'decouverte' : 'payant';
        await pipeline([['HSET', 'rdv:' + email, 'nom', nom, 'type', type, 'debut', String(ev.start_time || ''), 't', String(Date.now())], ['EXPIRE', 'rdv:' + email, 60 * 60 * 24 * 400]]);
      } catch {}
    }
    // CRM : un prospect qui réserve l'appel découverte passe en « Appel closing booké », ou en « Consultation 50 € réservée » pour la consultation payante (sauf s'il est déjà plus loin)
    const payant = !/information|d[ée]couverte|pr[ée]sentation/i.test(String(d.payload?.scheduled_event?.name || ''));
    if (redisConfig()) {
      try {
        const k = 'crm:' + email;
        const [col, hist] = await pipeline([['HGET', k, 'col'], ['HGET', k, 'hist']]);
        if (!col || ['a_traiter', 'contacte', 'relance', 'injoignable', 'no_show', 'consult50', 'preq'].includes(col)) {
          let h = []; try { h = hist ? JSON.parse(hist) : []; } catch {}
          h.unshift({ t: Date.now(), a: 'Rendez-vous réservé sur Calendly' + (d.payload?.scheduled_event?.name ? ' (' + String(d.payload.scheduled_event.name).slice(0, 80) + ')' : '') });
          await pipeline([['HSET', k, 'col', payant ? 'consult50' : 'closing', 'maj', String(Date.now()), 'hist', JSON.stringify(h.slice(0, 60))]]);
        }
      } catch {}
    }
    res.status(200).json({ ok: !!r && (r.ok || r.status === 204) });
  } catch {
    res.status(200).json({ ok: false });
  }
}
