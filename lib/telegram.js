// Alerte Telegram (bot « Coaching Raph ») à l'arrivée d'un prospect chaud ou tiède,
// avec des boutons qui ouvrent WhatsApp sur son numéro et un message prêt à envoyer.
// Réglages Vercel : TELEGRAM_BOT_TOKEN (obligatoire), TELEGRAM_CHAT_ID (facultatif :
// sinon la conversation est retrouvée toute seule après un /start envoyé au bot).
import { pipeline, redisConfig } from './redis.js';

const API = () => 'https://api.telegram.org/bot' + process.env.TELEGRAM_BOT_TOKEN;
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function waNum(t) {
  let d = String(t || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+')) d = d.slice(1); else if (d.startsWith('00')) d = d.slice(2); else if (/^0\d{9}$/.test(d)) d = '33' + d.slice(1);
  d = d.replace(/\D/g, '');
  return d.length >= 8 ? d : '';
}
const prenomPropre = p => String(p || '').trim().split(/\s+/)[0].toLowerCase().replace(/(^|-)(.)/g, (m, a, c) => a + c.toUpperCase());

// Mêmes textes que le bouton WhatsApp du CRM
export function messageWA(prenom, qui) {
  const bj = 'Bonjour' + (prenom ? ' ' + prenom : '') + ', ';
  if (qui === 'theo') return bj + "c'est Théo, de l'équipe de Raphaël Esparon. Vous avez manifesté votre intérêt pour un projet professionnel en Suisse en remplissant notre questionnaire, et nous vous en remercions. Seriez-vous disponible pour un échange d'une heure ? Ce serait l'occasion de me présenter votre situation et vos projets, afin que nous puissions vous orienter au mieux.";
  return bj + "c'est Raphaël Esparon. Vous avez manifesté votre intérêt pour un projet professionnel en Suisse en remplissant mon questionnaire, et je vous en remercie. Seriez-vous disponible pour un échange d'une heure avec Théo, de mon équipe ? Ce serait l'occasion de lui présenter votre situation et vos projets, afin que nous puissions vous orienter au mieux.";
}

async function chatId() {
  if (process.env.TELEGRAM_CHAT_ID) return process.env.TELEGRAM_CHAT_ID;
  if (redisConfig()) { try { const [c] = await pipeline([['GET', 'tg_chat']]); if (c) return c; } catch {} }
  // Pas encore connu : on prend la dernière conversation privée qui a écrit au bot (/start)
  try {
    const r = await fetch(API() + '/getUpdates?limit=50');
    const j = await r.json();
    const u = (j.result || []).reverse().find(x => x.message && x.message.chat && x.message.chat.type === 'private');
    if (u) { const c = String(u.message.chat.id); if (redisConfig()) { try { await pipeline([['SET', 'tg_chat', c]]); } catch {} } return c; }
  } catch {}
  return '';
}

export async function envoyerTelegram(texte, boutons) {
  if (!process.env.TELEGRAM_BOT_TOKEN) return { ok: false, raison: 'TELEGRAM_BOT_TOKEN manquant' };
  const chat = await chatId();
  if (!chat) return { ok: false, raison: 'Aucune conversation : envoyez /start au bot puis réessayez' };
  const body = { chat_id: chat, text: texte, parse_mode: 'HTML', disable_web_page_preview: true };
  if (boutons) body.reply_markup = { inline_keyboard: boutons };
  const r = await fetch(API() + '/sendMessage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  return { ok: !!j.ok, raison: j.description || '' };
}

// a = attributs Brevo du prospect (PRENOM, NOM, TELEPHONE, SEGMENT…)
export async function alerteProspect(email, a) {
  const seg = String(a.SEGMENT || '').toLowerCase();
  const chaud = seg.startsWith('chaud'), tiede = seg.startsWith('ti');
  if (!chaud && !tiede) return { ok: false, raison: 'ni chaud ni tiède' };
  const num = waNum(a.TELEPHONE);
  if (!num) return { ok: false, raison: 'pas de numéro' };
  // Une seule alerte par prospect
  if (redisConfig()) {
    try { const [r] = await pipeline([['SET', 'tg_lead:' + email, String(Date.now()), 'NX', 'EX', 60 * 60 * 24 * 90]]); if (r !== 'OK') return { ok: false, raison: 'déjà envoyée' }; } catch {}
  }
  const prenom = prenomPropre(a.PRENOM);
  const details = [
    '<b>' + esc([prenom, a.NOM].filter(Boolean).join(' ') || email) + '</b>',
    '📞 ' + esc(a.TELEPHONE) + '  ·  ✉️ ' + esc(email),
    a.MOTIVATION ? 'Où il en est : ' + esc(a.MOTIVATION) : '',
    a.SITUATION ? 'Situation : ' + esc(a.SITUATION) : '',
    a.PRIORITE ? (a.PRIORITE === '1' ? '⚡ <b>Priorité 1 : rappeler en moins de 5 min</b>' : 'Priorité 2 : rappeler le jour même') : '',
    a.BESOIN ? 'Besoin : ' + esc(a.BESOIN) : '',
    a.ECHEANCE ? 'Départ : ' + esc(a.ECHEANCE) : '',
    a.DISTANCE ? 'Distance : ' + esc(a.DISTANCE) : '',
    a.RDV_CHOIX ? 'Choix : ' + esc(a.RDV_CHOIX) : '',
    a.SOURCE ? 'Source : ' + esc(a.SOURCE) : ''
  ].filter(Boolean);
  const lignes = [chaud ? '🔥 <b>Nouveau prospect pour Théo</b>' : '🟡 <b>Nouveau prospect consultation 50 €</b>', '', ...details];
  const wa = qui => 'https://wa.me/' + num + '?text=' + encodeURIComponent(messageWA(prenom, qui));
  const boutons = [[{ text: '💬 WhatsApp (Raphaël)', url: wa('raphael') }, { text: '💬 WhatsApp (Théo)', url: wa('theo') }]];
  if (process.env.CRM_CLE) boutons.push([{ text: 'Ouvrir le CRM', url: 'https://deviens-frontalier.com/crm/' + process.env.CRM_CLE }]);
  const res = await envoyerTelegram(lignes.join('\n'), boutons);
  if (!res.ok && redisConfig()) { try { await pipeline([['DEL', 'tg_lead:' + email]]); } catch {} }
  return res;
}

// Alerte quand un prospect clique « Aucun créneau ne me convient, rappelez-moi » sous l'agenda (une fois par prospect)
export async function alerteRappel(email, a) {
  const num = waNum(a.TELEPHONE);
  if (redisConfig()) {
    try { const [r] = await pipeline([['SET', 'tg_rappel:' + email, String(Date.now()), 'NX', 'EX', 60 * 60 * 24 * 30]]); if (r !== 'OK') return { ok: false, raison: 'déjà envoyée' }; } catch {}
  }
  const prenom = prenomPropre(a.PRENOM);
  const infos = ['<b>' + esc([prenom, a.NOM].filter(Boolean).join(' ') || email) + '</b>', (a.TELEPHONE ? '📞 ' + esc(a.TELEPHONE) + '  ·  ' : '') + '✉️ ' + esc(email), a.SEGMENT ? 'Profil : ' + esc(a.SEGMENT) : ''].filter(Boolean);
  const lignes = ['📞 <b>Rappel demandé : aucun créneau ne lui convient</b>', '', ...infos, '', "À rappeler maintenant pour fixer l'appel découverte."];
  const boutons = [];
  if (num) boutons.push([{ text: '💬 Ouvrir WhatsApp', url: 'https://wa.me/' + num }]);
  if (process.env.CRM_CLE) boutons.push([{ text: 'Ouvrir le CRM', url: 'https://deviens-frontalier.com/crm/' + process.env.CRM_CLE }]);
  return envoyerTelegram(lignes.join('\n'), boutons);
}
