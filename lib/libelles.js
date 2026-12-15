// Anciens libellés enregistrés dans Brevo avant le changement de vocabulaire :
// on les réécrit à l'affichage pour que le mot banni n'apparaisse plus nulle part.
// (Seul fichier autorisé à contenir ce mot, pour pouvoir le retirer des anciennes données.)
const ANCIEN = /\s*\(?\bgratuit(e|s|es)?\b\)?/gi;
export const nettoyer = v => typeof v === 'string' ? v.replace(/Appel gratuit/gi, 'Appel découverte').replace(ANCIEN, '').replace(/\s{2,}/g, ' ').trim() : v;
export const nettoyerAttr = o => { const r = {}; for (const [k, v] of Object.entries(o || {})) r[k] = nettoyer(v); return r; };
