// Service du sondage NapVote (Cloudflare Worker + D1), version multi-scrutins.
// POST /vote    {device, dept, token?, votes:[{scope, choice}]}   -> { ok:true, saved:n }
// POST /results {scopes:[...], dept?, t?, raw?}                   -> { scopes:{scope:{total, choices:{choix:n}}}, depts }  (cache mémoire 60 s ; 15 s si raw)
//   raw:true = décompte vérifié de l'heure + voix reçues depuis (fresh = nouvelles réponses, pas encore examinées) ; asof = heure de la dernière vérification.
const DEPTS = ["Artibonite", "Centre", "Grand'Anse", "Nippes", "Nord", "Nord-Est", "Nord-Ouest", "Ouest", "Sud", "Sud-Est"];
const FIXED = ["~aucun", "~indecis", "~abstention"];
const MAX_SCOPES = 12;
const maxChoices = (scope) => (scope.startsWith("sen|") ? 3 : 1);
let optCache = { at: 0, keys: null, scopes: null };
const TTL_MS = 60 * 1000, FRESH_MS = 3 * 1000;  // durée du cache des résultats ; délai minimal après un vote
const RAW_TTL_MS = 15 * 1000;                    // cache des voix en direct (raw:true) : les compteurs sont minuscules (≈ 270 lignes pour la présidentielle), jamais la table des bulletins
const memo = new Map();                          // « scrutin\u0001département » -> { at, v }
let deptsMemo = { at: 0, v: null };

const enc = new TextEncoder();
async function sha256(s) {
  const b = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
// Signature technique grossière (navigateur, système, écran arrondi, fuseau, langue) : ne sert qu'à repérer les envois en masse.
function coarseUA(ua) {
  const b = /(Edg|OPR|SamsungBrowser|Firefox|FBAN|FBAV|Instagram|Chrome|Safari)\/?(\d+)?/.exec(ua || "");
  const o = /(Android)\s(\d+)|(iPhone OS|CPU OS)\s(\d+)|(Windows)|(Mac OS X)|(Linux)/.exec(ua || "");
  return (b ? b[1] + (b[2] || "") : "?") + "|" + (o ? (o[1] || o[3] || o[5] || o[6] || o[7]) + (o[2] || o[4] || "") : "?");
}
// Réseaux d'hébergement : deux classes.
//  - « dur » : centres de données et hébergeurs de serveurs. Aucun électeur ne vote depuis un serveur : envoi refusé (désactivable avec BLOCK_HOSTING = "0").
//  - « doux » : VPN grand public, relais privés (Cloudflare WARP, iCloud Private Relay via Cloudflare/Akamai/Fastly), proxys d'entreprise. De vraies personnes les utilisent :
//    l'envoi est ACCEPTÉ et compté à part (blocked_daily, codes négatifs) ; ce sont la détection de vagues et le retrait après coup qui protègent les résultats.
//    SOFT_NETS = "0" rétablit l'ancien refus ; SOFT_HOURLY_MAX > 0 plafonne les nouveaux appareils par heure et par opérateur doux.
const HARD_NET = /host|data ?cent|server|vps|\bcolo\b|colocation|hetzner|\bovh|digitalocean|linode|vultr|choopa|amazon|\baws\b|google cloud|microsoft|azure|oracle|alibaba|tencent|m247|datacamp|packethub|gthost|globaltelehost|leaseweb|contabo|ionos|scaleway|quadranet|frantech|buyvm|psychz|latitude|kamatera|clouvider|serverius|zenlayer|hurricane electric|eventure|ucloud|ipxo|ddos|stormycloud|gigahost|tor servers|connected cloud/i;
const SOFT_NET = /vpn|proxy|relay|cloudflare|akamai|fastly|zscaler|google llc|private customer|cdn|anycast|nordvpn|expressvpn|surfshark|proton|mullvad|windscribe|private ?internet|london trust|kape technologies|cyberghost|ipvanish|mudhook|tunnelbear|vyprvpn|hotspot ?shield|anchorfree|psiphon|tefincom/i;
const netClass = (org) => (!org ? "" : HARD_NET.test(org) ? "dur" : SOFT_NET.test(org) ? "doux" : "");
const isoWeek = (d) => Math.floor(d.getTime() / (7 * 86400000));
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

function corsHeaders(req, env) {
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const origin = req.headers.get("Origin") || "";
  const ok = allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : allowed[0] || "",
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}
function json(data, cors, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}

async function options(env) {
  if (optCache.keys && Date.now() - optCache.at < 10 * 60 * 1000) return optCache;
  try {
    const r = await fetch(env.OPTIONS_URL, { cf: { cacheTtl: 300 } });
    if (r.ok) {
      const j = await r.json();
      const keys = new Set(j.keys), scopes = new Set(j.keys.map((k) => k.slice(0, k.lastIndexOf("|"))));
      optCache = { at: Date.now(), keys, scopes };
      return optCache;
    }
  } catch (e) { /* on garde la dernière liste connue */ }
  if (optCache.keys) return optCache;
  throw new HttpError(503, "liste des choix indisponible");
}

async function turnstile(env, token, ip, ctx) {  // renvoie null si l'anti-robot échoue, sinon le détail de la vérification (action, cdata) ; ctx.detail garde la cause du refus
  if (!env.TURNSTILE_SECRET) return {};
  if (!token) { if (ctx) ctx.detail = "robot:absent"; return null; }
  const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token, remoteip: ip || "" });
  let j;
  try { j = await (await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body })).json(); }
  catch (e) { throw new HttpError(503, "verification indisponible"); }  // Cloudflare injoignable : pas un refus de l'électeur, il peut réessayer
  if (j.success) return j;
  if (ctx) ctx.detail = ("robot:" + ((j["error-codes"] || []).join(",") || "refuse")).slice(0, 40);  // ex. timeout-or-duplicate = jeton expiré ou déjà utilisé
  return null;
}

// Défi signé : le site demande un jeton (/challenge) avant d'envoyer. Il lie l'envoi à l'appareil et impose un délai minimum depuis l'ouverture de la page.
const CH_MIN_MS = 5000, CH_MAX_MS = 30 * 60 * 1000;
async function hmacHex(env, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode("ch|" + env.SALT), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return [...new Uint8Array(sig)].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 40);
}
async function challenge(req, env) {
  if (!env.SALT) throw new HttpError(500, "service mal configuré");
  let b; try { b = await req.json(); } catch (e) { throw new HttpError(400, "requête invalide"); }
  const device = String(b.device || "");
  if (!/^[A-Za-z0-9-]{16,64}$/.test(device)) throw new HttpError(400, "appareil invalide");
  const t = Date.now(), n = [...crypto.getRandomValues(new Uint8Array(8))].map((x) => x.toString(16).padStart(2, "0")).join("");
  return { t, n, s: await hmacHex(env, device + "|" + t + "|" + n), min: CH_MIN_MS };
}
async function checkChallenge(env, device, ch) {  // lève une erreur « defi » (à refaire) ou « defi_tot » (trop rapide)
  if (!ch || typeof ch !== "object") throw new HttpError(400, "defi");
  const t = Number(ch.t), n = String(ch.n || ""), s = String(ch.s || "");
  if (!Number.isFinite(t) || !/^[0-9a-f]{16}$/.test(n) || !/^[0-9a-f]{40}$/.test(s)) throw new HttpError(400, "defi");
  if (s !== (await hmacHex(env, device + "|" + t + "|" + n))) throw new HttpError(400, "defi");
  const age = Date.now() - t;
  if (age > CH_MAX_MS || age < 0) throw new HttpError(400, "defi");
  if (age < CH_MIN_MS) throw new HttpError(400, "defi_tot");
  try { await env.DB.prepare("INSERT INTO challenge_used(n,t) VALUES(?,?)").bind(n, t).run(); }  // un jeton ne sert qu'une fois
  catch (e) { throw new HttpError(400, "defi"); }
}

