// Tableau de suivi du nouveau tunnel Swiss Propulsion (tunnel + page offre).
// Accès protégé par les mêmes identifiants que /api/stats (STATS_USER, STATS_PASS).
// Données anonymes : Upstash Redis (voir /api/t). Prospects : Brevo, depuis la date de lancement.
import crypto from 'node:crypto';
import { pipeline, jour, redisConfig } from '../lib/redis.js';
import { nettoyerAttr } from '../lib/libelles.js';
import { lignesConsentement } from '../lib/consent.js';
import { prospects as prospectsListe } from '../lib/leads.js';

const DEBUT = process.env.SUIVI_DEBUT || '2026-12-04';

const ETAPES = [
  ['visite', "Arrivent sur le tunnel"],
  ['intro', "Voient l'accueil"],
  ['motivation', "Q1 · Ce qu'il a déjà fait"],
  ['poste', "Q2 · Son statut"],
  ['recherche', "Q3 · Ce qui lui serait le plus utile"],
  ['situation', "Q4 · Sa situation"],
  ['distance', "Q5 · Distance de la frontière"],
  ['email', "Donnent leur e-mail"],
  ['identite', "Nom et téléphone"],
  ['rdv', "Voient l'agenda"],
  ['fin', "Vont jusqu'au bout"]
];

const LIB = {
  motivation: { entretien: "Entretien passé", postule_sans_retour: "A postulé", cv_adapte: "CV adapté", renseigne: "Renseigné", rien: "Rien de concret", je_commence: "Commence", comprendre_systeme: "Se renseigne", curiosite: "Y pense, sans plus" },
  poste: { cadre: "Cadre avec équipe", specialiste: "Cadre sans équipe", employe: "Non-cadre", junior: "Moins de 2 ans" },
  situation: { en_poste: "En poste en France", fin_contrat: "Fin de contrat / préavis", en_recherche: "Sans emploi", deja_en_suisse: "Déjà en Suisse" },
  distance: { moins_1h: "Moins d'1 h", '1_2h': "1 à 2 h", loin_pret: "Loin, prêt à déménager", loin_fixe: "Loin, ne déménage pas" },
  echeance: { moins_3m: "Tout de suite", '3_6m': "3 à 6 mois", '6_12m': "6 à 12 mois", pas_date: "Pas de date", demarrer: "Pour démarrer", infos_marche: "Des infos", mise_en_relation: "Mise en relation" },
  recherche: { accompagnement: "Accompagnement payant", seance: "Séance unique", avis: "Un avis d'expert", infos: "Des infos", mise_en_relation: "Contacts recruteurs" },
  rdv: { rdv_now: "Consultation payante 50 €", rdv_decouverte: "Appel découverte", rdv_later: "Plus tard", voir_offre: "Page de l'accompagnement", rappel: "Rappel demandé" },
  source: { post_li: "Post LinkedIn", newsletter: "Newsletter", dm: "Message privé", facebook: "Groupe Facebook", bouche_oreille: "Bouche-à-oreille", recherche: "Recherche", autre: "Autre" }
};
// Choix au rendez-vous selon le profil : « réserver maintenant » = appel découverte pour un chaud, consultation payante sinon
const libRdv = (v, seg) => v === 'rdv_now' && /^chaud$/i.test(String(seg || '')) ? 'Appel découverte' : ((LIB.rdv && LIB.rdv[v]) || v);
const QUESTIONS = [['motivation', "Ce qu'il a déjà fait (avant : où en est son projet)"], ['poste', 'Son statut'], ['recherche', 'Ce qui lui serait le plus utile (avant : ce qu\'il cherche)'], ['situation', 'Sa situation'], ['distance', 'Distance'], ['echeance', 'Quand partir (ancien système)'], ['rdv', 'Choix au rendez-vous'], ['source', 'Comment ils vous ont connu']];
const CLICS = [
  ['guide', "Guide téléchargé (fin du tunnel)"], ['vers_offre', "Tunnel → page offre"], ['plus_tard_calendly', "« Plus tard » sous l'agenda (ancien)"], ['rappel_demande', "« Rappelez-moi » sous l'agenda"], ['consultation_payante', "Tiède → consultation 50 €"], ['retour_decouverte', "Tiède → retour appel découverte"],
  ['calculateur', "Calculateur de salaire"], ['offre_vers_test', "Page offre → « Faire le test »"], ['offre_calendly', "Page offre → réserver la consultation"],
  ['offre_guide', "Page offre → guide"], ['offre_article_pme', "Page offre → article PME"], ['chat_ouvert', "Assistant ouvert"], ['chat_question', "Questions à l'assistant"]
];

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb) && String(a).length === String(b).length;
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pc = (n, d) => d ? Math.round(n / d * 100) : 0;

function barres(rows, total, couleur) {
  if (!rows.length) return '<p class="vide">Pas encore de données.</p>';
  const max = Math.max(...rows.map(r => r[1]), 1);
  return rows.map(([l, n]) => `<div class="b"><span class="bl">${esc(l)}</span><span class="bt"><i style="width:${Math.max(2, n / max * 100)}%;background:${couleur}"></i></span><span class="bn">${n}${total ? ' · ' + pc(n, total) + ' %' : ''}</span></div>`).join('');
}

