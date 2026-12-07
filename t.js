// Suivi anonyme Swiss Propulsion (voir /api/t). Pas de cookie, pas de donnée personnelle.
(function(){
  // Visites internes (Raph, tests) : ouvrir une fois le site avec ?ne-pas-compter=1 sur l'appareil. ?compter=1 pour annuler.
  var moi = false;
  try {
    var qq = new URLSearchParams(location.search);
    if (qq.get('ne-pas-compter') === '1') localStorage.setItem('sp_moi', '1');
    if (qq.get('compter') === '1') localStorage.removeItem('sp_moi');
    moi = localStorage.getItem('sp_moi') === '1';
  } catch (e) {}
  if (moi || navigator.webdriver) { window.SP = function () {}; return; }
  var sid;
  try { sid = sessionStorage.getItem('sp_sid'); if (!sid) { sid = Math.random().toString(36).slice(2) + Date.now().toString(36); sessionStorage.setItem('sp_sid', sid); } }
  catch (e) { sid = Math.random().toString(36).slice(2); }
  var dev = window.matchMedia('(max-width: 760px)').matches ? 'mobile' : 'ordinateur';
  var q = new URLSearchParams(location.search), src = q.get('utm_source');
  // Post LinkedIn d'origine : ?post=nom-du-post (ou utm_content), gardé pendant toute la visite
  var post = q.get('post') || q.get('utm_content') || '';
  try { if (post) sessionStorage.setItem('sp_post', post); else post = sessionStorage.getItem('sp_post') || ''; } catch (e) {}
  if (post && !src) src = 'linkedin';
  if (!src) {
    try {
      var h = document.referrer ? new URL(document.referrer).hostname : '';
      src = !h ? 'direct' : h === location.hostname ? 'interne' : /linkedin|lnkd/.test(h) ? 'linkedin' : /facebook|fb\./.test(h) ? 'facebook' : /google/.test(h) ? 'google' : 'autre_site';
    } catch (e) { src = 'autre_site'; }
  }
  // Une visite ne compte qu'après 3 s sur la page (écarte les robots et les aperçus de lien)
  var pret = false, attente = [];
  setTimeout(function () { pret = true; attente.forEach(function (a) { envoi.apply(null, a); }); attente = []; }, 3000);
  window.SP = function (e, k, v, ms) { if (pret) envoi(e, k, v, ms); else attente.push([e, k, v, ms]); };
  function envoi(e, k, v, ms) {
    try {
      var b = JSON.stringify({ s: sid, e: e, k: k || '', v: v || '', ms: ms || 0, src: src, dev: dev, post: post });
      if (navigator.sendBeacon) navigator.sendBeacon('/api/t', new Blob([b], { type: 'application/json' }));
      else fetch('/api/t', { method: 'POST', body: b, keepalive: true, headers: { 'content-type': 'application/json' } });
    } catch (e) {}
  }
})();