// Envois refusés : on enregistre le candidat visé (président seulement) avec la raison, pour mesurer où va la manipulation même quand elle est bloquée.
async function recordAttempt(env, req, ctx, reason) {
  const cf = req.cf || {}, ip = req.headers.get("CF-Connecting-IP") || "";
  const net = (await sha256(ip + "|" + isoWeek(new Date()) + "|" + env.SALT)).slice(0, 16);
  const pres = (ctx.clean.find((x) => x[0] === "pres") || [])[1] || "";
  await env.DB.prepare("INSERT INTO attempts(t,reason,asn,country,net,pres,dept,scopes) VALUES(?,?,?,?,?,?,?,?)").bind(Math.floor(Date.now() / 1000), String(reason).slice(0, 40), Number(cf.asn) || 0, String(cf.country || "").slice(0, 4), net, pres, ctx.dept || "", new Set(ctx.clean.map((x) => x[0])).size).run();
}
async function vote(req, env) {
  const ctx = {};
  try { return await voteInner(req, env, ctx); }
  catch (e) {
    if (e instanceof HttpError && ctx.clean && [400, 403, 409, 429].includes(e.status)) { try { await recordAttempt(env, req, ctx, ctx.detail || e.message); } catch (x) { /* la statistique ne doit jamais gêner le refus */ } }
    throw e;
  }
}
async function voteInner(req, env, ctx) {
  if (!env.SALT) throw new HttpError(500, "service mal configuré");
  if (await maintenance(env)) throw new HttpError(503, "maintenance");
  let b;
  try { b = await req.json(); } catch (e) { throw new HttpError(400, "requête invalide"); }
  const device = String(b.device || ""), dept = String(b.dept || "");
  if (!/^[A-Za-z0-9-]{16,64}$/.test(device)) throw new HttpError(400, "appareil invalide");
  if (dept && !DEPTS.includes(dept)) throw new HttpError(400, "département invalide");
  const votes = Array.isArray(b.votes) ? b.votes : [];
  if (!votes.length || votes.length > MAX_SCOPES) throw new HttpError(400, "votes invalides");
  const opt = await options(env), seen = new Set(), clean = [];
  for (const v of votes) {
    const scope = String(v.scope || "");
    const list = (Array.isArray(v.choices) ? v.choices : [v.choice]).map((x) => String(x || ""));
    if (seen.has(scope) || !opt.scopes.has(scope)) throw new HttpError(400, "scrutin invalide");
    if (!list.length || list.length > maxChoices(scope) || new Set(list).size !== list.length) throw new HttpError(400, "nombre de choix invalide");
    for (const choice of list) if (!(FIXED.includes(choice) || opt.keys.has(scope + "|" + choice))) throw new HttpError(400, "choix invalide");
    if (list.some((c) => FIXED.includes(c)) && list.length > 1) throw new HttpError(400, "choix incompatibles");
    seen.add(scope); for (const c of list) clean.push([scope, c]);
  }
  ctx.clean = clean; ctx.dept = dept;
  const ip = req.headers.get("CF-Connecting-IP") || "";
  const cfx = req.cf || {};
  if (env.VOTE_HOST && new URL(req.url).hostname !== env.VOTE_HOST) throw new HttpError(403, "hote");  // on force le passage par l'adresse protégée
  const nclass = netClass(cfx.asOrganization), asnNum = Number(cfx.asn) || 0, today = new Date().toISOString().slice(0, 10);
  const noteBD = async (code, label) => { try { await env.DB.prepare("INSERT INTO blocked_daily(day,asn,org,n) VALUES(?,?,?,1) ON CONFLICT(day,asn) DO UPDATE SET n = n + 1").bind(today, code, label.slice(0, 60)).run(); } catch (e) { /* la statistique ne doit jamais gêner l'envoi */ } };
  if (nclass === "dur" || (nclass === "doux" && env.SOFT_NETS === "0")) {
    if ((env.BLOCK_HOSTING || "1") !== "0") {  // on compte les refus par opérateur, pour surveiller les faux positifs
      await noteBD(asnNum, String(cfx.asOrganization));
      throw new HttpError(403, "reseau");
    }
  } else if (nclass === "doux") {
    await noteBD(-asnNum, "ACCEPTÉ réseau doux : " + String(cfx.asOrganization));  // accepté, compté à part
  }
  const ts = await turnstile(env, b.token, ip, ctx);
  if (!ts) throw new HttpError(403, "vérification anti-robot refusée");
  const chMode = env.REQUIRE_CHALLENGE || "0";
  if (chMode === "1") {
    if (env.TURNSTILE_SECRET && (ts.cdata !== device || (ts.action && ts.action !== "vote"))) throw new HttpError(403, "vérification anti-robot refusée");  // jeton lié à cet appareil
    await checkChallenge(env, device, b.ch);
  } else if (chMode === "2") {
    // mode d'observation : on vérifie et on compte (table blocked_daily, numéros négatifs), sans jamais refuser
    const note = async (code, label) => { try { await env.DB.prepare("INSERT INTO blocked_daily(day,asn,org,n) VALUES(?,?,?,1) ON CONFLICT(day,asn) DO UPDATE SET n = n + 1").bind(new Date().toISOString().slice(0, 10), code, label).run(); } catch (e) { /* ignoré */ } };
    if (env.TURNSTILE_SECRET && (ts.cdata !== device || (ts.action && ts.action !== "vote"))) await note(-1, "OBSERVATION défi : jeton Turnstile non lié à l'appareil");
    try { await checkChallenge(env, device, b.ch); await note(-9, "OBSERVATION défi : valide"); }
    catch (e) { await note(e.message === "defi_tot" ? -3 : -2, e.message === "defi_tot" ? "OBSERVATION défi : envoi trop rapide" : "OBSERVATION défi : absent ou invalide"); }
  }

  const now = Math.floor(Date.now() / 1000), day = new Date().toISOString().slice(0, 10);
  const rk = await sha256(ip + "|" + day + "|" + env.SALT);
  // Deux plafonds par réseau et par jour : les NOUVEAUX appareils (RATE_LIMIT, la vraie mesure d'un envoi en masse) et l'ensemble des envois, modifications comprises (RATE_LIMIT_ALL).
  // Une famille, un cybercafé ou un opérateur mobile partagé qui corrige son choix ne consomme donc plus le plafond des nouveaux appareils.
  const limit = parseInt(env.RATE_LIMIT || "100", 10), limitAll = parseInt(env.RATE_LIMIT_ALL || "400", 10);
  if (Math.random() < 0.02) await env.DB.prepare("DELETE FROM rl WHERE day < ?").bind(day).run();  // purge des jours passés, de temps en temps
  const row = await env.DB.prepare("INSERT INTO rl(k,n,day) VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET n=n+1 RETURNING n").bind(rk, day).first();
  if (row && row.n > limitAll) throw new HttpError(429, "trop de votes depuis ce réseau aujourd'hui");

  const dh = await sha256(device + "|" + env.SALT), scopesArr = [...seen];
  const sig = /^[\w\/|.+ -]{0,80}$/.test(String(b.sig || "")) ? String(b.sig || "") : "";
  const dayDate = new Date(), cl = await sha256([ip, sig, coarseUA(req.headers.get("User-Agent")), env.SALT, isoWeek(dayDate)].join("|"));
  const clMax = parseInt(env.CLUSTER_MAX || "0", 10);
  // Empreinte du navigateur calculée par la page (web seulement) : on ne garde qu'un code mélangé à un secret et à la semaine, 8 jours, sans lien avec les bulletins.
  // Empreinte du MATÉRIEL (écran, processeur graphique, cœurs, fuseau : identique d'un navigateur à l'autre sur un même appareil), croisée avec le réseau et le jour : mesure seulement.
  const hwRaw = /^[0-9a-f]{64}$/.test(String(b.hw || "")) ? String(b.hw) : "";
  const hwk = hwRaw ? await sha256([hwRaw, ip, env.SALT, day].join("|")) : "";
  const fpRaw = /^[0-9a-f]{64}$/.test(String(b.fp || "")) ? String(b.fp) : "";
  const fpk = fpRaw ? await sha256([fpRaw, env.SALT, isoWeek(dayDate)].join("|")) : "", fpMax = parseInt(env.FP_MAX || "0", 10);
  // anciens choix de cet appareil (quelques lignes) : on les retire des totaux avant d'ajouter les nouveaux
  const prev = (await env.DB.prepare("SELECT scope, choice, dept FROM ballots WHERE device=? AND scope IN (" + scopesArr.map(() => "?").join(",") + ")").bind(dh, ...scopesArr).all()).results || [];
  let isNew = false;
  if (!prev.length) {
    isNew = !(await env.DB.prepare("SELECT 1 AS x FROM ballots WHERE device=? LIMIT 1").bind(dh).first());
    // Après la remise à zéro du 17 novembre 2026, un appareil qui revote n'est pas un « nouvel appareil » : il figure dans l'archive de la première édition (ballots_ed1).
    if (isNew) { try { isNew = !(await env.DB.prepare("SELECT 1 AS x FROM ballots_ed1 WHERE device=? LIMIT 1").bind(dh).first()); } catch (e) { /* pas d'archive : rien à vérifier */ } }
  }
  if (isNew) {
    const rn = await env.DB.prepare("INSERT INTO rl(k,n,day) VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET n=n+1 RETURNING n").bind(rk + "|n", day).first();
    if (rn && rn.n > limit) throw new HttpError(429, "trop de votes depuis ce réseau aujourd'hui");
  } else if (row && row.n > limit) await noteBD(-30, "OBSERVATION limite : modification acceptée (l'ancienne règle la refusait)");
  const grp = await env.DB.prepare("SELECT new_dev, sends FROM cluster WHERE k=? AND day=?").bind(cl, day).first();
  if (isNew && nclass === "doux") {  // plafond facultatif de nouveaux appareils par heure pour un opérateur « doux » (0 = aucun plafond, détection seulement)
    const sm = parseInt(env.SOFT_HOURLY_MAX || "0", 10);
    if (sm > 0) { const r = await env.DB.prepare("SELECT SUM(new_dev) AS n FROM asn_hour WHERE hour=? AND asn=?").bind(new Date().toISOString().slice(0, 13), asnNum).first(); if (r && r.n >= sm) throw new HttpError(429, "trop de nouveaux appareils depuis ce reseau cette heure"); }
  }
  if (isNew && clMax > 0 && grp && grp.new_dev >= clMax) throw new HttpError(429, "trop de nouveaux appareils depuis ce réseau aujourd'hui");
  if (isNew && fpk && fpMax > 0) {  // trop de nouveaux appareils créés sur le même navigateur cette semaine
    const f = await env.DB.prepare("SELECT new_dev FROM fp_week WHERE k=? AND week=?").bind(fpk, isoWeek(dayDate)).first();
    if (f && f.new_dev >= fpMax) throw new HttpError(429, "empreinte");
  }
  const stmts = [];
  const decC = env.DB.prepare("UPDATE tally SET n = n - 1 WHERE scope=? AND dept=? AND choice=?");
  const decT = env.DB.prepare("UPDATE tally_tot SET n = n - 1 WHERE scope=? AND dept=?");
  const doneT = new Set();
  for (const r of prev) {
    stmts.push(decC.bind(r.scope, r.dept, r.choice));
    if (!doneT.has(r.scope)) { doneT.add(r.scope); stmts.push(decT.bind(r.scope, r.dept)); }
  }
  const del = env.DB.prepare("DELETE FROM ballots WHERE device=? AND scope=?");
  const ins = env.DB.prepare("INSERT INTO ballots(device,scope,choice,dept,created,updated) VALUES(?,?,?,?,?,?)");
  const incC = env.DB.prepare("INSERT INTO tally(scope,dept,choice,n) VALUES(?,?,?,1) ON CONFLICT(scope,dept,choice) DO UPDATE SET n = n + 1");
  const incT = env.DB.prepare("INSERT INTO tally_tot(scope,dept,n) VALUES(?,?,1) ON CONFLICT(scope,dept) DO UPDATE SET n = n + 1");
  for (const sc of scopesArr) stmts.push(del.bind(dh, sc), incT.bind(sc, dept));
  for (const [scope, choice] of clean) stmts.push(ins.bind(dh, scope, choice, dept, now, now), incC.bind(scope, dept, choice));
  // statistique anonyme : pays et région approximatifs de la requête (jamais l'adresse IP)
  const cf = req.cf || {}, country = String(cf.country || "").slice(0, 8), region = String(cf.region || "").slice(0, 60);
  stmts.push(env.DB.prepare("INSERT INTO geo_daily(day,country,region,dept,n) VALUES(?,?,?,?,1) ON CONFLICT(day,country,region,dept) DO UPDATE SET n = n + 1").bind(day, country, region, dept));
  // Répartition des choix (président, sénateur, député) par groupe, seulement à partir du TRACK-ième envoi du jour : les petits groupes ne laissent aucune trace de leurs choix.
  const track = parseInt(env.CLUSTER_TRACK || "10", 10);
  if (grp && grp.sends + 1 >= track) {
    const incG = env.DB.prepare("INSERT INTO group_choice(k,day,scope,dept,choice,n) VALUES(?,?,?,?,?,1) ON CONFLICT(k,day,scope,dept,choice) DO UPDATE SET n = n + 1");
    for (const [scope, choice] of clean) if (scope === "pres" || scope.startsWith("sen|") || scope.startsWith("dep|")) stmts.push(incG.bind(cl, day, scope, dept, choice));
  }
  if (fpk) stmts.push(env.DB.prepare("INSERT INTO fp_week(k,week,new_dev,sends) VALUES(?,?,?,1) ON CONFLICT(k,week) DO UPDATE SET new_dev = new_dev + excluded.new_dev, sends = sends + 1").bind(fpk, isoWeek(dayDate), isNew ? 1 : 0));
  if (hwk) {
    stmts.push(env.DB.prepare("INSERT INTO hw_day(k,day,new_dev,sends) VALUES(?,?,?,1) ON CONFLICT(k,day) DO UPDATE SET new_dev = new_dev + excluded.new_dev, sends = sends + 1").bind(hwk, day, isNew ? 1 : 0));
    if (fpk) stmts.push(env.DB.prepare("INSERT OR IGNORE INTO hw_fp(k,day,fpk) VALUES(?,?,?)").bind(hwk, day, fpk));  // navigateurs différents vus sur ce matériel et ce réseau
  }
  // Dossier de preuves de l'envoi (14 jours) : sert à calculer, après coup et de la même façon pour tous les candidats, un score de suspicion par bulletin.
  // Tout est mélangé à un secret : ni adresse, ni identifiant en clair. Voir le tableau « evidence » du schéma.
  {
    const wk = isoWeek(dayDate), h16 = async (x) => (await sha256(x + "|" + env.SALT)).slice(0, 16), hd = req.headers;
    const ua = hd.get("User-Agent") || "", chAge = (b.ch && Number(b.ch.t)) ? Date.now() - Number(b.ch.t) : 0, tsAge = ts && ts.challenge_ts ? Date.now() - Date.parse(ts.challenge_ts) : 0;
    const hdr = ["Sec-Fetch-Site", "Sec-Fetch-Mode", "Sec-Fetch-Dest", "Sec-CH-UA", "Accept-Language", "Origin", "Referer", "Accept-Encoding"].reduce((a, k, i) => a | (hd.get(k) ? 1 << i : 0), 0);
    const sgIn = b.sg && typeof b.sg === "object" ? b.sg : {}, sg = {};
    for (const k of ["o", "i", "p", "k", "s", "m", "f", "tr", "a", "n"]) { const v = Number(sgIn[k]); if (Number.isFinite(v)) sg[k] = Math.max(0, Math.min(1e9, Math.round(v))); }
    const presChoice = (clean.find((x) => x[0] === "pres") || [])[1] || "";
    stmts.push(env.DB.prepare("INSERT INTO evidence(t,dh,isnew,asn,country,region,colo,http,tls,rtt,net,fp,hw,ua,uah,lang,hdr,chal,tsage,scopes,pres,dept,sg,tech) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(
      Math.floor(Date.now() / 1000), dh, isNew ? 1 : 0, Number(cf.asn) || 0, String(cf.country || "").slice(0, 4), String(cf.region || "").slice(0, 30), String(cf.colo || "").slice(0, 6),
      String(cf.httpProtocol || "").slice(0, 10), String(cf.tlsVersion || "").slice(0, 10), Number(cf.clientTcpRtt) || 0,
      await h16(ip + "|" + wk), fpk ? fpk.slice(0, 16) : "", hwRaw ? await h16(hwRaw + "|" + wk) : "", coarseUA(ua), await h16(ua), String(hd.get("Accept-Language") || "").slice(0, 5),
      hdr, chAge, tsAge > 0 ? tsAge : 0, seen.size, presChoice, dept, JSON.stringify(sg).slice(0, 200), sig.slice(0, 80)));
  }
  const asn = Number(cf.asn) || 0, org = String(cf.asOrganization || "").slice(0, 60);
  // Suivi horaire par opérateur réseau et département déclaré ; les choix de président ne sont comptés que pour les opérateurs déjà actifs (ASN_TRACK envois dans la journée).
  const hour = new Date().toISOString().slice(0, 13), aTrack = parseInt(env.ASN_TRACK || "30", 10);
  const ad = await env.DB.prepare("SELECT sends FROM asn_daily WHERE day=? AND asn=?").bind(day, asn).first();
  stmts.push(env.DB.prepare("INSERT INTO asn_hour(hour,asn,org,dept,sends,new_dev) VALUES(?,?,?,?,1,?) ON CONFLICT(hour,asn,dept) DO UPDATE SET sends = sends + 1, new_dev = new_dev + excluded.new_dev").bind(hour, asn, org, dept, isNew ? 1 : 0));
  if (ad && ad.sends + 1 >= aTrack) {
    for (const [scope, choice] of clean) if (scope === "pres") stmts.push(env.DB.prepare("INSERT INTO asn_choice(hour,asn,dept,choice,n) VALUES(?,?,?,?,1) ON CONFLICT(hour,asn,dept,choice) DO UPDATE SET n = n + 1").bind(hour, asn, dept, choice));
  }
  stmts.push(env.DB.prepare("INSERT INTO cluster(k,day,new_dev,sends) VALUES(?,?,?,1) ON CONFLICT(k,day) DO UPDATE SET new_dev = new_dev + excluded.new_dev, sends = sends + 1").bind(cl, day, isNew ? 1 : 0));
  stmts.push(env.DB.prepare("INSERT INTO asn_daily(day,asn,org,sends,new_dev) VALUES(?,?,?,1,?) ON CONFLICT(day,asn) DO UPDATE SET sends = sends + 1, new_dev = new_dev + excluded.new_dev").bind(day, asn, org, isNew ? 1 : 0));
  if (Math.random() < 0.02) {  // purge : les signatures ne sont gardées que 7 jours
    const old7 = new Date(Date.now() - 8 * 86400000).toISOString().slice(0, 10), old60 = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
    stmts.push(env.DB.prepare("DELETE FROM attempts WHERE t < ?").bind(Math.floor(Date.now() / 1000) - 14 * 86400), env.DB.prepare("DELETE FROM evidence WHERE t < ?").bind(Math.floor(Date.now() / 1000) - 14 * 86400), env.DB.prepare("DELETE FROM hw_day WHERE day < ?").bind(old7), env.DB.prepare("DELETE FROM hw_fp WHERE day < ?").bind(old7), env.DB.prepare("DELETE FROM cluster WHERE day < ?").bind(old7), env.DB.prepare("DELETE FROM group_choice WHERE day < ?").bind(old7), env.DB.prepare("DELETE FROM asn_daily WHERE day < ?").bind(old60));
    const old14 = new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 13);
    // Les heures couvertes par une cellule retirée (excluded_cells) sont gardées : le retrait de l'excédent est recalculé à chaque affichage à partir de ces lignes, les purger ferait revenir les votes retirés.
    stmts.push(env.DB.prepare("DELETE FROM asn_hour WHERE hour < ? AND NOT EXISTS (SELECT 1 FROM excluded_cells e WHERE e.asn = asn_hour.asn AND asn_hour.hour >= e.hour_from AND asn_hour.hour <= e.hour_to)").bind(old14), env.DB.prepare("DELETE FROM asn_choice WHERE hour < ? AND NOT EXISTS (SELECT 1 FROM excluded_cells e WHERE e.asn = asn_choice.asn AND asn_choice.hour >= e.hour_from AND asn_choice.hour <= e.hour_to)").bind(old14));
    stmts.push(env.DB.prepare("DELETE FROM fp_week WHERE week < ?").bind(isoWeek(dayDate) - 1), env.DB.prepare("DELETE FROM challenge_used WHERE t < ?").bind(Date.now() - 86400000));
  }
  await env.DB.batch(stmts);
  for (const k of [...memo.keys()]) if (seen.has(k.split("\u0001")[0])) memo.delete(k);
  deptsMemo = { at: 0, v: null };
  return { ok: true, saved: seen.size, ed: await edition(env) };
}