// Version mobile : chaque ligne d'un tableau « resp » devient une carte, chaque cellule reçoit le titre de sa colonne
function etiqueter(html) {
  return html.replace(/<table class="resp">([\s\S]*?)<\/table>/g, (m, inner) => {
    const rows = inner.split(/(?=<tr)/);
    const heads = ((rows[0] || '').match(/<th[^>]*>([\s\S]*?)<\/th>/g) || []).map(h => h.replace(/<[^>]+>/g, '').replace(/"/g, ''));
    const out = rows.map((r, i) => { if (i === 0 || !heads.length || r.includes('<th')) return r; let k = 0; return r.replace(/<td(?=[\s>])/g, () => `<td data-l="${heads[k++] || ''}"`); });
    return '<table class="resp">' + out.join('') + '</table>';
  });
}

export default async function handler(req, res) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('X-Frame-Options', 'DENY');
  const nonce = crypto.randomBytes(16).toString('base64');
  res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`);
  // Tirer vers le bas en haut de page pour actualiser (mobile)
  const PTR = `<style>#ptr{height:0;overflow:hidden;text-align:center;font-size:13px;color:#9A8F87;line-height:44px;transition:height .15s}html,body{overscroll-behavior-y:contain}</style><script nonce="${nonce}">(function(){var y0=null,d=0,ind=document.createElement('div');ind.id='ptr';document.body.prepend(ind);function modal(){var f=document.getElementById('f');return f&&f.style.display==='flex'}addEventListener('touchstart',function(e){y0=(window.scrollY<=0&&!modal())?e.touches[0].clientY:null;d=0},{passive:true});addEventListener('touchmove',function(e){if(y0===null)return;d=e.touches[0].clientY-y0;if(d>0){ind.style.height=Math.min(d/2,64)+'px';ind.textContent=d>130?'↻ Relâchez pour actualiser':'↓ Tirez pour actualiser'}},{passive:true});addEventListener('touchend',function(){if(y0===null)return;y0=null;if(d>130){ind.style.height='44px';ind.textContent='Actualisation…';location.reload()}else{ind.style.height='0'}});})();</script>`;

  const USER = process.env.STATS_USER || '', PASS = process.env.STATS_PASS || '';
  const h = req.headers.authorization || '';
  let ok = false;
  if (USER && PASS && h.startsWith('Basic ')) {
    const dec = Buffer.from(h.slice(6), 'base64').toString('utf8'), x = dec.indexOf(':');
    if (x >= 0) { const a = safeEqual(dec.slice(0, x), USER), b = safeEqual(dec.slice(x + 1), PASS); ok = a && b; }
  }
  if (!ok) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Suivi Swiss Propulsion", charset="UTF-8"');
    res.status(401).send('Accès restreint.'); return;
  }

  // Remise à zéro (POST depuis le formulaire en bas du tableau)
  if (req.method === 'POST') {
    const orig = String(req.headers.origin || '');
    if (orig && orig !== 'https://' + req.headers.host) { res.status(403).send('Origine refusée.'); return; }
    let b = req.body;
    if (typeof b === 'string') b = Object.fromEntries(new URLSearchParams(b));
    b = b || {};
    // Suppression d'un seul prospect (bouton en bas de sa fiche)
    if (b.action === 'supprimer_prospect') {
      const m = String(b.email || '').trim().toLowerCase();
      const page = (t, l) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui;background:#0E0E10;color:#eee;padding:24px"><h2>${t}</h2>${l}<p><a style="color:#FB923C" href="/api/suivi?j=7">Retour au suivi</a></p></body>`;
      if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(m) || String(b.motdepasse || '') !== String(process.env.STATS_PASS || '')) { res.status(400).send(page("Rien n'a été supprimé", '<p>Le mot de passe ne correspond pas.</p>')); return; }
      const lignes = [];
      try {
        const r = await fetch('https://api.brevo.com/v3/contacts/' + encodeURIComponent(m), { method: 'DELETE', headers: { 'api-key': process.env.BREVO_API_KEY || '', accept: 'application/json' } });
        lignes.push(r.status === 204 ? 'Supprimé de Brevo.' : r.status === 404 ? 'Déjà absent de Brevo.' : 'Erreur Brevo ' + r.status + ' : réessaie plus tard.');
      } catch (e) { lignes.push('Erreur Brevo : ' + e.message); }
      if (redisConfig()) {
        try {
          const [c] = await pipeline([['GET', 'brevo_cache']]);
          const cmds = [['DEL', 'lead:' + m, 'lead_s:' + m, 'crm:' + m, 'rdv:' + m]];
          if (c) { try { const l = JSON.parse(c); cmds.push(['SET', 'brevo_cache', JSON.stringify(l.filter(x => String(x.email || '').toLowerCase() !== m))]); } catch {} }
          await pipeline(cmds);
          lignes.push('Supprimé du suivi et du CRM.');
        } catch (e) { lignes.push('Erreur Redis : ' + e.message); }
      }
      console.log('suivi suppression', m, lignes.join(' | '));
      res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(page('Prospect supprimé : ' + esc(m), '<ul>' + lignes.map(l => '<li>' + esc(l) + '</li>').join('') + '</ul>'));
      return;
    }
    const PHRASE = 'je veux effacer toutes les statistiques du suivi';
    const norm = x => String(x || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (norm(b.confirmer) !== PHRASE || String(b.motdepasse || '') !== String(process.env.STATS_PASS || '')) {
      res.status(400).send(`<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;background:#0E0E10;color:#eee;padding:24px"><h2>Rien n'a été effacé</h2><p>La phrase ou le mot de passe ne correspond pas.</p><p><a style="color:#FB923C" href="/api/suivi?j=30">Retour au suivi</a></p></body>`);
      return;
    }
    const lignes = [];
    if (redisConfig()) {
      try {
        const [h, u] = await pipeline([['KEYS', 'h:*'], ['KEYS', 'u:*']]);
        const cles = [...(h || []), ...(u || []), 'posts', 'chatq'];
        for (let i = 0; i < cles.length; i += 200) await pipeline([['DEL', ...cles.slice(i, i + 200)]]);
        lignes.push(`Statistiques effacées (${cles.length} clés).`);
      } catch (e) { lignes.push('Erreur Redis : ' + e.message); }
    }
    const mails = String(b.supprimer || '').split(/[\s,;]+/).map(x => x.trim().toLowerCase()).filter(x => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(x));
    for (const m of mails) {
      try {
        const r = await fetch('https://api.brevo.com/v3/contacts/' + encodeURIComponent(m), { method: 'DELETE', headers: { 'api-key': process.env.BREVO_API_KEY || '', accept: 'application/json' } });
        lignes.push(`${m} : ${r.status === 204 ? 'supprimé de Brevo' : r.status === 404 ? 'introuvable dans Brevo' : 'erreur Brevo ' + r.status}`);
      } catch (e) { lignes.push(`${m} : erreur ${e.message}`); }
    }
    console.log('suivi reset', lignes.join(' | '));
    res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui;background:#0E0E10;color:#eee;padding:24px"><h2>Remise à zéro</h2><ul>${lignes.map(l => '<li>' + esc(l) + '</li>').join('')}</ul><p><a style="color:#FB923C" href="/api/suivi?j=30">Retour au suivi</a></p></body>`);
    return;
  }

  const url = new URL(req.url, 'http://x');

  // ---------- Fiche d'une personne : réponses et parcours détaillé ----------
  const fiche = url.searchParams.get('p');
  if (fiche) { await afficherFiche(res, String(fiche).trim().toLowerCase().slice(0, 200), url.searchParams.get('j') || '30', PTR); return; }
  const nbJours = [1, 7, 30, 90].includes(+url.searchParams.get('j')) ? +url.searchParams.get('j') : 7;
  // Plage libre (calendrier) : ?du=AAAA-MM-JJ&au=AAAA-MM-JJ, sinon les raccourcis 1 / 7 / 30 / 90 jours
  const okDate = x => /^\d{4}-\d{2}-\d{2}$/.test(x || '') && !isNaN(Date.parse(x + 'T12:00:00Z'));
  let du = url.searchParams.get('du'), au = url.searchParams.get('au');
  if (okDate(du) && !okDate(au)) au = du;
  if (okDate(au) && !okDate(du)) du = au;
  const plage = okDate(du) && okDate(au);
  if (plage && du > au) [du, au] = [au, du];
  // (17/12) Ancien système (chaud / tiède / froid) ou nouveau questionnaire (en ligne le 17/12 à 14 h 44, La Réunion)
  const V3 = '2026-12-17T10:44:37Z', JOUR_V3 = '2026-12-17';
  const SYS = ['ancien', 'nouveau'].includes(url.searchParams.get('sys')) ? url.searchParams.get('sys') : '';
  const jours = [];
  if (plage) {
    for (let t = Date.parse(au + 'T12:00:00Z'); t >= Date.parse(du + 'T12:00:00Z') && jours.length < 400; t -= 864e5) jours.push(new Date(t).toISOString().slice(0, 10));
  } else {
    for (let n = 0; n < nbJours; n++) jours.push(jour(new Date(Date.now() - n * 864e5)));
  }
  // Statistiques anonymes : comptées par jour, donc le 17/12 (jour du changement) compte dans les deux systèmes
  if (SYS) { const gard = jours.filter(j => SYS === 'ancien' ? j <= JOUR_V3 : j >= JOUR_V3); jours.length = 0; jours.push(...(gard.length ? gard : [JOUR_V3])); }
  const P = (plage ? `du=${du}&au=${au}` : `j=${nbJours}`) + (SYS ? '&sys=' + SYS : '');
  const NOMS_V3 = { Chaud: 'Chaud', 'Tiède': 'Tiède', Froid: 'Froid' };
  const libSeg = x => SYS === 'nouveau' ? (NOMS_V3[x] || x) : x;
  const fr = x => x.split('-').reverse().join('/');
  const libPeriode = plage ? (du === au ? 'le ' + fr(du) : 'du ' + fr(du) + ' au ' + fr(au)) : '';

  // ---------- Données anonymes (Redis) ----------
  const uniques = ['visite:tunnel', 'visite:offre', 'fin', 'fin:chaud', 'fin:tiede', 'fin:froid', 'rdv_pris',
    ...ETAPES.slice(1, -1).map(e => 'vue:' + e[0]), 'scroll:25', 'scroll:50', 'scroll:75', 'scroll:100', 'clic:chat_ouvert'];
  let H = {}, U = {}, chatq = [], parJour = [], redisOk = !!redisConfig(), erreur = '';
  if (redisOk) {
    try {
      const cmds = [
        ...jours.map(j => ['HGETALL', 'h:' + j]),
        ...uniques.map(u => ['PFCOUNT', ...jours.map(j => `u:${j}:${u}`)]),
        ['LRANGE', 'chatq', 0, 39],
        ...jours.map(j => ['PFCOUNT', `u:${j}:visite:tunnel`]),
        ...jours.map(j => ['PFCOUNT', `u:${j}:fin`])
      ];
      const r = await pipeline(cmds);
      let p = 0;
      for (const j of jours) {
        const arr = r[p++] || [];
        for (let k = 0; k < arr.length; k += 2) H[arr[k]] = (H[arr[k]] || 0) + (+arr[k + 1] || 0);
      }
      for (const u of uniques) U[u] = +r[p++] || 0;
      chatq = r[p++] || [];
      const v = jours.map(() => +r[p++] || 0), f = jours.map(() => +r[p++] || 0);
      parJour = jours.map((j, n) => [j, v[n], f[n]]).reverse();
    } catch (e) { erreur = 'Lecture du suivi impossible pour le moment.'; }
  }
  // Par post LinkedIn
  let tablePosts = '';
  if (redisOk && !erreur) {
    try {
      const posts = ((await pipeline([['SMEMBERS', 'posts']]))[0] || []).slice(0, 100);
      const et = ['visite', 'debut', 'email', 'fin_chaud', 'fin_tiede', 'fin_froid', 'offre', 'rdv'];
      const r = posts.length ? await pipeline(posts.flatMap(po => et.map(e => ['PFCOUNT', ...jours.map(j => `u:${j}:post:${po}:${e}`)]))) : [];
      const rows = posts.map((po, x) => { const v = {}; et.forEach((e, y) => v[e] = +r[x * et.length + y] || 0); v.fin = v.fin_chaud + v.fin_tiede + v.fin_froid; return [po, v]; })
        .filter(([, v]) => v.visite || v.debut || v.fin).sort((a, b) => b[1].fin_chaud - a[1].fin_chaud || b[1].fin - a[1].fin || b[1].visite - a[1].visite);
      tablePosts = rows.length ? `<table><tr><th>Post</th><th>Arrivées</th><th>Commencent</th><th>E-mail</th><th>Jusqu'au bout</th><th>Chauds</th><th>Tièdes</th><th>Froids</th><th>Page offre</th><th>Réservations</th></tr>${rows.map(([po, v]) => `<tr><td>${esc(po)}</td><td class="n">${v.visite}</td><td class="n">${v.debut}</td><td class="n">${v.email}</td><td class="n">${v.fin} ${v.visite ? '(' + pc(v.fin, v.visite) + ' %)' : ''}</td><td class="n"><b style="color:#FB923C">${v.fin_chaud}</b></td><td class="n">${v.fin_tiede}</td><td class="n">${v.fin_froid}</td><td class="n">${v.offre}</td><td class="n">${v.rdv}</td></tr>`).join('')}</table>` : '';
    } catch (e) { tablePosts = ''; }
  }
  if (!tablePosts) tablePosts = '<p class="vide">Aucun post suivi sur la période. Ajoute <b>?post=nom-du-post</b> à la fin du lien du tunnel dans chaque post ou commentaire.</p>';

  const pref = pre => Object.entries(H).filter(([k]) => k.startsWith(pre)).map(([k, n]) => [k.slice(pre.length), n]).sort((a, b) => b[1] - a[1]);

  // Entonnoir
  const val = id => id === 'visite' ? U['visite:tunnel'] : id === 'fin' ? U['fin'] : U['vue:' + id] || 0;
  const visites = U['visite:tunnel'] || 0;
  let prec = null;
  const entonnoir = ETAPES.map(([id, lib]) => {
    const n = val(id);
    const perte = prec !== null && prec > 0 ? Math.max(0, prec - n) : 0;
    const t = H['nms:' + id] ? Math.round(H['ms:' + id] / H['nms:' + id] / 1000) : null;
    const quit = H['quitte:' + id] || 0, ret = H['retour:' + id] || 0;
    const ligne = `<tr><td>${esc(lib)}</td><td class="n">${n}</td><td><span class="bt"><i style="width:${pc(n, visites || 1)}%;background:#F26C0D"></i></span></td><td class="n">${visites ? pc(n, visites) + ' %' : '-'}</td><td class="n ${perte && pc(perte, prec) >= 30 ? 'rouge' : ''}">${prec !== null ? (perte ? '−' + perte + ' (' + pc(perte, prec) + ' %)' : '0') : ''}</td><td class="n">${t !== null ? t + ' s' : ''}</td><td class="n">${quit || ''}</td><td class="n">${ret || ''}</td></tr>`;
    prec = n; return ligne;
  }).join('');

  const reponses = QUESTIONS.map(([q, titre]) => {
    let rows = pref(`rep:${q}:`).map(([v, n]) => [(LIB[q] && LIB[q][v]) || v, n]);
    if (q === 'rdv') {
      // « Réserver maintenant » : appel découverte pour les chauds, payant pour les autres
      const chauds = Math.min(H['fin_rdv:chaud:rdv_now'] || 0, H['rep:rdv:rdv_now'] || 0);
      rows = rows.flatMap(([l, n]) => l === LIB.rdv.rdv_now ? [['Appel découverte (chauds)', chauds], [LIB.rdv.rdv_now, n - chauds]].filter(r => r[1] > 0) : [[l, n]]).sort((a, b) => b[1] - a[1]);
    }
    const tot = rows.reduce((a, r) => a + r[1], 0);
    return `<div class="card"><h3>${esc(titre)}</h3>${barres(rows, tot, '#FB923C')}</div>`;
  }).join('');

  const sources = barres(pref('src:'), visites, '#4FC3F7');
  const appareils = barres(pref('dev:'), visites, '#B388FF');
  const profils = barres([[libSeg('Chaud'), U['fin:chaud']], [libSeg('Tiède'), U['fin:tiede']], [libSeg('Froid'), U['fin:froid']]].filter(r => r[1]), U['fin'], '#F26C0D');
  const finRdv = barres(pref('fin_rdv:').map(([k, n]) => { const [s, r] = k.split(':'); return [`${{ chaud: 'Chaud', tiede: 'Tiède', froid: 'Froid' }[s] || s} → ${libRdv(r, s)}`, n]; }), 0, '#7ED957');
  const clics = barres(CLICS.map(([k, l]) => [l, H['clic:' + k] || 0]).filter(r => r[1]), 0, '#EC5F9A');
  const ov = U['visite:offre'] || 0;
  const scroll = barres([['Haut de page', ov], ['25 %', U['scroll:25']], ['50 %', U['scroll:50']], ['75 %', U['scroll:75']], ['Bas de page', U['scroll:100']]], ov, '#FFD54F');
  const offreProfil = barres(pref('offre_profil:').map(([k, n]) => [{ chaud: 'Venus du tunnel (chaud)', tiede: 'Venus du tunnel (tiède)', froid: 'Venus du tunnel (froid)', direct: 'Arrivés directement' }[k] || k, n]), ov, '#4FC3F7');
  const maxJ = Math.max(1, ...parJour.map(r => r[1]));
  const graphe = parJour.length > 1 ? `<div class="jours">${parJour.map(([j, v, f]) => `<div class="j" title="${j} : ${v} visiteurs, ${f} jusqu'au bout"><div class="col"><i style="height:${v / maxJ * 100}%"></i><b style="height:${f / maxJ * 100}%"></b></div><span>${j.slice(8)}/${j.slice(5, 7)}</span></div>`).join('')}</div><p class="leg"><i class="c1"></i> visiteurs <i class="c2"></i> jusqu'au bout</p>` : '';
  const questions = chatq.length ? '<ul class="q">' + chatq.map(x => { const i = x.indexOf(' | '); return `<li><span>${esc(x.slice(0, i))}</span>${esc(x.slice(i + 3))}</li>`; }).join('') + '</ul>' : '<p class="vide">Aucune question pour le moment.</p>';

  // ---------- Prospects du nouveau tunnel (Brevo) ----------
  let prospects = [], brevoErr = '';
  try {
    const res = await prospectsListe();
    const dI = c => c.dateInteret || c.createdAt || '';
    prospects = res.contacts.filter(c => dI(c) >= DEBUT).sort((a, b) => dI(b).localeCompare(dI(a)));
    if (!res.brevoOk) brevoErr = 'Brevo ne répond pas en ce moment : liste reconstituée à partir de la dernière copie et des réponses enregistrées par le tunnel. Rien n\'est perdu.';
  } catch (e) { brevoErr = 'Liste des prospects indisponible.'; }
  const A = c => (c._n || (c._n = nettoyerAttr(c.attributes)));
  // Rendez-vous Calendly (type, date du rendez-vous) pour tous les prospects qui ont réservé
  const RDV = {};
  const tousReserves = prospects.filter(c => A(c).RDV_RESERVE);
  if (redisConfig() && tousReserves.length) {
    try {
      const r = await pipeline(tousReserves.map(c => ['HGETALL', 'rdv:' + String(c.email).toLowerCase()]));
      tousReserves.forEach((c, i) => { let o = r[i] || {}; if (Array.isArray(o)) { const x = {}; for (let k = 0; k + 1 < o.length; k += 2) x[o[k]] = o[k + 1]; o = x; } RDV[c.email] = o; });
    } catch {}
  }
  const jourRdv = c => { const o = RDV[c.email] || {}; if (!o.debut) return ''; try { return jour(new Date(o.debut)); } catch { return ''; } };
  // Plage : prospects arrivés pendant la plage, ou dont le rendez-vous tombe dans la plage (utile pour les jours à venir)
  if (SYS) prospects = prospects.filter(c => { const t = c.dateInteret || c.createdAt || ''; return SYS === 'nouveau' ? t >= V3 : t < V3; });
  if (plage) { const dans = c => { const r = jourRdv(c); if (r && r >= du && r <= au) return true; try { const j = jour(new Date(c.dateInteret || c.createdAt)); return j >= du && j <= au; } catch { return false; } }; prospects = prospects.filter(dans); }
  // Filtre par profil (cases chauds / tièdes / froids cliquables)
  const SEGS = { chaud: 'Chaud', tiede: 'Tiède', froid: 'Froid' };
  const segQ = url.searchParams.get('seg');
  const segF = SEGS[segQ] || segQ === 'rdv' ? segQ : '';
  // Rendez-vous Calendly réservés : type (découverte / payant) et date, depuis le webhook, sinon d'après le choix dans le tunnel
  const reserves = prospects.filter(c => A(c).RDV_RESERVE);
  const typeRdv = c => { const o = RDV[c.email] || {}; if (o.type) return o.type === 'payant' ? 'payant' : 'decouverte'; return /payant|50/i.test(A(c).RDV_CHOIX || '') ? 'payant' : 'decouverte'; };
  const dateRdv = c => { const o = RDV[c.email] || {}; if (!o.debut) return ''; try { return new Date(o.debut).toLocaleString('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); } catch { return ''; } };
  // Rendez-vous à venir (date du rendez-vous dans le futur), du plus proche au plus lointain
  const maintenant = new Date().toISOString();
  const futurs = tousReserves.filter(c => { const o = RDV[c.email] || {}; if (!o.debut || o.debut < maintenant) return false; if (!plage) return true; const r = jourRdv(c); return r >= du && r <= au; })
    .sort((a, b) => RDV[a.email].debut.localeCompare(RDV[b.email].debut));
  const aVenir = `<div class="card" id="avenir"><h2>Rendez-vous à venir${plage ? ' ' + esc(libPeriode) : ''} (${futurs.length})</h2>${futurs.length ? '<table class="resp"><tr><th>Rendez-vous</th><th>Type</th><th>Nom</th><th>Téléphone</th><th>E-mail</th><th>Profil</th></tr>' + futurs.map(c => { const a = A(c), seg = a.SEGMENT || ''; return `<tr><td><b>${esc(dateRdv(c))}</b></td><td>${typeRdv(c) === 'decouverte' ? '<span class="seg tiede">Appel découverte</span>' : '<span class="seg chaud">Payant 50 €</span>'}</td><td><a href="?p=${encodeURIComponent(c.email)}&j=30">${esc([a.PRENOM, a.NOM].filter(Boolean).join(' ') || c.email)}</a></td><td>${esc(a.SMS || a.TELEPHONE || a.TEL || '')}</td><td>${esc(c.email)}</td><td><span class="seg ${esc(seg.toLowerCase().replace('è', 'e'))}">${esc(seg)}</span></td></tr>`; }).join('') + '</table>' : '<p class="vide">Aucun rendez-vous à venir enregistré.</p>'}</div>`;
  const nDecouverte = reserves.filter(c => typeRdv(c) === 'decouverte').length, nPayant = reserves.length - nDecouverte;
  const affiches = segF === 'rdv' ? reserves : segF ? prospects.filter(c => A(c).SEGMENT === SEGS[segF]) : prospects;
  const ligneP = c => {
    const a = A(c), seg = a.SEGMENT || '';
    const rdvCell = segF === 'rdv' ? `<td>${typeRdv(c) === 'decouverte' ? '<span class="seg tiede">Appel découverte</span>' : '<span class="seg chaud">Payant 50 €</span>'}${dateRdv(c) ? ' ' + esc(dateRdv(c)) : ''}</td>` : '';
    const revenu = c.dateInteret && c.createdAt && c.dateInteret.slice(0, 10) !== c.createdAt.slice(0, 10) ? ' <span title="Déjà venu le ' + esc(c.createdAt.slice(0, 10)) + '" style="color:var(--m)">(revenu)</span>' : '';
    const heure = (() => { try { return new Date(c.dateInteret || c.createdAt).toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' }); } catch { return ''; } })();
    return `<tr><td>${esc(heure)}${revenu}</td><td><a href="?p=${encodeURIComponent(c.email)}&j=${plage ? 30 : nbJours}">${esc([a.PRENOM, a.NOM].filter(Boolean).join(' ') || c.email)}</a></td><td>${esc(a.SMS || a.TELEPHONE || a.TEL || '')}</td><td>${esc(c.email)}</td><td><span class="seg ${esc(seg.toLowerCase().replace('è', 'e'))}">${esc(libSeg(seg))}</span></td>${rdvCell}<td>${esc(a.RDV_CHOIX || '')}</td><td>${esc(a.ETAPE || '')}</td></tr>`;
  };
  // Accordéon : un bloc par jour (heure de Paris), le plus récent ouvert
  const jourDe = c => { try { return jour(new Date(c.dateInteret || c.createdAt)); } catch { return ''; } };
  const parJourP = new Map();
  // Le jour en cours a toujours son bloc, ouvert, même sans prospect pour l'instant
  const ajd = jour();
  const ajdVisible = !plage || (ajd >= du && ajd <= au);
  if (ajdVisible) parJourP.set(ajd, []);
  for (const c of affiches.slice(0, 300)) { const j = jourDe(c); if (!parJourP.has(j)) parJourP.set(j, []); parJourP.get(j).push(c); }
  const enTete = `<tr><th>Heure</th><th>Nom</th><th>Téléphone</th><th>E-mail</th><th>Profil</th>${segF === 'rdv' ? '<th>Rendez-vous</th>' : ''}<th>Choix</th><th>Dernière étape</th></tr>`;
  const libJour = j => { try { const d = new Date(j + 'T12:00:00Z'); const t = d.toLocaleDateString('fr-FR', { weekday: 'long', day: '2-digit', month: '2-digit', timeZone: 'Europe/Paris' }); return t.charAt(0).toUpperCase() + t.slice(1); } catch { return j; } };
  const lignesP = [...parJourP.entries()].map(([j, liste], idx) => {
    const n = { Chaud: 0, 'Tiède': 0, Froid: 0 }; for (const c of liste) if (n[A(c).SEGMENT] !== undefined) n[A(c).SEGMENT]++;
    const detail = [n.Chaud ? n.Chaud + ' chaud' + (n.Chaud > 1 ? 's' : '') : '', n['Tiède'] ? n['Tiède'] + ' tiède' + (n['Tiède'] > 1 ? 's' : '') : '', n.Froid ? n.Froid + ' froid' + (n.Froid > 1 ? 's' : '') : ''].filter(Boolean).join(', ');
    const ouvert = ajdVisible ? j === ajd : idx === 0;
    return `<details class="jourp"${ouvert ? ' open' : ''}><summary><b>${esc(libJour(j))}${j === ajd ? " (aujourd'hui)" : ''}</b> · ${liste.length} prospect${liste.length > 1 ? 's' : ''}${detail ? ' <span>(' + esc(detail) + ')</span>' : ''}</summary>${liste.length ? `<table class="resp">${enTete}${liste.map(ligneP).join('')}</table>` : '<p class="vide">Aucun prospect pour l\'instant aujourd\'hui.</p>'}</details>`;
  }).join('');
  const segCompte = s => prospects.filter(c => A(c).SEGMENT === s).length;
  // Nouveau système : ce qu'ils veulent, priorité de rappel, pourquoi froid, vendable (noté par le closer dans le CRM)
  let triV3 = '';
  if (SYS === 'nouveau' && redisConfig() && prospects.length) {
    try {
      const mails = prospects.slice(0, 400).map(c => String(c.email).toLowerCase());
      const r = await pipeline(mails.flatMap(e => [['HGET', 'lead:' + e, 'r'], ['HGET', 'crm:' + e, 'vendable']]));
      const cpt = {}; const add = (g, k) => { if (!k) return; cpt[g] = cpt[g] || {}; cpt[g][k] = (cpt[g][k] || 0) + 1; };
      mails.forEach((e, i) => { let o = {}; try { o = JSON.parse(r[2 * i] || '{}'); } catch {} add('besoin', LIB.recherche[o.recherche] || o.recherche); add('prio', o.priorite ? 'Priorité ' + o.priorite : ''); add('froid', ({ besoin_infos: 'Veut des informations', besoin_relation: 'Veut des contacts recruteurs', rien_fait: 'Rien de concret encore' })[o.froid_raison]); add('vend', r[2 * i + 1] === 'oui' ? 'Vendable : oui' : r[2 * i + 1] === 'non' ? 'Vendable : non' : ''); });
      const bloc = (g, c) => { const o = cpt[g] || {}; const t = Object.values(o).reduce((a, b) => a + b, 0); return barres(Object.entries(o).sort((a, b) => b[1] - a[1]), t, c); };
      const tb = Object.values(cpt.besoin || {}).reduce((a, b) => a + b, 0);
      const alerte = Object.entries(cpt.besoin || {}).filter(([, n]) => tb >= 10 && (n / tb > 0.8 || n / tb < 0.05)).map(([k]) => k);
      triV3 = `<div class="g2"><div class="card"><h2>Ce qui leur serait le plus utile</h2>${bloc('besoin', '#F26C0D')}${alerte.length ? `<p class="note" style="color:#FB923C">Alerte : « ${esc(alerte.join(' », « '))} » au-dessus de 80 % ou sous 5 %, la question trie mal.</p>` : ''}</div><div class="card"><h2>Priorité de rappel (agenda de Théo)</h2>${bloc('prio', '#FB923C')}<h2 style="margin-top:16px">Pourquoi froid</h2>${bloc('froid', '#93C5FD')}<h2 style="margin-top:16px">Vendable (noté par Théo)</h2>${bloc('vend', '#4ADE80')}</div></div>`;
    } catch {}
  }

  const auj = jour();
  const periode = [1, 7, 30, 90].map(n => `<a href="?j=${n}${SYS ? '&sys=' + SYS : ''}" class="${!plage && n === nbJours ? 'on' : ''}">${n === 1 ? "Aujourd'hui" : n + ' jours'}</a>`).join('')
    + `<form method="get" class="cal${plage ? ' on' : ''}"><label>Du <input type="date" name="du" value="${plage ? du : jours[jours.length - 1]}"></label><label>au <input type="date" name="au" value="${plage ? au : auj}"></label>${SYS ? `<input type="hidden" name="sys" value="${SYS}">` : ''}<button>Afficher</button></form>`;
  const alerte = !redisOk ? `<div class="alerte">Le suivi anonyme n'est pas encore branché : connecte Upstash Redis au projet dans Vercel (Storage), puis redéploie. Les prospects ci-dessous fonctionnent déjà.</div>` : erreur ? `<div class="alerte">${esc(erreur)}</div>` : '';

  const html = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Suivi · Swiss Propulsion</title>
<style>
.jourp{border:1px solid var(--bd,#333);border-radius:10px;margin:8px 0;overflow:hidden}.jourp summary{cursor:pointer;padding:10px 14px;list-style:revert}.jourp summary span{color:var(--m,#9aa)}.jourp[open] summary{border-bottom:1px solid var(--bd,#333)}.jourp table{margin:0}
:root{--bg:#131110;--s:#1B1918;--s2:#23201F;--bd:#2E2A28;--or:#F26C0D;--t:#F0EDEA;--m:#9A8F87}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--t);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
.w{max-width:1100px;margin:0 auto;padding:28px 18px 60px}h1{font-size:24px;margin:0}h1 span{color:var(--or)}h2{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:var(--or);margin:0 0 14px}h3{font-size:15px;margin:0 0 12px}
.sub{color:var(--m);margin:4px 0 18px}.per{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:22px}.cal{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-left:6px;padding:4px 8px;border:1px solid var(--bd);border-radius:999px}.cal.on{border-color:var(--or)}.cal label{color:var(--m);font-size:13px}.cal input{background:var(--s2);color:var(--t);border:1px solid var(--bd);border-radius:8px;padding:4px 6px;color-scheme:dark}.cal button{background:var(--or);color:#fff;border:0;border-radius:999px;padding:5px 12px;cursor:pointer}a{color:var(--or)}td a{color:var(--t);font-weight:600;text-decoration:none;border-bottom:1px solid var(--or)}td a:hover{color:var(--or)}
.per a{color:var(--m);text-decoration:none;border:1px solid var(--bd);border-radius:999px;padding:6px 13px;font-size:14px}.per a.on{background:var(--or);border-color:var(--or);color:#fff;font-weight:600}
.k{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:16px}.k div{background:var(--s);border:1px solid var(--bd);border-radius:14px;padding:16px}.k b{display:block;font-size:30px;color:var(--or);line-height:1.1}.k span{color:var(--m);font-size:13px}.k a.kl{display:block;background:var(--s);border:1px solid var(--bd);border-radius:14px;padding:16px;text-decoration:none}.k a.kl:hover{border-color:var(--or)}.kf a{display:block;background:var(--s);border:1px solid var(--bd);border-radius:14px;padding:16px;text-decoration:none;cursor:pointer}.kf a:hover{border-color:var(--or)}.kf a.on{border-color:var(--or);box-shadow:0 0 0 1px var(--or) inset}
.card{background:var(--s);border:1px solid var(--bd);border-radius:14px;padding:18px;margin-bottom:16px;overflow-x:auto}.g2{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px}.g2 .card{margin:0}.g2+.card,.card+.g2{margin-top:16px}
table{width:100%;border-collapse:collapse;font-size:14px}th{text-align:left;color:var(--m);font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.05em;padding:6px 8px;border-bottom:1px solid var(--bd);white-space:nowrap}td{padding:8px;border-bottom:1px solid var(--bd);white-space:nowrap}td.n{text-align:right;font-variant-numeric:tabular-nums}.rouge{color:#FF6B6B;font-weight:700}
.bt{display:inline-block;width:100%;min-width:90px;height:8px;background:#0E0C0B;border-radius:99px;overflow:hidden;vertical-align:middle}.bt i{display:block;height:100%;border-radius:99px}
.b{display:grid;grid-template-columns:minmax(120px,1.3fr) 1fr auto;gap:12px;align-items:center;margin:7px 0;font-size:14px}.bn{color:var(--m);font-variant-numeric:tabular-nums;white-space:nowrap}
.vide{color:var(--m);margin:0}.alerte{background:#2A1A0E;border:1px solid #8A3F0B;color:#FBB57F;border-radius:12px;padding:12px 14px;margin-bottom:16px}
.seg{padding:2px 8px;border-radius:99px;font-size:12px;font-weight:700;background:var(--s2)}.seg.chaud{background:#3A1A08;color:#FB923C}.seg.tiede{background:#2E2608;color:#FFD54F}.seg.froid{background:#0B2230;color:#4FC3F7}
.jours{display:flex;gap:4px;align-items:flex-end;height:150px}.j{flex:1;display:flex;flex-direction:column;align-items:center;gap:4px;height:100%}.col{flex:1;width:100%;position:relative}.col i,.col b{position:absolute;bottom:0;left:15%;width:70%;border-radius:4px 4px 0 0}.col i{background:#3A2A20}.col b{background:var(--or)}.j span{font-size:10px;color:var(--m)}
.leg{color:var(--m);font-size:12px;margin:8px 0 0}.leg i{display:inline-block;width:10px;height:10px;border-radius:2px;margin:0 4px 0 10px;vertical-align:-1px}.c1{background:#3A2A20}.c2{background:var(--or)}
.q{list-style:none;margin:0;padding:0}.q li{padding:8px 0;border-bottom:1px solid var(--bd);font-size:14px}.q span{color:var(--m);font-size:12px;margin-right:10px}
.note{color:var(--m);font-size:12.5px;margin:10px 0 0}
@media (max-width:700px){
.w{padding:16px 12px 40px}h1{font-size:20px}.sub{font-size:13px}
.per a{padding:6px 11px;font-size:13px}.cal{margin-left:0;border-radius:12px;width:100%}.cal input{font-size:16px}
.k{grid-template-columns:1fr 1fr;gap:8px}.k div,.k a.kl{padding:12px}.k b{font-size:24px}.k span{font-size:12px}
.card{padding:14px;border-radius:12px}.g2{grid-template-columns:1fr}.b{grid-template-columns:minmax(90px,1fr) 1fr auto;gap:8px;font-size:13px}
table.resp,table.resp tbody,table.resp tr,table.resp td{display:block;width:100%}
table.resp tr:first-child{display:none}
table.resp tr{border:1px solid var(--bd);border-radius:10px;padding:8px 10px;margin:8px 0;background:var(--s2)}
.jourp table.resp{padding:0 8px 4px}
table.resp td{display:flex;justify-content:space-between;gap:12px;border:0;padding:3px 0;white-space:normal;text-align:right;word-break:break-word}
table.resp td::before{content:attr(data-l);color:var(--m);font-size:12px;text-align:left;flex:0 0 auto}
table.resp td[data-l=""]::before{content:none}
.jourp summary{padding:10px 12px;font-size:14px}
}
</style></head><body><div class="w">
<h1>Swiss <span>Propulsion</span> · Suivi du tunnel</h1>
<p class="sub">Nouveau tunnel et page offre. Visiteurs anonymes, prospects depuis le ${esc(DEBUT.split('-').reverse().join('/'))}.</p>
<div class="per">${periode}<a href="/lien">Créer un lien de post</a></div>
<div class="per">${[['', 'Tous'], ['ancien', 'Ancien système (chaud / tiède / froid, avant le 17/12)'], ['nouveau', 'Nouveau système (depuis le 17/12)']].map(([v, l]) => `<a href="?${plage ? `du=${du}&au=${au}` : `j=${nbJours}`}${v ? '&sys=' + v : ''}" class="${SYS === v ? 'on' : ''}">${l}</a>`).join('')}</div>
${SYS ? `<p class="note">${SYS === 'nouveau' ? 'Nouveau système : chaud = agenda de Théo, tiède = orienté consultation 50 €, à trancher par Théo au téléphone, froid = guide. ' : 'Ancien système : questionnaire à 6 questions, chaud / tiède / froid. '}Prospects séparés à l'heure près ; les statistiques anonymes sont comptées par jour, donc le 17/12 apparaît dans les deux.</p>` : ''}
${triV3}
${alerte}
<div class="k">
 <div><b>${visites}</b><span>visiteurs du tunnel</span></div>
 <div><b>${U['vue:motivation'] || 0}</b><span>ont commencé le test (${pc(U['vue:motivation'] || 0, visites)} %)</span></div>
 <div><b>${U['vue:email'] || 0}</b><span>arrivés à l'e-mail (${pc(U['vue:email'] || 0, visites)} %)</span></div>
 <div><b>${U['fin'] || 0}</b><span>jusqu'au bout (${pc(U['fin'] || 0, visites)} %)</span></div>
 <a class="kl" href="?${P}&seg=rdv#prospects"><b>${U['rdv_pris'] || 0}</b><span>créneaux réservés sur Calendly · voir</span></a>
 <div><b>${ov}</b><span>visiteurs de la page offre</span></div>
</div>
${graphe ? `<div class="card"><h2>Jour par jour</h2>${graphe}</div>` : ''}
<div class="card"><h2>Entonnoir du tunnel</h2>
<table><tr><th>Étape</th><th>Personnes</th><th></th><th>% des visiteurs</th><th>Perdus ici</th><th>Temps moyen</th><th>Partis ici</th><th>Retours</th></tr>${entonnoir}</table>
<p class="note">« Perdus ici » en rouge : 30 % ou plus partent à cette étape. « Partis ici » : onglet fermé sur cette étape. « Retours » : clic sur la flèche retour depuis cette étape.</p></div>
<div class="card"><h2>Par post LinkedIn</h2>${tablePosts}<p class="note">Classé par nombre de prospects chauds. Exemple de lien : deviens-frontalier.com/p/garantie</p></div>
<div class="g2"><div class="card"><h2>D'où ils viennent</h2>${sources}</div><div class="card"><h2>Appareil</h2>${appareils}</div></div>
<div class="g2"><div class="card"><h2>Profil en fin de tunnel</h2>${profils}</div><div class="card"><h2>Choix au rendez-vous, par profil</h2>${finRdv}</div></div>
<div class="card"><h2>Réponses aux questions</h2><div class="g2">${reponses}</div></div>
<div class="g2"><div class="card"><h2>Page offre : jusqu'où ils lisent</h2>${scroll}</div><div class="card"><h2>Page offre : d'où ils arrivent</h2>${offreProfil}</div></div>
<div class="card"><h2>Clics</h2>${clics}</div>
<div class="card"><h2>Questions posées à l'assistant</h2>${questions}</div>
${aVenir}
<div class="card" id="prospects"><h2>Prospects du nouveau tunnel${plage ? " " + esc(libPeriode) : ""} (${segF === 'rdv' ? affiches.length + ' avec rendez-vous réservé : ' + nDecouverte + ' appel' + (nDecouverte > 1 ? 's' : '') + ' découverte' + ', ' + nPayant + ' payant' + (nPayant > 1 ? 's' : '') + ' sur ' + prospects.length : segF ? affiches.length + ' ' + SEGS[segF].toLowerCase() + (affiches.length > 1 ? 's' : '') + ' sur ' + prospects.length : prospects.length})</h2>
<div class="k kf" style="margin-bottom:12px">${(SYS === 'nouveau' ? [['chaud', 'Chaud', 'chauds'], ['tiede', 'Tiède', 'tièdes (à trancher)'], ['froid', 'Froid', 'froids']] : [['chaud', 'Chaud', 'chauds'], ['tiede', 'Tiède', 'tièdes'], ['froid', 'Froid', 'froids']]).map(([id, v, l]) => `<a href="?${P}${segF === id ? '' : '&seg=' + id}#prospects" class="${segF === id ? 'on' : ''}"><b>${segCompte(v)}</b><span>${l}${segF === id ? ' · afficher tout' : ''}</span></a>`).join('')}<a href="?${P}${segF === 'rdv' ? '' : '&seg=rdv'}#prospects" class="${segF === 'rdv' ? 'on' : ''}"><b>${reserves.length}</b><span>rendez-vous réservés (${nDecouverte} appel${nDecouverte > 1 ? 's' : ''} découverte, ${nPayant} payant${nPayant > 1 ? 's' : ''})${segF === 'rdv' ? ' · afficher tout' : ''}</span></a></div>
${brevoErr ? `<p class="note" style="color:#FB923C">${esc(brevoErr)}</p>` : ''}${lignesP || '<p class="vide">Aucun prospect pour le moment.</p>'}</div>
<details class="card"><summary>Remettre les statistiques à zéro</summary>
<form method="post" action="/api/suivi" style="margin-top:12px">
<p class="note">Efface tous les compteurs et les questions à l'assistant. Définitif. Les e-mails indiqués sont aussi supprimés de Brevo.</p>
<p><input name="supprimer" placeholder="e-mails à supprimer de Brevo (facultatif)" style="width:100%;padding:8px;background:#1A1A1E;color:#eee;border:1px solid #333;border-radius:8px"></p>
<p class="note">Pour confirmer, recopie exactement la phrase : <b>Je veux effacer toutes les statistiques du suivi</b></p>
<p><input name="confirmer" placeholder="Phrase de confirmation" autocomplete="off" style="width:100%;padding:8px;background:#1A1A1E;color:#eee;border:1px solid #333;border-radius:8px"></p>
<p><input name="motdepasse" type="password" placeholder="Mot de passe du suivi" autocomplete="off" style="width:100%;padding:8px;background:#1A1A1E;color:#eee;border:1px solid #333;border-radius:8px"></p>
<button style="padding:8px 14px;background:#8A3F0B;color:#fff;border:0;border-radius:8px">Remettre à zéro</button>
</form></details>
<p class="note">Actualise la page pour mettre à jour. Pas de cookie, pas d'adresse IP. Clique sur un nom pour voir ses réponses et son parcours (enregistré depuis le 8/12).</p>
</div>${PTR}</body></html>`;
  res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(etiqueter(html));
}

// ---------- Fiche d'une personne ----------
const NOM_ETAPE = Object.fromEntries(ETAPES);
const TITRE_Q = Object.fromEntries(QUESTIONS);
const NOM_CLIC = Object.fromEntries(CLICS);
const heure = t => new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(t));
let segFiche = '';
const lib = (q, v) => q === 'rdv' ? libRdv(v, segFiche) : (LIB[q] && LIB[q][v]) || v;

function decrire(x) {
  const pg = x.pg === 'offre' ? 'Page offre' : 'Tunnel';
  switch (x.e) {
    case 'visite': return [pg, x.k === 'offre' ? "Ouvre la page de l'accompagnement" : 'Arrive sur le tunnel'];
    case 'vue': return [pg, 'Voit : ' + (NOM_ETAPE[x.k] || x.k)];
    case 'rep': return [pg, `Répond « ${lib(x.k, x.v)} » à « ${TITRE_Q[x.k] || x.k} »` + (x.ms ? ` (${Math.round(x.ms / 1000)} s)` : '')];
    case 'retour': return [pg, 'Revient en arrière depuis : ' + (NOM_ETAPE[x.k] || x.k)];
    case 'quitte': return [pg, 'Quitte la page sur : ' + (NOM_ETAPE[x.k] || x.k)];
    case 'fin': return [pg, `Termine le test, profil ${{ chaud: 'chaud', tiede: 'tiède', froid: 'froid' }[x.k] || x.k}` + (x.v ? ` · choix : ${libRdv(x.v, x.k)}` : '')];
    case 'clic': return [pg, 'Clic : ' + (NOM_CLIC[x.k] || x.k)];
    case 'scroll': return [pg, `Fait défiler la page jusqu'à ${x.k} %`];
    case 'rdv_pris': return [pg, 'Réserve un créneau dans l’agenda'];
    case 'chat': return [pg, `Question à l'assistant : « ${x.q || ''} »`];
    default: return [pg, x.e + (x.k ? ' ' + x.k : '')];
  }
}

async function afficherFiche(res, email, j, PTR = '') {
  let rep = null, debut = null, sids = [], evts = [], brevo = null;
  if (redisConfig()) {
    try {
      const [h, m] = await pipeline([['HGETALL', 'lead:' + email], ['SMEMBERS', 'lead_s:' + email]]);
      let obj = h || {};
      if (Array.isArray(h)) { obj = {}; for (let i = 0; i + 1 < h.length; i += 2) obj[h[i]] = h[i + 1]; }
      if (obj.r) { try { rep = JSON.parse(obj.r); } catch {} }
      debut = obj.debut ? +obj.debut : null;
      sids = m || [];
      if (sids.length) {
        const listes = await pipeline(sids.map(sid => ['LRANGE', 's:' + sid, 0, -1]));
        for (const l of listes) for (const x of (l || [])) { try { evts.push(JSON.parse(x)); } catch {} }
        evts.sort((a, b) => a.t - b.t);
      }
    } catch (e) {}
  }
  const KEY = process.env.BREVO_API_KEY;
  if (KEY) {
    try {
      const r = await fetch('https://api.brevo.com/v3/contacts/' + encodeURIComponent(email), { headers: { 'api-key': KEY, accept: 'application/json' } });
      if (r.ok) brevo = await r.json();
    } catch (e) {}
  }
  const a = (brevo && brevo.attributes) || {};
  const nom = [a.PRENOM, a.NOM].filter(Boolean).join(' ') || (rep && rep.nom) || email;
  const tel = a.SMS || a.TELEPHONE || (rep && rep.tel) || '';

  const lignes = [];
  if (rep && !Object.keys(rep).length) rep = null;
  segFiche = (rep && rep.segment) || a.SEGMENT || '';
  if (rep) {
    for (const [q, titre] of QUESTIONS) if (rep[q]) lignes.push([titre, lib(q, rep[q])]);
    if (rep.segment) lignes.push(['Profil', { chaud: 'Chaud', tiede: 'Tiède', froid: 'Froid' }[rep.segment] || rep.segment]);
    if (rep.stage) lignes.push(['Dernière étape', rep.stage]);
    if (rep.news) lignes.push(['Newsletter', 'Oui']);
    if (rep.c_appel !== undefined || rep.c_msg !== undefined || rep.contact !== undefined) lignes.push(...lignesConsentement(rep));
  } else {
    for (const [k, t] of [['MOTIVATION', 'Où en est son projet'], ['SITUATION', 'Sa situation'], ['DISTANCE', 'Distance'], ['ECHEANCE', 'Quand partir'], ['SOURCE', 'Comment il vous a connu'], ['SEGMENT', 'Profil'], ['RDV_CHOIX', 'Choix au rendez-vous'], ['ETAPE', 'Dernière étape']]) if (a[k]) lignes.push([t, a[k]]);
  }
  const reponses = lignes.length ? `<table>${lignes.map(([t, v]) => `<tr><td style="color:var(--m);width:40%">${esc(t)}</td><td>${esc(v)}</td></tr>`).join('')}</table>` : '<p class="vide">Aucune réponse enregistrée.</p>';
  const note = rep ? '' : '<p class="note">Prospect arrivé avant le 8/12 : seules les réponses enregistrées dans Brevo sont disponibles (pas le poste ni ce qu’il cherche).</p>';
  let precT = null;
  const parcours = evts.length ? `<table><tr><th>Heure (Paris)</th><th>Où</th><th>Action</th></tr>${evts.map(x => { const [pg, d] = decrire(x); const ecart = precT && x.t - precT > 30 * 60 * 1000 ? '<tr><td colspan="3" style="color:var(--m)">… nouvelle visite</td></tr>' : ''; precT = x.t; return `${ecart}<tr><td class="n" style="white-space:nowrap">${heure(x.t)}</td><td>${pg}</td><td>${esc(d)}</td></tr>`; }).join('')}</table>`
    : '<p class="vide">Pas de parcours détaillé : il est enregistré seulement pour les personnes arrivées après le 8/12.</p>';

  const html = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(nom)} · Suivi</title>
<style>:root{--bg:#131110;--s:#1B1918;--bd:#2E2A28;--or:#F26C0D;--t:#F0EDEA;--m:#9A8F87}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--t);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
.w{max-width:900px;margin:0 auto;padding:28px 18px 60px}h1{font-size:24px;margin:8px 0 4px}h2{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:var(--or);margin:0 0 14px}a{color:var(--or)}
.card{background:var(--s);border:1px solid var(--bd);border-radius:14px;padding:18px;margin-top:16px;overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:14px}td,th{padding:8px 6px;border-bottom:1px solid var(--bd);text-align:left;vertical-align:top}th{color:var(--m);font-weight:600}
.sub{color:var(--m);margin:0}.vide,.note{color:var(--m);font-size:13px}</style></head><body><div class="w">
<a href="/api/suivi?j=${esc(j)}">← Retour au suivi</a>
<h1>${esc(nom)}</h1><p class="sub">${esc(email)}${tel ? ' · ' + esc(tel) : ''}${brevo && brevo.createdAt ? ' · inscrit le ' + esc(brevo.createdAt.slice(0, 10)) : debut ? ' · inscrit le ' + esc(heure(debut)) : ''}</p>
<div class="card"><h2>Ses réponses</h2>${reponses}${note}</div>
<div class="card"><h2>Son parcours (${evts.length} actions)</h2>${parcours}</div>
<details class="card"><summary>Supprimer ce prospect</summary><form method="post" action="/api/suivi" onsubmit="return confirm('Supprimer définitivement ${esc(email)} de Brevo, du suivi et du CRM ?')"><input type="hidden" name="action" value="supprimer_prospect"><input type="hidden" name="email" value="${esc(email)}"><p class="note">Définitif : le contact est retiré de Brevo, du suivi et du CRM.</p><p><input name="motdepasse" type="password" placeholder="Mot de passe du suivi" autocomplete="off" style="width:100%;padding:8px;background:#1A1A1E;color:#eee;border:1px solid #333;border-radius:8px"></p><button style="padding:8px 14px;background:#B91C1C;color:#fff;border:0;border-radius:8px">Supprimer</button></form></details>
</div>${PTR}</body></html>`;
  res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}
