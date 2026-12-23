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

  var jparse = JSON.parse; // el original: el propio script no pasa por el filtro

  // Ventanas de "Abre la app de Pinterest": la web no las muestra cuando cree
  // que ya está dentro de la app de Pinterest para Android (que es la misma
  // web en una ventana propia y se reconoce por esta procedencia).
  try {
    var rd = Object.getOwnPropertyDescriptor(Document.prototype, 'referrer');
    if (rd && rd.get) {
      Object.defineProperty(Document.prototype, 'referrer', {
        configurable: true, enumerable: rd.enumerable,
        get: function () { var v = rd.get.call(this); return v || 'android-app://com.pinterest.twa/'; }
      });
    }
  } catch (e) { }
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
  try { savedIn = jparse(localStorage.getItem(SAVED_KEY) || '{}') || {}; } catch (e) { savedIn = {}; }

  function collectBoards(node, depth) {
    if (depth > 12 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (var i = 0; i < node.length; i++) collectBoards(node[i], depth + 1); return; }
    if ((node.type === 'board' || node.__typename === 'Board') && node.id && typeof node.name === 'string') boardNames[String(node.id)] = node.name;
    for (var k in node) if (node[k] && typeof node[k] === 'object') collectBoards(node[k], depth + 1);
  }
  // Solo las respuestas con listas de tableros (no los feeds de ideas de un tablero, que son enormes).
  var BOARD_LIST_RE = /\/resource\/(BoardPicker\w*|Boards\w*|BoardResource)\//;
  function isBoardListUrl(url) { return BOARD_LIST_RE.test(url || ''); }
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
    var isBoards = isBoardListUrl(url) && !isSaveUrl(url);
    var isSave = isSaveUrl(url);
    if (!isBoards && !isSave) return;
    var data; try { data = jparse(text); } catch (e) { return; }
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

  // Cabeceras que usa la propia web en sus peticiones (versión, handler...).
  var pinHeaders = {};
  var KEEP_HEADERS = /^(x-app-version|x-pinterest-pws-handler|x-pinterest-appstate)$/i;

  /* ---------- 1. Filtrado de datos ---------- */

  // Anuncios ya vistos en pantalla (por id de pin): se quitan de los datos
  // la próxima vez que lleguen, antes de pintarse, sin dejar hueco.
  var LEARN_KEY = 'clt_ad_ids';
  var adIds = [];
  try { adIds = jparse(localStorage.getItem(LEARN_KEY) || '[]') || []; } catch (e) { adIds = []; }
  var adIdSet = new Set(adIds);
  var AD_ID_RE = null;
  function rebuildAdIdRe() {
    AD_ID_RE = adIds.length ? new RegExp('"(?:id|pin_id|entityId)"\\s*:\\s*"(?:' + adIds.join('|') + ')"') : null;
  }
  rebuildAdIdRe();
  /*
   * Aprendizaje por imagen: cuando un anuncio se cuela y se oculta en pantalla,
   * se apunta la firma de su imagen (sirve si vuelve a salir) y se busca en los
   * datos recibidos para averiguar qué campo (normalmente disfrazado) lo marca.
   * Ese campo se recuerda y quita los siguientes anuncios antes de pintarse.
   */
  var IMG_KEY = 'clt_ad_imgs', AKEY_KEY = 'clt_ad_keys';
  var adImgs = [], adKeys = [];
  try { adImgs = jparse(localStorage.getItem(IMG_KEY) || '[]') || []; } catch (e) { adImgs = []; }
  try { adKeys = jparse(localStorage.getItem(AKEY_KEY) || '[]') || []; } catch (e) { adKeys = []; }
  var adImgSet = new Set(adImgs), AD_IMG_RE = null, AD_KEY_RE = null;
  function rebuildLearnRe() {
    AD_IMG_RE = adImgs.length ? new RegExp('"(?:image_signature|imageSignature)"\\s*:\\s*"(?:' + adImgs.join('|') + ')"') : null;
    AD_KEY_RE = adKeys.length ? new RegExp('"(?:' + adKeys.join('|') + ')"\\s*:\\s*(?:true|"[^"]|\\{"|[1-9])') : null;
  }
  rebuildLearnRe();
  var recentFeed = []; // últimas respuestas con pines (para aprender)
  var OBF_KEY_RE = /^[a-hj-km-np-z][a-hj-km-np-z2-9]{7}$/;
  function truthy(v) {
    if (v === undefined || v === null || v === false || v === '' || v === 0 || v === '0') return false;
    if (typeof v === 'object') return Array.isArray(v) ? v.length > 0 : Object.keys(v).length > 0;
    return true;
  }
  function imgSig(o) { return o && (o.image_signature || o.imageSignature) || ''; }
  function learnFromImage(sig) {
    if (!/^[0-9a-f]{32}$/.test(sig)) return;
    if (!adImgSet.has(sig)) {
      adImgSet.add(sig); adImgs.push(sig);
      if (adImgs.length > 300) adImgSet.delete(adImgs.shift());
      try { localStorage.setItem(IMG_KEY, JSON.stringify(adImgs)); } catch (e) { }
    }
    for (var i = recentFeed.length - 1; i >= 0; i--) {
      if (recentFeed[i].indexOf(sig) === -1) continue;
      var data; try { data = jparse(recentFeed[i]); } catch (e) { continue; }
      var ad = null, organic = [];
      (function walk(n, d) {
        if (!n || typeof n !== 'object' || d > 40) return;
        if (!Array.isArray(n) && imgSig(n)) { if (imgSig(n) === sig) { if (!ad) ad = n; } else if (!adImgSet.has(imgSig(n))) organic.push(n); }
        for (var k in n) if (n[k] && typeof n[k] === 'object') walk(n[k], d + 1);
      })(data, 0);
      if (!ad || organic.length < 5) continue;
      var learned = false;
      for (var k in ad) {
        if (!(OBF_KEY_RE.test(k) || /promot|sponsor|campaign|advertis/i.test(k)) || !truthy(ad[k])) continue;
        var hits = 0;
        for (var j = 0; j < organic.length; j++) if (truthy(organic[j][k])) hits++;
        if (hits <= organic.length * 0.05 && adKeys.indexOf(k) === -1) {
          adKeys.push(k); learned = true;
          if (diag) diagErrors.push('aprendido campo de anuncio: ' + k);
        }
      }
      if (learned) {
        if (adKeys.length > 20) adKeys = adKeys.slice(-20);
        try { localStorage.setItem(AKEY_KEY, JSON.stringify(adKeys)); } catch (e) { }
      }
      break;
    }
    rebuildLearnRe();
  }

  function learnAdId(id) {
    id = String(id || '');
    if (!/^(\d{6,25}|[A-Za-z0-9_-]{20,120})$/.test(id) || adIdSet.has(id)) return;
    adIdSet.add(id); adIds.push(id);
    if (adIds.length > 150) adIdSet.delete(adIds.shift());
    try { localStorage.setItem(LEARN_KEY, JSON.stringify(adIds)); } catch (e) { }
    rebuildAdIdRe();
  }

  /*
   * Pinterest disfraza los campos de publicidad: en vez de "is_promoted" manda
   * un nombre de 8 letras que se calcula con la versión de su web (o la versión
   * más "-p", "-pc", "-pa"). Se calculan igual que lo hace la propia web.
   */
  var OBF_NAMES = ["oneTapDesktop","oneTapDesktopCarousel","oneTapPromotedPin","pinRepFooter","pinRepFooterOrganicTitle","pinRepVideo","pinRepVideoPlaceholder","pinPromotionIdResponseKey","pinPromotionIdCamelResponseKey","adDataResponseKey","isPromotedResponseKey","isPromotedCamelResponseKey","adDestinationUrlResponseKey","adDestinationUrlCamelResponseKey","adDisclosureSprite","promoterResponseKey","campaignIdResponseKey","campaignIdCamelResponseKey","advertiserIdResponseKey","advertiserIdCamelResponseKey","isThirdPartyAdResponseKey","isThirdPartyAdCamelResponseKey","promotedIsRemovableResponseKey","promotedIsRemovableCamelResponseKey","promotedIsLeadAdResponseKey","promotedIsLeadAdCamelResponseKey","promotedLeadFormResponseKey","promotedLeadFormCamelResponseKey","adTargetingAttributionResponseKey","adTargetingAttributionCamelResponseKey","adMatchReasonResponseKey","adMatchReasonCamelResponseKey","isDownstreamPromotionResponseKey","isDownstreamPromotionCamelResponseKey","thirdPartyPinOwnerResponseKey","thirdPartyPinOwnerCamelResponseKey","isEligibleForWebCloseupResponseKey","isEligibleForWebCloseupCamelResponseKey","adDataCamelResponseKey","adFieldsPackResponseKey","insertionIdResponseKey","insertionIdCamelResponseKey","adTargetingAttributionReasonsResponseKey","adTargetingAttributionReasonsCamelResponseKey"];
  // Basta con que estén a true:
  var OBF_TRUE = ['isPromotedResponseKey', 'isPromotedCamelResponseKey', 'isThirdPartyAdResponseKey', 'isThirdPartyAdCamelResponseKey', 'isDownstreamPromotionResponseKey', 'isDownstreamPromotionCamelResponseKey'];
  // Basta con que tengan valor: solo los que únicamente tienen los anuncios
  // (otros, como el id de inserción, los llevan también los pines normales).
  var OBF_SET = ['pinPromotionIdResponseKey', 'pinPromotionIdCamelResponseKey', 'promoterResponseKey',
    'adDestinationUrlResponseKey', 'adDestinationUrlCamelResponseKey'];
  var obfTrue = [], obfSet = [], obfShas = {}, OBF_RE = null, adTestIds = [];
  function obfHash(e) { var t = 0x811c9dc5; for (var n = 0; n < e.length; n++) t = Math.imul(t + e.charCodeAt(n) + 1, 0x1000193); return t; }
  function obfSeed(e) {
    var A = 'abcdefghjkmnpqrstuvwxyz', B = A + '23456789';
    var a = obfHash(e), p = A[(a % A.length + A.length) % A.length];
    for (var t = 1; t < 8; t++) { a = obfHash(e + ':' + t + ':' + a); p += B[(a % B.length + B.length) % B.length]; }
    return p;
  }
  function learnSha(sha) {
    if (!/^[0-9a-f]{7}$/.test(sha || '') || obfShas[sha]) return;
    obfShas[sha] = 1;
    var taken = new Set(), map = {};
    OBF_NAMES.forEach(function (n) {
      var seed = sha + ':' + n, k = obfSeed(seed);
      for (var i = 2; taken.has(k); i++) k = obfSeed(seed + i);
      taken.add(k); map[n] = k;
    });
    OBF_TRUE.forEach(function (n) { obfTrue.push(map[n]); });
    OBF_SET.forEach(function (n) { obfSet.push(map[n]); });
    obfSet.push(sha + '-p', sha + '-pc');
    // En la página, la tarjeta de un pin promocionado lleva como data-test-id
    // la versión a secas o el nombre disfrazado de "oneTapPromotedPin".
    adTestIds.push(sha, map.oneTapPromotedPin);
    OBF_RE = new RegExp('"(?:' + obfTrue.concat(obfSet).map(function (k) { return k.replace(/[-]/g, '\\-'); }).join('|') + ')"\\s*:\\s*(?!null|false|""|0[,}])');
  }
  function shaFromText(t) {
    var i = t.indexOf('"appVersion":"');
    if (i !== -1) learnSha(t.substr(i + 14, 7));
    i = t.indexOf('"app_version":"');
    if (i !== -1) learnSha(t.substr(i + 15, 7));
  }
  function isObfAd(o) {
    var i, v;
    for (i = 0; i < obfTrue.length; i++) if (o[obfTrue[i]] === true) return true;
    for (i = 0; i < obfSet.length; i++) {
      v = o[obfSet[i]];
      if (v === undefined || v === null || v === false || v === '' || v === 0 || v === '0') continue;
      if (typeof v === 'object' && !Object.keys(v).length) continue;
      return true;
    }
    return false;
  }

  /*
   * Pinterest mete los datos de publicidad de cada pin en un campo cifrado
   * (el "paquete" de campos de anuncio, con nombre disfrazado). Se descifra
   * igual que lo hace su propia web para saber si el pin es un anuncio.
   */
  var packKeys = {};       // nombres de campo que han resultado ser el paquete
  var packCache = new Map();
  function packFnv(e) { var t = 0x811c9dc5; for (var n = 0; n < e.length; n++) t = Math.imul(t + e.charCodeAt(n) + 1, 0x1000193); return t; }
  function packUnmask(bytes, seed, nonce) {
    var o = packFnv(seed) + Math.imul(nonce + 1, 0x9e3779b1), out = new Uint8Array(bytes.length);
    for (var t = 0; t < bytes.length; t++) {
      o = Math.imul(o, 1664525) + 0x3c6ef35f;
      var k = Math.floor(((o % 0x100000000 + 0x100000000) % 0x100000000) / 0x1000000);
      out[t] = ((bytes[t] - k) % 256 + 256) % 256;
    }
    return out;
  }
  var utf8 = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8', { fatal: true }) : null;
  function decodePack(text, seed) {
    var bin = atob(String(text).replace(/[^-\w]/g, '').replace(/-/g, '+').replace(/_/g, '/'));
    var n = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) n[i] = bin.charCodeAt(i);
    if (n.length < 6) return null;
    var nonce = n[0] + n[1] * 256 + n[2] * 65536;
    var head = packUnmask(n.subarray(3, 6), seed, nonce), len = head[0] + head[1] * 256 + head[2] * 65536;
    if (6 + len > n.length) return null;
    var body = packUnmask(n.subarray(3, 6 + len), seed, nonce).subarray(3);
    var str = utf8 ? utf8.decode(body) : decodeURIComponent(escape(String.fromCharCode.apply(null, body)));
    var v = jparse(str);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  }
  // Devuelve los campos de anuncio descifrados del pin (o null).
  function pinPack(o) {
    if (o.type !== 'pin' && o.__typename !== 'Pin') return null;
    var shas = Object.keys(obfShas);
    if (!shas.length) return null;
    for (var k in o) {
      var v = o[k];
      if (typeof v !== 'string' || v.length < 8 || !(packKeys[k] || OBF_KEY_RE.test(k))) continue;
      if (packCache.has(v)) { var c = packCache.get(v); if (c) return c; continue; }
      var res = null;
      for (var i = 0; i < shas.length && !res; i++) { try { res = decodePack(v, shas[i] + ':adFieldsPack'); } catch (e) { res = null; } }
      if (packCache.size > 3000) packCache.clear();
      packCache.set(v, res);
      if (res) { packKeys[k] = 1; return res; }
    }
    return null;
  }
  function strongFields(o) {
    if (o.is_promoted === true || o.isPromoted === true) return true;
    if (o.promoter && typeof o.promoter === 'object') return true;
    if (truthy(o.pin_promotion_id) || truthy(o.pinPromotionId)) return true;
    if (typeof o.ad_destination_url === 'string' && o.ad_destination_url) return true;
    if (typeof o.adDestinationUrl === 'string' && o.adDestinationUrl) return true;
    return false;
  }
  var packAds = 0; // anuncios encontrados dentro del paquete cifrado
  // Marcas que solo llevan los anuncios (seguras): no pasan por el freno.
  function isStrongAd(o) {
    if (strongFields(o)) return true;
    var pk = pinPack(o);
    if (pk && strongFields(pk)) { packAds++; return true; }
    return false;
  }
  var weakHits = 0; // anuncios quitados solo por señales aprendidas (sí pasan por el freno)
  function isAdObject(o) {
    if (isStrongAd(o)) return true;
    if (isWeakAd(o)) { weakHits++; return true; }
    return isOtherAd(o);
  }
  function isWeakAd(o) {
    if (obfTrue.length && isObfAd(o)) return true;
    for (var ak = 0; ak < adKeys.length; ak++) if (truthy(o[adKeys[ak]])) return true;
    if (adImgSet.size && imgSig(o) && adImgSet.has(imgSig(o))) return true;
    if (adIdSet.size && ((typeof o.id === 'string' && adIdSet.has(o.id)) || (typeof o.entityId === 'string' && adIdSet.has(o.entityId)) ||
      (typeof o.pinId === 'string' && adIdSet.has(o.pinId)) || (typeof o.pin_id === 'string' && adIdSet.has(o.pin_id))) &&
      (o.images || o.image_signature || o.imageSignature || o.grid_title !== undefined || o.gridTitle !== undefined || o.type === 'pin' || o.__typename === 'Pin')) return true;
    return false;
  }
  function isOtherAd(o) {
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

  function countPins(node, d) {
    if (!node || typeof node !== 'object' || d > 60) return 0;
    var c = 0;
    if (!Array.isArray(node) && looksLikePin(node)) c++;
    for (var k in node) if (node[k] && typeof node[k] === 'object') c += countPins(node[k], d + 1);
    return c;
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
    // Envoltorios de un solo pin ({ pin: {...anuncio} }, { object: ... }...).
    if (hideAds) {
      for (var wk in o) {
        var wv = o[wk];
        if (wv && typeof wv === 'object' && !Array.isArray(wv) && looksLikePin(wv) && isAdObject(wv)) return true;
      }
    }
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
    '|"(?:promoter|promoted_by)"\\s*:\\s*\\{|"(?:ad_destination_url|adDestinationUrl)"\\s*:\\s*"[^"]|"(?:pin_promotion_id|pinPromotionId)"\\s*:\\s*"?[1-9]' +
    '|"(?:type|__typename)"\\s*:\\s*"[^"]*(?:romoted|ponsored)');

  /* ---------- Modo diagnóstico (solo si se activa en Ajustes) ---------- */

  // Apunta los nombres de campos relacionados con publicidad que manda Pinterest
  // (solo nombres y tipo de valor, nunca contenido), para poder afinar el filtro.
  var diag = CONFIG.diag === true;
  var diagKeys = {};
  var diagUrls = [];
  var DIAG_RE = /"([A-Za-z_]*(?:[Pp]romot|[Ss]ponsor|[Aa]dvertis|shopping|campaign|[Aa]d_|_ad"|[a-z]Ad[A-Z"]|isAd|[Dd]isclos)[A-Za-z_]*)"\s*:\s*("[^"]{0,1}|true|false|null|-?\d|\{|\[)/g;
  var diagCalls = [];
  var EXP_KEY_RE = /(^|_)(exp|aid|web|mweb|dweb|ace|hf|auth|spx|smb|pbm|ngapi|sterling|pinnacle|shopify|boost|catalog|media_library|perf_plus)_|_(exp|experiment|gate|fix|logging|staging|production|aa|mvp|alpha)$/;
  var hookCount = { fetch: 0, xhr: 0 };
  var diagTexts = [], diagAdIds = [], diagRemovals = [];
  // Ficha de un anuncio que se ha colado: dónde venía y con qué campos, para
  // poder quitarlo de los datos la próxima vez (solo nombres y valores cortos).
  function summarize(o) {
    var out = [];
    for (var k in o) {
      var v = o[k], d;
      if (v === null || typeof v === 'boolean' || typeof v === 'number') d = String(v);
      else if (typeof v === 'string') d = /type|label|promot|sponsor|ad|reason|source|story|disclos|kind|format|category|display/i.test(k) && v.length < 50 ? JSON.stringify(v) : 'texto(' + v.length + ')';
      else if (Array.isArray(v)) d = 'lista(' + v.length + ')';
      else d = '{' + Object.keys(v).slice(0, 8).join(',') + (Object.keys(v).length > 8 ? ',…' : '') + '}';
      out.push(k + '=' + d);
      if (out.length > 70) { out.push('…'); break; }
    }
    return out.join('  ');
  }
  function adDossier(id) {
    var isImg = id.indexOf('img:') === 0;
    if (isImg) id = id.slice(4);
    var lines = [(isImg ? 'imagen ' : 'pin ') + id + ':'];
    var b64 = ''; try { b64 = btoa('Pin:' + id); } catch (e) { }
    for (var i = diagTexts.length - 1; i >= 0; i--) {
      var t = diagTexts[i].text;
      if (t.indexOf(id) === -1 && (!b64 || t.indexOf(b64) === -1)) continue;
      var data; try { data = jparse(t); } catch (e) { lines.push('  en ' + diagTexts[i].src + ' (no es JSON)'); break; }
      var at0 = t.indexOf(id) !== -1 ? t.indexOf(id) : t.indexOf(b64);
      var found = null;
      (function walk(n, d, path, parent) {
        if (found || !n || typeof n !== 'object' || d > 30) return;
        if (!Array.isArray(n)) {
          for (var k in n) {
            var v = n[k];
            if ((typeof v === 'string' || typeof v === 'number') && (String(v) === id || String(v) === b64) && (isImg ? /signature$/i.test(k) : /id$/i.test(k))) { found = { o: n, p: parent, path: path }; return; }
          }
        }
        for (var key in n) if (n[key] && typeof n[key] === 'object') walk(n[key], d + 1, path + '.' + key, n);
      })(data, 0, '', null);
      lines.push('  en ' + diagTexts[i].src + (found ? ' ruta ' + found.path.slice(-160) : ' (solo mencionado)'));
      if (!found) {
        var near = t.slice(Math.max(0, at0 - 2500), at0 + 2500).match(/"[A-Za-z0-9_]+"\s*:\s*(true|false|null|-?\d+|"[^"]{0,30}")?/g) || [];
        lines.push('  claves cerca: ' + near.slice(0, 120).join(' ').slice(0, 2500));
      }
      if (found) {
        lines.push('  campos: ' + summarize(found.o));
        if (found.p) lines.push('  contenedor: ' + summarize(found.p));
      }
      return lines.join('\n');
    }
    // ¿Venía en un script de la página que no es JSON?
    var sc = document.scripts;
    for (var j = 0; j < sc.length; j++) {
      var st = sc[j].textContent || '';
      var at = st.indexOf(id);
      if (at === -1) continue;
      lines.push('  en <script ' + (sc[j].id ? 'id=' + sc[j].id + ' ' : '') + 'type=' + (sc[j].type || 'js') + '> de ' + st.length + ' car., empieza: ' + JSON.stringify(st.slice(0, 80)));
      var around = st.slice(Math.max(0, at - 1500), at + 1500).match(/"[A-Za-z_]+"\s*:\s*(true|false|null|-?\d+|"[^"]{0,30}")?/g) || [];
      lines.push('  claves cerca: ' + around.slice(0, 80).join(' ').slice(0, 1500));
      return lines.join('\n');
    }
    lines.push('  no aparece en los datos revisados');
    return lines.join('\n');
  }
  // Registro de los últimos guardados (cómo se abrió la lista y si funcionó).
  var SAVE_LOG_KEY = 'clt_save_log';
  function saveLog(msg) {
    try {
      var l = jparse(localStorage.getItem(SAVE_LOG_KEY) || '[]');
      var d = new Date();
      l.push(('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2) + ' ' + msg);
      localStorage.setItem(SAVE_LOG_KEY, JSON.stringify(l.slice(-10)));
    } catch (e) { }
  }
  function diagCall(kind, url, status, ct) {
    if (!diag) return;
    var u = String(url || '').replace(/^https?:\/\/[^/]+/, '');
    var name = /\/resource\/([A-Za-z]+)\//.exec(u);
    var gq = /\/graphql\//.test(u) ? ' graphql' : '';
    diagCalls.push(kind + ' ' + status + ' ' + (name ? name[1] : u.replace(/\?.*/, '').slice(0, 60)) + gq + ' [' + (ct || '').split(';')[0] + ']');
    if (diagCalls.length > 60) diagCalls.shift();
  }
  function diagRecord(url, text) {
    if (!diag || typeof text !== 'string') return;
    if (diagUrls.length < 40) diagUrls.push(String(url).replace(/\?.*/, '').slice(0, 120));
    DIAG_RE.lastIndex = 0;
    var m, count = 0;
    while ((m = DIAG_RE.exec(text)) && count++ < 2000) {
      var v = m[2], kind = v === 'true' || v === 'false' || v === 'null' ? v : v[0] === '"' ? 'texto' : v === '{' ? 'objeto' : v === '[' ? 'lista' : 'número';
      if (EXP_KEY_RE.test(m[1])) { count--; continue; } // interruptores de experimentos, no anuncios
      var key = m[1] + ' = ' + kind;
      diagKeys[key] = (diagKeys[key] || 0) + 1;
    }
  }

  function describeEl(el) {
    var parts = [el.tagName.toLowerCase()];
    var cls = (el.getAttribute && el.getAttribute('class') || '').split(/\s+/).filter(Boolean).slice(0, 2).join('.');
    if (cls) parts.push('.' + cls.slice(0, 40));
    ['data-test-id', 'data-grid-item', 'role', 'aria-label', 'data-test-giftwrap'].forEach(function (a) {
      if (el.hasAttribute && el.hasAttribute(a)) parts.push(a + '="' + String(el.getAttribute(a)).slice(0, 40) + '"');
    });
    return parts.join(' ');
  }

  var diagErrors = [];
  window.addEventListener('error', function (e) {
    if (diagErrors.length < 15) diagErrors.push(String(e.message || e.type).slice(0, 160) + ' @' + String(e.filename || '').split('/').pop() + ':' + e.lineno);
  });
  window.addEventListener('unhandledrejection', function (e) {
    if (diagErrors.length < 15) diagErrors.push('promesa: ' + String(e.reason && (e.reason.message || e.reason)).slice(0, 160));
  });
  function diagReport() {
    var out = ['Cleanterest diagnóstico', 'url: ' + location.pathname,
      'quitados de datos: ' + removed + ' | ocultos en página: ' + domHidden,
      'tableros: ' + (window.__cltBoardsInfo ? window.__cltBoardsInfo() : '?'),
      'peticiones vistas: fetch ' + hookCount.fetch + ' | xhr ' + hookCount.xhr, '',
      '# Anuncios quitados de los datos', diagRemovals.join('\n') || '(ninguno)', '',
      'aprendido: ' + adKeys.length + ' campos (' + adKeys.join(', ') + ') | ' + adImgs.length + ' imágenes', '',
      '# Anuncios que se han colado (ocultos en pantalla)', diagAdIds.slice(-3).map(adDossier).join('\n') || '(ninguno)', '',
      '# Últimos guardados', (function () { try { return jparse(localStorage.getItem(SAVE_LOG_KEY) || '[]').join('\n'); } catch (e) { return ''; } })() || '(ninguno)', '',
      '# Respuestas del feed (filtro)', diagTrace.join('\n') || '(ninguna)', '',
      '# Errores de la página', diagErrors.join('\n') || '(ninguno)', '', '# Campos de publicidad vistos'];
    Object.keys(diagKeys).sort().forEach(function (k) { out.push(k + '  (x' + diagKeys[k] + ')'); });
    out.push('', '# Llamadas de red (todas)', diagCalls.join('\n') || '(ninguna)', '', '# Peticiones revisadas', diagUrls.join('\n'), '', '# Estructura en pantalla');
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
  // Al salir de la app (para abrir Ajustes desde el icono) Android puede
  // reiniciarla y Pinterest se recarga: se guarda antes el diagnóstico.
  var DIAG_LAST_KEY = 'clt_diag_last';
  function storeDiag() {
    if (!diag || !hookCount.fetch && !hookCount.xhr && !diagTexts.length) return;
    try { localStorage.setItem(DIAG_LAST_KEY, JSON.stringify({ t: Date.now(), r: diagReport() })); } catch (e) { }
  }
  if (diag) {
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') storeDiag(); });
    window.addEventListener('pagehide', storeDiag);
  }
  window.__cleanterest_diag = function () {
    if (!diag) return '';
    var now = diagReport(), last = null;
    try { last = jparse(localStorage.getItem(DIAG_LAST_KEY) || 'null'); } catch (e) { }
    if (!last || !last.r || Date.now() - last.t > 30 * 60 * 1000) return now;
    var mins = Math.round((Date.now() - last.t) / 60000);
    return '=== Guardado al salir de la app (hace ' + mins + ' min) ===\n' + last.r + '\n\n=== Página actual ===\n' + now;
  };

  // ¿Puede traer pines con el paquete cifrado? (pines + versión de la web conocida)
  function packHint(text) {
    if (!Object.keys(obfShas).length || text.indexOf('"type":"pin"') === -1) return false;
    for (var k in packKeys) if (text.indexOf('"' + k + '":"') !== -1) return true;
    return /"[a-hj-km-np-z][a-hj-km-np-z2-9]{7}":"[-\w]{40,}/.test(text);
  }
  var diagTrace = [];
  var FEED_URL_RE = /RelatedModules|Homefeed|graphql|Search|BoardFeed|BoardContent|Pin\w*Feed|Closeup|MoreIdeas/i;
  function trace(url, msg) {
    if (!diag || !FEED_URL_RE.test(String(url))) return;
    var name = /\/resource\/([A-Za-z]+)\//.exec(String(url)) || /(graphql)/.exec(String(url)) || ['', String(url).slice(0, 30)];
    diagTrace.push(name[1] + ': ' + msg);
    if (diagTrace.length > 25) diagTrace.shift();
  }
  function errText(e) {
    var st = String(e && e.stack || '').split('\n').slice(0, 3).join(' | ').replace(/\s+/g, ' ');
    return String(e && e.message || e).slice(0, 120) + (st ? ' [' + st.slice(0, 200) + ']' : '');
  }
  function filterJsonText(text, url) {
    if (typeof text !== 'string' || text.length < 2) return text;
    try { return filterJsonTextInner(text, url); }
    catch (e) {
      if (diag) { diagErrors.push('error filtro: ' + errText(e)); trace(url, 'ERROR ' + String(e && e.message || e).slice(0, 80)); }
      return text;
    }
  }
  function filterJsonTextInner(text, url) {
    var orig = text;
    // Pestañas de tablero del inicio: Pinterest web solo las rellena si el
    // tablero trae should_show_more_ideas; si no, las deja en negro.
    if (text.indexOf('ShowMoreIdeas":false') !== -1 || text.indexOf('show_more_ideas":false') !== -1) {
      text = text.replace(/"(should_show_more_ideas|shouldShowMoreIdeas)":false/g, '"$1":true');
    }
    if (/\/resource\/BoardResource\/get\//.test(url || '') && /is_mobile_fork/.test(url) && text.indexOf('"should_show_more_ideas"') === -1) {
      try {
        var bj = jparse(text), bd = bj && bj.resource_response && bj.resource_response.data;
        if (bd && bd.type === 'board') { bd.should_show_more_ideas = true; text = JSON.stringify(bj); }
      } catch (e) { }
    }
    shaFromText(text);
    if (text.length > 2000 && (text.indexOf('"image_signature"') !== -1 || text.indexOf('"imageSignature"') !== -1)) {
      recentFeed.push(text); if (recentFeed.length > 12) recentFeed.shift();
    }
    if (diag) { diagRecord(url || '', text); diagTexts.push({ src: String(url || '').replace(/\?.*/, '').slice(0, 80), text: text }); if (diagTexts.length > 60) diagTexts.shift(); }
    var c = text.charAt(text.search(/\S/));
    if (c !== '{' && c !== '[') { trace(url, Math.round(text.length / 1024) + ' KB, no empieza por { (' + JSON.stringify(text.slice(0, 12)) + ')'); return text; }
    if (!keywords.length && !hasAdHint(text)) { trace(url, Math.round(text.length / 1024) + ' KB, sin anuncios'); return text; }
    var data;
    try { data = jparse(text); } catch (e) { trace(url, 'no es JSON'); return text; }
    weakHits = 0; packAds = 0;
    var n = clean(data, 0), weak = weakHits;
    trace(url, Math.round(text.length / 1024) + ' KB, con pista de anuncio, quitados ' + n + (packAds ? ' (' + packAds + ' cifrados)' : '') + (weak ? ' (' + weak + ' por señales aprendidas)' : ''));
    if (!n) return text;
    // Freno de seguridad: solo para lo quitado por señales aprendidas (las
    // marcas seguras de anuncio no se frenan: Pinterest mete hasta la mitad
    // de anuncios en una página). Si se equivocara, la respuesta queda intacta.
    if (!keywords.length && weak > 3) {
      var total = countPins(jparse(text), 0);
      if (weak > total * 0.4) { trace(url, 'freno: ' + weak + ' de ' + total); if (diag) diagErrors.push('freno de datos: ' + weak + ' de ' + total + ' en ' + String(url).replace(/\?.*/, '').slice(0, 60)); return text; }
    }
    bump(n);
    if (diag && diagRemovals.length < 30) diagRemovals.push(n + ' quitados en ' + String(url).replace(/\?.*/, '').slice(0, 70));
    return JSON.stringify(data);
  }

  // Peticiones de estadísticas y experimentos: no traen pines, no se tocan.
  var TRACKING_RE = /\/resource\/(ApiC|ApiS|ActiveUser|ActivateExperiment|UserRegisterTrackAction|UserExperience\w*|ShareSuggestions|Conversations)Resource\//;
  function hasAdHint(text) {
    return hideAds && (AD_HINT.test(text) || (packHint(text)) || (OBF_RE && OBF_RE.test(text)) || (AD_ID_RE && AD_ID_RE.test(text)) ||
      (AD_KEY_RE && AD_KEY_RE.test(text)) || (AD_IMG_RE && AD_IMG_RE.test(text)));
  }

  /*
   * Segunda vía: Pinterest convierte el texto de cada respuesta con JSON.parse.
   * Si un anuncio se ha escapado del filtro de la red (sea cual sea el motivo),
   * se quita aquí, justo antes de que Pinterest lo use. Nunca lanza errores.
   */
  JSON.parse = function (text) {
    var r = jparse.apply(JSON, arguments);
    try {
      if ((hideAds || keywords.length) && typeof text === 'string' && text.length > 1500 && r && typeof r === 'object' &&
        (text.indexOf('"resource_response"') !== -1 || text.indexOf('"image_signature"') !== -1) && (keywords.length || hasAdHint(text))) {
        weakHits = 0;
        var copy = jparse(text), n = clean(copy, 0), weak = weakHits;
        if (!n) return r;
        if (!keywords.length && weak > 3) {
          var total = countPins(r, 0);
          if (weak > total * 0.4) { if (diag) diagErrors.push('freno (2ª vía): ' + weak + ' de ' + total); return r; }
        }
        bump(n);
        if (diag && diagRemovals.length < 30) diagRemovals.push(n + ' quitados (2ª vía, al leer los datos)');
        return copy;
      }
    } catch (e) { if (diag) diagErrors.push('error 2ª vía: ' + errText(e)); }
    return r;
  };
  try { JSON.parse.toString = function () { return 'function parse() { [native code] }'; }; } catch (e) { }

  function isPinterestApi(url) {
    url = String(url || '');
    if (TRACKING_RE.test(url)) return false;
    if (/^https?:\/\//i.test(url) && !/pinterest\./i.test(url)) return false;
    return /\/resource\/|\/_\/graphql\/|\/_graphql\/|\/graphql\/|\/v3\/|\/_ngjs\//.test(url);
  }

  // fetch
  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input) {
      var url = typeof input === 'string' ? input
        : (typeof URL !== 'undefined' && input instanceof URL) ? input.href
        : (input && input.url) || '';
      var reqBody = arguments[1] && arguments[1].body;
      hookCount.fetch++;
      try {
        var hh = arguments[1] && arguments[1].headers;
        if (hh) {
          if (typeof hh.forEach === 'function' && !Array.isArray(hh)) hh.forEach(function (v, k) { if (KEEP_HEADERS.test(k)) pinHeaders[k.toLowerCase()] = v; });
          else for (var hk in hh) if (KEEP_HEADERS.test(hk)) pinHeaders[hk.toLowerCase()] = hh[hk];
        }
      } catch (e) { }
      var p = origFetch.apply(this, arguments);
      if (!isPinterestApi(url)) return p;
      return p.then(function (res) {
        try {
          var ct = (res.headers.get('content-type') || '').toLowerCase();
          diagCall('fetch', url, res.status, ct);
          if (ct.indexOf('json') === -1) return res;
          return res.clone().text().then(function (t) {
            if (isSaveUrl(url) || isBoardListUrl(url)) { try { onApiResponse(url, reqBody, t); } catch (e) { } }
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
      hookCount.xhr++;
      if (diag && isPinterestApi(u)) {
        xhr.addEventListener('loadend', function () { try { diagCall('xhr', u, xhr.status, xhr.getResponseHeader('content-type')); } catch (e) { } });
      }
      if (isPinterestApi(u) && (isSaveUrl(u) || isBoardListUrl(u))) {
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
            if (v && typeof v === 'object' && !this.__cltJson) {
              this.__cltJson = true;
              try { var nj = clean(v, 0); bump(nj); trace(this.__cltUrl, 'json directo, quitados ' + nj); }
              catch (e) { if (diag) diagErrors.push('error json: ' + errText(e)); }
            }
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
    var t = s.textContent;
    // Los datos grandes llegan por trozos mientras carga la página: si aún
    // está a medias, se vuelve a mirar en cuanto termine (no se da por hecho).
    if (!/[}\]]\s*$/.test(t) || (t.length > 20000 && !jsonComplete(t))) {
      if (!s.__cltWait) { s.__cltWait = 1; setTimeout(function retry() { s.__cltWait++; if (s.__cltWait < 200 && !s.__cltDone && !(/[}\]]\s*$/.test(s.textContent) && jsonComplete(s.textContent))) { setTimeout(retry, 15); return; } cleanDataScript2(s); }, 15); }
      return;
    }
    cleanDataScript2(s);
  }
  function jsonComplete(t) { try { jparse(t); return true; } catch (e) { return false; } }
  function cleanDataScript2(s) {
    if (s.__cltDone) return;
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
  var AD_SEL_BASE = '[data-test-id*="promoted" i]';
  var AD_SEL = AD_SEL_BASE, adSelFor = 0;
  function adSel() {
    if (adSelFor !== adTestIds.length) {
      adSelFor = adTestIds.length;
      AD_SEL = AD_SEL_BASE + adTestIds.map(function (t) { return ',[data-test-id="' + t + '"]'; }).join('');
    }
    return AD_SEL;
  }
  var AD_LABELS = ['promocionado', 'promocionada', 'promoted', 'patrocinado', 'patrocinada', 'sponsored',
    'pin promocionado', 'promoted pin', 'contenido patrocinado',
    'promocionado por', 'promocionada por', 'promoted by', 'patrocinado por', 'patrocinada por', 'sponsored by'];
  var AD_PREFIX = /^(promocionado|promocionada|promoted|patrocinado|patrocinada|sponsored) (por|by) \S/;

  function isAdLabel(t) {
    t = t.toLowerCase().replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, '').replace(/[·•:|]/g, ' ').replace(/\s+/g, ' ').trim();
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
    if (learn) {
      var lid = cardPinId(card); learnAdId(lid);
      var im = card.querySelector('img[src*="pinimg.com"]'), sg = im && /\/([0-9a-f]{32})\.\w+(\?|$)/.exec(im.getAttribute('src') || '');
      if (sg) learnFromImage(sg[1]);
      if (diag && (sg || lid)) { var did = sg ? 'img:' + sg[1] : lid; if (diagAdIds.indexOf(did) === -1) diagAdIds.push(did); }
    }
    list.push(card);
    hiddenBy.set(c, list);
    return 1;
  }

  // Revisa una tarjeta de pin (lo único que puede ser un anuncio).
  function scanCard(root) {
    if (!root || !root.isConnected || root.__cltHidden) return;
    var n = 0, i, list;
    if (hideAds) {
      if (root.matches(adSel())) n += hideCard(root);
      list = root.querySelectorAll(adSel());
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

  // Aviso de Pinterest tras guardar ("Guardado en …" con el check): fuera.
  function hideSaveToasts() {
    var list = document.querySelectorAll('[data-test-id="toast-layer"] > *,[role="status"],[role="alert"]');
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el.id === 'clt-toast' || el.closest('#clt-picker,#clt-menu')) continue;
      var t = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (t && t.length < 160 && /^(pin )?(guardado|guardada|saved)|guardado en|saved to/.test(t)) el.style.setProperty('display', 'none', 'important');
    }
  }
  // Por si alguna se cuela: se cierra con su propio botón (o se oculta).
  var UPSELL_SEL = '[data-test-id="appUpsell-iframe"],[data-test-id="floating-app-upsell"],[data-test-id="UnauthAppUpsellButton"],' +
    '[data-test-id="post-download-upsell-popover"],[data-test-id="bottom-right-upsell"],[data-test-id="referred-app-upsell-dismiss-button"]';
  var UPSELL_TXT = /(abr(e|ir)|usa(r)?|descarga(r)?|consigue|prueba|ver) (en )?(la )?app|open (in )?(the )?app|get the app|use the app|try the app|continuar en (el )?navegador|continue (in|on) (the )?(browser|web)|app de pinterest|pinterest app/i;
  var DISMISS_TXT = /^(continuar( en (el )?(navegador|web))?|ahora no|no,? gracias|quiz(á|a)s m(á|a)s tarde|seguir en (el )?navegador|not now|no thanks|continue( (in|on) (the )?(browser|web))?|maybe later)$/i;
  function closeUpsells() {
    var cands = Array.prototype.slice.call(document.querySelectorAll(UPSELL_SEL));
    var dl = document.querySelectorAll('[role="dialog"],[aria-modal="true"]');
    for (var i = 0; i < dl.length; i++) {
      if (dl[i].closest('#clt-picker,#clt-menu')) continue;
      var t = (dl[i].textContent || '').replace(/\s+/g, ' ');
      if (t.length < 400 && UPSELL_TXT.test(t)) { dl[i].__cltByText = true; cands.push(dl[i]); }
    }
    cands.forEach(function (el) {
      if (el.__cltUpsell) return;
      el.__cltUpsell = true;
      var box = el.closest('[role="dialog"],[aria-modal="true"]') || el;
      var btns = box.querySelectorAll('button,[role="button"],a');
      for (var j = 0; j < btns.length; j++) {
        var bt = (btns[j].textContent || '').replace(/\s+/g, ' ').trim(), al = btns[j].getAttribute('aria-label') || '';
        if (DISMISS_TXT.test(bt) || /referred-app-upsell-dismiss|appUpsell-continue/.test(btns[j].getAttribute('data-test-id') || '') ||
          (!bt && /cerrar|close|descartar|dismiss/i.test(al))) {
          try { btns[j].click(); } catch (e) { }
          if (diag) diagErrors.push('aviso de la app cerrado');
          return;
        }
      }
      // Por su texto solo se cierra con su botón (nunca se oculta: podría ser otra cosa).
      if (el.__cltByText) return;
      box.style.setProperty('display', 'none', 'important');
      if (diag) diagErrors.push('aviso de la app ocultado');
    });
  }
  var pending = [];
  var scheduled = false;
  var syncScanned = new Set();
  function flush() {
    scheduled = false;
    var roots = pending; pending = [];
    var cards = new Set();
    for (var i = 0; i < roots.length; i++) collectCards(roots[i], cards);
    // Las tarjetas ya revisadas al añadirse (y sin cambios desde entonces) no se repiten.
    cards.forEach(function (c) { if (!syncScanned.has(c)) scanCard(c); });
    syncScanned = new Set();
    hideSearchCarousel();
    hideSaveToasts();
    closeUpsells();
    labelSaved();
    tryAutoSave();
    checkReady();
    scheduleTheme();
  }

  function adText(tn) {
    if (!hideAds || !tn || !tn.nodeValue || tn.nodeValue.length > 60 || !isAdLabel(tn.nodeValue)) return;
    var el = tn.parentElement;
    if (el && hideCard(el, true)) { domHidden++; scheduleReport(); }
  }
  var observer = new MutationObserver(function (muts) {
    for (var i = 0; i < muts.length; i++) {
      // Texto que cambia o se añade después (p. ej. la etiqueta "Patrocinado"
      // que llega cuando la tarjeta ya estaba puesta).
      if (muts[i].type === 'characterData') { adText(muts[i].target); continue; }
      var added = muts[i].addedNodes;
      for (var j = 0; j < added.length; j++) {
        var nd = added[j];
        if (nd.nodeType === 3) { adText(nd); continue; }
        if (nd.nodeType !== 1) continue;
        // Los JSON incrustados se limpian al momento, antes de que la web los lea.
        if (nd.tagName === 'SCRIPT') { cleanDataScript(nd); continue; }
        if (hideAds && nd.matches && nd.matches(CARD_SEL)) { scanCard(nd); syncScanned.add(nd); }
        else if (hideAds && nd.querySelector) {
          var inner = nd.querySelectorAll(CARD_SEL);
          for (var q = 0; q < inner.length && q < 40; q++) { scanCard(inner[q]); syncScanned.add(inner[q]); }
          // Si cambia el contenido de una tarjeta ya revisada, se vuelve a revisar.
          if (!inner.length && syncScanned.size && nd.closest) { var oc = nd.closest(CARD_SEL); if (oc) syncScanned.delete(oc); }
        }
        pending.push(nd);
      }
    }
    if (pending.length && !scheduled) {
      scheduled = true;
      (window.requestAnimationFrame || setTimeout)(flush);
    }
  });
  observer.observe(document.documentElement || document, { childList: true, subtree: true, characterData: true });

  // Repaso al parar de desplazarse: las tarjetas en pantalla cuyo texto ha
  // cambiado desde la última vez se vuelven a mirar (red de seguridad).
  var scrollTimer = 0;
  window.addEventListener('scroll', function () {
    if (!hideAds) return;
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(function () {
      var list = document.querySelectorAll(CARD_SEL), H = window.innerHeight;
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (c.__cltHidden) continue;
        var r = c.getBoundingClientRect();
        if (r.bottom < -H || r.top > 2 * H) continue;
        var len = c.textContent.length;
        if (c.__cltLen === len) continue;
        c.__cltLen = len;
        scanCard(c);
      }
    }, 250);
  }, { passive: true });

  /* ---------- 2c. Pines más grandes y juntos, como en la app ---------- */

  /*
   * En móvil, Pinterest deja 1 px entre columnas y el resto de la separación
   * es un relleno de 4 px dentro de cada tarjeta. Se reduce ese relleno y se
   * ensancha un poco el contenedor: 4 px a los lados y entre pines. Es CSS
   * puesto desde el primer instante, así Pinterest mide las tarjetas ya con
   * él y la colocación cuadra (no se mueve nada después).
   */
  function addGridStyle() {
    var st = document.createElement('style');
    st.textContent = '@media (max-width:599px){' +
      ':has(> .masonryContainer){overflow-x:clip !important}' +
      '.masonryContainer{margin-left:-2px !important;width:calc(100% + 4px) !important;max-width:none !important}' +
      '[class*="Masonry__Item"] [class*="paddingX100_"]{padding:1.5px !important;margin-bottom:2px !important}}' +
      // Aviso de Pinterest al guardar un pin (el del check azul): fuera.
      '[data-test-id="toast-layer"] > :has([data-test-id="pin-save-toast"]){display:none !important}';
    (document.head || document.documentElement).appendChild(st);
  }
  if (document.documentElement) addGridStyle();
  else {
    var waitGrid = new MutationObserver(function () {
      if (document.documentElement) { waitGrid.disconnect(); addGridStyle(); }
    });
    waitGrid.observe(document, { childList: true });
  }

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
      '#clt-menu.clt-out,#clt-picker.clt-out{opacity:0;transition:opacity .15s}' +
      '#clt-menu .clt-dim{position:fixed;inset:0;background:rgba(0,0,0,.62);pointer-events:auto;animation:clt-fade .15s ease-out}' +
      '#clt-menu .clt-lift{position:fixed;object-fit:cover;border-radius:16px;box-shadow:0 10px 30px rgba(0,0,0,.5);' +
      'transform:scale(1.04);transition:transform .15s;animation:clt-liftin .15s ease-out;pointer-events:none}' +
      '#clt-menu .clt-ring{position:fixed;width:52px;height:52px;margin:-26px 0 0 -26px;border-radius:50%;' +
      'border:3px solid rgba(255,255,255,.85);pointer-events:none;animation:clt-fade .15s ease-out}' +
      '#clt-menu .clt-btn{position:fixed;pointer-events:auto;width:58px;height:58px;margin:-29px 0 0 -29px;border-radius:50%;border:0;padding:0;' +
      'background:#fff;color:#111;box-shadow:0 4px 14px rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;' +
      'animation:clt-pop .16s ease-out both;transition:transform .1s,background .1s,color .1s}' +
      '#clt-menu .clt-btn svg{width:26px;height:26px}' +
      '#clt-menu .clt-btn.clt-hot,#clt-menu .clt-btn:active{transform:scale(1.18);background:#E60023;color:#fff}' +
      '#clt-menu .clt-label{position:absolute;bottom:68px;left:50%;transform:translateX(-50%);white-space:nowrap;padding:6px 12px;' +
      'border-radius:16px;background:#fff;color:#111;font:600 14px/1.2 sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.3);opacity:0;pointer-events:none}' +
      '#clt-menu .clt-btn.clt-hot .clt-label{opacity:1}' +
      '#clt-picker{position:fixed;inset:0;z-index:2147483647;font-family:sans-serif}' +
      '#clt-picker .clt-pk-bg{position:absolute;inset:0;background:rgba(0,0,0,.5);animation:clt-fade .18s ease-out}' +
      '#clt-picker .clt-pk-sheet{position:absolute;left:0;right:0;bottom:0;height:78vh;background:#fff;color:#111;border-radius:28px 28px 0 0;' +
      'display:flex;flex-direction:column;animation:clt-up .22s cubic-bezier(.2,.8,.2,1)}' +
      '#clt-picker .clt-pk-head{position:relative;display:flex;align-items:center;justify-content:center;height:64px;font-weight:700;font-size:17px;flex:none}' +
      '#clt-picker .clt-pk-x{position:absolute;left:12px;top:10px;width:44px;height:44px;border:0;background:none;color:inherit;padding:10px}' +
      '#clt-picker .clt-pk-search{padding:0 16px 8px;flex:none}' +
      '#clt-picker .clt-pk-search input{width:100%;box-sizing:border-box;height:44px;border-radius:22px;border:0;background:#efefef;color:#111;padding:0 18px;font-size:16px;outline:none}' +
      '#clt-picker .clt-pk-list{flex:1;overflow-y:auto;padding:0 8px 8px;-webkit-overflow-scrolling:touch}' +
      '#clt-picker .clt-pk-title{padding:12px 12px 6px;font-size:13px;font-weight:600;color:#767676}' +
      '#clt-picker .clt-pk-row{display:flex;align-items:center;width:100%;border:0;background:none;color:inherit;padding:8px;border-radius:16px;text-align:left}' +
      '#clt-picker .clt-pk-row:active{background:#efefef}' +
      '#clt-picker .clt-pk-thumb{flex:none;width:52px;height:52px;border-radius:12px;background:#e9e9e9 center/cover no-repeat;margin-right:14px}' +
      '#clt-picker .clt-pk-name{flex:1;font-size:17px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
      '#clt-picker .clt-pk-lock svg{width:16px;height:16px;margin-left:8px;opacity:.6}' +
      '#clt-picker .clt-pk-empty{padding:24px;text-align:center;color:#767676}' +
      '#clt-picker .clt-pk-create{flex:none;display:flex;align-items:center;gap:14px;border:0;border-top:1px solid #eee;background:#fff;color:#111;' +
      'padding:14px 16px calc(14px + env(safe-area-inset-bottom));font-size:17px;font-weight:700;text-align:left}' +
      '#clt-picker .clt-pk-plus{display:flex;align-items:center;justify-content:center;width:52px;height:52px;border-radius:12px;background:#efefef}' +
      '#clt-picker .clt-pk-plus svg,#clt-picker .clt-pk-x svg{width:24px;height:24px}' +
      '@keyframes clt-pop{from{opacity:0;transform:scale(.5)}}' +
      '@keyframes clt-fade{from{opacity:0}}' +
      '@keyframes clt-liftin{from{transform:scale(1)}}' +
      '@keyframes clt-up{from{transform:translateY(100%)}}';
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
      if (isSaveButton(list[i])) { autoSave = null; bypassSave = true; list[i].click(); bypassSave = false; return; }
    }
  }
  function savePin(card) {
    // Si la propia tarjeta tiene botón Guardar, se usa directamente (más rápido).
    var own = card.querySelectorAll('button,[role="button"]');
    for (var i = 0; i < own.length; i++) {
      if (isSaveButton(own[i], true)) { bypassSave = true; own[i].click(); bypassSave = false; return; }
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

  /* ---------- 3a. API de Pinterest (lo mismo que hace la web) ---------- */

  // Cabeceras que usa la propia web en sus peticiones (versión, handler...).
  if (XP && XP.setRequestHeader) {
    var origSetHeader = XP.setRequestHeader;
    XP.setRequestHeader = function (k, v) {
      try { if (KEEP_HEADERS.test(k)) pinHeaders[k.toLowerCase()] = v; } catch (e) { }
      return origSetHeader.apply(this, arguments);
    };
  }
  var cachedVersion = '';
  function appVersion() {
    if (cachedVersion) return cachedVersion;
    var sc = document.querySelectorAll('script[type="application/json"]');
    for (var i = 0; i < sc.length; i++) {
      var m = /"appVersion":"([0-9a-f]{5,40})"/.exec(sc[i].textContent || '');
      if (m) return (cachedVersion = m[1]);
    }
    return '';
  }
  function myUsername() {
    var sc = document.querySelectorAll('script[type="application/json"]');
    for (var i = 0; i < sc.length; i++) {
      var t = sc[i].textContent || '';
      var m = /"viewer"\s*:\s*\{[^{}]*?"username"\s*:\s*"([^"]+)"/.exec(t) || /"session"\s*:\s*\{[^{}]*?"username"\s*:\s*"([^"]+)"/.exec(t);
      if (m) return m[1];
    }
    var a = document.querySelector('[data-test-id*="profile" i] a[href^="/"], a[data-test-id*="profile" i][href^="/"], a[aria-label*="perfil" i][href^="/"], a[aria-label*="profile" i][href^="/"]');
    var mm = a && /^\/([^\/?#]+)\/?$/.exec(a.getAttribute('href') || '');
    return mm ? mm[1] : '';
  }
  function csrf() {
    var m = /(?:^|;\s*)csrftoken=([^;]*)/.exec(document.cookie);
    return m ? decodeURIComponent(m[1]) : '';
  }
  function apiHeaders(post) {
    var h = {
      'X-Requested-With': 'XMLHttpRequest',
      'Accept': 'application/json, text/javascript, */*, q=0.01',
      'X-CSRFToken': csrf(),
      'X-Pinterest-AppState': 'active',
      'X-Pinterest-Source-Url': location.pathname
    };
    for (var k in pinHeaders) if (k !== 'x-pinterest-appstate') h[k] = pinHeaders[k];
    // Pinterest rechaza la petición si falta el "handler"; vale cualquiera.
    if (!h['x-pinterest-pws-handler']) h['x-pinterest-pws-handler'] = 'www/index.js';
    if (!h['x-app-version']) { var v = appVersion(); if (v) h['x-app-version'] = v; }
    if (post) h['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
    return h;
  }
  var rawFetch = origFetch ? origFetch.bind(window) : null;
  function apiGet(name, options) {
    var q = 'source_url=' + encodeURIComponent(location.pathname) +
      '&data=' + encodeURIComponent(JSON.stringify({ options: options, context: {} })) + '&_=' + Date.now();
    return rawFetch('/resource/' + name + '/get/?' + q, { headers: apiHeaders(false), credentials: 'same-origin' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); });
  }
  function apiCreate(name, options) {
    var body = 'source_url=' + encodeURIComponent(location.pathname) +
      '&data=' + encodeURIComponent(JSON.stringify({ options: options, context: {} }));
    return rawFetch('/resource/' + name + '/create/', { method: 'POST', headers: apiHeaders(true), body: body, credentials: 'same-origin' })
      .then(function (r) {
        if (r.ok) return r.json();
        return r.text().then(function (t) {
          var msg = ''; try { var j = jparse(t); msg = (j.resource_response && j.resource_response.error && (j.resource_response.error.message || j.resource_response.error.code)) || j.message || ''; } catch (e) { }
          throw new Error('HTTP ' + r.status + (msg ? ' ' + String(msg).slice(0, 80) : ''));
        });
      });
  }

  /* Tableros del usuario: se cargan en segundo plano para abrir la lista al instante. */
  var BOARDS_KEY = 'clt_boards';
  var boardCache = null;
  try { boardCache = jparse(localStorage.getItem(BOARDS_KEY) || 'null'); } catch (e) { boardCache = null; }
  var boardsLoading = null;
  var boardsError = '';
  window.__cltBoardsInfo = function () {
    return (boardCache ? boardCache.all.length + ' cargados (' + Math.round((Date.now() - boardCache.t) / 60000) + ' min)' : 'sin cargar') +
      (boardsError ? ' | último error: ' + boardsError : '') + ' | csrf: ' + (csrf() ? 'sí' : 'no');
  };

  function boardFrom(o) {
    return {
      id: String(o.id), name: o.name || '',
      img: o.image_cover_hd_url || o.image_cover_url || o.image_thumbnail_url || (o.images && o.images['170x'] && o.images['170x'][0] && o.images['170x'][0].url) || '',
      secret: o.privacy === 'secret'
    };
  }
  function parseBoards(json, all, recent) {
    (function walk(n, d, inRecent) {
      if (!n || typeof n !== 'object' || d > 8) return;
      if (Array.isArray(n)) { for (var i = 0; i < n.length; i++) walk(n[i], d + 1, inRecent); return; }
      if (n.type === 'board' && n.id && typeof n.name === 'string') {
        var b = boardFrom(n);
        (inRecent ? recent : all).push(b);
        return;
      }
      for (var k in n) if (n[k] && typeof n[k] === 'object') walk(n[k], d + 1, inRecent || /shortlist|recent/i.test(k));
    })(json && json.resource_response ? json.resource_response.data : json, 0, false);
  }
  function uniq(list) {
    var seen = {}, out = [];
    list.forEach(function (b) { if (!seen[b.id]) { seen[b.id] = 1; out.push(b); } });
    return out;
  }
  function loadBoards() {
    if (boardsLoading) return boardsLoading;
    var all = [], recent = [], pages = 0;
    var user = '';
    function page(bookmark) {
      var opts = { field_set_key: 'board_picker' };
      if (user) opts.username = user;
      if (bookmark) opts.bookmarks = [bookmark];
      return apiGet('BoardPickerBoardsResource', opts).catch(function (err) {
        // Plan B: con el nombre de usuario explícito.
        if (user || bookmark || !(user = myUsername())) throw err;
        opts.username = user;
        return apiGet('BoardPickerBoardsResource', opts);
      }).then(function (j) {
        parseBoards(j, all, recent);
        var bm = j && j.resource_response && j.resource_response.bookmark;
        if (bm && bm !== '-end-' && ++pages < 15) return page(bm);
      });
    }
    function feedPage(bookmark) {
      // Plan C: la lista de tableros del perfil.
      var opts = { username: user, field_set_key: 'profile_grid_item', sort: 'last_pinned_to', page_size: 100, filter_stories: false, privacy_filter: 'all' };
      if (bookmark) opts.bookmarks = [bookmark];
      return apiGet('BoardsFeedResource', opts).then(function (j) {
        parseBoards(j, all, recent);
        var bm = j && j.resource_response && j.resource_response.bookmark;
        if (bm && bm !== '-end-' && ++pages < 15) return feedPage(bm);
      });
    }
    boardsLoading = page(null).catch(function (err) {
      if (!(user = user || myUsername())) throw err;
      all = []; recent = []; pages = 0;
      return feedPage(null);
    }).then(function () {
      if (!all.length && !recent.length) throw new Error('sin tableros');
      var keepRecent = boardCache && boardCache.recent ? boardCache.recent : [];
      boardCache = { t: Date.now(), all: uniq(all), recent: uniq(recent.concat(keepRecent)).slice(0, 5) };
      try { localStorage.setItem(BOARDS_KEY, JSON.stringify(boardCache)); } catch (e) { }
      boardsError = '';
      return boardCache;
    }).catch(function (err) { boardsError = String(err && err.message || err).slice(0, 80); throw err; }).finally(function () { boardsLoading = null; });
    return boardsLoading;
  }
  // Precarga discreta al poco de abrir la app.
  // Si la lista guardada es reciente, no se vuelve a pedir (menos red al abrir la lista).
  var BOARDS_FRESH_MS = 10 * 60 * 1000;
  function refreshBoards() {
    if (boardCache && Date.now() - boardCache.t < BOARDS_FRESH_MS) return Promise.resolve(boardCache);
    return loadBoards();
  }
  setTimeout(function () { if (csrf()) refreshBoards().catch(function () { }); }, 1500);

  function cardPin(card) {
    var id = cardPinId(card) || reactPinId(card);
    if (id) return id;
    var a = pinLink(card);
    var m = a && /\/pin\/(?:[^\/?#]*--)?([A-Za-z0-9_-]+)\/?/.exec(a.getAttribute('href') || '');
    return m ? m[1] : '';
  }
  // Si la tarjeta no lleva el id en la página, se busca en los datos con los
  // que React la ha pintado (el pin entero está ahí).
  function reactPinId(card) {
    try {
      var els = [card].concat(Array.prototype.slice.call(card.querySelectorAll('div,a'), 0, 12));
      for (var i = 0; i < els.length; i++) {
        var fk = Object.keys(els[i]).filter(function (k) { return k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0; })[0];
        var f = fk && els[i][fk];
        for (var up = 0; f && up < 25; up++, f = f.return) {
          var pr = f.memoizedProps;
          if (!pr || typeof pr !== 'object') continue;
          var cand = [pr.pin, pr.data, pr.item, pr.pinData, pr.node];
          for (var c = 0; c < cand.length; c++) {
            var o = cand[c];
            if (o && typeof o === 'object' && (o.type === 'pin' || o.__typename === 'Pin' || o.images || o.image_signature)) {
              var v = o.entityId || o.id;
              if (typeof v === 'string' && /^\d{5,25}$/.test(v)) return v;
            }
          }
          if (typeof pr.pinId === 'string' && /^\d{5,25}$/.test(pr.pinId)) return pr.pinId;
        }
      }
    } catch (e) { }
    return '';
  }

  // Plan B al guardar: el flujo de Pinterest (su propio botón si lo hay).
  var bypassSave = false;
  function nativeSave(card, btn) {
    if (btn && btn.isConnected) { bypassSave = true; btn.click(); bypassSave = false; return; }
    if (card) savePin(card);
  }

  function saveToBoard(pinId, board, card, btn) {
    showToast('Guardado en ' + board.name);
    var t0 = Date.now();
    apiCreate('RepinResource', {
      board_id: board.id, pin_id: pinId, clientTrackingParams: null,
      description: '', is_buyable_pin: false, link: null, title: null
    }).then(function (j) {
      var b = j && j.resource_response && j.resource_response.data && j.resource_response.data.board;
      var name = (b && b.name) || board.name;
      saveLog('guardado OK en ' + (Date.now() - t0) + ' ms');
      savedIn[pinId] = name;
      try { localStorage.setItem(SAVED_KEY, JSON.stringify(savedIn)); } catch (e) { }
      if (boardCache) {
        boardCache.recent = uniq([board].concat(boardCache.recent || [])).slice(0, 5);
        try { localStorage.setItem(BOARDS_KEY, JSON.stringify(boardCache)); } catch (e) { }
      }
    }).catch(function (err) {
      saveLog('guardado FALLÓ: ' + String(err && err.message || err).slice(0, 100) + ' (pin ' + pinId + ')');
      showToast('No se ha podido guardar con la lista rápida');
      nativeSave(card, btn);
    });
  }

  /* ---------- 3c. Lista de tableros (como la de la app) ---------- */

  // La app sabe si hay un menú o lista abiertos: así Atrás los cierra primero.
  function syncOverlay() {
    var open = !!(document.querySelector('#clt-picker:not(.clt-out),#clt-menu:not(.clt-out)'));
    try { window.CleanerBridge && window.CleanerBridge.overlay && window.CleanerBridge.overlay(open); } catch (e) { }
  }
  window.__cltCloseOverlay = function () {
    if (document.querySelector('#clt-picker:not(.clt-out)')) { closePicker(); return true; }
    if (document.querySelector('#clt-menu:not(.clt-out)')) { closeMenu(); return true; }
    return false;
  };
  function closePicker() {
    document.querySelectorAll('#clt-picker:not(.clt-out)').forEach(function (p) {
      p.classList.add('clt-out'); setTimeout(function () { p.remove(); }, 180);
    });
    syncOverlay();
  }
  function openPicker(pinId, card, btn) {
    closePicker();
    var wrap = document.createElement('div');
    wrap.id = 'clt-picker';
    wrap.innerHTML = '<div class="clt-pk-bg"></div><div class="clt-pk-sheet" role="dialog" aria-label="Guardar en tablero">' +
      '<div class="clt-pk-head"><button class="clt-pk-x" aria-label="Cerrar">' + ICON_CLOSE + '</button><span>Guardar en tablero</span></div>' +
      '<div class="clt-pk-search"><input type="search" placeholder="Buscar tableros" autocomplete="off"></div>' +
      '<div class="clt-pk-list"></div>' +
      '<button class="clt-pk-create"><span class="clt-pk-plus">' + ICON_PLUS + '</span>Crear tablero</button></div>';
    document.body.appendChild(wrap);
    syncOverlay();
    var list = wrap.querySelector('.clt-pk-list'), input = wrap.querySelector('input');
    function row(b) {
      var r = document.createElement('button');
      r.className = 'clt-pk-row';
      var th = document.createElement('span');
      th.className = 'clt-pk-thumb';
      if (b.img) th.style.backgroundImage = 'url("' + b.img.replace(/"/g, '') + '")';
      var nm = document.createElement('span');
      nm.className = 'clt-pk-name';
      nm.textContent = b.name;
      r.appendChild(th); r.appendChild(nm);
      if (b.secret) { var lk = document.createElement('span'); lk.className = 'clt-pk-lock'; lk.innerHTML = ICON_LOCK; r.appendChild(lk); }
      r.addEventListener('click', function () {
        closePicker();
        var id = pinId || (card && cardPin(card));
        if (id) saveToBoard(id, b, card, btn);
        else { saveLog('sin id de pin → guardado de Pinterest'); nativeSave(card, btn); }
      });
      return r;
    }
    function title(t) { var h = document.createElement('div'); h.className = 'clt-pk-title'; h.textContent = t; return h; }
    function render() {
      list.innerHTML = '';
      if (!boardCache) { var l = document.createElement('div'); l.className = 'clt-pk-empty'; l.textContent = 'Cargando tableros…'; list.appendChild(l); return; }
      var q = input.value.trim().toLowerCase();
      if (q) {
        boardCache.all.filter(function (b) { return b.name.toLowerCase().indexOf(q) !== -1; }).forEach(function (b) { list.appendChild(row(b)); });
        return;
      }
      if (boardCache.recent && boardCache.recent.length) {
        list.appendChild(title('Recientes'));
        boardCache.recent.slice(0, 3).forEach(function (b) { list.appendChild(row(b)); });
        list.appendChild(title('Todos los tableros'));
      }
      boardCache.all.forEach(function (b) { list.appendChild(row(b)); });
    }
    render();
    var hadCache = !!boardCache;
    refreshBoards().then(function () {
      // Si ya se veía la lista guardada, se actualiza sin mover la posición.
      if (!wrap.isConnected || input.value) return;
      var top = list.scrollTop; render(); if (hadCache) list.scrollTop = top;
    })
      .catch(function () { if (!boardCache && wrap.isConnected) { closePicker(); nativeSave(card, btn); } });
    input.addEventListener('input', render);
    wrap.querySelector('.clt-pk-bg').addEventListener('click', closePicker);
    wrap.querySelector('.clt-pk-x').addEventListener('click', closePicker);
    // Crear tablero: se usa el flujo de Pinterest (abre el pin y su "Guardar").
    wrap.querySelector('.clt-pk-create').addEventListener('click', function () { closePicker(); nativeSave(card, btn); });
  }

  var PIN_SAVE_SEL = ['save-button-mobile', 'standard-save-button', 'pin-save-button', 'SaveButton', 'save-pin-button',
    'pin-better-save-button', 'better-save', 'one-tap-save', 'persistent-one-click-save', 'PinBetterSaveDropdown']
    .map(function (t) { return '[data-test-id="' + t + '"]'; }).join(',');
  // Cualquier botón "Guardar" de Pinterest abre la lista rápida (si ya están
  // los tableros cargados; si no, actúa el de Pinterest como siempre).
  document.addEventListener('click', function (e) {
    if (bypassSave) return;
    // Sin lista guardada solo se abre la rápida si hay sesión y no ha fallado antes.
    var ready = boardCache && boardCache.all && boardCache.all.length;
    if (!ready && (!csrf() || boardsError)) { if (/^(guardar|save)\b/i.test(((e.target && e.target.closest && (e.target.closest('button,[role="button"]') || {}).textContent) || '').trim())) saveLog('botón Guardar → lista de Pinterest (sin tableros' + (boardsError ? ': ' + boardsError : '') + ')'); return; }
    if (!e.target || !e.target.closest || e.target.closest('#clt-picker,#clt-menu')) return;
    // Botones de guardar de Pinterest por su identificador (también dentro del
    // pin abierto en el móvil, que es una ventana).
    var known = e.target.closest(PIN_SAVE_SEL);
    var btn = known || e.target.closest('button,[role="button"]');
    if (!btn) return;
    var label = ((btn.getAttribute('aria-label') || '') + ' ' + (btn.textContent || '')).trim().toLowerCase();
    if (/^(guardado|saved)/.test(label)) return;
    if (!known) {
      if (btn.closest('[role="dialog"],[aria-modal="true"],form')) {
        if (/^(guardar|save)( |$)/.test(label)) saveLog('botón Guardar en ventana → lista de Pinterest (' + (btn.getAttribute('data-test-id') || (btn.parentElement && btn.parentElement.getAttribute('data-test-id')) || 'sin id') + ')');
        return;
      }
      if (btn.getAttribute('type') === 'submit') return;
      if (!/^(guardar|save)$/.test(label) && !/^(guardar|save) /.test(label)) return;
    } else if (btn.closest('[data-test-id*="board-row"],[data-test-id="BoardPickerSaveButton"]')) return;
    var card = btn.closest(CARD_SEL);
    var pinId = card ? cardPin(card) : ((/\/pin\/(\d+)/.exec(location.pathname) || [])[1] || '');
    if (!pinId) { saveLog('botón Guardar → lista de Pinterest (pin sin id)'); return; }
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    saveLog('botón Guardar → lista rápida');
    openPicker(pinId, card, btn);
  }, true);

  /* ---------- 3d. Menú al mantener pulsado (como la app) ---------- */

  var ICON_SAVE = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M15.5 2.5l6 6-2 1.2-1.4-1.4-3.9 3.9.6 4.6-1.5 1.5-3.7-3.7L4 20.2 3 21l.8-1 5.6-5.6-3.7-3.7 1.5-1.5 4.6.6 3.9-3.9-1.4-1.4z"/></svg>';
  var ICON_DOWNLOAD = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M10.5 3h3v9.2l3.4-3.4 2.1 2.1-7 7-7-7 2.1-2.1 3.4 3.4zM4 19h16v3H4z"/></svg>';
  var ICON_SHARE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="18" cy="5" r="2.6"/><circle cx="6" cy="12" r="2.6"/><circle cx="18" cy="19" r="2.6"/><path d="M8.3 10.8l7.4-4.4M8.3 13.2l7.4 4.4"/></svg>';
  var ICON_MORE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L21 21"/></svg>';
  var ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M5 5l14 14M19 5L5 19"/></svg>';
  var ICON_PLUS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 4v16M4 12h16"/></svg>';
  var ICON_LOCK = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 10V7a5 5 0 0110 0v3h1.5v11h-13V10zm2.5 0h5V7a2.5 2.5 0 00-5 0z"/></svg>';

  var menuState = null; // { m, buttons, hot }
  function closeMenu() {
    document.querySelectorAll('#clt-menu:not(.clt-out)').forEach(function (m) {
      m.classList.add('clt-out'); setTimeout(function () { m.remove(); }, 150);
    });
    menuState = null;
    setMenuTouch(false);
    syncOverlay();
  }

  function showMenu(x, y, card) {
    document.querySelectorAll('#clt-menu').forEach(function (o) { o.remove(); });
    var url = pinUrl(card), image = pinImage(card), pinId = cardPin(card);
    var m = document.createElement('div');
    m.id = 'clt-menu';
    var dim = document.createElement('div');
    dim.className = 'clt-dim';
    m.appendChild(dim);

    // El pin "se levanta" sobre el fondo oscurecido.
    var img = card.querySelector('img');
    if (img) {
      var r = img.getBoundingClientRect();
      var lift = document.createElement('img');
      lift.className = 'clt-lift';
      lift.src = img.currentSrc || img.src;
      lift.style.left = r.left + 'px'; lift.style.top = r.top + 'px';
      lift.style.width = r.width + 'px'; lift.style.height = r.height + 'px';
      m.appendChild(lift);
    }

    var items = [
      { icon: ICON_SAVE, label: 'Guardar', run: function () {
        // La lista se abre siempre al momento, aunque aún no se sepa el id.
        var t0 = Date.now();
        openPicker(pinId || cardPin(card), card);
        saveLog('menú → lista rápida en ' + (Date.now() - t0) + ' ms' + (pinId ? '' : ' (pin sin id: ' + ((pinLink(card) || {}).getAttribute ? pinLink(card).getAttribute('href') : 'sin enlace') + ')') +
          (boardCache ? '' : ' (tableros sin cargar)'));
      } },
      { icon: ICON_SHARE, label: 'Compartir', run: function () { try { window.CleanerBridge.share(url || ''); } catch (e) { } } },
      { icon: ICON_DOWNLOAD, label: 'Descargar', run: function () { try { window.CleanerBridge.download(image || ''); } catch (e) { } } },
      { icon: ICON_MORE, label: 'Ver más como esto', run: function () { var a = pinLink(card); if (a) a.click(); } }
    ];
    // Abanico orientado hacia el centro de la pantalla, como en la app.
    var W = window.innerWidth, H = window.innerHeight, R = 100;
    var cx = Math.min(Math.max(x, 70), W - 70), cy = Math.min(Math.max(y, 130), H - 110);
    var base = Math.atan2(H / 2 - cy, W / 2 - cx);
    if (Math.abs(W / 2 - cx) < 40 && Math.abs(H / 2 - cy) < 40) base = -Math.PI / 2;
    var spread = [-1.35, -0.45, 0.45, 1.35];
    var buttons = [];
    var ring = document.createElement('div');
    ring.className = 'clt-ring';
    ring.style.left = cx + 'px'; ring.style.top = cy + 'px';
    m.appendChild(ring);
    items.forEach(function (it, i) {
      var a = base + spread[i];
      var bx = Math.min(Math.max(cx + Math.cos(a) * R, 34), W - 34);
      var by = Math.min(Math.max(cy + Math.sin(a) * R, 70), H - 40);
      var b = document.createElement('button');
      b.className = 'clt-btn';
      b.innerHTML = it.icon;
      b.setAttribute('aria-label', it.label);
      b.style.left = bx + 'px'; b.style.top = by + 'px';
      b.style.animationDelay = (i * 25) + 'ms';
      var lab = document.createElement('span');
      lab.className = 'clt-label';
      lab.textContent = it.label;
      // Que la etiqueta no se salga de la pantalla.
      if (bx < 90) { lab.style.left = '-' + Math.max(0, bx - 37) + 'px'; lab.style.transform = 'none'; }
      else if (bx > W - 90) { lab.style.left = 'auto'; lab.style.right = '-' + Math.max(0, W - bx - 37) + 'px'; lab.style.transform = 'none'; }
      b.appendChild(lab);
      b.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); closeMenu(); it.run(); });
      m.appendChild(b);
      buttons.push({ el: b, x: bx, y: by, run: it.run });
    });
    dim.addEventListener('click', closeMenu);
    document.body.appendChild(m);
    menuState = { m: m, buttons: buttons, hot: null, startX: x, startY: y, moved: false };
    setMenuTouch(true);
    syncOverlay();
  }

  function hotButton(x, y) {
    if (!menuState) return null;
    var best = null, bd = 46 * 46;
    menuState.buttons.forEach(function (b) {
      var d = (b.x - x) * (b.x - x) + (b.y - y) * (b.y - y);
      if (d < bd) { bd = d; best = b; }
    });
    return best;
  }
  // Arrastrar el dedo hasta un botón y soltar, sin levantarlo, como en la app.
  // Solo escuchan mientras el menú está abierto: el resto del tiempo el
  // desplazamiento del feed va sin ningún freno.
  var touchOn = false;
  function setMenuTouch(on) {
    if (on === touchOn) return;
    touchOn = on;
    var f = on ? document.addEventListener : document.removeEventListener;
    f.call(document, 'touchmove', onMenuMove, { capture: true, passive: false });
    f.call(document, 'touchend', onMenuEnd, { capture: true, passive: false });
  }
  function onMenuMove(e) {
    if (!menuState || !e.touches[0]) return;
    var t = e.touches[0];
    if (Math.abs(t.clientX - menuState.startX) + Math.abs(t.clientY - menuState.startY) > 12) menuState.moved = true;
    var h = hotButton(t.clientX, t.clientY);
    if (h !== menuState.hot) {
      if (menuState.hot) menuState.hot.el.classList.remove('clt-hot');
      if (h) { h.el.classList.add('clt-hot'); try { window.CleanerBridge.haptic(); } catch (err) { } }
      menuState.hot = h;
    }
    e.preventDefault();
  }
  function onMenuEnd(e) {
    if (!menuState || !menuState.moved) return;
    var h = menuState.hot;
    e.preventDefault();
    closeMenu();
    if (h) h.run();
  }

  // En fase final (window, burbuja): si Pinterest ya ha atendido la pulsación
  // larga, no se hace nada; si no, se abre el menú.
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
    report();
    reportTheme();
    checkReady();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fullScan);
  else fullScan();
})();