// Instantané publié : les résultats affichés ne bougent qu'une fois par heure (tâche planifiée), pour ne pas offrir de retour immédiat à qui tenterait de les influencer.
let pubMemo = { at: 0, v: null };
async function publishedAt(env) {
  if (Date.now() - pubMemo.at < 30000) return pubMemo.v;
  let v = null;
  try { const r = await env.DB.prepare("SELECT v FROM pub_meta WHERE k='snap_at'").first(); v = r ? r.v : null; } catch (e) { /* table absente : résultats en direct */ }
  pubMemo = { at: Date.now(), v };
  return v;
}
// Édition du sondage : 1 au départ ; la remise à zéro du 17 novembre 2026 (poll/reset-edition-2.sql) la passe à 2. La page s'en sert pour faire revoter les appareils qui ont répondu avant.
let edMemo = { at: 0, v: 1 };
async function edition(env) {
  if (Date.now() - edMemo.at < 30000) return edMemo.v;
  let v = 1;
  try { const r = await env.DB.prepare("SELECT v FROM pub_meta WHERE k='edition'").first(); v = r ? Number(r.v) || 1 : 1; } catch (e) { /* table absente */ }
  edMemo = { at: Date.now(), v };
  return v;
}
// Maintenance : pub_meta.maintenance = '1' suspend les envois (réponse 503 « maintenance ») pendant une opération sur la base, par exemple la remise à zéro. Les résultats restent lisibles.
let mtMemo = { at: 0, v: false };
async function maintenance(env) {
  if (Date.now() - mtMemo.at < 4000) return mtMemo.v;
  let v = false;
  try { const r = await env.DB.prepare("SELECT v FROM pub_meta WHERE k='maintenance'").first(); v = !!r && r.v === "1"; } catch (e) { /* table absente */ }
  mtMemo = { at: Date.now(), v };
  return v;
}
let riskMemo = { at: 0, v: 0 };
async function riskRemoved(env) {  // bulletins de la présidentielle retirés après examen des preuves, comptés dans l'instantané publié
  if (Date.now() - riskMemo.at < 30000) return riskMemo.v;
  let v = 0;
  try { const r = await env.DB.prepare("SELECT v FROM pub_meta WHERE k='risk_pres'").first(); v = r ? Number(r.v) || 0 : 0; } catch (e) { /* table absente */ }
  riskMemo = { at: Date.now(), v };
  return v;
}
let locMemo = { at: 0, v: {} };
async function riskLocal(env) {  // bulletins retirés des scrutins locaux (nombre par scrutin), pour l'afficher
  if (Date.now() - locMemo.at < 30000) return locMemo.v;
  let v = {};
  try { const r = await env.DB.prepare("SELECT v FROM pub_meta WHERE k='risk_loc'").first(); v = r ? JSON.parse(r.v) || {} : {}; } catch (e) { /* table absente ou valeur illisible */ }
  locMemo = { at: Date.now(), v };
  return v;
}
let cutMemo = { at: 0, v: null };
async function publishedCut(env) {  // période de la présidentielle retirée des résultats (la plus récente), pour l'afficher
  if (Date.now() - cutMemo.at < 30000) return cutMemo.v;
  let v = null;
  try { const r = await env.DB.prepare("SELECT from_ts, to_ts FROM excluded_windows WHERE scope='pres' ORDER BY to_ts DESC LIMIT 1").first(); if (r) v = { from: new Date(r.from_ts * 1000).toISOString(), to: new Date(r.to_ts * 1000).toISOString() }; } catch (e) { /* table absente */ }
  cutMemo = { at: Date.now(), v };
  return v;
}
// Retrait des envois anormaux. Pour chaque cellule « opérateur réseau + heures + département » inscrite dans excluded_cells, on retire des résultats de la
// présidentielle seulement l'EXCÉDENT par rapport à ce que le département aurait donné (les électeurs ordinaires de la même cellule restent comptés),
// en ne gardant que les nouveaux appareils (les renvois ne sont pas des choix en plus). Aucun bulletin n'est modifié ni supprimé : le retrait se fait à l'affichage.
const EXCL_SQL = `WITH cell AS (
  SELECT a.hour, a.asn, a.dept, a.choice, a.n FROM asn_choice a
  WHERE a.hour <= COALESCE((SELECT v FROM pub_meta WHERE k = 'snap_hour'), '9999')
  AND NOT EXISTS (SELECT 1 FROM excluded_windows w WHERE w.scope = 'pres' AND CAST(strftime('%s', substr(a.hour, 1, 10) || ' ' || substr(a.hour, 12, 2) || ':00:00') AS INTEGER) >= w.from_ts AND CAST(strftime('%s', substr(a.hour, 1, 10) || ' ' || substr(a.hour, 12, 2) || ':00:00') AS INTEGER) + 3599 <= w.to_ts)
  AND EXISTS (SELECT 1 FROM excluded_cells e WHERE e.asn = a.asn AND a.hour >= e.hour_from AND a.hour <= e.hour_to AND (e.dept = '*' OR e.dept = a.dept))
), c AS (SELECT hour, asn, dept, SUM(n) AS t FROM cell GROUP BY hour, asn, dept),
cs AS (SELECT dept, choice, SUM(n) AS n FROM cell GROUP BY dept, choice),
base AS (SELECT t.dept, t.choice, MAX(0, t.n - COALESCE(cs.n, 0)) AS n FROM TALLY t LEFT JOIN cs ON cs.dept = t.dept AND cs.choice = t.choice WHERE t.scope = 'pres'),
nat AS (SELECT choice, n * 1.0 / NULLIF(SUM(n) OVER (), 0) AS p FROM (SELECT choice, SUM(n) AS n FROM base GROUP BY choice)),
moy AS (SELECT dept, choice, CASE WHEN SUM(n) OVER (PARTITION BY dept) >= 200 THEN n * 1.0 / SUM(n) OVER (PARTITION BY dept) END AS p FROM base)
SELECT cell.dept, cell.choice, SUM(MAX(0.0, cell.n - c.t * COALESCE(m.p, nt.p, 0)) * COALESCE(h.new_dev * 1.0 / NULLIF(h.sends, 0), 1.0)) AS x
FROM cell JOIN c ON c.hour = cell.hour AND c.asn = cell.asn AND c.dept = cell.dept
LEFT JOIN moy m ON m.dept = cell.dept AND m.choice = cell.choice
LEFT JOIN nat nt ON nt.choice = cell.choice
LEFT JOIN asn_hour h ON h.hour = cell.hour AND h.asn = cell.asn AND h.dept = cell.dept
GROUP BY cell.dept, cell.choice`;
let exclMemo = { at: 0, v: null, t: "" };
// Le calcul du retrait (EXCL_SQL) relit des centaines de milliers de lignes : il est fait UNE fois par publication (storeExcl) et rangé dans excl_pub ; l'affichage ne lit que ce petit tableau.
// Tant que la première publication n'a pas rempli excl_pub (pub_meta.excl_at absent), ou pour un autre tableau que tally_pub, on retombe sur le calcul direct.
async function loadExcl(env, maxAge, tallyTable) {
  if (exclMemo.v && exclMemo.t === tallyTable && Date.now() - exclMemo.at < maxAge) return exclMemo.v;
  const byChoice = new Map(), byDept = new Map();
  const add = (dept, choice, x) => { x = Math.round(x || 0); if (x <= 0) return; byChoice.set(dept + "\u0001" + choice, x); byDept.set(dept, (byDept.get(dept) || 0) + x); };
  try {
    let stored = false;
    if (tallyTable === "tally_pub") {
      const m = await env.DB.prepare("SELECT v FROM pub_meta WHERE k = 'excl_at'").first();
      if (m) { stored = true; for (const r of (await env.DB.prepare("SELECT dept, choice, x FROM excl_pub").all()).results || []) add(r.dept, r.choice, r.x); }
    }
    if (!stored) for (const r of (await env.DB.prepare(EXCL_SQL.replace("FROM TALLY t", "FROM " + tallyTable + " t")).all()).results || []) add(r.dept, r.choice, r.x);
  } catch (e) { /* table absente ou erreur : aucun retrait plutôt qu'un échec */ }
  exclMemo = { at: Date.now(), v: { byChoice, byDept }, t: tallyTable };
  return exclMemo.v;
}
async function storeExcl(env) {  // à lancer juste après publish() : le calcul lit tally_pub et l'heure de l'instantané
  const rows = ((await env.DB.prepare(EXCL_SQL.replace("FROM TALLY t", "FROM tally_pub t")).all()).results || [])
    .map((r) => ({ d: r.dept, c: r.choice, x: Math.round(r.x || 0) })).filter((r) => r.x > 0);
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS excl_pub (dept TEXT NOT NULL, choice TEXT NOT NULL, x INTEGER NOT NULL, PRIMARY KEY (dept, choice))"),
    env.DB.prepare("DELETE FROM excl_pub"),
    env.DB.prepare("INSERT INTO excl_pub(dept, choice, x) SELECT json_extract(value, '$.d'), json_extract(value, '$.c'), json_extract(value, '$.x') FROM json_each(?)").bind(JSON.stringify(rows)),
    env.DB.prepare("INSERT INTO pub_meta(k,v) VALUES('excl_at',?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(new Date().toISOString()),
  ]);
  exclMemo = { at: 0, v: null, t: "" };
}

