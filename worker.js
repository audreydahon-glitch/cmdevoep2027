// Tableau des Commandes VO · Plaque EP — serveur Cloudflare (fichier unique, autonome)
// Sert le site (index.html) et les 2 fonctions /api/config et /api/admin.

// Donne au navigateur l'adresse Supabase et la clé publique (anon).
// La clé anon est publique par conception : la sécurité repose sur les règles de la base (tableau-commandes.sql).
async function configGet({ env }) {
  const url = env.SUPABASE_URL || '';
  const anon = env.SUPABASE_ANON_KEY || '';
  const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (!url || !anon) {
    return new Response(JSON.stringify({ error: 'Variables SUPABASE_URL / SUPABASE_ANON_KEY manquantes dans Cloudflare' }), { status: 500, headers: h });
  }
  return new Response(JSON.stringify({ url, anon }), { headers: h });
}

// Création de comptes et nouveaux mots de passe — réservé aux administrateurs de l'outil.
// Variables Cloudflare : SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY (secrète, jamais envoyée au navigateur).
// Les comptes sont ceux de Prospection Atelier : même identifiant, même mot de passe.

const DOMAIN = 'vo.plaque-ep.fr';            // identifiant prenom.nom → prenom.nom@vo.plaque-ep.fr
const ROLES = ['admin', 'directeur', 'chef', 'assistante', 'lecture', 'aucun'];

function fail(msg, status) { return Object.assign(new Error(msg), { status }); }

function client(env) {
  const url = (env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !key) throw fail('Variables SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY manquantes dans Cloudflare', 500);
  async function sb(path, opts = {}) {
    const res = await fetch(url + path, {
      ...opts,
      headers: {
        apikey: key, ...(key.startsWith('eyJ') ? { Authorization: 'Bearer ' + key } : {}),
        'Content-Type': 'application/json', ...(opts.headers || {}),
      },
    });
    const text = await res.text();
    let body = null; try { body = text ? JSON.parse(text) : null; } catch (e) { body = text; }
    if (!res.ok) throw fail((body && (body.msg || body.message || body.error_description || body.error)) || ('Erreur ' + res.status), res.status);
    return body;
  }
  return { url, sb };
}

// Vérifie que l'appelant est administrateur du Tableau des Commandes
async function checkAdmin(request, c) {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) throw fail('Non connecté', 401);
  const res = await fetch(c.url + '/auth/v1/user', { headers: { apikey: c.anonOrService || '', Authorization: 'Bearer ' + token } });
  if (!res.ok) throw fail('Session expirée, reconnectez-vous', 401);
  const user = await res.json();
  const acc = await c.sb('/rest/v1/tc_acces?select=role&user_id=eq.' + user.id);
  let role = acc && acc[0] && acc[0].role;
  if (!role) {
    const p = await c.sb('/rest/v1/profiles?select=role&id=eq.' + user.id);
    role = p && p[0] && p[0].role === 'admin' ? 'admin' : 'aucun';
  }
  if (role !== 'admin') throw fail('Réservé aux administrateurs', 403);
  return user;
}

function slug(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '');
}

function password() {
  const a = 'abcdefghjkmnpqrstuvwxyz', d = '23456789';
  const r = n => { const b = new Uint32Array(1); crypto.getRandomValues(b); return b[0] % n; };
  let p = '';
  for (let i = 0; i < 6; i++) p += a[r(a.length)];
  for (let i = 0; i < 3; i++) p += d[r(d.length)];
  return p.charAt(0).toUpperCase() + p.slice(1);
}

async function createOne(c, b) {
  const nom = String(b.nom || '').trim();
  const role = String(b.role || '');
  const sites = String(b.sites || '').trim();
  if (!nom) throw fail('Nom manquant', 400);
  if (!ROLES.includes(role) || role === 'aucun') throw fail('Rôle invalide', 400);
  if (role !== 'admin' && !sites) throw fail('Choisissez au moins un parc', 400);
  const id8 = slug(b.identifiant || nom);
  if (!id8) throw fail('Identifiant invalide', 400);
  const exist = await c.sb('/rest/v1/profiles?select=id&identifiant=eq.' + encodeURIComponent(id8));
  if (exist && exist.length) throw fail('L\'identifiant « ' + id8 + ' » existe déjà (compte Prospection Atelier). Utilisez « Modifier » dans la liste pour lui donner accès.', 409);
  const pwd = password();
  const user = await c.sb('/auth/v1/admin/users', {
    method: 'POST',
    body: JSON.stringify({ email: id8 + '@' + DOMAIN, password: pwd, email_confirm: true, user_metadata: { nom } }),
  });
  // Profil commun avec Prospection Atelier : ce nouveau compte n'y voit aucun site.
  await c.sb('/rest/v1/profiles', {
    method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify({ id: user.id, identifiant: id8, nom, role: 'vendeur', site: '' }),
  });
  await c.sb('/rest/v1/tc_acces', {
    method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify({ user_id: user.id, role, sites }),
  });
  return { id: user.id, identifiant: id8, password: pwd, nom, role, sites };
}


