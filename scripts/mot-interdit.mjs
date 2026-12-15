// Bloque tout commit / déploiement qui contient le mot banni dans le tunnel, le CRM ou le suivi.
// Seule exception : lib/libelles.js, qui sert à le retirer des anciennes données Brevo.
import fs from 'node:fs'; import path from 'node:path';
const MOT = ['gra', 'tuit'].join(''), EXCEPTIONS = new Set(['lib/libelles.js', 'scripts/mot-interdit.mjs']);
const trouves = [];
const parcourir = d => { for (const n of fs.readdirSync(d)) { if (['node_modules', '.git', '.vercel'].includes(n)) continue; const p = path.join(d, n), r = path.relative('.', p);
  if (fs.statSync(p).isDirectory()) parcourir(p); else if (/\.(html|js|mjs|json|md|txt)$/.test(n) && !EXCEPTIONS.has(r)) fs.readFileSync(p, 'utf8').split('\n').forEach((l, i) => { if (l.toLowerCase().includes(MOT)) trouves.push(r + ':' + (i + 1)); }); } };
parcourir('.');
if (trouves.length) { console.error('Mot interdit (« ' + MOT + ' ») trouvé :\n' + trouves.join('\n')); process.exit(1); }
console.log('OK : aucun mot interdit.');