async function results(req, env) {
  let b;
  try { b = await req.json(); } catch (e) { throw new HttpError(400, "requête invalide"); }
  const scopes = Array.isArray(b.scopes) ? b.scopes.map(String) : [];
  const dept = String(b.dept || "");
  if (!scopes.length || scopes.length > MAX_SCOPES) throw new HttpError(400, "scrutins invalides");
  if (dept && !DEPTS.includes(dept)) throw new HttpError(400, "département invalide");
  // Mémoire locale à l'instance : des milliers de visiteurs partagent le même calcul au lieu de relire toute la base.
  // Une mise à jour juste après un vote (fresh) ne contourne le cache que s'il a plus de FRESH_MS.
  const raw = b.raw === true;
  const fresh = Number(b.t) > 0, maxAge = fresh ? FRESH_MS : (raw ? RAW_TTL_MS : TTL_MS), now = Date.now();
  const out = {}, todo = [];
  for (const s of scopes) {
    const f = dept && s === "pres", k = (raw ? "\u0002" : "") + s + "\u0001" + (f ? dept : ""), hit = memo.get(k);
    if (hit && now - hit.at < maxAge) out[s] = hit.v; else todo.push([s, f, k]);
  }
  // Totaux déjà calculés : quelques centaines de lignes, jamais la table des bulletins. On lit l'instantané publié chaque heure (tally_pub) ; à défaut, les totaux en direct.
  let depts = deptsMemo.v;
  const needDepts = !deptsMemo.v || now - deptsMemo.at >= maxAge;
  const snap = await publishedAt(env), T = snap ? "tally_pub" : "tally", TT = snap ? "tally_tot_pub" : "tally_tot";
  if (todo.length || needDepts) {
    const ph = todo.map(() => "?").join(","), ids = todo.map((x) => x[0]), stmts = [];
    if (todo.length) {
      stmts.push(env.DB.prepare("SELECT scope, dept, choice, n FROM " + T + " WHERE scope IN (" + ph + ")").bind(...ids));
      stmts.push(env.DB.prepare("SELECT scope, dept, n FROM " + TT + " WHERE scope IN (" + ph + ")").bind(...ids));
    }
    if (needDepts) stmts.push(env.DB.prepare("SELECT dept, n FROM " + TT + " WHERE scope='pres' AND dept<>''"));
    const res = await env.DB.batch(stmts);
    // raw : décompte vérifié de l'heure + voix reçues depuis (tally moins sa copie prise à la publication, tally_base). Ces nouvelles voix ne sont pas encore examinées.
    // La table tally_base n'existe qu'après la première publication suivant la mise en ligne : sans elle, on affiche le décompte vérifié seul.
    let dl = null;
    if (raw && snap && todo.length) {
      try {
        const q = (a, b, cols, d) => "SELECT t.scope, t.dept, " + cols + " t.n - COALESCE(b.n, 0) AS d FROM " + a + " t LEFT JOIN " + b + " b ON b.scope = t.scope AND b.dept = t.dept" + d + " WHERE t.scope IN (" + ph + ") AND t.n <> COALESCE(b.n, 0)"
          + " UNION ALL SELECT b.scope, b.dept, " + cols.replace(/t\./g, "b.") + " -b.n FROM " + b + " b WHERE b.scope IN (" + ph + ") AND NOT EXISTS (SELECT 1 FROM " + a + " t WHERE t.scope = b.scope AND t.dept = b.dept" + d + ")";
        dl = await env.DB.batch([
          env.DB.prepare(q("tally", "tally_base", "t.choice,", " AND b.choice = t.choice")).bind(...ids, ...ids),
          env.DB.prepare(q("tally_tot", "tally_tot_base", "", "")).bind(...ids, ...ids),
        ]);
      } catch (e) { dl = null; }
    }
    const ex = (needDepts || ids.includes("pres")) ? await loadExcl(env, maxAge, T) : null;
    if (todo.length) {
      if (memo.size > 3000) memo.clear();
      const acc = {};
      for (const [s, f, k] of todo) acc[s] = { f, k, total: 0, choices: {}, adj: 0, fresh: 0 };
      for (const r of res[0].results) {
        const a = acc[r.scope];
        if (!a.f || r.dept === dept) {
          let n = r.n;
          if (r.scope === "pres" && ex) { const m = Math.min(n, ex.byChoice.get(r.dept + "\u0001" + r.choice) || 0); n -= m; a.adj += m; }
          a.choices[r.choice] = (a.choices[r.choice] || 0) + n;
        }
      }
      for (const r of res[1].results) {
        const a = acc[r.scope];
        if (!a.f || r.dept === dept) a.total += (r.scope === "pres" && ex) ? Math.max(0, r.n - (ex.byDept.get(r.dept) || 0)) : r.n;
      }
      if (dl) {
        const alias = (scope, c) => { const x = ALIASES.find((y) => y[0] === scope && y[1] === c); return x ? x[2] : c; };  // mêmes anciennes graphies que dans l'instantané
        for (const r of dl[0].results) { const a = acc[r.scope]; if (!a.f || r.dept === dept) { const c = alias(r.scope, r.choice); a.choices[c] = Math.max(0, (a.choices[c] || 0) + r.d); } }
        for (const r of dl[1].results) { const a = acc[r.scope]; if (!a.f || r.dept === dept) { a.total = Math.max(0, a.total + r.d); a.fresh += r.d; } }
      }
      for (const s of ids) { out[s] = { total: acc[s].total, choices: acc[s].choices }; if (acc[s].adj > 0) out[s].adj = acc[s].adj; if (dl) out[s].fresh = Math.max(0, acc[s].fresh); memo.set(acc[s].k, { at: now, v: out[s] }); }
    }
    if (needDepts) {
      depts = {}; for (const r of res[res.length - 1].results) depts[r.dept] = Math.max(0, r.n - (ex ? ex.byDept.get(r.dept) || 0 : 0));
      deptsMemo = { at: now, v: depts };
    }
  }
  const loc = await riskLocal(env);
  for (const s of scopes) if (s !== "pres" && out[s] && loc[s] > 0) out[s] = { ...out[s], adj: loc[s] };
  if (scopes.includes("pres") && out.pres) {
    const rk = await riskRemoved(env);
    if (rk > 0) out.pres = { ...out.pres, adj: (out.pres.adj || 0) + rk };
  }
  const cut = scopes.includes("pres") ? await publishedCut(env) : null;
  return { scopes: Object.fromEntries(scopes.map((s) => [s, out[s]])), depts, dept, asof: snap || null, ed: await edition(env), ...(raw ? { raw: true, at: new Date(now).toISOString() } : {}), ...(cut ? { cut } : {}) };
}

