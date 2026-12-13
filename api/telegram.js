// Test de l'alerte Telegram : /api/telegram?test=1 (identifiants du suivi).
// Envoie un faux prospect pour vérifier le bot et les boutons WhatsApp.
import crypto from 'node:crypto';
import { envoyerTelegram, messageWA } from '../lib/telegram.js';

const egal = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

export default async function handler(req, res) {
  const U = process.env.STATS_USER || '', P = process.env.STATS_PASS || '';
  const h = req.headers.authorization || '';
  let ok = false;
  if (U && P && h.startsWith('Basic ')) { const d = Buffer.from(h.slice(6), 'base64').toString('utf8'), i = d.indexOf(':'); ok = i >= 0 && egal(d.slice(0, i), U) && egal(d.slice(i + 1), P); }
  if (!ok) { res.setHeader('WWW-Authenticate', 'Basic realm="Suivi"'); res.status(401).send('Accès protégé'); return; }
  const wa = qui => 'https://wa.me/33600000000?text=' + encodeURIComponent(messageWA('Test', qui));
  const r = await envoyerTelegram('🔥 <b>Test : nouveau prospect CHAUD</b>\n\n<b>Test Prospect</b>\n📞 +33 6 00 00 00 00\nCeci est un essai, les boutons ouvrent WhatsApp sur un faux numéro.', [[{ text: '💬 WhatsApp (Raphaël)', url: wa('raphael') }, { text: '💬 WhatsApp (Théo)', url: wa('theo') }]]);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.status(200).send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui;background:#0E0E10;color:#eee;padding:24px"><h2>${r.ok ? 'Message envoyé sur Telegram ✅' : 'Pas envoyé'}</h2><p>${r.ok ? 'Regardez la conversation avec le bot.' : String(r.raison).replace(/</g, '&lt;')}</p></body>`);
}
