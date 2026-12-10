// Tâche planifiée (Vercel Cron) : rejoue les envois Brevo en attente et rafraîchit la copie de secours.
// Sans effet sensible si appelée par quelqu'un d'autre : elle ne fait que de l'entretien.
import { entretien } from '../lib/leads.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== 'Bearer ' + secret) { res.status(401).end(); return; }
  try { res.status(200).json(await entretien(60)); } catch (e) { res.status(200).json({ ok: false }); }
}