// ====================================================================
//  Mail du vendredi : chaque vendeur reçoit ses VO facturés depuis le 1er du mois
//  Variables Cloudflare : BREVO_API_KEY (secrète), MAIL_FROM, MAIL_FROM_NAME,
//  MAIL_ACTIF = oui (sinon rien ne part), MAIL_TEST = une adresse (tous les mails y partent, pour tester)
// ====================================================================
const esc = v => String(v == null ? '' : v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const eur = v => (Math.round(Number(v) || 0)).toLocaleString('fr-FR').replace(/ | /g, ' ') + ' €';
const MOIS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
function parisNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', weekday: 'short', hour12: false })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, wd: p.weekday };
}
function mailHtml(site, vend, rows, y, m, d, open = []) {
  const fin = r => r.fi || r.loa || r.lld;
  const nf = rows.filter(fin).length, ip = rows.length ? Math.round(100 * nf / rows.length) : 0;
  const tm = rows.reduce((a, r) => a + (Number(r.marge_vendeur) || 0), 0);
  const fd = s => s ? s.slice(8, 10) + '/' + s.slice(5, 7) : '';
  const td = 'padding:7px 10px;border-bottom:1px solid #e6e9ef;font-size:13px';
  return `<div style="font-family:Arial,Helvetica,sans-serif;color:#0e1a2b;max-width:760px">
  <p style="font-size:14px">Bonjour ${esc(vend)},</p>
  <p style="font-size:15px;font-weight:bold;color:#2f8a52;margin:18px 0 4px">VO facturés du mois</p><p style="font-size:14px;margin-top:0">Voici tes VO facturés du 1er au ${d} ${MOIS[m - 1]} ${y} sur <b>${esc(site)}</b> :</p>
  <table style="border-collapse:collapse;margin:10px 0 14px"><tr>
    <td style="padding:10px 18px;background:#e6f4ea;border:1px solid #c7e6d0;border-radius:8px;text-align:center"><div style="font-size:11px;color:#2f6b45;text-transform:uppercase;letter-spacing:.08em">VO facturés</div><div style="font-size:22px;font-weight:bold">${rows.length}</div></td><td style="width:10px"></td>
    <td style="padding:10px 18px;background:#e6f4ea;border:1px solid #c7e6d0;border-radius:8px;text-align:center"><div style="font-size:11px;color:#2f6b45;text-transform:uppercase;letter-spacing:.08em">Financés</div><div style="font-size:22px;font-weight:bold">${nf}</div></td><td style="width:10px"></td>
    <td style="padding:10px 18px;background:#e6f4ea;border:1px solid #c7e6d0;border-radius:8px;text-align:center"><div style="font-size:11px;color:#2f6b45;text-transform:uppercase;letter-spacing:.08em">IP FI</div><div style="font-size:22px;font-weight:bold;color:${ip >= 40 ? '#1e7a45' : '#b8352a'}">${ip} %</div></td><td style="width:10px"></td>
    <td style="padding:10px 18px;background:#e6f4ea;border:1px solid #c7e6d0;border-radius:8px;text-align:center"><div style="font-size:11px;color:#2f6b45;text-transform:uppercase;letter-spacing:.08em">Marge vendeur</div><div style="font-size:22px;font-weight:bold;color:${tm < 0 ? '#b8352a' : '#0e1a2b'}">${eur(tm)}</div></td></tr></table>
  ${rows.length ? `<table style="border-collapse:collapse;width:100%"><tr style="background:#3f9a62;color:#fff">${['Facture', 'Immat', 'Modèle', 'Client', 'Marge vendeur', 'Financement'].map(h => `<th style="padding:8px 10px;font-size:12px;text-align:left">${h}</th>`).join('')}</tr>
    ${rows.map(r => `<tr><td style="${td}">${fd(r.date_fact)}</td><td style="${td}">${esc(r.immat)}</td><td style="${td}">${esc([r.marque, r.modele].filter(Boolean).join(' '))}</td><td style="${td}">${esc(r.client)}</td><td style="${td};text-align:right;color:${Number(r.marge_vendeur) < 0 ? '#b8352a' : '#0e1a2b'}">${r.marge_vendeur == null ? '' : eur(r.marge_vendeur)}</td><td style="${td}">${fin(r) ? esc([r.fi ? 'Crédit' : '', r.loa ? 'LOA' : '', r.lld ? 'LLD' : ''].filter(Boolean).join(' / ') + (r.organisme ? ' · ' + r.organisme : '')) : 'Non'}</td></tr>`).join('')}</table>`
    : '<p style="font-size:14px">Aucun VO facturé pour le moment ce mois-ci.</p>'}
  <p style="font-size:15px;font-weight:bold;color:#d9731c;margin:26px 0 6px">Portefeuille restant à facturer : ${open.length} VO</p>
  ${open.length ? `<table style="border-collapse:collapse;width:100%"><tr style="background:#e8892f;color:#fff">${['Commande', 'Depuis', 'Immat', 'Modèle', 'Client', 'Marge prév.', 'Financement'].map(h => `<th style="padding:8px 10px;font-size:12px;text-align:left">${h}</th>`).join('')}</tr>
    ${open.map(r => { const j = Math.max(0, Math.round((Date.UTC(y, m - 1, d) - Date.parse(r.date_cde)) / 864e5)); return `<tr><td style="${td}">${fd(r.date_cde)}</td><td style="${td};color:${j > 30 ? '#b8352a' : '#0e1a2b'};font-weight:${j > 30 ? 'bold' : 'normal'}">${j} j</td><td style="${td}">${esc(r.immat)}</td><td style="${td}">${esc([r.marque, r.modele].filter(Boolean).join(' '))}</td><td style="${td}">${esc(r.client)}</td><td style="${td};text-align:right">${r.marge_prev == null ? '' : eur(r.marge_prev)}</td><td style="${td}">${fin(r) ? esc([r.fi ? 'Crédit' : '', r.loa ? 'LOA' : '', r.lld ? 'LLD' : ''].filter(Boolean).join(' / ') + (r.organisme ? ' · ' + r.organisme : '')) : 'Non'}</td></tr>`; }).join('')}</table>`
    : '<p style="font-size:14px">Aucune commande en attente de facturation.</p>'}
  <p style="font-size:12px;color:#5b6678;margin-top:18px">Une erreur ? Signale-la à ton chef des ventes ou ton assistante pour correction dans le Tableau des commandes VO.</p></div>`;
}
// Journal des envois automatiques (table tc_log, site « __mail ») : visible dans Administration
async function mailLog(env, resume, detail) {
  try { await client(env).sb('/rest/v1/tc_log', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ site: '__mail', action: 'mail-auto', resume, apres: detail || null }) }); } catch (e) {}
}
async function sendMail(env, to, subject, html) {
  if (!env.BREVO_API_KEY) throw fail('Variable BREVO_API_KEY manquante dans Cloudflare', 500);
  if (!env.MAIL_FROM) throw fail('Variable MAIL_FROM manquante dans Cloudflare', 500);
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST', headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ sender: { email: env.MAIL_FROM, name: env.MAIL_FROM_NAME || 'VO Plaque EP' }, to: [{ email: to }], subject, htmlContent: html }),
  });
  if (!res.ok) throw fail('Brevo : ' + (await res.text()).slice(0, 300), 502);
}
// forceTo : en test, tous les mails partent à cette adresse
async function mailJob(env, forceTo, only) {   // only = 'site|VENDEUR' : test pour un seul vendeur
  const c = client(env), t = parisNow();
  const from = `${t.y}-${String(t.m).padStart(2, '0')}-01`, to = `${t.y}-${String(t.m).padStart(2, '0')}-${String(t.d).padStart(2, '0')}`;
  const [rows, openRows, params, sites] = await Promise.all([
    c.sb(`/rest/v1/tc_commandes?select=site,vendeur,date_fact,immat,marque,modele,client,marge_vendeur,fi,loa,lld,organisme,annulation&date_fact=gte.${from}&date_fact=lte.${to}&order=date_fact`),
    // portefeuille restant à facturer : toutes les commandes non facturées et non annulées (depuis le 1er janvier de l'année précédente)
    c.sb(`/rest/v1/tc_commandes?select=site,vendeur,date_cde,immat,marque,modele,client,marge_prev,fi,loa,lld,organisme,annulation&date_fact=is.null&date_cde=gte.${t.y - 1}-01-01&order=date_cde`),
    c.sb('/rest/v1/tc_params?select=site,emails'),
    c.sb('/rest/v1/tc_sites?select=slug,label'),
  ]);
  const lab = Object.fromEntries(sites.map(s => [s.slug, s.label]));
  const by = {};
  rows.filter(r => !r.annulation).forEach(r => { const v = String(r.vendeur || '').trim().toUpperCase(); if (v) (by[r.site + '|' + v] || (by[r.site + '|' + v] = [])).push(r); });
  const op = {};
  openRows.filter(r => !r.annulation).forEach(r => { const v = String(r.vendeur || '').trim().toUpperCase(); if (v) (op[r.site + '|' + v] || (op[r.site + '|' + v] = [])).push(r); });
  const sent = [], skipped = [];
  for (const p of params) {
    for (const [vend, email] of Object.entries(p.emails || {})) {
      if (!email || !/@/.test(email)) continue;
      if (only && only !== p.site + '|' + vend) continue;
      const list = by[p.site + '|' + vend] || [];
      const dest = forceTo || email;
      const subject = `${forceTo ? '[TEST → ' + email + '] ' : ''}Tes VO facturés · ${MOIS[t.m - 1]} ${t.y} · ${lab[p.site] || p.site}`;
      try { await sendMail(env, dest, subject, mailHtml(lab[p.site] || p.site, vend, list, t.y, t.m, t.d, op[p.site + '|' + vend] || [])); sent.push(`${vend} (${lab[p.site] || p.site}) → ${dest}`); }
      catch (e) { skipped.push(`${vend} : ${e.message}`); }
    }
  }
  return { sent, skipped };
}