// Recalage horaire : recompte exact à partir des bulletins (corrige les écarts dus à des envois simultanés). Même requêtes que recount.sql.
async function recount(env) {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO tally(scope, dept, choice, n) SELECT scope, dept, choice, COUNT(*) FROM ballots WHERE 1 GROUP BY scope, dept, choice ON CONFLICT(scope, dept, choice) DO UPDATE SET n = excluded.n WHERE n <> excluded.n"),
    env.DB.prepare("INSERT INTO tally_tot(scope, dept, n) SELECT scope, dept, COUNT(DISTINCT device) FROM ballots WHERE 1 GROUP BY scope, dept ON CONFLICT(scope, dept) DO UPDATE SET n = excluded.n WHERE n <> excluded.n"),
    env.DB.prepare("DELETE FROM tally WHERE n <= 0"),
    env.DB.prepare("DELETE FROM tally_tot WHERE n <= 0"),
  ]);
}

// Même candidat sous deux graphies : [scrutin, ancienne clé, clé actuelle]. Les bulletins ne sont pas modifiés ; seule la publication regroupe les voix.
const ALIASES = [
  ["sen|ouest", "benoit irvenson", "benoit irvenson steven"],
  ["dep|jean rabel", "pericles germa", "fleurinor germa pericles"],
  ["dep|petion ville", "charles merisier widad", "merisier widad"],
];
// Publication horaire : copie des totaux en direct vers l'instantané affiché (n'écrit que les lignes qui changent).
async function publish(env) {
  const now = new Date();
  await env.DB.batch([
    // copie des compteurs en direct au moment de l'instantané : « voix reçues depuis » = tally - tally_base (voir results, mode raw)
    env.DB.prepare("CREATE TABLE IF NOT EXISTS tally_base (scope TEXT NOT NULL, dept TEXT NOT NULL, choice TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (scope, dept, choice))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS tally_tot_base (scope TEXT NOT NULL, dept TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (scope, dept))"),
    env.DB.prepare("INSERT INTO tally_base(scope,dept,choice,n) SELECT scope,dept,choice,n FROM tally WHERE 1 ON CONFLICT(scope,dept,choice) DO UPDATE SET n = excluded.n WHERE n <> excluded.n"),
    env.DB.prepare("DELETE FROM tally_base WHERE NOT EXISTS (SELECT 1 FROM tally t WHERE t.scope = tally_base.scope AND t.dept = tally_base.dept AND t.choice = tally_base.choice)"),
    env.DB.prepare("INSERT INTO tally_tot_base(scope,dept,n) SELECT scope,dept,n FROM tally_tot WHERE 1 ON CONFLICT(scope,dept) DO UPDATE SET n = excluded.n WHERE n <> excluded.n"),
    env.DB.prepare("DELETE FROM tally_tot_base WHERE NOT EXISTS (SELECT 1 FROM tally_tot t WHERE t.scope = tally_tot_base.scope AND t.dept = tally_tot_base.dept)"),
    env.DB.prepare("INSERT INTO tally_pub(scope,dept,choice,n) SELECT scope,dept,choice,n FROM tally WHERE 1 ON CONFLICT(scope,dept,choice) DO UPDATE SET n = excluded.n WHERE n <> excluded.n"),
    env.DB.prepare("DELETE FROM tally_pub WHERE NOT EXISTS (SELECT 1 FROM tally t WHERE t.scope = tally_pub.scope AND t.dept = tally_pub.dept AND t.choice = tally_pub.choice)"),
    // anciennes graphies d'un même candidat (le CEP a corrigé nom et prénom en cours de route) : les voix reçues sous l'ancienne clé sont ajoutées à la clé actuelle, l'ancienne ligne disparaît de l'instantané
    ...ALIASES.flatMap(([scope, from, to]) => [
      env.DB.prepare("INSERT INTO tally_pub(scope,dept,choice,n) SELECT scope,dept,?,n FROM tally_pub WHERE scope = ? AND choice = ? ON CONFLICT(scope,dept,choice) DO UPDATE SET n = n + excluded.n").bind(to, scope, from),
      env.DB.prepare("DELETE FROM tally_pub WHERE scope = ? AND choice = ?").bind(scope, from),
    ]),
    env.DB.prepare("INSERT INTO tally_tot_pub(scope,dept,n) SELECT scope,dept,n FROM tally_tot WHERE 1 ON CONFLICT(scope,dept) DO UPDATE SET n = excluded.n WHERE n <> excluded.n"),
    env.DB.prepare("DELETE FROM tally_tot_pub WHERE NOT EXISTS (SELECT 1 FROM tally_tot t WHERE t.scope = tally_tot_pub.scope AND t.dept = tally_tot_pub.dept)"),
    // périodes retirées (table excluded_windows) : on retire de l'instantané les bulletins dont le dernier choix date de la période ; les bulletins ne sont pas touchés
    env.DB.prepare("UPDATE tally_pub SET n = MAX(0, n - (SELECT COUNT(*) FROM ballots b WHERE b.scope = tally_pub.scope AND b.dept = tally_pub.dept AND b.choice = tally_pub.choice AND EXISTS (SELECT 1 FROM excluded_windows w WHERE w.scope = b.scope AND b.created BETWEEN w.from_ts AND w.to_ts))) WHERE scope IN (SELECT scope FROM excluded_windows)"),
    env.DB.prepare("UPDATE tally_tot_pub SET n = MAX(0, n - (SELECT COUNT(DISTINCT b.device) FROM ballots b WHERE b.scope = tally_tot_pub.scope AND b.dept = tally_tot_pub.dept AND EXISTS (SELECT 1 FROM excluded_windows w WHERE w.scope = b.scope AND b.created BETWEEN w.from_ts AND w.to_ts))) WHERE scope IN (SELECT scope FROM excluded_windows)"),
    // bulletins retirés après examen des preuves (ballot_risk, statut 'retire') : retirés de l'instantané, jamais supprimés
    env.DB.prepare("UPDATE tally_pub SET n = MAX(0, n - (SELECT COUNT(*) FROM ballots b JOIN ballot_risk r ON r.dh = b.device AND r.scope = b.scope AND r.status = 'retire' WHERE b.scope = tally_pub.scope AND b.dept = tally_pub.dept AND b.choice = tally_pub.choice)) WHERE scope IN (SELECT scope FROM ballot_risk WHERE status = 'retire')"),
    env.DB.prepare("UPDATE tally_tot_pub SET n = MAX(0, n - (SELECT COUNT(DISTINCT b.device) FROM ballots b JOIN ballot_risk r ON r.dh = b.device AND r.scope = b.scope AND r.status = 'retire' WHERE b.scope = tally_tot_pub.scope AND b.dept = tally_tot_pub.dept)) WHERE scope IN (SELECT scope FROM ballot_risk WHERE status = 'retire')"),
    env.DB.prepare("INSERT INTO pub_meta(k,v) VALUES('risk_pres',(SELECT CAST(COUNT(*) AS TEXT) FROM ballot_risk r WHERE r.status = 'retire' AND r.scope = 'pres' AND EXISTS (SELECT 1 FROM ballots b WHERE b.device = r.dh AND b.scope = 'pres'))) ON CONFLICT(k) DO UPDATE SET v = excluded.v"),
    env.DB.prepare("INSERT INTO pub_meta(k,v) VALUES('risk_loc',COALESCE((SELECT json_group_object(scope, n) FROM (SELECT r.scope AS scope, COUNT(*) AS n FROM ballot_risk r WHERE r.status = 'retire' AND r.scope <> 'pres' AND EXISTS (SELECT 1 FROM ballots b WHERE b.device = r.dh AND b.scope = r.scope) GROUP BY r.scope)), '{}')) ON CONFLICT(k) DO UPDATE SET v = excluded.v"),
    env.DB.prepare("INSERT INTO pub_meta(k,v) VALUES('snap_at',?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(now.toISOString()),
    env.DB.prepare("INSERT INTO pub_meta(k,v) VALUES('snap_hour',?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(now.toISOString().slice(0, 13)),
  ]);
  pubMemo = { at: 0, v: null }; cutMemo = { at: 0, v: null }; riskMemo = { at: 0, v: 0 }; locMemo = { at: 0, v: {} };
}

// Détection automatique : propose (sans rien retirer) les cellules « opérateur + heure » dont les choix de président s'écartent fortement
// des autres répondants des mêmes départements. Une personne valide ensuite chaque proposition (voir README).
async function propose(env) {
  const minExc = parseInt(env.PROPOSE_MIN || "40", 10), minChoices = 60;
  const since = new Date(Date.now() - 48 * 3600000).toISOString().slice(0, 13);
  const rows = (await env.DB.prepare("SELECT hour, asn, dept, choice, n FROM asn_choice WHERE hour >= ?").bind(since).all()).results || [];
  if (!rows.length) return 0;
  const pd = {}; for (const r of (await env.DB.prepare("SELECT dept, choice, n FROM tally WHERE scope='pres'").all()).results || []) { (pd[r.dept] = pd[r.dept] || { tot: 0, c: {} }); pd[r.dept].tot += r.n; pd[r.dept].c[r.choice] = r.n; }
  const hh = {}; for (const r of (await env.DB.prepare("SELECT hour, asn, SUM(sends) AS s, SUM(new_dev) AS nd FROM asn_hour WHERE hour >= ? GROUP BY hour, asn").bind(since).all()).results || []) hh[r.asn + "|" + r.hour] = r;
  const orgs = {}; for (const r of (await env.DB.prepare("SELECT asn, MAX(org) AS org FROM asn_daily GROUP BY asn").all()).results || []) orgs[r.asn] = r.org;
  const cells = new Map(), own = {};  // own[asn][dept][choix] : tout ce que cet opérateur a envoyé sur la période, retiré de la référence pour le comparer au reste des répondants
  for (const r of rows) {
    const k = r.asn + "|" + r.hour; if (!cells.has(k)) cells.set(k, { asn: r.asn, hour: r.hour, c: {}, d: {} });
    const o = cells.get(k); o.c[r.choice] = (o.c[r.choice] || 0) + r.n; o.d[r.dept] = (o.d[r.dept] || 0) + r.n;
    const w = ((own[r.asn] = own[r.asn] || {})[r.dept] = own[r.asn][r.dept] || {}); w[r.choice] = (w[r.choice] || 0) + r.n;
  }
  // La référence (autres répondants du même département) exclut l'opérateur évalué ET les opérateurs déjà signalés : on itère jusqu'à stabilité,
  // pour qu'une vague n'en fasse pas paraître un autre opérateur anormal.
  const evaluate = (skip) => {
    const out = {};
    for (const o of cells.values()) {
      const t = Object.values(o.c).reduce((a, b) => a + b, 0);
      if (t < minChoices) continue;
      const exp = {}; let covered = 0;
      // référence nationale sans cet opérateur ni les opérateurs déjà signalés : sert de repli quand un opérateur domine un département (il reste alors trop peu d'autres répondants)
      const natRest = {}; let natT = 0;
      for (const [d, b] of Object.entries(pd)) for (const [ch, n] of Object.entries(b.c)) {
        let v = n - (((own[o.asn] || {})[d] || {})[ch] || 0);
        for (const f of skip) if (String(f) !== String(o.asn)) v -= ((own[f] || {})[d] || {})[ch] || 0;
        v = Math.max(0, v); natRest[ch] = (natRest[ch] || 0) + v; natT += v;
      }
      for (const [d, nd] of Object.entries(o.d)) {
        const b = pd[d]; if (!b) continue;
        const rest = {}; let rt = 0;
        for (const [ch, n] of Object.entries(b.c)) {
          let v = n - (((own[o.asn] || {})[d] || {})[ch] || 0);
          for (const f of skip) if (String(f) !== String(o.asn)) v -= ((own[f] || {})[d] || {})[ch] || 0;
          v = Math.max(0, v); rest[ch] = v; rt += v;
        }
        if (rt >= 200) { for (const [ch, v] of Object.entries(rest)) exp[ch] = (exp[ch] || 0) + nd * v / rt; covered += nd; }
        else if (natT >= 1000) { for (const [ch, v] of Object.entries(natRest)) exp[ch] = (exp[ch] || 0) + nd * v / natT; covered += nd; }  // repli national
      }
      if (!Object.keys(exp).length || covered < 0.6 * t) continue;  // référence trop partielle : on n'évalue pas
      for (const ch of Object.keys(exp)) exp[ch] = exp[ch] * t / covered;  // la référence est ramenée à l'ensemble des votes de la cellule
      let tvd = 0; for (const ch of new Set([...Object.keys(o.c), ...Object.keys(exp)])) tvd += Math.abs((o.c[ch] || 0) / t - (exp[ch] || 0) / t); tvd /= 2;
      let noise = 0; for (const e of Object.values(exp)) { const p = e / t; if (p > 0 && p < 1) noise += Math.sqrt(2 * p * (1 - p) / (Math.PI * t)); } noise /= 2;
      const h = hh[o.asn + "|" + o.hour] || { s: 0, nd: 0 }, newPct = h.s ? h.nd / h.s : 1;
      const top2 = Object.values(o.c).sort((a, b) => b - a).slice(0, 2).reduce((a, b) => a + b, 0) / t;
      const exc = Math.round(100 * (tvd - noise));
      if (exc >= minExc && newPct >= 0.7) (out[o.asn] = out[o.asn] || []).push({ hour: o.hour, t, exc, top2: Math.round(100 * top2), newPct: Math.round(100 * newPct) });
    }
    return out;
  };
  // Élimination progressive : on signale l'opérateur le plus anormal, on le retire de la référence, puis on réévalue les autres.
  const flagged = {}, chosen = [];
  for (let i = 0; i < 8; i++) {
    const cand = Object.entries(evaluate(chosen)).filter(([a]) => !chosen.includes(a));
    if (!cand.length) break;
    const score = (l) => l.reduce((a, x) => a + x.exc * x.t, 0) / l.reduce((a, x) => a + x.t, 0);
    cand.sort((x, y) => score(y[1]) - score(x[1]));
    chosen.push(cand[0][0]); flagged[cand[0][0]] = cand[0][1];
  }
  let added = 0, autoDone = 0;
  const nowHour = new Date().toISOString().slice(0, 13), autoMin = parseInt(env.AUTO_CELLS_MIN || "40", 10), autoMax = parseInt(env.AUTO_CELLS_MAX || "5", 10);
  for (const [asn, list] of Object.entries(flagged)) {
    list.sort((a, b) => (a.hour < b.hour ? -1 : 1));
    const groups = []; let cur = null;
    for (const x of list) {  // heures consécutives regroupées en une seule proposition
      const prev = cur && new Date(cur.to + ":00:00Z").getTime() + 3600000;
      if (cur && new Date(x.hour + ":00:00Z").getTime() <= prev) { cur.to = x.hour; cur.t += x.t; cur.excSum += x.exc * x.t; cur.top += x.top2 * x.t; cur.nw += x.newPct * x.t; } else { cur = { from: x.hour, to: x.hour, t: x.t, excSum: x.exc * x.t, top: x.top2 * x.t, nw: x.newPct * x.t }; groups.push(cur); }
    }
    for (const g of groups) {
      const dup = await env.DB.prepare("SELECT 1 AS x FROM proposals WHERE asn=? AND hour_from<=? AND hour_to>=? UNION ALL SELECT 1 FROM excluded_cells WHERE asn=? AND hour_from<=? AND hour_to>=?").bind(Number(asn), g.to, g.from, Number(asn), g.to, g.from).first();
      if (dup) continue;
      const exc = Math.round(g.excSum / g.t);
      // Validation automatique (AUTO_CELLS = "1") : heures terminées seulement, excédent d'au moins AUTO_CELLS_MIN, au plus AUTO_CELLS_MAX cellules par passe ; le reste attend une validation manuelle.
      const auto = env.AUTO_CELLS === "1" && g.to < nowHour && exc >= autoMin && autoDone < autoMax;
      await env.DB.prepare("INSERT INTO proposals(created,asn,org,hour_from,hour_to,choices,excess,top2,new_pct,status,note) VALUES(?,?,?,?,?,?,?,?,?,?,?)").bind(new Date().toISOString(), Number(asn), (orgs[asn] || "").slice(0, 60), g.from, g.to, g.t, exc, Math.round(g.top / g.t), Math.round(g.nw / g.t), auto ? "validé" : "proposé", auto ? "validée automatiquement" : null).run();
      if (auto) {
        await env.DB.prepare("INSERT INTO excluded_cells(asn,hour_from,hour_to,dept,reason,created) VALUES(?,?,?,'*',?,?)").bind(Number(asn), g.from, g.to, "Validation automatique : vague identifiée (excédent " + exc + ", " + (orgs[asn] || "").slice(0, 40) + ")", new Date().toISOString().slice(0, 10)).run();
        autoDone++;
      }
      added++;
    }
  }
  // Propositions écrites pendant une heure encore ouverte : validées à la passe suivante, une fois l'heure terminée.
  if (env.AUTO_CELLS === "1" && autoDone < autoMax) {
    const pend = (await env.DB.prepare("SELECT id, asn, org, hour_from, hour_to, excess FROM proposals WHERE status='proposé' AND hour_to < ? AND excess >= ? ORDER BY id LIMIT ?").bind(nowHour, autoMin, autoMax - autoDone).all()).results || [];
    for (const x of pend) {
      await env.DB.prepare("INSERT INTO excluded_cells(asn,hour_from,hour_to,dept,reason,created) VALUES(?,?,?,'*',?,?)").bind(x.asn, x.hour_from, x.hour_to, "Validation automatique : vague identifiée (excédent " + x.excess + ", " + String(x.org || "").slice(0, 40) + ")", new Date().toISOString().slice(0, 10)).run();
      await env.DB.prepare("UPDATE proposals SET status='validé', note='validée automatiquement' WHERE id=?").bind(x.id).run();
    }
  }
  return added;
}
// Retrait automatique des réseaux « en bloc » (présidentielle) : un réseau d'au moins BLOCK_MIN appareils votant dans les BLOCK_HOURS dernières heures, dont au moins
// BLOCK_SHARE pour le même candidat, voit ces votes-là retirés de l'instantané publié (table ballot_risk, statut 'retire'). Mêmes seuils pour tous les candidats.
// Les appareils déjà couverts par un retrait par opérateur (excluded_cells) et ceux confirmés honnêtes (statut 'garde') sont ignorés. Désactivable : AUTO_BLOCKS = "0".
async function autoBlocks(env) {
  if ((env.AUTO_BLOCKS || "1") !== "1") return 0;
  const need = parseInt(env.BLOCK_MIN || "30", 10), share = parseFloat(env.BLOCK_SHARE || "0.9"), hours = parseInt(env.BLOCK_HOURS || "6", 10);
  const since = Math.floor(Date.now() / 1000) - hours * 3600;
  const rows = (await env.DB.prepare("SELECT dh, net, pres, asn, t FROM evidence WHERE t >= ? AND pres <> '' AND net <> ''").bind(since).all()).results || [];
  const last = new Map();
  for (const r of rows) { const o = last.get(r.dh); if (!o || r.t > o.t) last.set(r.dh, r); }
  const byNet = new Map();
  for (const r of last.values()) { if (!byNet.has(r.net)) byNet.set(r.net, []); byNet.get(r.net).push(r); }
  const cells = (await env.DB.prepare("SELECT asn, hour_from, hour_to FROM excluded_cells").all()).results || [];
  const hourOf = (t) => new Date(t * 1000).toISOString().slice(0, 13);
  const inCell = (r) => cells.some((c) => c.asn === r.asn && c.hour_from <= hourOf(r.t) && hourOf(r.t) <= c.hour_to);
  const keep = new Set(((await env.DB.prepare("SELECT dh FROM ballot_risk WHERE scope = 'pres' AND status = 'garde'").all()).results || []).map((x) => x.dh));
  const flagged = [], day = new Date().toISOString().slice(0, 10);
  for (const list of byNet.values()) {
    if (list.length < need) continue;
    const cnt = {};
    for (const r of list) cnt[r.pres] = (cnt[r.pres] || 0) + 1;
    const [top, n] = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0];
    if (n / list.length < share) continue;
    const why = "réseau en bloc : " + list.length + " votes, " + Math.round(100 * n / list.length) + " % pour le même candidat (automatique)";
    for (const r of list) if (r.pres === top && !keep.has(r.dh) && !inCell(r)) flagged.push([r.dh, why]);
  }
  const ins = "INSERT INTO ballot_risk(dh,scope,score,reasons,status,decided) VALUES(?,'pres',100,?,'retire',?) ON CONFLICT(dh,scope) DO UPDATE SET score = MAX(ballot_risk.score, 100), reasons = excluded.reasons, status = 'retire', decided = excluded.decided WHERE ballot_risk.status <> 'garde'";
  for (let i = 0; i < flagged.length; i += 40) await env.DB.batch(flagged.slice(i, i + 40).map(([dh, why]) => env.DB.prepare(ins).bind(dh, why, day)));
  return flagged.length;
}
// Retrait automatique « au rythme » (présidentielle) : complète autoBlocks(), que les votants honnêtes d'un même réseau peuvent diluer sous BLOCK_SHARE.
// Ici la fenêtre est courte (RHYTHM_WIN secondes, glissante), donc rien à diluer ; le candidat n'est jamais regardé qu'APRÈS le déclenchement, pour tous pareil.
//  1. rafale : au moins RHYTHM_BURST_MIN appareils d'une même adresse (net) dans la fenêtre, dont RHYTHM_SHARE pour le même candidat ;
//  2. même navigateur : au moins RHYTHM_FP_MIN appareils d'une même adresse ET de la même empreinte (fp) dans la fenêtre, dont RHYTHM_SHARE pour le même candidat
//     (un seul navigateur qui efface ses données et revote en boucle ; plusieurs candidats mélangés = lieu partagé, jamais retiré).
// Fonction pure : rows = [{dh, net, fp, pres, t}] (une ligne par appareil, la plus récente). Retourne [[dh, motif], ...].
function rhythmFlags(rows, cfg) {
  const out = new Map();
  const scan = (list, need, label) => {
    list.sort((a, b) => a.t - b.t);
    for (let i = 0; i < list.length; i++) {
      let k = i; while (k < list.length && list[k].t - list[i].t <= cfg.win) k++;
      const n = k - i; if (n < need) continue;
      const cnt = {}; for (let m = i; m < k; m++) cnt[list[m].pres] = (cnt[list[m].pres] || 0) + 1;
      const [top, c] = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0];
      if (c / n < cfg.share) continue;
      const why = label + " : " + n + " appareils en " + Math.round(cfg.win / 60) + " min, " + Math.round(100 * c / n) + " % pour le même candidat (automatique)";
      for (let m = i; m < k; m++) if (list[m].pres === top && !out.has(list[m].dh)) out.set(list[m].dh, why);
    }
  };
  const byNet = new Map(), byFp = new Map();
  for (const r of rows) {
    if (!byNet.has(r.net)) byNet.set(r.net, []); byNet.get(r.net).push(r);
    if (r.fp) { const k = r.net + "|" + r.fp; if (!byFp.has(k)) byFp.set(k, []); byFp.get(k).push(r); }
  }
  for (const l of byNet.values()) if (l.length >= cfg.burst) scan(l, cfg.burst, "rafale");
  for (const l of byFp.values()) if (l.length >= cfg.fp) scan(l, cfg.fp, "même navigateur");
  return [...out.entries()];
}
async function rhythmBlocks(env) {
  if ((env.AUTO_RHYTHM || "1") !== "1") return 0;
  const cfg = { win: parseInt(env.RHYTHM_WIN || "3600", 10), burst: parseInt(env.RHYTHM_BURST_MIN || "20", 10), fp: parseInt(env.RHYTHM_FP_MIN || "10", 10), share: parseFloat(env.RHYTHM_SHARE || "0.9") };
  const since = Math.floor(Date.now() / 1000) - parseInt(env.RHYTHM_LOOKBACK_H || "6", 10) * 3600;
  const rows = (await env.DB.prepare("SELECT dh, net, fp, pres, asn, t FROM evidence WHERE t >= ? AND pres <> '' AND net <> ''").bind(since).all()).results || [];
  const last = new Map();
  for (const r of rows) { const o = last.get(r.dh); if (!o || r.t > o.t) last.set(r.dh, r); }
  const cells = (await env.DB.prepare("SELECT asn, hour_from, hour_to FROM excluded_cells").all()).results || [];
  const hourOf = (t) => new Date(t * 1000).toISOString().slice(0, 13);
  const inCell = (r) => cells.some((c) => c.asn === r.asn && c.hour_from <= hourOf(r.t) && hourOf(r.t) <= c.hour_to);
  const keep = new Set(((await env.DB.prepare("SELECT dh FROM ballot_risk WHERE scope = 'pres' AND status = 'garde'").all()).results || []).map((x) => x.dh));
  const flagged = rhythmFlags([...last.values()], cfg).filter(([dh]) => !keep.has(dh) && !inCell(last.get(dh))), day = new Date().toISOString().slice(0, 10);
  // un appareil déjà retiré garde son motif d'origine, un appareil confirmé honnête (garde) n'est jamais touché ; un simple « suspect » passe à retiré
  const ins = "INSERT INTO ballot_risk(dh,scope,score,reasons,status,decided) VALUES(?,'pres',100,?,'retire',?) ON CONFLICT(dh,scope) DO UPDATE SET score = MAX(ballot_risk.score, 100), reasons = excluded.reasons, status = 'retire', decided = excluded.decided WHERE ballot_risk.status NOT IN ('garde','retire')";
  for (let i = 0; i < flagged.length; i += 40) await env.DB.batch(flagged.slice(i, i + 40).map(([dh, why]) => env.DB.prepare(ins).bind(dh, why, day)));
  return flagged.length;
}
// Retrait automatique « au goutte-à-goutte » (présidentielle) : une vague étalée sur des jours, sous les seuils par adresse et par heure des règles précédentes.
// Même opérateur (asn) ET même profil de navigateur (uah) : au moins DRIP_MIN NOUVEAUX appareils dans une fenêtre glissante de DRIP_HOURS heures, dont DRIP_SHARE pour le même candidat.
// Un profil courant ne déclenche rien tant que ses votes restent dispersés entre candidats ; seule la concentration compte, et le candidat n'est regardé qu'après le déclenchement, pour tous pareil.
// Ne vaut QUE pour l'avenir : seuls les appareils créés à partir de DRIP_FROM (date ISO) sont comptés et retirés ; les bulletins plus anciens et les renvois restent comme ils sont.
// Fonction pure : rows = [{dh, asn, uah, pres, t}] (une ligne par nouvel appareil). Retourne [[dh, motif], ...].
function dripFlags(rows, cfg) {
  const out = new Map(), groups = new Map();
  for (const r of rows) { const k = r.asn + "|" + r.uah; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  for (const list of groups.values()) {
    if (list.length < cfg.min) continue;
    list.sort((a, b) => a.t - b.t);
    for (let i = 0; i < list.length; i++) {
      let k = i; while (k < list.length && list[k].t - list[i].t <= cfg.win) k++;
      const n = k - i; if (n < cfg.min) continue;
      const cnt = {}; for (let m = i; m < k; m++) cnt[list[m].pres] = (cnt[list[m].pres] || 0) + 1;
      const [top, c] = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0];
      if (c / n < cfg.share) continue;
      const why = "même opérateur et même profil : " + n + " nouveaux appareils en " + Math.round(cfg.win / 3600) + " h, " + Math.round(100 * c / n) + " % pour le même candidat (automatique)";
      for (let m = i; m < k; m++) if (list[m].pres === top && !out.has(list[m].dh)) out.set(list[m].dh, why);
    }
  }
  return [...out.entries()];
}
async function dripBlocks(env) {
  if ((env.AUTO_DRIP || "1") !== "1") return 0;
  const from = Math.floor(Date.parse(env.DRIP_FROM || "") / 1000);
  if (!Number.isFinite(from)) return 0;  // sans date de départ, la règle ne fait rien
  const cfg = { win: parseInt(env.DRIP_HOURS || "48", 10) * 3600, min: parseInt(env.DRIP_MIN || "50", 10), share: parseFloat(env.DRIP_SHARE || "0.9") };
  const since = Math.max(from, Math.floor(Date.now() / 1000) - cfg.win);
  const rows = (await env.DB.prepare("SELECT dh, asn, uah, pres, t FROM evidence WHERE t >= ? AND isnew = 1 AND pres <> '' AND uah <> '' ORDER BY t").bind(since).all()).results || [];
  const first = new Map();
  for (const r of rows) if (!first.has(r.dh)) first.set(r.dh, r);
  const keep = new Set(((await env.DB.prepare("SELECT dh FROM ballot_risk WHERE scope = 'pres' AND status = 'garde'").all()).results || []).map((x) => x.dh));
  const flagged = dripFlags([...first.values()], cfg).filter(([dh]) => !keep.has(dh)), day = new Date().toISOString().slice(0, 10);
  const ins = "INSERT INTO ballot_risk(dh,scope,score,reasons,status,decided) VALUES(?,'pres',100,?,'retire',?) ON CONFLICT(dh,scope) DO UPDATE SET score = MAX(ballot_risk.score, 100), reasons = excluded.reasons, status = 'retire', decided = excluded.decided WHERE ballot_risk.status NOT IN ('garde','retire')";
  for (let i = 0; i < flagged.length; i += 40) await env.DB.batch(flagged.slice(i, i + 40).map(([dh, why]) => env.DB.prepare(ins).bind(dh, why, day)));
  return flagged.length;
}
// ---- Scrutins locaux (sénateur, député, maire, CASEC, ASEC) : mêmes règles pour tous les candidats d'un scrutin ----
// Les croisements « opérateur + heure » de la présidentielle ne s'appliquent pas ici (trop peu de réponses par cellule). Deux contrôles, tous deux calculés à partir du dossier de preuves (14 jours) :
//  1. réseau en bloc : au moins BLOCK_MIN_LOCAL appareils d'un même réseau votent dans les BLOCK_HOURS dernières heures, dont BLOCK_SHARE pour le même candidat du même scrutin.
//     AUTO_BLOCKS_LOCAL : "0" désactivé, "2" observation (inscrit dans review_flags sans rien retirer), "1" retrait de l'instantané publié (ballot_risk), comme pour la présidentielle.
//  2. vague de la journée : au moins WAVE_MIN nouveaux appareils dans la journée d'un scrutin, dont WAVE_SHARE pour le même candidat, alors que sa part était inférieure de WAVE_GAP ou plus
//     avant ce jour. Jamais retiré automatiquement : une mobilisation légitime ressemble à cela. Inscrit dans review_flags pour examen (retrait possible avec excluded_windows).
async function ensureTables(env) {
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS review_flags (id INTEGER PRIMARY KEY AUTOINCREMENT, created TEXT, kind TEXT NOT NULL, scope TEXT NOT NULL, day TEXT NOT NULL, choice TEXT NOT NULL, net TEXT NOT NULL DEFAULT '', n INTEGER, share INTEGER, base INTEGER, nets INTEGER, asns INTEGER, status TEXT NOT NULL, note TEXT)"),
    env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS review_flags_u ON review_flags(kind, scope, day, choice, net)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS tally_day (day TEXT NOT NULL, scope TEXT NOT NULL, choice TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (scope, day, choice))"),
  ]);
}

