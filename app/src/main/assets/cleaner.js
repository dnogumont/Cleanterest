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
  if (window.__cleanterest) return;

  var CONFIG = __CONFIG__;
  var hideAds = CONFIG.hideAds !== false;
  var keywords = (CONFIG.keywords || [])
    .map(function (k) { return String(k).toLowerCase().trim(); })
    .filter(Boolean);

  var removed = 0;
  var reportTimer = null;
  window.__cleanterest = { removed: function () { return removed; } };

  function report() {
    try { window.CleanerBridge && window.CleanerBridge.report(removed); } catch (e) { }
  }
  function bump(n) {
    if (!n) return;
    removed += n;
    if (!reportTimer) reportTimer = setTimeout(function () { reportTimer = null; report(); }, 300);
  }

  /* ---------- 1. Filtrado de datos ---------- */

  function isAdObject(o) {
    if (o.is_promoted === true || o.isPromoted === true) return true;
    if (o.promoter && typeof o.promoter === 'object') return true;
    if (o.is_ad === true || o.isAd === true) return true;
    if (o.sponsorship && typeof o.sponsorship === 'object') return true;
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

  function clean(node, depth) {
    if (depth > 60 || !node || typeof node !== 'object') return 0;
    var n = 0;
    if (Array.isArray(node)) {
      for (var i = node.length - 1; i >= 0; i--) {
        if (isFiltered(node[i])) { node.splice(i, 1); n++; }
        else n += clean(node[i], depth + 1);
      }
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
  var AD_HINT = /"(?:is_promoted|isPromoted|is_ad|isAd)"\s*:\s*true|"(?:promoter|sponsorship)"\s*:\s*\{|"(?:type|__typename)"\s*:\s*"[^"]*(?:romoted|ponsored)/;

  function filterJsonText(text) {
    if (typeof text !== 'string' || text.length < 2) return text;
    var c = text.charAt(0);
    if (c !== '{' && c !== '[') return text;
    if (!keywords.length && !(hideAds && AD_HINT.test(text))) return text;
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
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      var p = origFetch.apply(this, arguments);
      if (!isPinterestApi(url)) return p;
      return p.then(function (res) {
        try {
          var ct = (res.headers.get('content-type') || '').toLowerCase();
          if (ct.indexOf('json') === -1) return res;
          return res.clone().text().then(function (t) {
            var f = filterJsonText(t);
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
          if (this.__cltRaw !== v) { this.__cltRaw = v; this.__cltOut = filterJsonText(v); }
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
    var f = filterJsonText(t);
    if (f !== t) s.textContent = f;
  }

  /* ---------- 2. Red de seguridad en el DOM ---------- */

  var CARD_SEL = '[data-grid-item],[role="listitem"],[data-test-id="pin"],[data-test-id="pinWrapper"]';
  // Incluye las reglas de EasyList para Pinterest (pie del pin con enlace nofollow del anunciante).
  var AD_SEL = '[data-test-id*="promoted" i],[data-test-id*="sponsor" i],[data-test-id="giftWrap"],[data-test-giftwrap],' +
    '[data-test-id="pinrep-footer"] a[rel~="nofollow"],a[href*="/ads/"],a[href*="ads.pinterest"]';
  var AD_LABELS = ['promocionado', 'promocionada', 'promoted', 'patrocinado', 'patrocinada', 'sponsored',
    'anuncio', 'publicidad', 'ad', 'contenido patrocinado', 'pin promocionado', 'promoted pin'];
  var AD_PREFIX = /^(promocionado|promocionada|promoted|patrocinado|patrocinada|sponsored) (por|by)\b/;

  function isAdLabel(t) {
    t = t.toLowerCase().replace(/[·•:|]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t || t.length > 80) return false;
    return AD_LABELS.indexOf(t) !== -1 || AD_PREFIX.test(t);
  }

  /*
   * Pinterest coloca cada pin con posición absoluta. Si solo ocultamos una
   * tarjeta queda un hueco, así que guardamos dónde estaba ("agujero") y
   * subimos los pines de debajo de esa columna con la propiedad CSS
   * `translate`, que se suma a la posición de Pinterest sin pisarla.
   */
  var holes = new Map(); // contenedor -> [{el, x, y, h}]
  var compactQueue = new Set();
  var compactScheduled = false;

  function num(v) { var n = parseFloat(v); return isNaN(n) ? 0 : n; }

  function gridPos(el) {
    var st = el.style;
    if (!st) return null;
    var t = st.transform || '', m, tx = 0, ty = 0, has = false;
    if ((m = /translate(?:3d)?\(\s*(-?[\d.]+)px\s*,\s*(-?[\d.]+)px/.exec(t))) { tx = +m[1]; ty = +m[2]; has = true; }
    else {
      if ((m = /translateX\(\s*(-?[\d.]+)px/.exec(t))) { tx = +m[1]; has = true; }
      if ((m = /translateY\(\s*(-?[\d.]+)px/.exec(t))) { ty = +m[1]; has = true; }
    }
    if (st.left || st.top) has = true;
    if (!has) return null;
    return { x: num(st.left) + tx, y: num(st.top) + ty };
  }

  // El elemento que Pinterest posiciona puede ser la tarjeta o uno de sus padres.
  function positioned(card) {
    var el = card;
    for (var i = 0; i < 3 && el && el !== document.body; i++, el = el.parentElement) {
      if (gridPos(el)) return el;
    }
    return null;
  }

  function hideCard(el) {
    if (!el || !el.closest) return 0;
    var card = el.closest(CARD_SEL);
    if (!card || card.__cltHidden) return 0;
    // Nunca ocultar algo enorme (p. ej. el pin abierto o la página entera).
    if (card.offsetHeight > window.innerHeight * 1.5 || card.offsetWidth > window.innerWidth * 0.9) return 0;
    var item = positioned(card) || card;
    if (item.__cltHidden) return 0;
    card.__cltHidden = item.__cltHidden = true;
    var pos = gridPos(item);
    if (pos && item.parentElement) {
      var c = item.parentElement;
      if (!holes.has(c)) holes.set(c, []);
      holes.get(c).push({ el: item, x: pos.x, y: pos.y, h: item.offsetHeight });
      scheduleCompact(c);
    }
    item.style.setProperty('display', 'none', 'important');
    return 1;
  }

  function scheduleCompact(c) {
    compactQueue.add(c);
    if (!compactScheduled) {
      compactScheduled = true;
      (window.requestAnimationFrame || setTimeout)(runCompact);
    }
  }

  function runCompact() {
    compactScheduled = false;
    var list = Array.from(compactQueue); compactQueue.clear();
    list.forEach(compact);
  }

  function sameCol(a, b) { return Math.abs(a.x - b.x) < 2; }

  function compact(c) {
    var hs = holes.get(c);
    if (!hs) return;
    if (!c.isConnected) { holes.delete(c); return; }
    // Si Pinterest ha recolocado un pin oculto, actualizamos su agujero.
    hs.forEach(function (h) {
      if (h.el.isConnected) { var p = gridPos(h.el); if (p) { h.x = p.x; h.y = p.y; } }
    });
    var items = [];
    for (var i = 0; i < c.children.length; i++) {
      var ch = c.children[i];
      if (ch.__cltHidden) continue;
      var p = gridPos(ch);
      if (p) items.push({ el: ch, x: p.x, y: p.y });
    }
    // Tamaño de cada agujero = distancia hasta el siguiente pin de su columna (incluye el margen).
    hs.forEach(function (h) {
      var next = Infinity;
      items.concat(hs).forEach(function (o) {
        if (o !== h && sameCol(o, h) && o.y > h.y + 1 && o.y < next) next = o.y;
      });
      h.size = next !== Infinity ? next - h.y : h.h;
    });
    items.forEach(function (it) {
      var shift = 0;
      hs.forEach(function (h) { if (sameCol(h, it) && h.y < it.y) shift += h.size; });
      var v = shift ? '0px ' + (-shift) + 'px' : '';
      if (it.el.style.translate !== v) it.el.style.translate = v;
    });
  }

  window.addEventListener('resize', function () { holes.forEach(function (_, c) { scheduleCompact(c); }); });

  function scan(root) {
    if (!root || !root.querySelectorAll) return;
    var n = 0, i, list;
    if (root.tagName === 'SCRIPT') { cleanDataScript(root); return; }
    list = root.querySelectorAll('script[type*="json"]');
    for (i = 0; i < list.length; i++) cleanDataScript(list[i]);

    if (hideAds) {
      list = root.querySelectorAll(AD_SEL);
      for (i = 0; i < list.length; i++) n += hideCard(list[i]);
      list = root.querySelectorAll('[aria-label],[title]');
      for (i = 0; i < list.length; i++) {
        var a = list[i].getAttribute('aria-label') || list[i].getAttribute('title') || '';
        if (isAdLabel(a)) n += hideCard(list[i]);
      }
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
      var node;
      while ((node = walker.nextNode())) {
        if (node.nodeValue.length <= 80 && isAdLabel(node.nodeValue)) n += hideCard(node.parentElement);
      }
    }
    if (keywords.length) {
      list = root.querySelectorAll('img[alt],[data-grid-item] [aria-label]');
      for (i = 0; i < list.length; i++) {
        var txt = (list[i].getAttribute('alt') || list[i].getAttribute('aria-label') || '').toLowerCase();
        if (txt && hasKeyword(txt)) n += hideCard(list[i]);
      }
    }
    bump(n);
  }

  var pending = [];
  var scheduled = false;
  function flush() {
    scheduled = false;
    var roots = pending; pending = [];
    for (var i = 0; i < roots.length; i++) if (roots[i].isConnected) scan(roots[i]);
    scheduleTheme();
  }

  var observer = new MutationObserver(function (muts) {
    for (var i = 0; i < muts.length; i++) {
      var mu = muts[i];
      if (holes.size) {
        var host = mu.type === 'attributes' ? mu.target.parentElement : mu.target;
        if (host && holes.has(host)) scheduleCompact(host);
      }
      if (mu.type !== 'childList') continue;
      var added = mu.addedNodes;
      for (var j = 0; j < added.length; j++) {
        var nd = added[j];
        if (nd.nodeType !== 1) continue;
        // Los JSON incrustados se limpian al momento, antes de que la web los lea.
        if (nd.tagName === 'SCRIPT') { cleanDataScript(nd); continue; }
        pending.push(nd);
      }
    }
    if (pending.length && !scheduled) {
      scheduled = true;
      (window.requestAnimationFrame || setTimeout)(flush);
    }
  });
  observer.observe(document.documentElement || document, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['style']
  });

  /* ---------- 3. Color de las barras del sistema ---------- */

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
  function scheduleTheme() { if (!themeTimer) themeTimer = setTimeout(reportTheme, 250); }
  window.addEventListener('scroll', scheduleTheme, { passive: true });
  if (window.matchMedia) {
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    if (mq.addEventListener) mq.addEventListener('change', scheduleTheme);
  }

  function fullScan() { scan(document.documentElement); report(); reportTheme(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fullScan);
  else fullScan();
})();