async function adminPost({ request, env }) {
  const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  try {
    const c = client(env);
    c.anonOrService = env.SUPABASE_ANON_KEY || env.SUPABASE_SERVICE_ROLE_KEY;
    const me = await checkAdmin(request, c);
    const b = await request.json().catch(() => ({}));
    let out;
    if (b.action === 'create') {
      out = await createOne(c, b);
    } else if (b.action === 'reset') {
      if (!b.id) throw fail('Compte manquant', 400);
      const pwd = password();
      await c.sb('/auth/v1/admin/users/' + encodeURIComponent(b.id), { method: 'PUT', body: JSON.stringify({ password: pwd }) });
      out = { password: pwd };
    } else if (b.action === 'delete') {
      if (!b.id) throw fail('Compte manquant', 400);
      if (b.id === me.id) throw fail('Vous ne pouvez pas supprimer votre propre compte', 400);
      await c.sb('/auth/v1/admin/users/' + encodeURIComponent(b.id), { method: 'DELETE' });
      out = { ok: true };
    } else if (b.action === 'mailstatus') {
      const logs = await client(env).sb('/rest/v1/tc_log?select=at,resume&site=eq.__mail&order=at.desc&limit=5');
      out = { actif: String(env.MAIL_ACTIF || '').trim().toLowerCase() === 'oui', brevo: !!env.BREVO_API_KEY, from: env.MAIL_FROM || '', logs };
    } else if (b.action === 'mailtest') {
      const dest = String(b.to || '').trim();
      if (!/@/.test(dest)) throw fail('Adresse de test invalide', 400);
      out = await mailJob(env, dest, b.only || null);
    } else {
      throw fail('Action inconnue', 400);
    }
    return new Response(JSON.stringify(out), { headers: h });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message || 'Erreur' }), { status: e.status || 500, headers: h });
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/api/config' && request.method === 'GET') return configGet({ request, env });
    if (path === '/api/admin' && request.method === 'POST') return adminPost({ request, env });
    if (path.startsWith('/api/')) return new Response('{"error":"Introuvable"}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    return env.ASSETS.fetch(request);
  },
  // Tâche planifiée (wrangler.jsonc → triggers) : le vendredi à 17 h, heure de Paris
  async scheduled(event, env, ctx) {
    const t = parisNow();
    if (!/^ven/i.test(t.wd) || t.h !== 17) return;   // deux créneaux UTC (heure d'été / d'hiver), un seul passe
    if (String(env.MAIL_ACTIF || '').trim().toLowerCase() !== 'oui') { ctx.waitUntil(mailLog(env, 'Envoi automatique non fait : MAIL_ACTIF n\'est pas à « oui »')); return; }
    ctx.waitUntil(mailJob(env, env.MAIL_TEST || null).then(r => mailLog(env, `Envoi automatique : ${r.sent.length} mail(s) envoyé(s)${r.skipped.length ? ', ' + r.skipped.length + ' erreur(s)' : ''}`, r))
      .catch(e => mailLog(env, 'Envoi automatique en erreur : ' + e.message)));
  },
};
