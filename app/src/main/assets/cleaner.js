/*
 * Cleanterest: quita los pines promocionados (y los que contengan palabras
 * bloqueadas) del feed de Pinterest web.
 *
 * 1. Intercepta las respuestas JSON de Pinterest (fetch y XHR) y los datos
 *    iniciales incrustados en la página, y elimina los pines de anuncio ANTES
 *    de que la web los pinte: así no quedan huecos.
 * 2. Como red de seguridad, oculta en el DOM las tarjetas que muestren una
 *    etiqueta de patrocinio y que se hayan colado.
 */
(function () {
  'use strict';
  // Solo en la página principal: ni en iframes (inicio de sesión de Google,
  // anuncios de terceros...) ni dos veces en la misma página.
  if (window.__cleanterest || window.top !== window) return;

  var CONFIG = __CONFIG__;

  /* ---------- 0. Modo oscuro estable ---------- */

  /*
   * Con el móvil en oscuro, la app activa el oscurecido automático del motor
   * del WebView, que oscurece la página desde el primer pintado y deja las
   * fotos como están. Para que no se desactive ni cambie a mitad de carga:
   *  - las declaraciones de "admito modo oscuro" de la página se cambian a
   *    "light" (si no, el motor deja de oscurecer mientras Pinterest aún pinta claro);
   *  - a los scripts de Pinterest se les dice que el sistema está en claro, para
   *    que no salten de un modo a otro: el oscurecido lo pone siempre el motor.
   */
  var forceDark = CONFIG.forceDark === true;
  if (forceDark) {
    var fixMeta = function (m) {
      if (m && m.tagName === 'META' && (m.getAttribute('name') || '').toLowerCase() === 'color-scheme' &&
          m.getAttribute('content') !== 'light') m.setAttribute('content', 'light');
    };
    var addSchemeStyle = function () {
      var st = document.createElement('style');
      st.textContent = ':root{color-scheme:light !important}';
      (document.head || document.documentElement).appendChild(st);
      var metas = document.getElementsByTagName('meta');
      for (var i = 0; i < metas.length; i++) fixMeta(metas[i]);
    };
    if (document.documentElement) addSchemeStyle();
    else {
      var waitRoot = new MutationObserver(function () {
        if (document.documentElement) { waitRoot.disconnect(); addSchemeStyle(); }
      });
      waitRoot.observe(document, { childList: true });
    }
    new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        var m = muts[i];
        if (m.type === 'attributes') fixMeta(m.target);
        else for (var j = 0; j < m.addedNodes.length; j++) {
          var n = m.addedNodes[j];
          if (n.tagName === 'META') fixMeta(n);
          else if (n.tagName === 'HEAD' && n.getElementsByTagName) {
            var ms = n.getElementsByTagName('meta');
            for (var k = 0; k < ms.length; k++) fixMeta(ms[k]);
          }
        }
      }
    }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['content'] });

    var origMatchMedia = window.matchMedia;
    if (origMatchMedia) {
      window.matchMedia = function (q) {
        var str = String(q);
        if (/prefers-color-scheme\s*:\s*dark/i.test(str)) return origMatchMedia.call(window, str.replace(/dark/ig, 'light'));
        return origMatchMedia.apply(window, arguments);
      };
    }
  }

  var hideAds = CONFIG.hideAds !== false;
  var keywords = (CONFIG.keywords || [])
    .map(function (k) { return String(k).toLowerCase().trim(); })
    .filter(Boolean);

  var removed = 0;   // quitados de los datos (no dejan hueco)
  var domHidden = 0; // ocultos en la página (red de seguridad)
  var reportTimer = null;
  window.__cleanterest = { removed: function () { return removed; }, hidden: function () { return domHidden; } };

  function report() {
    try { window.CleanerBridge && window.CleanerBridge.report(removed, domHidden); } catch (e) { }
  }
  function scheduleReport() {
    if (!reportTimer) reportTimer = setTimeout(function () { reportTimer = null; report(); }, 300);
  }
  function bump(n) {
    if (!n) return;
    removed += n;
    scheduleReport();
  }

  /* ---------- 1b. En qué tablero se ha guardado ---------- */

  // Nombres de tablero vistos (id -> nombre) y pines guardados (pin -> tablero).
  var boardNames = {};
  var SAVED_KEY = 'clt_saved_in';
  var savedIn = {};
  try { savedIn = JSON.parse(localStorage.getItem(SAVED_KEY) || '{}') || {}; } catch (e) { savedIn = {}; }

  function collectBoards(node, depth) {
    if (depth > 12 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (var i = 0; i < node.length; i++) collectBoards(node[i], depth + 1); return; }
    if ((node.type === 'board' || node.__typename === 'Board') && node.id && typeof node.name === 'string') boardNames[String(node.id)] = node.name;
    for (var k in node) if (node[k] && typeof node[k] === 'object') collectBoards(node[k], depth + 1);
  }
  function isSaveUrl(url) {
    return /RepinResource\/create|PinResource\/create|BoardPinResource|SavePin|repin/i.test(url || '');
  }
  function bodyText(b) {
    if (!b) return '';
    if (typeof b === 'string') return b;
    try { if (b instanceof URLSearchParams) return b.toString(); } catch (e) { }
    try { if (b instanceof FormData) { var o = []; b.forEach(function (v, k) { o.push(k + '=' + encodeURIComponent(v)); }); return o.join('&'); } } catch (e) { }
    return '';
  }
  function onApiResponse(url, reqBody, text) {
    if (typeof text !== 'string' || text.charAt(0) !== '{' && text.charAt(0) !== '[') return;
    var isBoards = /Board/i.test(url) && !isSaveUrl(url);
    var isSave = isSaveUrl(url);
    if (!isBoards && !isSave) return;
    var data; try { data = JSON.parse(text); } catch (e) { return; }
    collectBoards(data, 0);
    if (!isSave) return;
    var body = ''; try { body = decodeURIComponent(bodyText(reqBody).replace(/\+/g, ' ')); } catch (e) { body = bodyText(reqBody); }
    var bm = /"board_id"\s*:\s*"?(\d+)/.exec(body), pm = /"pin_id"\s*:\s*"?(\d+)/.exec(body);
    var name = '';
    (function find(n, d) {
      if (name || d > 8 || !n || typeof n !== 'object') return;
      if (n.board && typeof n.board === 'object' && typeof n.board.name === 'string') { name = n.board.name; return; }
      for (var k in n) if (n[k] && typeof n[k] === 'object') find(n[k], d + 1);
    })(data, 0);
    if (!name && bm) name = boardNames[bm[1]] || '';
    if (!name) return;
    var pinId = pm ? pm[1] : ((/\/pin\/(\d+)/.exec(location.pathname) || [])[1] || '');
    if (pinId) {
      savedIn[pinId] = name;
      var keys = Object.keys(savedIn);
      if (keys.length > 300) delete savedIn[keys[0]];
      try { localStorage.setItem(SAVED_KEY, JSON.stringify(savedIn)); } catch (e) { }
    }
    showToast('Guardado en ' + name);
    setTimeout(labelSaved, 300);
  }

  function showToast(msg) {
    if (!document.body) return;
    var old = document.getElementById('clt-toast');
    if (old) old.remove();
    var t = document.createElement('div');
    t.id = 'clt-toast';
    t.textContent = msg;
    t.style.cssText = 'position:fixed;left:50%;bottom:96px;transform:translateX(-50%);z-index:2147483647;' +
      'max-width:80vw;padding:12px 20px;border-radius:24px;background:#111;color:#fff;font:600 15px/1.3 sans-serif;' +
      'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:0 2px 12px rgba(0,0,0,.4);pointer-events:none;' +
      'transition:opacity .3s;opacity:1';
    document.body.appendChild(t);
    setTimeout(function () { t.style.opacity = '0'; setTimeout(function () { t.remove(); }, 400); }, 2500);
  }

  // En el pin abierto, el botón "Guardado" pasa a decir "Guardado en <tablero>".
  function labelSaved() {
    var m = /\/pin\/(\d+)/.exec(location.pathname);
    var name = m && savedIn[m[1]];
    if (!name) return;
    var list = document.querySelectorAll('button,[role="button"]');
    for (var i = 0; i < list.length; i++) {
      var b = list[i];
      if (b.closest(CARD_SEL)) continue;
      var t = (b.textContent || '').trim().toLowerCase();
      if (t !== 'guardado' && t !== 'saved') continue;
      if (b.getAttribute('data-clt-board') !== name) b.setAttribute('data-clt-board', name);
    }
  }

  /* ---------- 1. Filtrado de datos ---------- */

  // Anuncios ya vistos en pantalla (por id de pin): se quitan de los datos
  // la próxima vez que lleguen, antes de pintarse, sin dejar hueco.
  var LEARN_KEY = 'clt_ad_ids';
  var adIds = [];
  try { adIds = JSON.parse(localStorage.getItem(LEARN_KEY) || '[]') || []; } catch (e) { adIds = []; }
  var adIdSet = new Set(adIds);
  var AD_ID_RE = null;
  function rebuildAdIdRe() {
    AD_ID_RE = adIds.length ? new RegExp('"(?:id|pin_id|entityId)"\\s*:\\s*"(?:' + adIds.join('|') + ')"') : null;
  }
  rebuildAdIdRe();
  function learnAdId(id) {
    id = String(id || '');
    if (!/^\d{6,25}$/.test(id) || adIdSet.has(id)) return;
    adIdSet.add(id); adIds.push(id);
    if (adIds.length > 150) adIdSet.delete(adIds.shift());
    try { localStorage.setItem(LEARN_KEY, JSON.stringify(adIds)); } catch (e) { }
    rebuildAdIdRe();
  }

  function isAdObject(o) {
    if (adIdSet.size && typeof o.id === 'string' && adIdSet.has(o.id) && (o.images || o.image_signature || o.grid_title !== undefined || o.type === 'pin' || o.__typename === 'Pin')) return true;
    if (o.is_promoted === true || o.isPromoted === true) return true;
    if (o.promoter && typeof o.promoter === 'object') return true;
    if (o.is_ad === true || o.isAd === true) return true;
    if (o.is_sponsored === true || o.isSponsored === true) return true;
    if (o.is_promoted_ad === true || o.isPromotedAd === true) return true;
    if (o.is_shopping_ad === true || o.isShoppingAd === true) return true;
    if (typeof o.ad_destination_url === 'string' && o.ad_destination_url) return true;
    if (o.promoted_by && typeof o.promoted_by === 'object') return true;
    if (typeof o.type === 'string' && /promoted/i.test(o.type)) return true;
    if (typeof o.__typename === 'string' && /promoted|sponsored/i.test(o.__typename)) return true;
    return false;
  }

  function looksLikePin(o) {
    return o.type === 'pin' || o.__typename === 'Pin' ||
      ('grid_title' in o) || ('gridTitle' in o) || ('images' in o && 'id' in o);
  }

  function pinText(o) {
    var parts = [o.title, o.grid_title, o.gridTitle, o.description, o.closeup_unified_description,
      o.alt_text, o.altText, o.auto_alt_text, o.autoAltText, o.domain, o.link];
    if (o.rich_summary) parts.push(o.rich_summary.display_name);
    if (o.board) parts.push(o.board.name);
    if (o.pinner) parts.push(o.pinner.username, o.pinner.full_name, o.pinner.fullName);
    return parts.filter(function (p) { return typeof p === 'string'; }).join(' ').toLowerCase();
  }

  function hasKeyword(text) {
    for (var i = 0; i < keywords.length; i++) if (text.indexOf(keywords[i]) !== -1) return true;
    return false;
  }

  function isFiltered(o) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
    // Aristas de Relay/GraphQL: { node: { ...pin } }
    if (o.node && typeof o.node === 'object' && !Array.isArray(o.node) && isFiltered(o.node)) return true;
    if (hideAds && isAdObject(o)) return true;
    if (keywords.length && looksLikePin(o) && hasKeyword(pinText(o))) return true;
    return false;
  }

  // Listas que se han quedado vacías al quitarles anuncios.
  var emptied = new WeakSet();

  // Un bloque (carrusel, módulo de productos...) cuya lista de contenido se ha
  // quedado vacía por quitar anuncios: también se quita, para que no deje hueco.
  function becameEmpty(o) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
    for (var k in o) {
      var v = o[k];
      if (Array.isArray(v) && emptied.has(v)) return true;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (var k2 in v) { if (Array.isArray(v[k2]) && emptied.has(v[k2])) return true; }
      }
    }
    return false;
  }

  function clean(node, depth) {
    if (depth > 60 || !node || typeof node !== 'object') return 0;
    var n = 0;
    if (Array.isArray(node)) {
      var had = node.length;
      for (var i = node.length - 1; i >= 0; i--) {
        if (isFiltered(node[i])) { node.splice(i, 1); n++; continue; }
        var r = clean(node[i], depth + 1);
        n += r;
        if (r && becameEmpty(node[i])) node.splice(i, 1);
      }
      if (had && !node.length && n) emptied.add(node);
    } else {
      for (var k in node) {
        if (Object.prototype.hasOwnProperty.call(node, k)) {
          var v = node[k];
          if (v && typeof v === 'object') n += clean(v, depth + 1);
        }
      }
    }
    return n;
  }

  // Comprobación barata antes de parsear: la mayoría de respuestas no traen
  // anuncios y se devuelven tal cual, sin coste extra.
  var AD_HINT = new RegExp(
    '"(?:is_promoted|isPromoted|is_ad|isAd|is_sponsored|isSponsored|is_promoted_ad|isPromotedAd|is_shopping_ad|isShoppingAd)"\\s*:\\s*true' +
    '|"(?:promoter|promoted_by)"\\s*:\\s*\\{|"ad_destination_url"\\s*:\\s*"[^"]' +
    '|"(?:type|__typename)"\\s*:\\s*"[^"]*(?:romoted|ponsored)');

  /* ---------- Modo diagnóstico (solo si se activa en Ajustes) ---------- */

  // Apunta los nombres de campos relacionados con publicidad que manda Pinterest
  // (solo nombres y tipo de valor, nunca contenido), para poder afinar el filtro.
  var diag = CONFIG.diag === true;
  var diagKeys = {};
  var diagUrls = [];
  var DIAG_RE = /"([A-Za-z_]*(?:promot|sponsor|advertis|shopping|campaign|[Aa]d_|_ad"|[a-z]Ad[A-Z"]|isAd)[A-Za-z_]*)"\s*:\s*("[^"]{0,1}|true|false|null|-?\d|\{|\[)/g;
  function diagRecord(url, text) {
    if (!diag || typeof text !== 'string') return;
    if (diagUrls.length < 40) diagUrls.push(String(url).replace(/\?.*/, '').slice(0, 120));
    DIAG_RE.lastIndex = 0;
    var m, count = 0;
    while ((m = DIAG_RE.exec(text)) && count++ < 2000) {
      var v = m[2], kind = v === 'true' || v === 'false' || v === 'null' ? v : v[0] === '"' ? 'texto' : v === '{' ? 'objeto' : v === '[' ? 'lista' : 'número';
      var key = m[1] + ' = ' + kind;
      diagKeys[key] = (diagKeys[key] || 0) + 1;
    }
  }

  function describeEl(el) {
    var parts = [el.tagName.toLowerCase()];
    ['data-test-id', 'data-grid-item', 'role', 'aria-label', 'data-test-giftwrap'].forEach(function (a) {
      if (el.hasAttribute && el.hasAttribute(a)) parts.push(a + '="' + String(el.getAttribute(a)).slice(0, 40) + '"');
    });
    return parts.join(' ');
  }

  function diagReport() {
    var out = ['Cleanterest diagnóstico', 'url: ' + location.pathname,
      'quitados de datos: ' + removed + ' | ocultos en página: ' + domHidden, '', '# Campos de publicidad vistos'];
    Object.keys(diagKeys).sort().forEach(function (k) { out.push(k + '  (x' + diagKeys[k] + ')'); });
    out.push('', '# Peticiones', diagUrls.join('\n'), '', '# Estructura en pantalla');
    var seen = new Set();
    for (var y = 120; y < window.innerHeight; y += 140) {
      var el = document.elementFromPoint(window.innerWidth / 2, y), chain = [];
      for (var i = 0; el && el !== document.body && i < 12; i++, el = el.parentElement) {
        var d = describeEl(el);
        if (d.indexOf(' ') !== -1) chain.push(d);
      }
      var line = 'y=' + y + ': ' + chain.join(' < ');
      if (!seen.has(line)) { seen.add(line); out.push(line); }
    }
    // Textos cortos tipo etiqueta (p. ej. "Patrocinado") que haya en pantalla.
    var labels = {};
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null), node;
    while ((node = walker.nextNode())) {
      var t = node.nodeValue.trim();
      if (t && t.length <= 25 && /promo|patroc|sponsor|anunci|public|ad\b/i.test(t)) labels[t] = 1;
    }
    out.push('', '# Etiquetas', Object.keys(labels).join(' | ') || '(ninguna)');
    return out.join('\n');
  }
  window.__cleanterest_diag = diagReport;

  function filterJsonText(text, url) {
    if (typeof text !== 'string' || text.length < 2) return text;
    if (diag) diagRecord(url || '', text);
    var c = text.charAt(0);
    if (c !== '{' && c !== '[') return text;
    if (!keywords.length && !(hideAds && (AD_HINT.test(text) || (AD_ID_RE && AD_ID_RE.test(text))))) return text;
    var data;
    try { data = JSON.parse(text); } catch (e) { return text; }
    var n = clean(data, 0);
    if (!n) return text;
    bump(n);
    return JSON.stringify(data);
  }

  function isPinterestApi(url) {
    url = String(url || '');
    if (/^https?:\/\//i.test(url) && !/pinterest\./i.test(url)) return false;
    return /\/resource\/|\/_graphql\/|\/v3\/|\/_ngjs\//.test(url);
  }

  // fetch
  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input) {
      var url = typeof input === 'string' ? input
        : (typeof URL !== 'undefined' && input instanceof URL) ? input.href
        : (input && input.url) || '';
      var reqBody = arguments[1] && arguments[1].body;
      var p = origFetch.apply(this, arguments);
      if (!isPinterestApi(url)) return p;
      return p.then(function (res) {
        try {
          var ct = (res.headers.get('content-type') || '').toLowerCase();
          if (ct.indexOf('json') === -1) return res;
          return res.clone().text().then(function (t) {
            try { onApiResponse(url, reqBody, t); } catch (e) { }
            var f = filterJsonText(t, url);
            if (f === t) return res;
            var h = new Headers(res.headers);
            h.delete('content-length');
            h.delete('content-encoding');
            var nr = new Response(f, { status: res.status, statusText: res.statusText, headers: h });
            try { Object.defineProperty(nr, 'url', { value: res.url }); } catch (e) { }
            return nr;
          }).catch(function () { return res; });
        } catch (e) { return res; }
      });
    };
  }

  // XMLHttpRequest
  var XP = window.XMLHttpRequest && XMLHttpRequest.prototype;
  if (XP) {
    var origOpen = XP.open;
    XP.open = function (method, url) {
      this.__cltUrl = String(url || '');
      return origOpen.apply(this, arguments);
    };
    var origSend = XP.send;
    XP.send = function (body) {
      var xhr = this, u = this.__cltUrl;
      if (isPinterestApi(u) && (isSaveUrl(u) || /Board/i.test(u))) {
        xhr.addEventListener('load', function () {
          try {
            if (!xhr.responseType || xhr.responseType === 'text') onApiResponse(u, body, xhr.responseText);
            else if (xhr.responseType === 'json' && xhr.response) onApiResponse(u, body, JSON.stringify(xhr.response));
          } catch (e) { }
        });
      }
      return origSend.apply(this, arguments);
    };
    ['responseText', 'response'].forEach(function (prop) {
      var d = Object.getOwnPropertyDescriptor(XP, prop);
      if (!d || !d.get) return;
      Object.defineProperty(XP, prop, {
        configurable: true,
        enumerable: d.enumerable,
        get: function () {
          var v = d.get.call(this);
          if (this.readyState !== 4 || !isPinterestApi(this.__cltUrl)) return v;
          if (prop === 'response' && this.responseType === 'json') {
            if (v && typeof v === 'object' && !this.__cltJson) { this.__cltJson = true; bump(clean(v, 0)); }
            return v;
          }
          if (typeof v !== 'string') return v;
          if (this.__cltRaw !== v) { this.__cltRaw = v; this.__cltOut = filterJsonText(v, this.__cltUrl); }
          return this.__cltOut;
        }
      });
    });
  }

  // Datos iniciales incrustados en el HTML (<script type="application/json">)
  function cleanDataScript(s) {
    if (s.__cltDone) return;
    var type = (s.getAttribute('type') || '').toLowerCase();
    if (type.indexOf('json') === -1) return;
    s.__cltDone = true;
    var t = s.textContent;
    var f = filterJsonText(t, 'html:' + (s.id || 'script'));
    if (f !== t) s.textContent = f;
  }

  /* ---------- 2. Red de seguridad en el DOM ---------- */

  /*
   * Solo para anuncios que se cuelen del filtro de datos. Es deliberadamente
   * estricta: únicamente tarjetas del feed con la etiqueta exacta de
   * patrocinio. No se mueven los demás pines (Pinterest solo pinta lo que cree
   * que está en pantalla, y moverlos deja zonas negras).
   */
  var CARD_SEL = '[data-grid-item]';
  var AD_SEL = '[data-test-id*="promoted" i]';
  var AD_LABELS = ['promocionado', 'promocionada', 'promoted', 'patrocinado', 'patrocinada', 'sponsored',
    'pin promocionado', 'promoted pin', 'contenido patrocinado',
    'promocionado por', 'promocionada por', 'promoted by', 'patrocinado por', 'patrocinada por', 'sponsored by'];
  var AD_PREFIX = /^(promocionado|promocionada|promoted|patrocinado|patrocinada|sponsored) (por|by) \S/;

  function isAdLabel(t) {
    t = t.toLowerCase().replace(/[·•:|]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t || t.length > 60) return false;
    return AD_LABELS.indexOf(t) !== -1 || AD_PREFIX.test(t);
  }

  // Freno de seguridad: si en un mismo feed se ocultan demasiados pines, es que
  // la detección se equivoca; se vuelven a mostrar y se deja de ocultar ahí.
  var hiddenBy = new Map(); // contenedor -> [tarjetas ocultas]
  var disabledIn = new WeakSet();

  function cardPinId(card) {
    var e = card.querySelector('[data-test-pin-id]');
    if (e) return e.getAttribute('data-test-pin-id');
    var a = card.querySelector('a[href*="/pin/"]');
    var m = a && /\/pin\/(\d+)/.exec(a.getAttribute('href') || '');
    return m ? m[1] : '';
  }

  function hideCard(el, learn) {
    if (!el || !el.closest) return 0;
    var card = el.closest(CARD_SEL);
    if (!card || card.__cltHidden) return 0;
    var c = card.parentElement;
    if (!c || disabledIn.has(c)) return 0;
    if (card.offsetHeight > window.innerHeight * 1.5 || card.offsetWidth > window.innerWidth * 0.9) return 0;
    var list = (hiddenBy.get(c) || []).filter(function (h) { return h.isConnected; });
    var total = c.querySelectorAll(':scope > ' + CARD_SEL).length || c.children.length;
    if (list.length + 1 > 4 && (list.length + 1) > total * 0.4) {
      list.forEach(function (h) { h.style.removeProperty('display'); h.__cltHidden = false; });
      domHidden -= list.length;
      hiddenBy.delete(c);
      disabledIn.add(c);
      report();
      return 0;
    }
    card.__cltHidden = true;
    card.style.setProperty('display', 'none', 'important');
    if (learn) learnAdId(cardPinId(card));
    list.push(card);
    hiddenBy.set(c, list);
    return 1;
  }

  // Revisa una tarjeta de pin (lo único que puede ser un anuncio).
  function scanCard(root) {
    if (!root || !root.isConnected || root.__cltHidden) return;
    var n = 0, i, list;
    if (hideAds) {
      if (root.matches(AD_SEL)) n += hideCard(root);
      list = root.querySelectorAll(AD_SEL);
      for (i = 0; i < list.length; i++) n += hideCard(list[i]);
      list = root.querySelectorAll('[aria-label]');
      for (i = 0; i < list.length; i++) {
        if (isAdLabel(list[i].getAttribute('aria-label') || '')) n += hideCard(list[i], true);
      }
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
      var node;
      while ((node = walker.nextNode())) {
        if (node.nodeValue.length <= 60 && isAdLabel(node.nodeValue)) n += hideCard(node.parentElement, true);
      }
    }
    if (keywords.length) {
      list = root.querySelectorAll('img[alt]');
      for (i = 0; i < list.length; i++) {
        var txt = (list[i].getAttribute('alt') || '').toLowerCase();
        if (txt && hasKeyword(txt)) n += hideCard(list[i]);
      }
    }
    if (n) { domHidden += n; scheduleReport(); }
  }

  // Reúne las tarjetas afectadas por lo que ha añadido la web (sin repetir).
  function collectCards(root, set) {
    if (!root.isConnected) return;
    var card = root.closest(CARD_SEL);
    if (card) { set.add(card); return; }
    var list = root.querySelectorAll(CARD_SEL);
    for (var i = 0; i < list.length; i++) set.add(list[i]);
  }

  var readySent = false;
  // "Listo" = al menos un pin con su imagen ya descargada (no un rectángulo vacío).
  function checkReady() {
    if (readySent) return;
    var imgs = document.querySelectorAll(CARD_SEL + ' img');
    for (var i = 0; i < imgs.length; i++) {
      if (imgs[i].complete && imgs[i].naturalWidth > 0) {
        readySent = true;
        reportTheme();
        try { window.CleanerBridge && window.CleanerBridge.ready(); } catch (e) { }
        return;
      }
    }
  }
  // Las imágenes cargan después de añadirse: se vuelve a mirar en cada carga.
  document.addEventListener('load', function (e) {
    if (!readySent && e.target && e.target.tagName === 'IMG') checkReady();
  }, true);

  var pending = [];
  var scheduled = false;
  function flush() {
    scheduled = false;
    var roots = pending; pending = [];
    var cards = new Set();
    for (var i = 0; i < roots.length; i++) collectCards(roots[i], cards);
    cards.forEach(scanCard);
    hideSearchCarousel();
    adjustGrids();
    labelSaved();
    tryAutoSave();
    checkReady();
    scheduleTheme();
  }

  var observer = new MutationObserver(function (muts) {
    for (var i = 0; i < muts.length; i++) {
      var added = muts[i].addedNodes;
      for (var j = 0; j < added.length; j++) {
        var nd = added[j];
        if (nd.nodeType !== 1) continue;
        // Los JSON incrustados se limpian al momento, antes de que la web los lea.
        if (nd.tagName === 'SCRIPT') { cleanDataScript(nd); continue; }
        if (hideAds && nd.matches && nd.matches(CARD_SEL)) scanCard(nd);
        else if (hideAds && nd.querySelector) {
          var inner = nd.querySelectorAll(CARD_SEL);
          for (var q = 0; q < inner.length && q < 40; q++) scanCard(inner[q]);
        }
        pending.push(nd);
      }
    }
    if (pending.length && !scheduled) {
      scheduled = true;
      (window.requestAnimationFrame || setTimeout)(flush);
    }
  });
  observer.observe(document.documentElement || document, { childList: true, subtree: true });

  /* ---------- 2c. Columnas más juntas, como en la app ---------- */

  /*
   * Pinterest web deja 8 px a los lados y entre columnas. El contenedor se
   * ensancha desde el principio (así Pinterest calcula pines más anchos) y
   * luego las columnas se centran con 4 px entre ellas. Solo se mueven en
   * horizontal: la posición vertical, la que usa Pinterest para decidir qué
   * pinta, no se toca.
   */
  var GRID_GAP = 4;
  function addGridStyle() {
    var st = document.createElement('style');
    st.textContent = '@media (max-width:599px){' +
      ':has(> .masonryContainer){overflow-x:clip !important}' +
      '.masonryContainer{margin-left:-4px !important;width:calc(100% + 12px) !important;max-width:none !important}}';
    (document.head || document.documentElement).appendChild(st);
  }
  if (document.documentElement) addGridStyle();
  else {
    var waitGrid = new MutationObserver(function () {
      if (document.documentElement) { waitGrid.disconnect(); addGridStyle(); }
    });
    waitGrid.observe(document, { childList: true });
  }

  var gridWatch = new WeakSet();
  function txOf(el) {
    var m = /translateX\(([-\d.]+)px\)/.exec(el.style.transform || '');
    return m ? parseFloat(m[1]) : null;
  }
  function adjustGrid(grid) {
    var items = grid.children, cols = [], w = 0, i, x;
    for (i = 0; i < items.length; i++) {
      x = txOf(items[i]);
      if (x === null) continue;
      var iw = parseFloat(items[i].style.width) || 0;
      if (cols.indexOf(x) === -1) cols.push(x);
      if (!w || iw < w) w = iw;
    }
    if (!w || !cols.length || cols.length > 2) return;
    if (cols.length === 1) {
      // Una sola columna (tarjetas anchas): centradas.
      var l1 = grid.getBoundingClientRect().left;
      for (i = 0; i < items.length; i++) {
        x = txOf(items[i]);
        if (x === null) continue;
        var v1 = ((window.innerWidth - (parseFloat(items[i].style.width) || w)) / 2 - (l1 + x)).toFixed(1) + 'px 0px';
        if (items[i].style.translate !== v1) items[i].style.translate = v1;
      }
      return;
    }
    cols.sort(function (a, b) { return a - b; });
    var gap = Math.max(0, Math.min(cols[1] - cols[0] - w, GRID_GAP));
    var left = grid.getBoundingClientRect().left;
    var span = 2 * w + gap;
    var target = (window.innerWidth - span) / 2;
    var off0 = target - (left + cols[0]);
    var off1 = target + w + gap - (left + cols[1]);
    for (i = 0; i < items.length; i++) {
      x = txOf(items[i]);
      if (x === null) continue;
      var it = items[i], iwid = parseFloat(it.style.width) || w;
      var off = iwid > w * 1.5 ? (window.innerWidth - iwid) / 2 - (left + x) : (x === cols[0] ? off0 : off1);
      var val = off.toFixed(1) + 'px 0px';
      if (it.style.translate !== val) it.style.translate = val;
    }
  }
  function adjustGrids() {
    if (window.innerWidth >= 600) return;
    var grids = new Set();
    var its = document.querySelectorAll('.masonryContainer [style*="translateX("][style*="translateY("]');
    for (var j = 0; j < its.length; j++) if (its[j].parentElement) grids.add(its[j].parentElement);
    grids.forEach(function (grid) {
      adjustGrid(grid);
      if (!gridWatch.has(grid)) {
        gridWatch.add(grid);
        // Pinterest recoloca pines (al cargar más, al girar...): se reajusta.
        (function (g) {
          new MutationObserver(function () { adjustGrid(g); })
            .observe(g, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
        })(grid);
      }
    });
  }
  window.addEventListener('resize', function () { setTimeout(adjustGrids, 100); });

  /* ---------- 2b. Carrusel de la pantalla de búsqueda ---------- */

  // En Buscar (sin nada buscado), Pinterest pone arriba un carrusel grande que
  // suele ser publicidad (p. ej. de tiendas). Se quita entero.
  var HERO_SEL = '[aria-roledescription="carousel" i],[data-test-id*="carousel" i],[data-test-id*="hero" i]';
  function onSearchLanding() {
    return /^\/(search|ideas|today|explore)(\/|$)/.test(location.pathname) && !/[?&]q=/.test(location.search);
  }
  function heroContainer(el) {
    var vw = window.innerWidth, vh = window.innerHeight, best = null;
    for (var i = 0; el && el !== document.body && el !== document.documentElement && i < 15; i++, el = el.parentElement) {
      if (el.closest(CARD_SEL)) return null;
      if (el.querySelector('input,textarea')) break; // nunca la barra de búsqueda
      var r = el.getBoundingClientRect();
      if (r.width >= vw * 0.9 && r.height >= vh * 0.3 && r.height <= vh * 0.8 && r.top < vh * 0.35) best = el;
      else if (best) break;
    }
    if (!best || !best.querySelector('img') || best.querySelectorAll('img').length > 20) return null;
    return best;
  }
  function hideSearchCarousel() {
    if (!hideAds || !onSearchLanding() || !document.body) return;
    var cands = Array.prototype.slice.call(document.querySelectorAll(HERO_SEL));
    var probe = document.elementFromPoint(window.innerWidth / 2, Math.min(window.innerHeight * 0.3, 320));
    if (probe) cands.push(probe);
    cands.forEach(function (c) {
      var hero = heroContainer(c);
      if (hero && !hero.__cltHidden) {
        hero.__cltHidden = true;
        hero.style.setProperty('display', 'none', 'important');
        domHidden++;
        scheduleReport();
      }
    });
  }
  // Pinterest cambia de pantalla sin recargar: avisarse de los cambios de URL.
  ['pushState', 'replaceState'].forEach(function (fn) {
    var orig = history[fn];
    history[fn] = function () {
      var r = orig.apply(this, arguments);
      setTimeout(hideSearchCarousel, 50);
      return r;
    };
  });
  window.addEventListener('popstate', function () { setTimeout(hideSearchCarousel, 50); });

  /* ---------- 3. Mantener pulsado un pin ---------- */

  // Sin el menú nativo del navegador (copiar, guardar imagen...) sobre los pines.
  function addStyle() {
    var st = document.createElement('style');
    st.textContent = CARD_SEL + ' img,' + CARD_SEL + ' a{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}' +
      '#clt-menu{position:fixed;inset:0;z-index:2147483647;pointer-events:none}' +
      '[data-clt-board]>*{display:none !important}' +
      '[data-clt-board]::after{content:"Guardado en " attr(data-clt-board);display:inline-block;max-width:52vw;overflow:hidden;' +
      'text-overflow:ellipsis;white-space:nowrap;vertical-align:middle;font-weight:600;padding:0 4px}' +
      '#clt-menu button{position:fixed;pointer-events:auto;width:56px;height:56px;margin:-28px 0 0 -28px;border-radius:50%;border:0;' +
      'background:#fff;color:#111;box-shadow:0 4px 14px rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;' +
      'animation:clt-pop .14s ease-out}' +
      '#clt-menu button:active{background:#E6005C;color:#fff}' +
      '#clt-menu button svg{width:26px;height:26px}' +
      '@keyframes clt-pop{from{opacity:0;transform:scale(.6)}}';
    (document.head || document.documentElement).appendChild(st);
  }
  if (document.head || document.documentElement) addStyle();
  else document.addEventListener('DOMContentLoaded', addStyle);

  function pinLink(card) {
    return card.querySelector('a[href*="/pin/"]');
  }

  function pinUrl(card) {
    var a = pinLink(card);
    return a ? new URL(a.getAttribute('href'), location.href).href : null;
  }

  // La URL de imagen más grande que tenga la tarjeta (la app pedirá luego el original).
  function pinImage(card) {
    var img = card.querySelector('img[srcset],img[src*="pinimg.com"],img');
    if (!img) return null;
    var best = img.currentSrc || img.src, bestW = 0;
    (img.getAttribute('srcset') || '').split(',').forEach(function (part) {
      var bits = part.trim().split(/\s+/), w = parseFloat(bits[1]) || 0;
      if (bits[0] && w >= bestW) { bestW = w; best = bits[0]; }
    });
    return best ? new URL(best, location.href).href : null;
  }

  /* Guardar: se abre el pin y se pulsa su botón "Guardar", como haría el usuario. */
  var autoSave = null; // { path, until }
  function isSaveButton(b, insideCard) {
    if (!insideCard && b.closest(CARD_SEL)) return false; // no los pines relacionados de debajo
    var label = ((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '')).trim().toLowerCase();
    var tid = (b.getAttribute('data-test-id') || '').toLowerCase();
    return /^(guardar|save)\b/.test(label) || /(^|-)save(button|-button)?$/.test(tid) || tid === 'savebutton';
  }
  function tryAutoSave() {
    if (!autoSave) return;
    if (Date.now() > autoSave.until) { autoSave = null; return; }
    if (location.pathname.indexOf(autoSave.path) !== 0) return;
    var list = document.querySelectorAll('button,[role="button"]');
    for (var i = 0; i < list.length; i++) {
      if (isSaveButton(list[i])) { autoSave = null; list[i].click(); return; }
    }
  }
  function savePin(card) {
    // Si la propia tarjeta tiene botón Guardar, se usa directamente (más rápido).
    var own = card.querySelectorAll('button,[role="button"]');
    for (var i = 0; i < own.length; i++) {
      if (isSaveButton(own[i], true)) { own[i].click(); return; }
    }
    var a = pinLink(card);
    if (!a) return;
    var path = new URL(a.getAttribute('href'), location.href).pathname;
    autoSave = { path: path, until: Date.now() + 10000 };
    a.click(); // navegación interna de Pinterest, sin recargar
    var tries = 0, t = setInterval(function () {
      tryAutoSave();
      if (!autoSave || ++tries > 50) clearInterval(t);
    }, 200);
  }

  function closeMenu() {
    var m = document.getElementById('clt-menu');
    if (m) m.remove();
  }

  var ICON_SAVE = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M15.5 2.5l6 6-2 1.2-1.4-1.4-3.9 3.9.6 4.6-1.5 1.5-3.7-3.7L4 20.2 3 21l.8-1 5.6-5.6-3.7-3.7 1.5-1.5 4.6.6 3.9-3.9-1.4-1.4z"/></svg>';
  var ICON_DOWNLOAD = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M10.5 3h3v9.2l3.4-3.4 2.1 2.1-7 7-7-7 2.1-2.1 3.4 3.4zM4 19h16v3H4z"/></svg>';
  var ICON_SHARE = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l5 5h-3.5v8h-3V7H7zM4 13h3v6h10v-6h3v9H4z"/></svg>';

  // Botones flotantes en arco sobre el dedo.
  function showMenu(x, y, card) {
    closeMenu();
    var url = pinUrl(card), image = pinImage(card);
    var m = document.createElement('div');
    m.id = 'clt-menu';
    var cx = Math.min(Math.max(x, 90), window.innerWidth - 90);
    var cy = Math.max(y, 150);
    var spots = [[-72, -40], [0, -82], [72, -40]];
    var items = [
      [ICON_SAVE, 'Guardar', function () { savePin(card); }],
      [ICON_DOWNLOAD, 'Descargar', function () { try { window.CleanerBridge.download(image || ''); } catch (e) { } }],
      [ICON_SHARE, 'Compartir', function () { try { window.CleanerBridge.share(url || ''); } catch (e) { } }]
    ];
    items.forEach(function (it, i) {
      var b = document.createElement('button');
      b.innerHTML = it[0];
      b.setAttribute('aria-label', it[1]);
      b.style.left = (cx + spots[i][0]) + 'px';
      b.style.top = (cy + spots[i][1]) + 'px';
      b.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); closeMenu(); it[2](); });
      m.appendChild(b);
    });
    document.body.appendChild(m);
    setTimeout(function () {
      document.addEventListener('touchstart', function off(e) {
        if (!m.contains(e.target)) { closeMenu(); document.removeEventListener('touchstart', off, true); }
      }, true);
    }, 0);
  }

  // En fase final (window, burbuja): si Pinterest ya ha atendido la pulsación
  // larga, no se hace nada; si no, se abre el menú flotante.
  window.addEventListener('contextmenu', function (e) {
    if (e.defaultPrevented) return;
    var card = e.target && e.target.closest && e.target.closest(CARD_SEL);
    if (!card) return;
    e.preventDefault();
    try { window.CleanerBridge.haptic(); } catch (err) { }
    showMenu(e.clientX, e.clientY, card);
  });

  /* ---------- 3b. Descargas ---------- */

  /*
   * El WebView no descarga nada por sí mismo. Las descargas de Pinterest
   * ("Descargar imagen") se pasan a la app, que guarda la imagen en la galería.
   */
  function handleDownload(href) {
    if (!href) return false;
    if (/^https:\/\/[^/]*pinimg\.com\//i.test(href)) {
      try { window.CleanerBridge.download(href); } catch (e) { }
      return true;
    }
    if (/^(blob:|data:image\/)/i.test(href)) {
      fetch(href).then(function (r) { return r.blob(); }).then(function (blob) {
        var fr = new FileReader();
        fr.onload = function () {
          try { window.CleanerBridge.saveDataUrl(String(fr.result)); } catch (e) { }
        };
        fr.readAsDataURL(blob);
      }).catch(function () { });
      return true;
    }
    return false;
  }
  function isDownloadLink(a) {
    return a && a.tagName === 'A' && (a.hasAttribute('download') || /^blob:/i.test(a.href || ''));
  }
  // Clics reales en enlaces de descarga…
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest && e.target.closest('a');
    if (isDownloadLink(a) && handleDownload(a.href)) { e.preventDefault(); e.stopPropagation(); }
  }, true);
  // …y los que la web hace por código con un enlace fuera de la página.
  if (window.HTMLAnchorElement) {
    var origAnchorClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (isDownloadLink(this) && handleDownload(this.href)) return;
      return origAnchorClick.apply(this, arguments);
    };
  }

  /* ---------- 4. Color de las barras del sistema ---------- */

  // Busca el color de fondo real de lo que hay en lo alto de la pantalla para
  // que la app pinte las barras del sistema igual (sin franjas de otro color).
  var lastTheme = '';
  var themeTimer = null;
  function bgAt(x, y) {
    var el = document.elementFromPoint(x, y);
    while (el && el.nodeType === 1) {
      var c = getComputedStyle(el).backgroundColor;
      if (c && c !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(c)) return c;
      el = el.parentElement;
    }
    var b = document.body && getComputedStyle(document.body).backgroundColor;
    if (b && b !== 'transparent' && !/,\s*0\)$/.test(b)) return b;
    return getComputedStyle(document.documentElement).backgroundColor;
  }
  function reportTheme() {
    themeTimer = null;
    try {
      var c = bgAt(Math.round(window.innerWidth / 2), 2);
      if (c && c !== lastTheme) { lastTheme = c; window.CleanerBridge && window.CleanerBridge.theme(c); }
    } catch (e) { }
  }
  function scheduleTheme() { if (!themeTimer) themeTimer = setTimeout(reportTheme, 500); }
  window.addEventListener('scroll', scheduleTheme, { passive: true });
  if (window.matchMedia) {
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    if (mq.addEventListener) mq.addEventListener('change', scheduleTheme);
  }

  function fullScan() {
    var scripts = document.querySelectorAll('script[type*="json"]');
    for (var i = 0; i < scripts.length; i++) cleanDataScript(scripts[i]);
    var cards = document.querySelectorAll(CARD_SEL);
    for (var j = 0; j < cards.length; j++) scanCard(cards[j]);
    hideSearchCarousel();
    adjustGrids();
    report();
    reportTheme();
    checkReady();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fullScan);
  else fullScan();
})();