// Historique journalier des résultats publiés (jour d'Haïti, UTC-5) : la ligne du jour est réécrite à chaque publication, elle garde donc l'état de fin de journée.
// choice = '*' : nombre de participants. Même chiffres que ceux affichés (la présidentielle subit le même retrait des surplus).
async function snapshotDay(env) {
  const day = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
  const up = " ON CONFLICT(scope, day, choice) DO UPDATE SET n = excluded.n WHERE n <> excluded.n";
  await env.DB.batch([
    env.DB.prepare("INSERT INTO tally_day(day, scope, choice, n) SELECT ?, scope, choice, SUM(n) FROM tally_pub WHERE scope <> 'pres' GROUP BY scope, choice" + up).bind(day),
    env.DB.prepare("INSERT INTO tally_day(day, scope, choice, n) SELECT ?, scope, '*', SUM(n) FROM tally_tot_pub WHERE scope <> 'pres' GROUP BY scope" + up).bind(day),
  ]);
  const ex = await loadExcl(env, 0, "tally_pub"), ch = {}, tot = {};
  for (const r of (await env.DB.prepare("SELECT dept, choice, n FROM tally_pub WHERE scope = 'pres'").all()).results || []) ch[r.choice] = (ch[r.choice] || 0) + Math.max(0, r.n - (ex.byChoice.get(r.dept + "\u0001" + r.choice) || 0));
  for (const r of (await env.DB.prepare("SELECT dept, n FROM tally_tot_pub WHERE scope = 'pres'").all()).results || []) tot[r.dept] = Math.max(0, r.n - (ex.byDept.get(r.dept) || 0));
  ch["*"] = Object.values(tot).reduce((a, b) => a + b, 0);
  await env.DB.batch(Object.entries(ch).map(([c, n]) => env.DB.prepare("INSERT INTO tally_day(day, scope, choice, n) VALUES(?, 'pres', ?, ?)" + up).bind(day, c, n)));
}

