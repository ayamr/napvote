/* Sondage ouvert, un scrutin par ligne du bulletin : président, sénat, députés, maire, CASEC, ASEC.
   Anonyme, non scientifique, un choix modifiable par appareil et par scrutin. */
(function () {
  'use strict';
  var V = window.VV, A = window.VVApp, root = document.getElementById('poll-out');
  if (!V || !A || !root || !A.parts) { return; }
  var esc = A.esc, fmt = A.fmt, norm = A.norm;
  var CFG = window.NAPVOTE || {}, base = CFG.pollUrl || '';
  var dev = /^(localhost|127\.0\.0\.1)$/.test(location.hostname), q = /[?&]poll=([^&]+)/.exec(location.search);
  if (dev && q) { base = decodeURIComponent(q[1]); }
  var qt = /[?&]ts=([^&]+)/.exec(location.search); if (dev && qt) { CFG.turnstileKey = decodeURIComponent(qt[1]); }
  base = base.replace(/\/$/, '');
  if (!base) {
    document.querySelectorAll('[data-go="poll"], [data-poll-home]').forEach(function (el) { (el.closest('li') || el).hidden = true; });
    var pk = document.getElementById('poll-picker'); if (pk) { pk.hidden = true; }
  }
  var FEW = 30, MAXS = 12;
  var FIXED = [{ c: '~aucun', n: t('poll.opt.aucun') }, { c: '~indecis', n: t('poll.opt.indecis') }, { c: '~abstention', n: t('poll.opt.abstention') }];

  /* ---- état local : identifiant d'appareil anonyme et réponses déjà données ----
     L'identifiant est gardé à trois endroits (mémoire locale, cookie, IndexedDB) : effacer seulement le cache ou les cookies ne le fait pas disparaître. */
  var mine = A.store.get('poll', null) || {};
  var ID_OK = /^[A-Za-z0-9-]{16,64}$/;
  function readCookie() { var m = /(?:^|; )vv_d=([A-Za-z0-9-]{16,64})/.exec(document.cookie || ''); return m ? m[1] : ''; }
  function writeCookie(id) { try { document.cookie = 'vv_d=' + id + '; max-age=31536000; path=/; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : ''); } catch (e) { /* cookies refusés */ } }
  function idb(fn) { // petit accès à IndexedDB, silencieux en cas d'échec
    try {
      var rq = indexedDB.open('vv', 1);
      rq.onupgradeneeded = function () { rq.result.createObjectStore('k'); };
      rq.onsuccess = function () { try { fn(rq.result); } catch (e) { /* ignore */ } };
    } catch (e) { /* IndexedDB indisponible */ }
  }
  function putIdb(id) { idb(function (db) { db.transaction('k', 'readwrite').objectStore('k').put(id, 'device'); }); }
  var tentative = false;
  if (!ID_OK.test(mine.device || '')) {
    var id = readCookie();
    if (!id) {
      tentative = true;  // aucun identifiant connu ici : on laisse IndexedDB répondre avant d'en créer un définitif
      id = ((window.crypto && crypto.randomUUID) ? crypto.randomUUID() : (Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2))).replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
      if (id.length < 16) { id += '0000000000000000'; }
    }
    mine.device = id;
  }
  mine.answers = mine.answers || {}; mine.dept = mine.dept || '';
  mine.first = mine.first || Date.now(); mine.n = mine.n || 0;
  delete mine.choice;
  A.store.set('poll', mine);
  writeCookie(mine.device);
  idb(function (db) { // on lit d'abord IndexedDB : si la mémoire locale et le cookie ont été effacés, on retrouve l'ancien identifiant
    var g = db.transaction('k').objectStore('k').get('device');
    g.onsuccess = function () {
      var old = g.result;
      if (tentative && old && old !== mine.device && ID_OK.test(old) && !Object.keys(mine.answers).length) { mine.device = old; A.store.set('poll', mine); writeCookie(old); }
      putIdb(mine.device);
    };
  });
  /* signature technique grossière (écran arrondi, fuseau, langue) : sert seulement à repérer les envois en masse, côté serveur */
  function techSig() {
    var s = window.screen || {}, r = function (n) { return Math.round((n || 0) / 20) * 20; }, tz = '';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* ignore */ }
    return [r(Math.min(s.width || 0, s.height || 0)), r(Math.max(s.width || 0, s.height || 0)), Math.round((window.devicePixelRatio || 1) * 10) / 10, tz.slice(0, 30), (navigator.language || '').slice(0, 5)].join('|').replace(/[^\w\/|.+ -]/g, '').slice(0, 80);
  }
  var lastCut = null, view = '', token = '', tokenAt = 0, onToken = function () {}, tsId = null, chal = null, chalFail = false, tick = null, justVoted = false, fpHex = '', hwHex = '', sending = false;
  /* Un jeton Turnstile vaut 5 minutes et ne sert qu'une fois : on le renouvelle au bout de 2 min 30, pas au dernier moment */
  var TOKEN_MAX = 150000;
  function tokenOk() { return !!token && Date.now() - tokenAt < TOKEN_MAX; }
  function renewToken() { token = ''; tokenAt = 0; if (window.turnstile && tsId !== null) { try { window.turnstile.reset(tsId); } catch (x) { /* ignore */ } } onToken(); }

  /* ---- scrutins proposés selon la commune enregistrée ---- */
  function cOpt(c) { return { c: norm(c.nom + ' ' + c.pre), n: c.pre + ' ' + c.nom, s: V.parties[c.pa], cand: c }; }
  function listOpts(list) {
    return A.partyGroups(list).map(function (g) {
      var tit = g.cs.filter(function (c) { return c.ps === 0; })[0] || g.cs[0];
      return { c: norm(V.parties[g.pa]), n: V.parties[g.pa], s: t('poll.titulaire', { n: tit.pre + ' ' + tit.nom }) };
    });
  }
  function scopes(forLoc) {
    var out = [{ scope: 'pres', title: t('b.pres'), opts: A.pres.map(cOpt) }], loc = forLoc || A.loc();
    if (!loc) { return { list: out, loc: null }; }
    var p = A.parts(loc), dn = V.deptNames[V.places[loc.pi].d];
    if (p.sen.length) { out.push({ scope: 'sen|' + norm(dn), title: t('b.sen', { d: dn }), opts: p.sen.map(cOpt), multi: 3 }); }
    var byLo = {};
    p.dep.forEach(function (c) { (byLo[c.lo] = byLo[c.lo] || []).push(c); });
    Object.keys(byLo).map(Number).sort(function (a, b) { return V.locs[a].l.localeCompare(V.locs[b].l, 'fr'); }).forEach(function (lo) {
      out.push({ scope: 'dep|' + norm(V.locs[lo].l), title: t('b.dep') + ' · ' + t('b.circo', { c: V.locs[lo].l }), opts: byLo[lo].map(cOpt) });
    });
    if (p.may.length) { out.push({ scope: 'may|' + norm(V.locs[p.may[0].lo].l), title: t('b.may', { c: V.places[loc.pi].n }), opts: listOpts(p.may) }); }
    var needSec = false;
    [['cas', p.cas, t('b.cas')], ['asec', p.asec, t('b.asec')]].forEach(function (x) {
      if (!A.secsOf[loc.pi].length) { return; }
      if (loc.sec < 0) { needSec = true; return; }
      if (x[1].length) { out.push({ scope: x[0] + '|' + norm(V.locs[x[1][0].lo].l) + '|' + norm(V.secs[loc.sec].n), title: x[2] + ' · ' + V.secs[loc.sec].n, opts: listOpts(x[1]) }); }
    });
    return { list: out, loc: loc, needSec: needSec, secs: A.secsOf[loc.pi] };
  }
  /* Ordre alphabétique sur le nom de famille (puis le prénom), le même pour tous. Les listes (maire, CASEC, ASEC) n'ont pas de nom de famille : on les classe par nom de parti. */
  function shuffled(sc) {
    var cmp = function (a, b) { return a.localeCompare(b, 'fr', { sensitivity: 'base' }); };
    return sc.opts.slice().sort(function (x, y) {
      if (x.cand && y.cand) { return cmp(x.cand.nom, y.cand.nom) || cmp(x.cand.pre, y.cand.pre); }
      return cmp(x.n, y.n);
    });
  }
  function myDept(S) { return mine.dept || (S.loc ? V.deptNames[V.places[S.loc.pi].d] : ''); }
  function deptOptions(sel, all) {
    return '<option value="">' + esc(all ? t('poll.all') : t('pk.choose')) + '</option>' + V.deptNames.map(function (n) { return '<option value="' + esc(n) + '"' + (n === sel ? ' selected' : '') + '>' + esc(n) + '</option>'; }).join('');
  }
  var warn = '<div class="notice"><b>' + esc(t('poll.warn.t')) + '</b> ' + esc(t('poll.warn')) + '</div>';
  function answered() { return Object.keys(mine.answers).length; }

  /* ---- édition du sondage ----
     Le service annonce son numéro d'édition (ed, dans /results et /vote). Le 17 novembre 2026 il passe à 2 : les compteurs de la présidentielle, du Sénat et des députés repartent de zéro.
     Les réponses gardées sur cet appareil pour ces trois scrutins ne comptent plus : on les range (mine.old1) et on repropose le formulaire. Maires, CASEC et ASEC ne bougent pas. */
  function checkEd(d) {
    var ed = Number(d && d.ed) || 1;
    if ((mine.ed || 1) >= ed) { return false; }
    var old = mine.old1 || {}, moved = false;
    Object.keys(mine.answers).forEach(function (sc) {
      var k = sc.split('|')[0];
      if (k === 'pres' || k === 'sen' || k === 'dep') { old[sc] = mine.answers[sc]; delete mine.answers[sc]; moved = true; }
    });
    mine.old1 = old; mine.ed = ed; mine.edNote = moved; A.store.set('poll', mine);
    return moved;
  }

  /* ---- formulaire ---- */
  function renderForm(err) {
    var S = scopes(), h = warn + (mine.edNote ? '<div class="notice"><b>' + esc(t('poll.ed2')) + '</b></div>' : '') + '<div id="poll-cut"></div><p class="lead">' + esc(t('poll.intro')) + '</p>';
    if (!S.loc) { h += '<p class="note-s">' + esc(t('poll.needCommune')) + '</p>'; }
    h += '<form id="poll-form">';
    S.list.forEach(function (sc, i) {
      var cur = [].concat((mine.answers[sc.scope] || {}).c || []), type = sc.multi ? 'checkbox' : 'radio';
      h += '<fieldset class="poll-f" data-scope="' + esc(sc.scope) + '"' + (sc.multi ? ' data-max="' + sc.multi + '"' : '') + '><legend>' + esc(sc.title) + '</legend>' +
        (sc.multi ? '<p class="note-s poll-max">' + esc(t('poll.multi', { n: sc.multi })) + ' <b class="poll-cnt"></b></p>' : '') + '<ul class="rows poll-l">' +
        shuffled(sc).concat(FIXED.map(function (f) { return { c: f.c, n: f.n, s: '', fixed: true }; })).map(function (x) {
          return '<li><label class="poll-o' + (x.fixed ? ' fx' : '') + '"><input type="' + type + '" name="r' + i + '" value="' + esc(x.c) + '"' + (x.fixed ? ' data-fixed="1"' : '') + (cur.indexOf(x.c) >= 0 ? ' checked' : '') + '>' + (x.cand ? A.avatar(x.cand) : '') + '<span class="poll-t"><b>' + esc(x.n) + '</b>' + (x.s ? '<span>' + esc(x.s) + '</span>' : '') + (x.cand ? A.decBadge(x.cand) : '') + '</span></label></li>';
        }).join('') + '</ul></fieldset>';
    });
    if (S.needSec) {
      h += '<div class="sec-pick poll-sec"><label><span>' + esc(t('poll.needSection')) + '</span><select id="poll-sec"><option value="-1">' + esc(t('b.sec.choose')) + '</option>' +
        S.secs.map(function (k) { return '<option value="' + k + '">' + esc(V.secs[k].n) + '</option>'; }).join('') + '</select></label></div>';
    }
    h += '<label class="pk-f poll-d"><span>' + esc(t('poll.dept')) + '</span><select id="poll-dept">' + deptOptions(myDept(S)) + '</select></label>' +
      (CFG.turnstileKey ? '<div id="poll-ts" class="poll-ts"></div>' : '') +
      '<p class="pk-msg" id="poll-msg" role="status">' + (err ? esc(err) : '') + '</p>' +
      '<div class="pk-act"><button type="submit" class="btn primary" id="poll-send" disabled>' + esc(t('poll.send')) + '</button>' +
      (answered() ? '<button type="button" class="btn ghost" data-pcancel>' + esc(t('poll.cancel')) + '</button>' : '<button type="button" class="btn ghost" data-pres>' + esc(t('poll.seeResults')) + '</button>') + '</div>' +
      '<p class="note-s">' + esc(t('poll.how')) + '</p></form>';
    root.innerHTML = h;
    var f = document.getElementById('poll-form'), btn = document.getElementById('poll-send');
    function limit(fs) { // Sénat : 3 choix au maximum ; « aucun / ne sait pas / ne votera pas » exclut les candidats
      var max = +fs.getAttribute('data-max'), boxes = fs.querySelectorAll('input[type=checkbox]'), n = fs.querySelectorAll('input[type=checkbox]:checked:not([data-fixed])').length;
      boxes.forEach(function (b) { if (!b.getAttribute('data-fixed')) { b.disabled = !b.checked && n >= max; } });
      var c = fs.querySelector('.poll-cnt'); if (c) { c.textContent = n + ' / ' + max; }
    }
    function upd() { btn.disabled = sending || !f.querySelector('input:checked') || (!!CFG.turnstileKey && !tokenOk()) || !chalReady(); }
    f.addEventListener('change', function (e) {
      var fs = e.target.closest('fieldset[data-max]');
      if (fs) {
        if (e.target.checked) {
          fs.querySelectorAll('input[type=checkbox]').forEach(function (b) { if (b !== e.target && (e.target.getAttribute('data-fixed') ? true : b.getAttribute('data-fixed'))) { b.checked = false; } });
        }
        limit(fs);
      }
      upd();
    });
    f.querySelectorAll('fieldset[data-max]').forEach(limit); upd();
    onToken = upd;
    sgc.formAt = Date.now(); sgc.first = 0; loadCut(); ensureChallenge(); clearInterval(tick); tick = setInterval(function () { if (!document.getElementById('poll-send')) { clearInterval(tick); return; } if (CFG.turnstileKey && token && !sending && !tokenOk()) { renewToken(); } upd(); }, 700);
    if (CFG.turnstileKey) { token = ''; mountTurnstile(); }
  }
  function mountTurnstile() {
    function draw() { if (window.turnstile && document.getElementById('poll-ts')) { tsId = window.turnstile.render('#poll-ts', { sitekey: CFG.turnstileKey, action: 'vote', cData: mine.device, language: window.NVLang === 'ht' ? 'fr' : 'fr', callback: function (tk) { token = tk; tokenAt = Date.now(); onToken(); }, 'expired-callback': function () { token = ''; onToken(); }, 'error-callback': function () { token = ''; onToken(); }, 'refresh-expired': 'auto', 'refresh-timeout': 'auto', retry: 'auto', 'retry-interval': 3000 }); } }
    if (window.turnstile) { draw(); return; }
    var s = document.createElement('script'); s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'; s.async = true; s.onload = draw; document.head.appendChild(s);
  }
  /* Adresse de contact assemblée ici (Cloudflare remplace sinon les adresses écrites dans le HTML) ; ajoutée aux messages d'erreur du sondage */
  var MAIL = 'contact' + String.fromCharCode(64) + 'napvote-ht.com';
  /* mention aux candidats, en haut de la page : visible dans le formulaire comme dans les résultats */
  (function () { var el = document.getElementById('poll-photo'); if (el) { el.innerHTML = esc(t('poll.photoAsk', { m: MAIL })).replace(esc(MAIL), '<a href="mailto:' + esc(MAIL) + '">' + esc(MAIL) + '</a>'); } })();
  function contactHtml() { return ' ' + esc(t('poll.contact')) + ' <a href="mailto:' + MAIL + '">' + MAIL + '</a>'; }
  function setMsg(el, text, help) { el.textContent = text; if (help) { el.insertAdjacentHTML('beforeend', contactHtml()); } }
  function post(path, body) {
    /* text/plain : requête « simple » pour CORS, donc sans pré-vérification (OPTIONS) du navigateur ; le serveur lit le corps comme du JSON dans tous les cas */
    /* 30 s au plus : sur un réseau qui décroche, l'envoi échoue au lieu de laisser le bouton bloqué */
    var ac = window.AbortController ? new AbortController() : null, to = ac ? setTimeout(function () { ac.abort(); }, 30000) : 0;
    return fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: JSON.stringify(body), signal: ac ? ac.signal : undefined })
      .then(function (r) { clearTimeout(to); return r.json().then(function (j) { if (!r.ok) { var e = new Error(j.error || 'erreur'); e.status = r.status; throw e; } return j; }); }, function (er) { clearTimeout(to); throw er; });
  }

  /* ---- signaux de comportement : ce que fait la personne avant d'envoyer (comptés, jamais le contenu des saisies) ----
     Ils servent seulement à repérer l'automatisation, de la même façon pour tous les choix ; conservés 14 jours avec l'envoi. */
  var sgc = { p: 0, k: 0, s: 0, m: 0, tr: 1, first: 0, formAt: 0 };
  if (base) {
    var hit = function (e) { if (!sgc.first) { sgc.first = Date.now(); } if (e && e.isTrusted === false) { sgc.tr = 0; } };
    ['pointerdown', 'touchstart', 'mousedown', 'click'].forEach(function (ev) { document.addEventListener(ev, function (e) { sgc.p++; hit(e); }, true); });
    document.addEventListener('keydown', function (e) { sgc.k++; hit(e); }, true);
    document.addEventListener('mousemove', function () { if (sgc.m < 99) { sgc.m++; } }, { passive: true, capture: true });
    window.addEventListener('scroll', function () { if (sgc.s < 255) { sgc.s++; } }, { passive: true, capture: true });
  }
  function autoFlags() { // indices d'un navigateur piloté par un programme (bits : 1 webdriver, 2 sans interface, 4 variables d'automatisation, 8 sans langue, 16 Chrome sans window.chrome, 32 mobile sans tactile, 64 fenêtre de taille nulle)
    var n = navigator, f = 0, ua = n.userAgent || '';
    try { if (n.webdriver) { f |= 1; } } catch (e) { /* ignore */ }
    if (/HeadlessChrome|PhantomJS|Puppeteer|Playwright/i.test(ua)) { f |= 2; }
    if (window._phantom || window.callPhantom || window.__nightmare || window.domAutomation || window.domAutomationController || document.documentElement.getAttribute('webdriver') || window.__playwright__binding__ || window.__pwInitScripts) { f |= 4; }
    if (!n.languages || !n.languages.length) { f |= 8; }
    if (/Chrome\//.test(ua) && !/Edg|OPR|SamsungBrowser/.test(ua) && !window.chrome) { f |= 16; }
    if (/Android|iPhone|iPad/.test(ua) && !(n.maxTouchPoints > 0)) { f |= 32; }
    if (!window.outerWidth || !window.innerWidth) { f |= 64; }
    return f;
  }
  function signals() {
    var now = Date.now();
    return { o: sgc.formAt ? now - sgc.formAt : 0, i: sgc.first ? now - sgc.first : 0, p: Math.min(sgc.p, 255), k: Math.min(sgc.k, 255), s: sgc.s, m: sgc.m, f: autoFlags(), tr: sgc.tr, a: Math.round((now - (mine.first || now)) / 1000), n: Math.min(mine.n || 0, 255) };
  }

  /* ---- défi signé : jeton demandé au service à l'ouverture du formulaire ; l'envoi n'est possible qu'après quelques secondes ---- */
  function ensureChallenge(force) {
    if (!base || (chal && !force && Date.now() - chal.got < 20 * 60000)) { return; }
    chal = null; chalFail = false;
    post('/challenge', { device: mine.device }).then(function (c) { c.got = Date.now(); chal = c; }, function () { chalFail = true; });
  }
  function chalReady() {
    if (chalFail) { return true; }  // service du défi injoignable : le service décidera
    if (!chal) { return false; }
    var age = Date.now() - chal.got;
    if (age > 25 * 60000) { ensureChallenge(true); return false; }
    return age >= (chal.min || 5000) + 1000;
  }
  /* ---- empreinte du navigateur (web seulement, jamais dans les applications) : un code calculé ici, mélangé à un secret par le service ---- */
  function sha256hex(str) { return crypto.subtle.digest('SHA-256', new TextEncoder().encode(str)).then(function (d) { return Array.prototype.map.call(new Uint8Array(d), function (x) { return ('0' + x.toString(16)).slice(-2); }).join(''); }); }
  function fpCanvas() {
    try { var c = document.createElement('canvas'); c.width = 240; c.height = 60; var x = c.getContext('2d'); x.textBaseline = 'top'; x.font = '16px Arial'; x.fillStyle = '#f60'; x.fillRect(10, 5, 100, 30); x.fillStyle = '#069'; x.fillText('NapVote ✓ éàç 123', 4, 12); x.fillStyle = 'rgba(102,204,0,0.6)'; x.font = '18px serif'; x.fillText('NapVote ✓ éàç 123', 6, 30); return c.toDataURL(); } catch (e) { return ''; }
  }
  function fpWebgl() {
    try { var c = document.createElement('canvas'), g = c.getContext('webgl') || c.getContext('experimental-webgl'); if (!g) { return ''; } var d = g.getExtension('WEBGL_debug_renderer_info'); return [g.getParameter(g.VERSION), g.getParameter(g.MAX_TEXTURE_SIZE), g.getParameter(g.MAX_VERTEX_ATTRIBS), d ? g.getParameter(d.UNMASKED_VENDOR_WEBGL) : '', d ? g.getParameter(d.UNMASKED_RENDERER_WEBGL) : ''].join('~'); } catch (e) { return ''; }
  }
  function fpFonts() {
    try {
      var base = ['monospace', 'sans-serif', 'serif'], test = ['Arial', 'Verdana', 'Georgia', 'Times New Roman', 'Courier New', 'Roboto', 'Noto Sans', 'Helvetica', 'Tahoma', 'Trebuchet MS', 'Comic Sans MS', 'Impact', 'Segoe UI', 'Ubuntu', 'Droid Sans'];
      var sp = document.createElement('span'); sp.style.cssText = 'position:absolute;left:-9999px;font-size:72px'; sp.textContent = 'mmmmmmmmmmlli'; document.body.appendChild(sp);
      var w = {}; base.forEach(function (b) { sp.style.fontFamily = b; w[b] = sp.offsetWidth; });
      var out = test.map(function (f) { return base.some(function (b) { sp.style.fontFamily = '"' + f + '",' + b; return sp.offsetWidth !== w[b]; }) ? 1 : 0; }).join('');
      sp.remove(); return out;
    } catch (e) { return ''; }
  }
  function fpGpu() {
    try { var cv = document.createElement('canvas'), g = cv.getContext('webgl') || cv.getContext('experimental-webgl'); if (!g) { return ''; } var d = g.getExtension('WEBGL_debug_renderer_info'); return d ? g.getParameter(d.UNMASKED_VENDOR_WEBGL) + '~' + g.getParameter(d.UNMASKED_RENDERER_WEBGL) : ''; } catch (e) { return ''; }
  }
  function computeHw() { // ne dépend que de l'appareil, pas du navigateur
    var n = navigator, sc = window.screen || {}, tz = '';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* ignore */ }
    return sha256hex([Math.min(sc.width || 0, sc.height || 0), Math.max(sc.width || 0, sc.height || 0), sc.colorDepth, window.devicePixelRatio, n.hardwareConcurrency, n.maxTouchPoints, tz, n.platform, fpGpu()].join('||'));
  }
  function computeFp() {
    var n = navigator, sc = window.screen || {}, tz = '';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* ignore */ }
    return sha256hex([n.userAgent, n.platform, n.language, (n.languages || []).join(','), n.hardwareConcurrency, n.deviceMemory, n.maxTouchPoints, sc.width, sc.height, sc.colorDepth, window.devicePixelRatio, tz, new Date().getTimezoneOffset(), fpCanvas(), fpWebgl(), fpFonts()].join('||'));
  }
  if (base && !A.native && window.crypto && crypto.subtle) { try { computeFp().then(function (h) { fpHex = h; }, function () { /* ignore */ }); computeHw().then(function (h) { hwHex = h; }, function () { /* ignore */ }); } catch (e) { /* ignore */ } }

  /* ---- période retirée des résultats de la présidentielle : bandeau et invitation à confirmer son choix ---- */
  function fdt(iso) { return new Date(iso).toLocaleString([], { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }); }
  function cutBanner(cut) {
    if (!cut) { return ''; }
    return '<div class="notice"><b>' + esc(t('poll.cut', { a: fdt(cut.from), b: fdt(cut.to) })) + '</b></div>';
  }
  function needsConfirm(cut) { var a = (mine.answers.pres || {}); return !!(cut && a.c && !(a.at && a.at > Date.parse(cut.to))); }
  function loadCut() {  // dans le formulaire, on va chercher la période retirée pour l'afficher avant de voter
    var box = document.getElementById('poll-cut'); if (!box) { return; }
    if (lastCut) { box.innerHTML = cutBanner(lastCut); return; }
    post('/results', { scopes: ['pres'], dept: '' }).then(function (d) { lastCut = d.cut || null; var b = document.getElementById('poll-cut'); if (b) { b.innerHTML = cutBanner(lastCut); } }, function () { /* sans effet */ });
  }

  /* ---- résultats ---- */
  function nameOf(sc, c) {
    var o = null; sc.opts.forEach(function (x) { if (x.c === c) { o = x; } });
    if (o) { return o.n; }
    var f = FIXED.filter(function (x) { return x.c === c; })[0];
    return f ? f.n : c;
  }
  A.pollScopes = function (l) { return scopes(l); }; A.pollNameOf = nameOf; A.pollPost = post;  // utilisés par la page « Résultats du sondage » (sondage-res.js)
  /* classement d'un scrutin : toutes les options du bulletin, y compris celles à 0 voix (une liste ne disparaît pas parce que personne ne l'a encore choisie) */
  function rowsOf(sc, d) {
    var rows = Object.keys(d.choices || {}).map(function (k) { return { c: k, n: d.choices[k] }; });
    sc.opts.forEach(function (o) { if (!(o.c in (d.choices || {}))) { rows.push({ c: o.c, n: 0 }); } });
    return rows.sort(function (x, y) { return y.n - x.n || (x.n ? 0 : nameOf(sc, x.c).localeCompare(nameOf(sc, y.c), 'fr')); });
  }
  A.pollRows = rowsOf;
  function subOf(sc, c) { var o = null; sc.opts.forEach(function (x) { if (x.c === c) { o = x; } }); return o && o.s ? o.s : ''; }  // parti du candidat, ou titulaire de la liste (maire, CASEC, ASEC)
  A.pollSubOf = subOf;
  function avOf(sc, c) { var o = null; sc.opts.forEach(function (x) { if (x.c === c) { o = x; } }); return o && o.cand ? A.avatar(o.cand) : ''; }  // photo ou initiales du candidat (pas pour les listes de maire, CASEC, ASEC)
  A.pollAvOf = avOf;
  function candOf(sc, c) { var o = null; sc.opts.forEach(function (x) { if (x.c === c) { o = x; } }); return (o && o.cand) || null; }  // null pour les listes et les choix « aucun », etc.
  A.pollCandOf = candOf;
  A.pollSummary = function () { // choix de l'électeur, du président jusqu'au maire, pour la carte de partage
    var S = scopes(), items = [];
    S.list.forEach(function (sc) {
      var a = mine.answers[sc.scope];
      if (!a || ['pres', 'sen', 'dep', 'may'].indexOf(sc.scope.split('|')[0]) < 0) { return; }
      items.push({ title: sc.title, names: [].concat(a.c).map(function (c) { var d = A.decText(candOf(sc, c)); return nameOf(sc, c) + (d ? ' (' + d + ')' : ''); }) });
    });
    var l = S.loc;
    return { items: items, commune: l ? V.places[l.pi].n : '', dept: l ? V.deptNames[V.places[l.pi].d] : (mine.dept || '') };
  };
  function lastCheck(data) { return data.asof ? new Date(data.asof).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''; }  /* heure de la dernière vérification horaire */
  function renderResults(S, data, dept, failed) {
    var h = warn;
    if (failed) { root.innerHTML = h + '<p class="empty">' + esc(t('poll.err')) + contactHtml() + '</p><p><button type="button" class="btn" data-pretry>' + esc(t('err.reload')) + '</button></p>'; return; }
    lastCut = data.cut || lastCut;
    h += cutBanner(data.cut) + (needsConfirm(data.cut) ? '<p class="note-s">' + esc(t('poll.confirm')) + ' <button type="button" class="btn sm" data-pedit>' + esc(t('poll.confirmBtn')) + '</button></p>' : '') + '<h2 class="poll-rt">' + esc(t('poll.results')) + '</h2>' + (data.raw ? '<p class="note-s"><b>' + esc(t('poll.live', { h: lastCheck(data) })) + '</b></p>' : data.asof ? '<p class="note-s">' + esc(t('poll.asof', { h: new Date(data.asof).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) })) + '</p>' : '') + (justVoted && !data.raw ? '<p class="note-s"><b>' + esc(t('poll.later')) + '</b></p>' : '') + '<p class="note-s">' + esc(t('poll.dup')) + '</p>' + (((data.scopes.pres || {}).adj > 0) ? '<p class="note-s"><b>' + esc(t('poll.adj', { n: fmt(data.scopes.pres.adj) })) + '</b></p>' : '');
    S.list.forEach(function (sc) {
      var d = data.scopes[sc.scope] || { total: 0, choices: {} }, rows = rowsOf(sc, d);
      var mx = rows.length ? rows[0].n : 1, mineC = [].concat((mine.answers[sc.scope] || {}).c || []);
      h += '<section class="poll-r"><div class="poll-h"><h3>' + esc(sc.title) + '</h3>' + (sc.scope === 'pres' ? '<label class="field2">' + esc(t('pk.dept')) + ' <select id="poll-fdept">' + deptOptions(dept, true) + '</select></label>' : '') + '</div>' +
        '<p class="note-s" style="margin-top:4px">' + esc(d.total >= 200 ? t('poll.totalA', { n: fmt(Math.round(d.total / (sc.scope === 'pres' ? 100 : 10)) * (sc.scope === 'pres' ? 100 : 10)) }) : t(d.total > 1 ? 'poll.total' : 'poll.total1', { n: fmt(d.total) })) + (sc.scope === 'pres' && dept ? ' · ' + esc(dept) : '') + '</p>';
      if (data.raw && d.fresh > 0) { h += '<p class="note-s">' + esc(t('poll.fresh', { n: fmt(d.fresh), h: lastCheck(data) })) + '</p>'; }
      if (sc.scope !== 'pres' && d.adj > 0) { h += '<p class="note-s"><b>' + esc(t('poll.adjS', { n: fmt(d.adj) })) + '</b></p>'; }
      if (sc.scope === 'pres' && dept && d.total > 0 && d.total < FEW) { h += '<p class="note-s">' + esc(t('poll.few')) + '</p>'; }
      if (sc.multi && d.total) { h += '<p class="note-s">' + esc(t('poll.multiNote', { n: sc.multi })) + '</p>'; }
      if (!d.total) { h += '<p class="empty">' + esc(t('poll.none')) + '</p>'; }
      else {
        h += '<ul class="rank">' + rows.map(function (r) {
          var pc = Math.round(100 * r.n / d.total);
          var av = avOf(sc, r.c);
          return '<li' + (r.c.charAt(0) === '~' ? '' : (['may', 'cas', 'asec'].indexOf(sc.scope.split('|')[0]) >= 0 ? ' class="upn"' : ' class="ups"')) + '><div class="rk hist-r"><span class="rk-l' + (av ? ' rk-w' : '') + '">' + av + '<span class="rk-t">' + esc(nameOf(sc, r.c)) + (subOf(sc, r.c) ? '<small class="rk-s">' + esc(subOf(sc, r.c)) + '</small>' : '') + A.decBadge(candOf(sc, r.c)) + (mineC.indexOf(r.c) >= 0 ? ' <span class="poll-me">✓ ' + esc(t('poll.mine')) + '</span>' : '') + '</span></span><span class="rk-b"><i style="width:' + Math.round(100 * r.n / mx) + '%"></i></span><span class="rk-n">' + pc.toLocaleString('fr-FR') + ' %</span></div></li>';
        }).join('') + '</ul>';
      }
      h += '</section>';
    });
    if (!S.loc) { h += '<p class="note-s">' + esc(t('poll.needCommune')) + '</p>'; }
    h += '<p class="note-s">' + esc(t('poll.how')) + '</p><div class="pk-act">' + (A.pollSummary().items.length ? '<button type="button" class="btn primary" data-pshare>' + esc(t('poll.share')) + '</button>' : '') + '<button type="button" class="btn ' + (answered() ? 'ghost' : 'primary') + '" data-pedit>' + esc(t(answered() ? 'poll.change' : 'poll.vote')) + '</button></div>';
    root.innerHTML = h;
  }
  function showResults(dept, fresh) {
    var S = scopes(); view = 'results';
    root.innerHTML = warn + '<p class="empty">…</p>';
    var ids = S.list.slice(0, MAXS).map(function (s) { return s.scope; });
    post('/results', { scopes: ids, dept: dept || '', t: fresh ? Date.now() : 0, raw: true }).then(function (d) { if (view === 'results') { if (checkEd(d)) { view = 'form'; renderForm(); return; } renderResults(S, d, dept || '', false); } }, function () { renderResults(S, null, dept || '', true); });
  }
  function show() {
    if (!base) { root.innerHTML = '<p class="empty">' + esc(t('poll.soon')) + '</p>'; return; }
    if (view === 'form' || (!view && (!answered() || mine.edNote))) { view = 'form'; renderForm(); } else { showResults(''); }
  }

  /* ---- événements ---- */
  root.addEventListener('submit', function (e) {
    e.preventDefault();
    if (sending) { return; }  // un envoi est déjà en cours : un second appui ne doit pas renvoyer le même jeton anti-robot (refusé comme « déjà utilisé »)
    var f = e.target, btn = document.getElementById('poll-send'), msg = document.getElementById('poll-msg'), votes = [];
    f.querySelectorAll('fieldset[data-scope]').forEach(function (fs) {
      var chs = [].slice.call(fs.querySelectorAll('input:checked')).map(function (i) { return i.value; });
      if (chs.length) { votes.push({ scope: fs.getAttribute('data-scope'), choices: chs }); }
    });
    if (!votes.length) { msg.textContent = t('poll.nosel'); return; }
    var dept = document.getElementById('poll-dept').value;
    sending = true; btn.disabled = true; msg.textContent = '';
    function resetWidget() { renewToken(); }
    function ready() { return (!CFG.turnstileKey || tokenOk()) && chalReady(); }
    /* attend un jeton anti-robot et un défi frais (45 s au plus ; au bout de 15 s sans jeton, la case est redessinée). Sans jeton valide on n'envoie pas : le service refuserait l'envoi (« robot:absent ») et la tentative serait perdue */
    function whenReady(go) {
      var t0 = Date.now(), redrawn = false;
      (function w() {
        if (ready()) { go(); return; }
        var waited = Date.now() - t0;
        if (waited > 45000) { var e = new Error('robot'); e.status = 403; fail(e); return; }
        if (waited > 15000 && !redrawn && CFG.turnstileKey && !token && window.turnstile && tsId !== null) { redrawn = true; try { window.turnstile.remove(tsId); } catch (x) { /* ignore */ } tsId = null; mountTurnstile(); }
        setTimeout(w, 400);
      })();
    }
    function fail(er) {
      sending = false; btn.disabled = true;
      var wait = er.message === 'defi' || er.message === 'defi_tot';
      setMsg(msg, wait ? t('poll.wait') : (er.message === 'empreinte' ? t('poll.fp') : (er.status === 429 ? t('poll.limit') : (er.message === 'maintenance' ? t('poll.maint') : (er.status === 403 ? t(er.message === 'reseau' ? 'poll.net' : 'poll.bot') : t('poll.err'))))), !wait);
    }
    function send(again) {
      post('/vote', { device: mine.device, dept: dept, votes: votes, token: token, sig: techSig(), ch: chal ? { t: chal.t, n: chal.n, s: chal.s } : undefined, fp: fpHex || undefined, hw: hwHex || undefined, sg: signals() }).then(function (r) {
        votes.forEach(function (v) { mine.answers[v.scope] = { c: v.choices, at: Date.now() }; });
        mine.dept = dept; mine.n = (mine.n || 0) + 1; mine.ed = Number(r && r.ed) || mine.ed || 1; mine.edNote = false; A.store.set('poll', mine); token = ''; chal = null; justVoted = true; sending = false;
        A.toast(t('poll.thanks')); showResults('', true);
      }, function (er) {
        resetWidget(); ensureChallenge(true);
        /* jeton anti-robot expiré ou défi périmé : une seule nouvelle tentative automatique, sans que la personne ait à recommencer */
        var stale = er.message === 'defi' || (er.status === 403 && er.message !== 'reseau' && er.message !== 'hote');
        if (again && stale) { msg.textContent = t('poll.retry'); setTimeout(function () { whenReady(function () { send(false); }); }, 6500); return; }
        fail(er);
      });
    }
    if (ready()) { send(true); } else { if (CFG.turnstileKey && token && !tokenOk()) { resetWidget(); } msg.textContent = t('poll.retry'); whenReady(function () { msg.textContent = ''; send(true); }); }
  });
  root.addEventListener('click', function (e) {
    if (e.target.closest('[data-pedit]')) { view = 'form'; renderForm(); return; }
    if (e.target.closest('[data-pcancel]')) { view = 'results'; showResults(''); return; }
    if (e.target.closest('[data-pres]')) { showResults(''); return; }
    if (e.target.closest('[data-pretry]')) { show(); }
  });
  root.addEventListener('change', function (e) {
    if (e.target.id === 'poll-fdept') { showResults(e.target.value); }
    if (e.target.id === 'poll-sec') { var l = A.loc(); if (l && +e.target.value >= 0) { A.setLoc(l.pi, +e.target.value); } }
  });
  A.onPage(function (p) { if (p === 'poll') { view = ''; justVoted = false; show(); } });
  A.on('loc', function () { if (!document.getElementById('p-poll').hidden) { show(); } });
  var hp = document.querySelector('[data-poll-home] .btn');
  if (hp) { hp.addEventListener('click', function () { A.show('poll'); }); }
})();
