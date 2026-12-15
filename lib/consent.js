// Accords donnés dans le tunnel (cases à cocher), lus dans les réponses enregistrées (Redis lead:<email>, champ r)
// appel / msg : 'oui', 'non' ou '' (inconnu). ancien : case unique d'avant le 14/12 au soir.
const vrai = v => v === true || v === 'true';
const faux = v => v === false || v === 'false';
export function consentements(r) {
  r = r || {};
  const ancien = r.c_appel === undefined && r.c_msg === undefined && r.contact !== undefined;
  const appel = vrai(r.c_appel) ? 'oui' : faux(r.c_appel) ? 'non' : ancien ? (vrai(r.contact) ? 'oui' : 'non') : '';
  const msg = vrai(r.c_msg) ? 'oui' : faux(r.c_msg) ? 'non' : ancien ? (vrai(r.contact) ? 'oui' : 'non') : '';
  return { appel, msg, date: r.c_date || '', rappel: String(r.c_version || '').includes('rappel'), ancien };
}
const dateFr = s => { try { return new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(s)); } catch { return ''; } };
// Lignes lisibles pour les fiches
export function lignesConsentement(r) {
  const c = consentements(r), L = [];
  const lib = v => v === 'oui' ? 'Oui' : v === 'non' ? 'Non' : 'Non renseigné';
  L.push(['Accepte d’être appelé(e)', lib(c.appel) + (c.rappel ? ' (a cliqué « rappelez-moi »)' : '') + (c.ancien ? ' (ancienne case unique)' : '')]);
  L.push(['Accepte SMS / WhatsApp', lib(c.msg) + (c.ancien ? ' (ancienne case unique)' : '')]);
  if (c.date) L.push(['Accords donnés le', dateFr(c.date)]);
  return L;
}