// Évolution d'un scrutin : jours enregistrés, participants et voix des 8 premiers (au dernier jour).
const trendMemo = new Map();
async function trend(req, env) {
  let b; try { b = await req.json(); } catch (e) { throw new HttpError(400, "requête invalide"); }
  const scope = String(b.scope || "");
  if (!scope || scope.length > 200) throw new HttpError(400, "scrutin invalide");
  const hit = trendMemo.get(scope);
  if (hit && Date.now() - hit.at < 10 * 60000) return hit.v;
  let rows = [];
  try { rows = (await env.DB.prepare("SELECT day, choice, n FROM tally_day WHERE scope = ? ORDER BY day").bind(scope).all()).results || []; } catch (e) { /* historique pas encore créé */ }
  const days = [...new Set(rows.map((r) => r.day))], last = days[days.length - 1];
  const top = rows.filter((r) => r.day === last && r.choice !== "*" && !r.choice.startsWith("~")).sort((a, c) => c.n - a.n).slice(0, 8).map((r) => r.choice);
  const out = days.map((d) => { const o = { d, t: 0, c: {} }; for (const r of rows) if (r.day === d) { if (r.choice === "*") o.t = r.n; else if (top.includes(r.choice)) o.c[r.choice] = r.n; } return o; });
  const v = { scope, days: out };
  if (trendMemo.size > 500) trendMemo.clear();
  trendMemo.set(scope, { at: Date.now(), v });
  return v;
}
function decideBlocs(totals, tops, need, share) {  // totals : « réseau|scrutin » -> appareils ; tops : lignes {net, scope, choice, n}
  const best = new Map();
  for (const r of tops) { if (String(r.choice).startsWith("~")) continue; const k = r.net + "|" + r.scope, o = best.get(k); if (!o || r.n > o.n) best.set(k, r); }
  const out = [];
  for (const [k, r] of best) { const t = totals.get(k) || 0; if (t >= need && r.n / t >= share) out.push({ net: r.net, scope: r.scope, choice: r.choice, n: r.n, total: t }); }
  return out;
}
function decideWaves(dayTot, dayChoice, baseChoice, baseTot, o) {  // dayTot : « jour|scrutin » -> appareils ; dayChoice : {d, scope, choice, n, nets, asns} ; baseChoice : « scrutin|candidat » -> n ; baseTot : scrutin -> n
  const out = [];
  for (const r of dayChoice) {
    if (String(r.choice).startsWith("~")) continue;
    const nd = dayTot.get(r.d + "|" + r.scope) || 0;
    if (nd < o.min || r.n / nd < o.share) continue;
    const bt = (baseTot.get(r.scope) || 0) - nd; if (bt < o.baseMin) continue;
    const pb = Math.max(0, (baseChoice.get(r.scope + "|" + r.choice) || 0) - r.n) / bt;
    if (r.n / nd - pb < o.gap) continue;
    out.push({ d: r.d, scope: r.scope, choice: r.choice, n: r.n, total: nd, share: Math.round(100 * r.n / nd), base: Math.round(100 * pb), nets: r.nets, asns: r.asns });
  }
  return out;
}
async function autoBlocksLocal(env) {
  const mode = env.AUTO_BLOCKS_LOCAL || "2";
  if (mode === "0") return 0;
  const need = parseInt(env.BLOCK_MIN_LOCAL || "20", 10), share = parseFloat(env.BLOCK_SHARE || "0.9"), hours = parseInt(env.BLOCK_HOURS || "6", 10);
  const since = Math.floor(Date.now() / 1000) - hours * 3600, day = new Date().toISOString().slice(0, 10), now = new Date().toISOString();
  const from = "FROM evidence e JOIN ballots b ON b.device = e.dh WHERE e.t >= ? AND e.net <> '' AND b.scope <> 'pres'";
  const [tot, top] = await env.DB.batch([
    env.DB.prepare("SELECT e.net AS net, b.scope AS scope, COUNT(DISTINCT e.dh) AS n " + from + " GROUP BY e.net, b.scope HAVING n >= ?").bind(since, need),
    env.DB.prepare("SELECT e.net AS net, b.scope AS scope, b.choice AS choice, COUNT(DISTINCT e.dh) AS n " + from + " GROUP BY e.net, b.scope, b.choice HAVING n >= ?").bind(since, Math.ceil(need * share)),
  ]);
  const totals = new Map(tot.results.map((r) => [r.net + "|" + r.scope, r.n]));
  const found = decideBlocs(totals, top.results, need, share);
  const ins = "INSERT INTO ballot_risk(dh,scope,score,reasons,status,decided) VALUES(?,?,100,?,'retire',?) ON CONFLICT(dh,scope) DO UPDATE SET score = MAX(ballot_risk.score, 100), reasons = excluded.reasons, status = 'retire', decided = excluded.decided WHERE ballot_risk.status <> 'garde'";
  for (const f of found) {
    await env.DB.prepare("INSERT INTO review_flags(created,kind,scope,day,choice,net,n,share,base,nets,asns,status,note) VALUES(?,'bloc',?,?,?,?,?,?,NULL,1,NULL,?,?) ON CONFLICT(kind,scope,day,choice,net) DO UPDATE SET n = MAX(review_flags.n, excluded.n), share = excluded.share").bind(now, f.scope, day, f.choice, f.net, f.n, Math.round(100 * f.n / f.total), mode === "1" ? "retiré" : "observé", f.total + " appareils du même réseau en " + hours + " h").run();
    if (mode !== "1") continue;
    const devs = (await env.DB.prepare("SELECT DISTINCT e.dh AS dh FROM evidence e JOIN ballots b ON b.device = e.dh AND b.scope = ? AND b.choice = ? WHERE e.t >= ? AND e.net = ?").bind(f.scope, f.choice, since, f.net).all()).results || [];
    const why = "réseau en bloc : " + f.total + " appareils, " + Math.round(100 * f.n / f.total) + " % pour le même candidat (automatique)";
    for (let i = 0; i < devs.length; i += 40) await env.DB.batch(devs.slice(i, i + 40).map((d) => env.DB.prepare(ins).bind(d.dh, f.scope, why, day)));
  }
  return found.length;
}
async function waveFlags(env) {
  if (new Date().getUTCHours() % parseInt(env.WAVE_EVERY_H || "3", 10) !== 0) return 0;  // balayage lourd : toutes les WAVE_EVERY_H heures seulement
  const o = { min: parseInt(env.WAVE_MIN || "30", 10), share: parseFloat(env.WAVE_SHARE || "0.6"), gap: parseFloat(env.WAVE_GAP || "0.35"), baseMin: parseInt(env.WAVE_BASE_MIN || "50", 10) };
  const since = Math.floor(Date.now() / 86400000) * 86400 - 2 * 86400, now = new Date().toISOString();  // minuit UTC d'il y a 2 jours : trois journées, la dernière en cours
  const from = "FROM evidence e JOIN ballots b ON b.device = e.dh WHERE e.isnew = 1 AND e.t >= ? AND b.scope <> 'pres'";
  const [tot, ch, bc, bt] = await env.DB.batch([
    env.DB.prepare("SELECT date(e.t, 'unixepoch') AS d, b.scope AS scope, COUNT(DISTINCT e.dh) AS n " + from + " GROUP BY d, b.scope HAVING n >= ?").bind(since, o.min),
    env.DB.prepare("SELECT date(e.t, 'unixepoch') AS d, b.scope AS scope, b.choice AS choice, COUNT(DISTINCT e.dh) AS n, COUNT(DISTINCT e.net) AS nets, COUNT(DISTINCT e.asn) AS asns " + from + " GROUP BY d, b.scope, b.choice HAVING n >= ?").bind(since, Math.ceil(o.min * o.share)),
    env.DB.prepare("SELECT scope, choice, SUM(n) AS n FROM tally WHERE scope <> 'pres' GROUP BY scope, choice"),
    env.DB.prepare("SELECT scope, SUM(n) AS n FROM tally_tot WHERE scope <> 'pres' GROUP BY scope"),
  ]);
  const found = decideWaves(new Map(tot.results.map((r) => [r.d + "|" + r.scope, r.n])), ch.results, new Map(bc.results.map((r) => [r.scope + "|" + r.choice, r.n])), new Map(bt.results.map((r) => [r.scope, r.n])), o);
  for (const f of found) await env.DB.prepare("INSERT INTO review_flags(created,kind,scope,day,choice,net,n,share,base,nets,asns,status,note) VALUES(?,'vague',?,?,?,'',?,?,?,?,?,'à examiner',?) ON CONFLICT(kind,scope,day,choice,net) DO UPDATE SET n = excluded.n, share = excluded.share, base = excluded.base, nets = excluded.nets, asns = excluded.asns").bind(now, f.scope, f.d, f.choice, f.n, f.share, f.base, f.nets, f.asns, f.total + " nouveaux appareils ce jour-là").run();
  return found.length;
}
// Chaque étape de la tâche horaire est isolée et son résultat (durée, ou erreur) est inscrit dans pub_meta (clés step_*) : une étape qui échoue ne passe plus inaperçue.
// D1 refuse parfois une requête quand la base est « surchargée » (trop de ressources consommées sur 10 s, surtout pendant le recompte complet) : l'étape est alors retentée après une pause.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function step(env, name, fn, tries) {
  const t0 = Date.now(); let res = "ok";
  for (let i = 1; i <= (tries || 1); i++) {
    try { await fn(); res = i > 1 ? "ok (essai " + i + ")" : "ok"; break; }
    catch (e) {
      res = "ERREUR " + String((e && e.message) || e).slice(0, 300); console.error("cron", name, i, res);
      if (i < (tries || 1) && /overload|too many|timeout|busy/i.test(res)) await sleep(12000); else break;
    }
  }
  const dt = Date.now() - t0;
  for (let i = 0; i < 3; i++) {
    try { await env.DB.prepare("INSERT INTO pub_meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind("step_" + name, new Date().toISOString() + " " + dt + " ms " + res).run(); break; } catch (e) { await sleep(3000); }
  }
}
// Le tableau des résultats est tenu à jour à chaque vote : le recompte complet (une lecture de toute la table des bulletins, 10 s et plus) n'est qu'une correction. Une fois par jour suffit (05 h UTC), ou à chaque passe si RECOUNT_EVERY = "1".
async function cron(env) {
  if (env.RECOUNT_EVERY === "1" || new Date().getUTCHours() === 5) await step(env, "recount", () => recount(env), 3);
  await step(env, "local", async () => { await ensureTables(env); await autoBlocksLocal(env); await waveFlags(env); }, 2);  // suivi des scrutins locaux : jamais bloquant
  await step(env, "autoblocks", () => autoBlocks(env), 3);  // tables absentes : pas de retrait automatique
  await step(env, "rhythm", () => rhythmBlocks(env), 3);  // rafales et navigateur répété : après autoblocks, avant la publication de la même heure
  await step(env, "drip", () => dripBlocks(env), 3);  // goutte-à-goutte (même opérateur + même profil), pour les nouveaux appareils seulement
  await step(env, "propose", () => propose(env), 2);
  await step(env, "publish", () => publish(env), 4);  // en cas d'échec : résultats précédents conservés, erreur visible dans pub_meta
  await step(env, "excl", () => storeExcl(env), 3);  // retrait des cellules calculé une fois par publication (lecture seule ensuite)
  await step(env, "snapshotday", () => snapshotDay(env), 2);  // historique : jamais bloquant
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(cron(env)); },
  async fetch(req, env) {
    const cors = corsHeaders(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(req.url);
    try {
      if (url.pathname === "/results" && req.method === "POST") return json(await results(req, env), cors);
      if (url.pathname === "/trend" && req.method === "POST") return json(await trend(req, env), cors);
      if (url.pathname === "/challenge" && req.method === "POST") return json(await challenge(req, env), cors);
      if (url.pathname === "/vote" && req.method === "POST") return json(await vote(req, env), cors);
      if (url.pathname === "/health") return json({ ok: true, v: 32 }, cors);
      return json({ error: "introuvable" }, cors, 404);
    } catch (e) {
      return json({ error: e.message || "erreur" }, cors, e.status || 500);
    }
  },
};
