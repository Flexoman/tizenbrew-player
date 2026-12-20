/*!
 * TV Player (tizenbrew-player) - TizenBrew site-mod
 *
 * Injected by TizenBrew into every frame of every page opened through the
 * module. It does three things:
 *   1. captures HLS (.m3u8) streams and Playerjs playlists inside any frame,
 *   2. plays them with a switchable engine: "frame" (a full-screen player
 *      inside the iframe that owns the stream, hls.js over MSE, so segment
 *      requests carry the embed's own origin and pass CORS), a plain native
 *      <video> overlay, or hls.js in the top page (AVPlay only when a page
 *      exposes webapis.avplay, manual only),
 *   3. gives ordinary websites mouse-pointer or D-pad (spatial) navigation.
 *
 * Constraints: classic script, ES2017 only, no build step, no dependencies.
 */
(function () {
  'use strict';

  var TBP_VERSION = '0.4.0';
  var G = window;
  var D = document;

  // ---------------------------------------------------------------------
  // Bootstrap guard: http(s) pages only, initialise once per frame.
  // ---------------------------------------------------------------------
  var loc;
  try { loc = G.location; } catch (e) { return; }
  if (!/^https?:$/.test(loc.protocol)) return;
  if (G.__tbp) return;
  try {
    Object.defineProperty(G, '__tbp', { value: TBP_VERSION, enumerable: false, configurable: false });
  } catch (e) { return; }

  var IS_TOP = (function () { try { return G.top === G; } catch (e) { return false; } })();
  var DOC_ID = Math.random().toString(36).slice(2, 10);

  var CFG = {
    toastMs: 7000,       // how long the "play" toast stays visible
    osdMs: 4000,         // how long the player OSD stays visible
    scrubJump: 300,      // Up / Down move the scrub marker this many seconds
    seekMedia: 30,       // Rewind / Fast forward keys (immediate seek)
    saveEveryMs: 5000,   // resume position save interval
    stuckMs: 9000,       // "playhead not moving" detection
    startMs: 15000,      // no playback progress this long after an engine start = engine failed
    fallbackMs: 20000,   // an error this soon after an engine start triggers the auto fallback
    hlsUrl: 'https://cdn.jsdelivr.net/npm/hls.js@1.5.20/dist/hls.min.js',
    mseStallMs: 4000,    // hls.js: playhead not moving this long with buffered data = "MSE stall"
    stallStepMs: 4000,   // playhead stuck this long with readyState < 3 (while playing) = real stall: step the quality down
    bufStallN: 3,        // this many hls.js bufferStalledError events ...
    bufStallWinMs: 30000, // ... within this window also step the quality down
    finishedSec: 120,    // within this many seconds of the end an episode counts as finished: no resume point
    resumePromptMs: 5000, // "Resume from ...? OK / Back = start over" stays this long (resume is the default)
    smoothMs: 60000,     // a level that played this long without a stall counts as smooth (remembered per host)
    frameAckMs: 3000,    // the frame engine must be acknowledged by the iframe within this time
    frameStatusMs: 1000, // the frame player reports its state to the top frame this often
    frameDeadMs: 9000,   // no frame status for this long = the frame engine died
    testUrl: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',   // public, CORS-enabled diagnostics stream
    hoverSim: true,      // dispatch mouseover/mouseout when focus moves (hover menus)
    maxCandidates: 4000  // upper bound for the pointer-cursor scan
  };

  var K = {
    ENTER: 13, ESC: 27, SPACE: 32, LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ZERO: 48, ONE: 49,
    PAUSE: 19, BACK: 10009, RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406,
    REW: 412, STOP: 413, PLAY: 415, FF: 417, INFO: 457,
    PREV: 10232, NEXT: 10233, PLAYPAUSE: 10252
  };

  // ---------------------------------------------------------------------
  // Small helpers: logging, storage, URLs
  // ---------------------------------------------------------------------
  var LOG = [];
  var ERRS = [];
  var KEYS_SEEN = [];
  var dbgDirty = function () {};

  function log() {
    var a = Array.prototype.slice.call(arguments);
    var line = a.map(function (x) {
      if (typeof x === 'string') return x;
      try { return JSON.stringify(x); } catch (e) { return String(x); }
    }).join(' ');
    LOG.push((IS_TOP ? 'T ' : 'F ') + line);
    if (LOG.length > 120) LOG.shift();
    try { console.log.apply(console, ['[tbp]'].concat(a)); } catch (e) {}
    dbgDirty();
  }

  var errSent = 0;
  var PAGE_ERRS = { n: 0, last: '', list: [] };   // errors thrown by the page's own scripts (not ours)
  function pushErr(text) {
    ERRS.push(text);
    if (ERRS.length > 30) ERRS.shift();
    try { console.log('[tbp] ERROR', text); } catch (x) {}
    if (!IS_TOP && errSent < 15) { errSent++; sendTop({ type: 'err', text: text }); }
    dbgDirty();
  }
  function err(where, e) {
    pushErr(where + ': ' + (e && e.message ? e.message : String(e)));
  }

  function lsGet(k, def) {
    try {
      var v = G.localStorage.getItem('tbp.' + k);
      return v == null ? def : JSON.parse(v);
    } catch (e) { return def; }
  }
  function lsSet(k, v) {
    try { G.localStorage.setItem('tbp.' + k, JSON.stringify(v)); } catch (e) {}
  }

  function abs(u, base) {
    try { return new URL(u, base || loc.href).href; } catch (e) { return null; }
  }

  // Persistent settings (global). Navigation mode is per host: 'mouse' (default) | 'link' | 'off'.
  var SETTINGS = { engine: 'auto', quality: 'best' };
  (function () {
    var st = lsGet('set', null);
    if (st && typeof st === 'object') {
      if (typeof st.engine === 'string') SETTINGS.engine = st.engine;
      if (typeof st.quality === 'string') SETTINGS.quality = st.quality;
    }
  })();
  function saveSettings() { lsSet('set', SETTINGS); }

  var MODE = (function () {
    var m = lsGet('mode', {})[loc.hostname];
    if (m === 'mouse' || m === 'link' || m === 'off') return m;
    return lsGet('nav', true) === false ? 'off' : 'mouse';   // 'nav' = v0.1 on/off switch
  })();

  var M3U8_RE = /\.m3u8(?:$|[?#])/i;
  var MEDIA_RE = /\.(?:m3u8|mp4|webm|mkv|m4v|mov)(?:$|[?#])/i;
  // Advert related URLs are never offered as the main stream.
  var AD_RE = /(?:^|[\/._?&=-])(?:vast|vpaid|vmap|preroll|midroll|adserver|doubleclick|adwise|googlesyndication|imasdk)/i;

  function isTokenSeg(s) {
    if (s.length >= 16 && /^[A-Za-z0-9+_=%-]+$/.test(s) && /[a-z]/.test(s) && /[A-Z]/.test(s)) return true;
    if (s.length >= 24 && /^[0-9a-f]+$/i.test(s)) return true;
    return false;
  }

  // Stable key for a stream (resume memory): host + path without token-ish segments.
  function streamKey(url) {
    try {
      var u = new URL(url);
      var segs = u.pathname.split('/').filter(function (s) { return s && !isTokenSeg(s); });
      return u.hostname.replace(/^www\./, '') + '/' + segs.join('/');
    } catch (e) {
      return String(url).split(/[?#]/)[0];
    }
  }

  // Resume-position key: the same for every quality, engine and frame of an episode. The quality segment, the
  // token and everything after /hls/ are dropped, so both .../hls/1080/<token>/index.m3u8 and the master
  // .../hls/<token>/index.m3u8 give  ashdi.vip/video20/3/new/s_3_ep_3_301577
  function posKey(url) {
    try {
      var u = new URL(url);
      var segs = u.pathname.split('/').filter(function (s) { return s && !isTokenSeg(s); });
      var i = segs.indexOf('hls');
      if (i > 0) segs = segs.slice(0, i);
      segs = segs.filter(function (s) { return !/^(?:2160|1440|1080|720|480|360|240)p?$/i.test(s); });
      if (!segs.length) return streamKey(url);
      return u.hostname.replace(/^www\./, '') + '/' + segs.join('/');
    } catch (e) {
      return streamKey(url);
    }
  }

  function fmtTime(t) {
    if (!isFinite(t) || t < 0) t = 0;
    t = Math.floor(t);
    var h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  function trim(s) { return String(s == null ? '' : s).replace(/^\s+|\s+$/g, ''); }

  // ---------------------------------------------------------------------
  // Messaging (frames -> top)
  // ---------------------------------------------------------------------
  // While scanning a fetched iframe document, results are attributed to it.
  var ctxDoc = null;

  function sendTop(msg) {
    msg.tbp = 1;
    msg.docId = ctxDoc ? ctxDoc.id : DOC_ID;
    msg.frame = ctxDoc ? ctxDoc.href : loc.href;
    msg.ver = TBP_VERSION;
    if (IS_TOP) { onTopMessage(msg); return; }
    try { G.top.postMessage(msg, '*'); } catch (e) {}
  }

  function broadcast(msg) {
    msg.tbp = 1;
    var n = 0;
    try { n = G.frames.length; } catch (e) {}
    for (var i = 0; i < n; i++) {
      try { G.frames[i].postMessage(msg, '*'); } catch (e) {}
    }
  }

  // ---------------------------------------------------------------------
  // Stream capture (every frame)
  // ---------------------------------------------------------------------
  var seenUrls = {};
  var seenLists = {};
  var ownUrls = {};     // URLs requested by the player itself must never be "captured"
  var selfSet = false;
  var ownActive = false; // true while our own hls.js instance is loading playlists/segments
  var nativeFetch = G.fetch ? G.fetch.bind(G) : null;

  function considerUrl(u, how) {
    if (selfSet || ownActive || OV || !u || typeof u !== 'string') return;   // while our player runs, page traffic is not "captured"
    if (!M3U8_RE.test(u)) return;
    var url = abs(u);
    if (!url || AD_RE.test(url) || ownUrls[url]) return;
    if (seenUrls[url]) return;
    seenUrls[url] = 1;
    log('capture', how, url);
    sendTop({ type: 'stream', url: url, how: how });
  }

  function hookXhr() {
    var P = G.XMLHttpRequest && G.XMLHttpRequest.prototype;
    if (!P || !P.open) return;
    var orig = P.open;
    P.open = function (m, u) {
      try { considerUrl(String(u), 'xhr'); } catch (e) {}
      return orig.apply(this, arguments);
    };
  }

  function hookFetch() {
    if (!G.fetch) return;
    var orig = G.fetch;
    G.fetch = function (input) {
      try {
        considerUrl(typeof input === 'string' ? input : (input && input.url) || String(input), 'fetch');
      } catch (e) {}
      return orig.apply(this, arguments);
    };
  }

  function hookSrcProp(Ctor, how) {
    try {
      var d = Object.getOwnPropertyDescriptor(Ctor.prototype, 'src');
      if (!d || !d.set) return;
      Object.defineProperty(Ctor.prototype, 'src', {
        configurable: true,
        enumerable: d.enumerable,
        get: d.get,
        set: function (v) {
          try { considerUrl(String(v), how); } catch (e) {}
          d.set.call(this, v);
        }
      });
    } catch (e) { err('hookSrcProp', e); }
  }

  function hookSetAttribute() {
    var orig = G.Element && G.Element.prototype.setAttribute;
    if (!orig) return;
    G.Element.prototype.setAttribute = function (n, v) {
      try {
        if (String(n).toLowerCase() === 'src' && /^(VIDEO|AUDIO|SOURCE)$/.test(this.tagName)) {
          considerUrl(String(v), 'attr');
        }
      } catch (e) {}
      return orig.apply(this, arguments);
    };
  }

  function wrapHls(H) {
    try {
      if (!H || !H.prototype || typeof H.prototype.loadSource !== 'function') return;
      if (H.prototype.loadSource.__tbp) return;
      var orig = H.prototype.loadSource;
      var w = function (u) {
        try { considerUrl(String(u), 'hls.loadSource'); } catch (e) {}
        return orig.apply(this, arguments);
      };
      w.__tbp = 1;
      H.prototype.loadSource = w;
    } catch (e) { err('wrapHls', e); }
  }

  function trapHls() {
    if (G.Hls) { wrapHls(G.Hls); return; }
    try {
      var val;
      Object.defineProperty(G, 'Hls', {
        configurable: true,
        enumerable: true,
        get: function () { return val; },
        set: function (v) { val = v; wrapHls(v); }
      });
    } catch (e) { err('trapHls', e); }
  }

  // Quiet mode: other media on the page must not compete for the decoder.
  var quietOn = false;
  var quietTimer = null;
  var ownVideo = null;

  function hookPlay() {
    var P = G.HTMLMediaElement && G.HTMLMediaElement.prototype;
    if (!P || !P.play) return;
    var orig = P.play;
    P.play = function () {
      if (quietOn && this !== ownVideo) {
        try { this.muted = true; this.pause(); } catch (e) {}
        return Promise.resolve();
      }
      return orig.apply(this, arguments);
    };
  }

  function quietRun() {
    var els;
    try { els = D.querySelectorAll('video,audio'); } catch (e) { return; }
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      try {
        if (!el.__tbpq) el.__tbpq = { m: el.muted };
        el.muted = true;
        if (!el.paused) el.pause();
      } catch (e) {}
    }
  }

  function setQuiet(on) {
    on = !!on;
    if (on === quietOn) return;
    quietOn = on;
    if (on) {
      quietRun();
      quietTimer = setInterval(quietRun, 700);
    } else {
      clearInterval(quietTimer);
      quietTimer = null;
      try {
        var els = D.querySelectorAll('video,audio');
        for (var i = 0; i < els.length; i++) {
          if (els[i].__tbpq) { els[i].muted = els[i].__tbpq.m; delete els[i].__tbpq; }
        }
      } catch (e) {}
    }
    broadcast({ type: 'quiet', on: on });
  }

  // ---- text scanning: Playerjs configs, JSON playlists, bare URLs ----------

  // Reads a JS string literal body starting at index i (just after the opening
  // quote q). Returns { value, end } or null.
  function readJsString(text, i, q) {
    var out = '', n = text.length, c, d;
    var limit = Math.min(n, i + 3000000);
    while (i < limit) {
      c = text.charAt(i);
      if (c === '\\') {
        d = text.charAt(i + 1);
        if (d === 'u' && /^[0-9a-fA-F]{4}$/.test(text.substr(i + 2, 4))) {
          out += String.fromCharCode(parseInt(text.substr(i + 2, 4), 16));
          i += 6;
          continue;
        }
        if (d === 'x' && /^[0-9a-fA-F]{2}$/.test(text.substr(i + 2, 2))) {
          out += String.fromCharCode(parseInt(text.substr(i + 2, 2), 16));
          i += 4;
          continue;
        }
        out += d === 'n' ? '\n' : d === 't' ? '\t' : d === 'r' ? '\r' : d;
        i += 2;
        continue;
      }
      if (c === q) return { value: out, end: i + 1 };
      if (c === '\n') return null;
      out += c;
      i++;
    }
    return null;
  }

  // Reads a balanced [...] array literal starting at index i ('[').
  function readBracket(text, i) {
    var depth = 0, q = null, start = i, n = Math.min(text.length, i + 3000000);
    for (; i < n; i++) {
      var c = text.charAt(i);
      if (q) {
        if (c === '\\') i++;
        else if (c === q) q = null;
        continue;
      }
      if (c === '"' || c === "'") q = c;
      else if (c === '[') depth++;
      else if (c === ']') { depth--; if (depth === 0) return text.slice(start, i + 1); }
    }
    return null;
  }

  // Playerjs "file" values: "url", "url1 or url2", "[1080p]url,[720p]url".
  function pickUrl(s, base) {
    s = trim(s);
    var best = null, bestQ = -1, m, re = /\[([^\]]*)\]\s*(https?:[^\s,\[]+|\/[^\s,\[]+)/g;
    while ((m = re.exec(s))) {
      var q = parseInt(m[1], 10) || 0;
      if (q >= bestQ) { bestQ = q; best = m[2]; }
    }
    if (!best) best = s.split(/\s+or\s+/)[0];
    var u = abs(trim(best), base);
    if (!u || !/^https?:/.test(u) || AD_RE.test(u)) return null;
    return u;
  }

  function buildTree(val, base) {
    var arr = Array.isArray(val) ? val : (val && typeof val === 'object' ? [val] : []);
    var nodes = [];
    for (var i = 0; i < arr.length; i++) {
      var it = arr[i];
      if (typeof it === 'string') {
        var us = pickUrl(it, base);
        if (us) nodes.push({ title: '#' + (i + 1), url: us });
        continue;
      }
      if (!it || typeof it !== 'object') continue;
      var title = trim(it.title);
      if (Array.isArray(it.folder)) {
        var kids = buildTree(it.folder, base);
        if (kids.length) nodes.push({ title: title || ('Folder ' + (i + 1)), children: kids });
      } else if (it.file) {
        var u = pickUrl(String(it.file), base);
        if (u) nodes.push({ title: title || ('#' + (i + 1)), url: u, id: it.id == null ? null : String(it.id) });
      }
    }
    return nodes;
  }

  function firstLeafUrl(nodes) {
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].url) return nodes[i].url;
      if (nodes[i].children) { var u = firstLeafUrl(nodes[i].children); if (u) return u; }
    }
    return null;
  }

  function countLeaves(nodes) {
    var n = 0;
    for (var i = 0; i < nodes.length; i++) n += nodes[i].children ? countLeaves(nodes[i].children) : 1;
    return n;
  }

  function lastLeafUrl(nodes) {
    for (var i = nodes.length - 1; i >= 0; i--) {
      if (nodes[i].url) return nodes[i].url;
      if (nodes[i].children) { var u = lastLeafUrl(nodes[i].children); if (u) return u; }
    }
    return null;
  }

  function emitList(tree, start, how) {
    var first = firstLeafUrl(tree);
    if (!first) return;
    var sig = countLeaves(tree) + '|' + first + '|' + lastLeafUrl(tree);
    if (seenLists[sig]) return;
    seenLists[sig] = 1;
    log('playlist', how, countLeaves(tree) + ' leaves');
    sendTop({ type: 'stream', url: first, list: tree, start: start || null, how: how });
  }

  function handleFileValue(raw, base, start, how) {
    var t = trim(raw);
    if (!t) return;
    if (/^\[\s*[\[{"']/.test(t) || t.charAt(0) === '{') {
      var obj = null;
      try { obj = JSON.parse(t); } catch (e) {
        try { obj = JSON.parse(t.replace(/,\s*([\]}])/g, '$1')); } catch (e2) { obj = null; }
      }
      if (obj) {
        var tree = buildTree(obj, base);
        if (tree.length) {
          if (countLeaves(tree) === 1 && !tree[0].children) considerUrl(tree[0].url, how);
          else emitList(tree, start, how);
          return;
        }
      }
      scanBareUrls(t, base, how);
      return;
    }
    var u = pickUrl(t, base);
    if (!u) return;
    if (M3U8_RE.test(u)) { considerUrl(u, how); return; }
    // A URL to a JSON playlist ("file":"https://host/serial.json").
    if (!MEDIA_RE.test(u) && /\.(?:json|txt)(?:$|\?)|playlist|\/pl\//i.test(u) && nativeFetch) {
      nativeFetch(u, { credentials: 'omit' }).then(function (r) { return r.text(); }).then(function (tx) {
        handleFileValue(tx, u, start, how + '-json');
      }, function (e) { log('playlist fetch failed', u, String(e)); });
    }
  }

  var BARE_RE = /https?:(?:\\?\/){2}[^\s"'<>(){}]+?\.m3u8(?:\?[^\s"'<>(){}\\]*)?/gi;

  function scanBareUrls(text, base, how) {
    var m, n = 0;
    BARE_RE.lastIndex = 0;
    while ((m = BARE_RE.exec(text)) && n++ < 200) {
      considerUrl(m[0].replace(/\\\//g, '/'), how);
    }
  }

  function scanScriptText(text, base, how) {
    if (!text || text.length < 10) return false;
    var handled = false;
    var start = null, sm = /plstart\s*:\s*["']?([\w-]+)/.exec(text);
    if (sm) start = sm[1];
    var re = /(?:^|[^\w$.])["']?file["']?\s*:\s*(["'\[])/g, m, guard = 0;
    while ((m = re.exec(text)) && guard++ < 40) {
      var q = m[1], idx = re.lastIndex, val = null;
      if (q === '[') {
        val = readBracket(text, idx - 1);
        if (val) re.lastIndex = idx - 1 + val.length;
      } else {
        var r = readJsString(text, idx, q);
        if (r) { val = r.value; re.lastIndex = r.end; }
      }
      if (val) { handled = true; handleFileValue(val, base, start, 'config'); }
    }
    if (!handled) scanBareUrls(text, base, 'script');
    return handled;
  }

  function scanDocument() {
    try {
      var scripts = D.scripts;
      for (var i = 0; i < scripts.length; i++) {
        var s = scripts[i];
        if (s.src || s.__tbpScanned) continue;
        s.__tbpScanned = true;
        scanScriptText(s.textContent, loc.href, 'inline');
      }
    } catch (e) { err('scanScripts', e); }
    scanMedia();
    try { scanPerformance(); } catch (e) {}
  }

  var perfIdx = 0;
  function scanPerformance() {
    if (!G.performance || !G.performance.getEntriesByType) return;
    var es = G.performance.getEntriesByType('resource');
    for (; perfIdx < es.length; perfIdx++) considerUrl(es[perfIdx].name, 'perf');
  }

  function scanMedia() {
    try {
      var els = D.querySelectorAll('video,audio,source');
      for (var i = 0; i < els.length; i++) {
        var e = els[i];
        considerUrl(e.getAttribute('src'), 'dom');
        if (e.currentSrc) considerUrl(e.currentSrc, 'dom');
      }
    } catch (e) {}
  }

  function scanHtmlOnce() {
    try {
      if (Object.keys(seenLists).length) return; // a playlist config was already parsed
      var html = D.documentElement.outerHTML;
      if (html.length < 6000000) scanBareUrls(html, loc.href, 'html');
    } catch (e) {}
  }

  function hookObservers() {
    try {
      if (G.PerformanceObserver) {
        var po = new G.PerformanceObserver(function (list) {
          var es = list.getEntries();
          for (var i = 0; i < es.length; i++) considerUrl(es[i].name, 'perf');
        });
        po.observe({ entryTypes: ['resource'] });
      }
    } catch (e) {}
    try {
      var mo = new G.MutationObserver(function (muts) {
        for (var i = 0; i < muts.length; i++) {
          var added = muts[i].addedNodes;
          for (var j = 0; j < added.length; j++) {
            var n = added[j];
            if (n.nodeType !== 1) continue;
            var tag = n.tagName;
            if (tag === 'VIDEO' || tag === 'AUDIO' || tag === 'SOURCE') considerUrl(n.getAttribute('src'), 'dom');
            else if (tag === 'SCRIPT' && !n.src && !n.__tbpScanned) { n.__tbpScanned = true; scanScriptText(n.textContent, loc.href, 'inline'); }
            else if (tag === 'IFRAME') topIframesChanged();
            if (n.querySelectorAll && tag !== 'SCRIPT') {
              var ms = n.querySelectorAll('video,audio,source');
              for (var k = 0; k < ms.length; k++) considerUrl(ms[k].getAttribute('src'), 'dom');
            }
          }
        }
      });
      mo.observe(D.documentElement, { childList: true, subtree: true });
    } catch (e) {}
  }

  // ---------------------------------------------------------------------
  // Top frame: collected streams
  // ---------------------------------------------------------------------
  var S = {
    items: [],          // one item per frame document that produced a stream
    byDoc: {},
    cur: null,          // latest item
    frames: {},         // docId -> { href, ver, ts } (frames that run the script)
    frameErrs: [],
    iframeFetched: {},
    toastUntil: 0
  };

  function linkTree(nodes, parent) {
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].parent = parent;
      if (nodes[i].children) linkTree(nodes[i].children, nodes[i]);
    }
  }

  function findLeaf(nodes, pred) {
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (n.children) { var r = findLeaf(n.children, pred); if (r) return r; }
      else if (pred(n)) return n;
    }
    return null;
  }

  function isLeafUrl(it, u) {
    return !!(it.list && findLeaf(it.list, function (n) { return n.url === u; }));
  }

  // Remember which frame windows reported a stream: the frame engine plays inside one of them.
  function noteSource(it, e) {
    it.srcs = it.srcs || [];
    for (var i = 0; i < it.srcs.length; i++) {
      if (it.srcs[i].win === e.source) { it.srcs[i].origin = e.origin; it.srcs[i].ts = Date.now(); return; }
    }
    if (it.srcs.length < 8) it.srcs.push({ win: e.source, origin: e.origin, ts: Date.now() });
  }

  function onTopMessage(m, e) {
    try {
      if (typeof m.type === 'string' && m.type.indexOf('fp-') === 0) { frameMessage(m, e); return; }
      if (m.type === 'hello') {
        S.frames[m.docId] = { href: m.frame, ver: m.ver, ts: Date.now() };
        dbgDirty();
        return;
      }
      if (m.type === 'err') { S.frameErrs.push(m.frame + ' ' + m.text); if (S.frameErrs.length > 15) S.frameErrs.shift(); dbgDirty(); return; }
      if (m.type === 'key') { onKey(fakeKey(m.keyCode, m.repeat), true); return; }
      if (m.type === 'noscroll') { G.scrollBy(0, +m.dy || 0); return; }
      if (m.type !== 'stream') return;

      var it = S.byDoc[m.docId];
      var isNew = false;
      if (!it && m.url) {
        // The same stream (or playlist) reported again by another frame document: reuse its item.
        var mLeaves = m.list ? countLeaves(m.list) : 0, mFirst = m.list ? firstLeafUrl(m.list) : null;
        for (var qi = 0; qi < S.items.length; qi++) {
          var o = S.items[qi];
          var same = m.list ? (o.list && countLeaves(o.list) === mLeaves && firstLeafUrl(o.list) === mFirst)
            : (o.url === m.url || o.alt.indexOf(m.url) >= 0 || isLeafUrl(o, m.url));
          if (same) { it = o; S.byDoc[m.docId] = o; break; }
        }
      }
      if (!it) {
        it = { docId: m.docId, frame: m.frame, url: null, alt: [], list: null, start: null, ts: Date.now(), hint: null };
        S.byDoc[m.docId] = it;
        S.items.push(it);
        isNew = true;
      }
      if (e && e.source && e.source !== G) noteSource(it, e);
      var listNew = false;
      if (m.list && (!it.list || countLeaves(m.list) > countLeaves(it.list))) {
        it.root = { title: '', children: m.list, parent: null, isRoot: true };
        linkTree(m.list, it.root);
        it.list = m.list;
        it.start = m.start || it.start;
        listNew = true;
        // Streams the page's own player already requested (not config text) hint at the active episode.
        it.alt.concat(it.urlHow && it.urlHow !== 'config' ? [it.url] : []).forEach(function (u) { if (isLeafUrl(it, u)) it.hint = u; });
      }
      if (m.url) {
        var leafHit = isLeafUrl(it, m.url);
        if (!it.url) { it.url = m.url; it.urlHow = m.how; }
        else if (!leafHit && m.url !== it.url && it.alt.indexOf(m.url) < 0 && it.alt.length < 20) it.alt.push(m.url);
        if (leafHit && !m.list && m.how !== 'config') it.hint = m.url;
      }
      if (isNew || listNew) {
        S.cur = it;
        showToast(it);
      }
      dbgDirty();
    } catch (e) { err('onTopMessage', e); }
  }

  function itemTitle(it) {
    if (FP) return FP.title;
    var t = trim(D.title).replace(/\s+/g, ' ');
    return t.length > 90 ? t.slice(0, 87) + '...' : t;
  }

  // Top frame: when frames never reported (script not injected into them),
  // fetch the iframe document and parse it ourselves (CORS permitting).
  function topIframesChanged() {
    if (!IS_TOP) return;
    clearTimeout(topIframesChanged.t);
    topIframesChanged.t = setTimeout(checkIframes, 3500);
  }

  function checkIframes() {
    try {
      var fr = D.querySelectorAll('iframe[src]');
      for (var i = 0; i < fr.length; i++) {
        var src = abs(fr[i].getAttribute('src'));
        if (!src || !/^https?:/.test(src) || S.iframeFetched[src] || src === STORE_URL) continue;
        var injected = false, org = new URL(src).origin;
        for (var id in S.frames) {
          if (id !== DOC_ID && abs(S.frames[id].href) && new URL(S.frames[id].href).origin === org) { injected = true; break; }
        }
        if (injected) continue;
        S.iframeFetched[src] = 1;
        log('info: iframe ' + src + ' has not reported yet, trying a top-frame fetch (CORS may refuse it)');
        fetchIframeDoc(src);
      }
    } catch (e) { err('checkIframes', e); }
  }

  function fetchIframeDoc(src) {
    if (!nativeFetch) return;
    nativeFetch(src, { credentials: 'omit' }).then(function (r) { return r.text(); }).then(function (text) {
      // Reuse the scanners, attributing results to the iframe document.
      var savedSeen = seenUrls, savedLists = seenLists;
      seenUrls = {}; seenLists = {};
      ctxDoc = { id: 'f:' + src, href: src };
      try {
        var re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi, m, handled = false;
        while ((m = re.exec(text))) { if (scanScriptText(m[1], src, 'iframe')) handled = true; }
        if (!handled) scanBareUrls(text, src, 'iframe-html');
      } finally {
        ctxDoc = null;
        seenUrls = savedSeen; seenLists = savedLists;
      }
    }, function (e) { log('info: top-frame fetch of ' + src + ' refused (' + String(e) + '): expected for a cross-origin iframe, its own injected copy of the script reports the stream'); });
  }

  // ---------------------------------------------------------------------
  // Playlist resolution: pick the highest-bandwidth variant ourselves.
  // ---------------------------------------------------------------------
  function fetchText(url, ms) {
    return new Promise(function (resolve, reject) {
      if (!nativeFetch) { reject(new Error('no fetch')); return; }
      ownUrls[url] = 1;
      var done = false;
      var t = setTimeout(function () { if (!done) { done = true; reject(new Error('timeout')); } }, ms || 8000);
      nativeFetch(url, { credentials: 'omit' }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      }).then(function (tx) {
        if (!done) { done = true; clearTimeout(t); resolve(tx); }
      }, function (e) {
        if (!done) { done = true; clearTimeout(t); reject(e); }
      });
    });
  }

  function parseMaster(text, base) {
    var lines = text.split(/\r?\n/), vs = [];
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i];
      if (ln.indexOf('#EXT-X-STREAM-INF') !== 0) continue;
      var bw = /(?:^|[:,])BANDWIDTH=(\d+)/.exec(ln), res = /RESOLUTION=(\d+)x(\d+)/.exec(ln);
      var j = i + 1;
      while (j < lines.length && (!trim(lines[j]) || lines[j].charAt(0) === '#')) j++;
      if (j < lines.length) {
        var u = abs(trim(lines[j]), base);
        if (u) vs.push({ url: u, bw: bw ? +bw[1] : 0, w: res ? +res[1] : 0, h: res ? +res[2] : 0, audio: /(?:^|[:,])AUDIO="/.test(ln) });
      }
      i = j;
    }
    return vs;
  }

  // Some hosts (ashdi-style) expose .../hls/<height>/<token>/index.m3u8 but
  // publish a degraded master. Probe the conventional quality paths.
  var PROBE_HEIGHTS = [1080, 720, 480];

  function probeCandidates(masterUrl, best, have) {
    var out = [], m, i;
    if (best && (m = /^(.*\/hls\/)(\d{3,4})(\/.*)$/.exec(best.url))) {
      for (i = 0; i < PROBE_HEIGHTS.length; i++) out.push(m[1] + PROBE_HEIGHTS[i] + m[3]);
    } else if ((m = /^(.*\/hls\/)([^\/]+\/index\.m3u8.*)$/.exec(masterUrl)) && !/^\d+$/.test(m[2].split('/')[0])) {
      for (i = 0; i < PROBE_HEIGHTS.length; i++) out.push(m[1] + PROBE_HEIGHTS[i] + '/' + m[2]);
    }
    return out.filter(function (u) { return !have[u]; });
  }

  function probeAll(list) {
    return Promise.all(list.map(function (u) {
      return fetchText(u, 6000).then(function (tx) { return tx.indexOf('#EXTINF') >= 0 ? u : null; }, function () { return null; });
    })).then(function (r) { return r.filter(Boolean); });
  }

  // Nominal "p" class of a stream: 1920x800 is "1080p", 854x356 is "480p" (letterboxed films are cropped, so the
  // plain height under-reports). An ashdi-style .../hls/<p>/... path wins; otherwise the larger of the width and
  // height classes.
  var P_BY_W = [[3600, 2160], [2400, 1440], [1800, 1080], [1200, 720], [800, 480], [600, 360], [400, 240], [1, 144]];
  var P_BY_H = [[2000, 2160], [1300, 1440], [1000, 1080], [700, 720], [460, 480], [340, 360], [220, 240], [1, 144]];
  function nominalP(w, h, url) {
    var m = url ? /\/hls\/(\d{3,4})\//.exec(url) : null, best = 0, i;
    if (m) return +m[1];
    for (i = 0; i < P_BY_W.length; i++) if (w >= P_BY_W[i][0]) { best = P_BY_W[i][1]; break; }
    for (i = 0; i < P_BY_H.length; i++) if (h >= P_BY_H[i][0]) { best = Math.max(best, P_BY_H[i][1]); break; }
    return best;
  }

  function variantHeight(v) {
    return nominalP(v.w || 0, v.h || 0, v.url);
  }

  function fmtMbps(bw) { return bw > 1000 ? (bw / 1e6).toFixed(1) + ' Mbps' : ''; }

  function variantLabel(v) {
    var h = variantHeight(v);
    return (h ? h + 'p' : (v.w ? v.w + 'w' : '?')) + (v.bw > 1000 ? ' ' + (v.bw / 1e6).toFixed(1) + 'M' : '');
  }

  // -> Promise<{ url (best), master, variants:[{url,bw,w,h,label,master?}], isMaster, note }>
  // variants is sorted best first; its last entry is the master playlist itself
  // ("let the engine choose"), unless the master must be played as is.
  function resolveBest(url) {
    if (!M3U8_RE.test(url)) return Promise.resolve({ url: url, master: url, variants: [], isMaster: false, note: 'direct media' });
    return fetchText(url).then(function (text) {
      if (text.indexOf('#EXT-X-STREAM-INF') < 0) {
        return { url: url, master: url, variants: [], isMaster: false, note: 'media playlist' };
      }
      var vs = parseMaster(text, url), seen = {};
      vs = vs.filter(function (v) { if (seen[v.url]) return false; seen[v.url] = 1; return true; });
      vs.sort(function (a, b) { return (variantHeight(b) - variantHeight(a)) || (b.bw - a.bw); });
      var best = vs[0] || null;
      var cands = (!best || variantHeight(best) < 1000) ? probeCandidates(url, best, seen) : [];
      var chain = cands.length ? probeAll(cands) : Promise.resolve([]);
      return chain.then(function (probed) {
        var nProbed = probed.length;
        probed.forEach(function (u) { vs.push({ url: u, bw: 0, w: 0, h: 0, probed: true }); });
        vs.sort(function (a, b) { return (variantHeight(b) - variantHeight(a)) || (b.bw - a.bw); });
        vs.forEach(function (v) { v.label = variantLabel(v) + (v.probed ? ' (probed)' : ''); });
        best = vs[0] || null;
        if (!best) return { url: url, master: url, variants: [], isMaster: true, note: 'master without variants' };
        // Demuxed audio renditions only work through the master playlist.
        var audio = vs.some(function (v) { return v.audio; }) && !nProbed;
        if (audio) return { url: url, master: url, variants: [], isMaster: true, note: 'separate audio groups: playing master (engine picks quality)' };
        vs.push({ url: url, bw: 0, w: 0, h: 0, label: 'master (engine picks)', master: true });
        return { url: best.url, master: url, variants: vs, isMaster: true, nProbed: nProbed, note: (vs.length - 1) + ' variants' + (nProbed ? ', ' + nProbed + ' probed' : '') };
      });
    }, function (e) {
      return { url: url, master: url, variants: [], isMaster: null, note: 'master fetch failed: ' + (e && e.message ? e.message : e) };
    });
  }

  // ---------------------------------------------------------------------
  // Shadow-DOM UI host (top frame only): toast, player overlay, debug panel
  // ---------------------------------------------------------------------
  var UI = { host: null, root: null };
  var CUR_SVG = '<svg viewBox="0 0 34 34"><path d="M3 2 L3 26 L9 20.5 L14 31 L19 28.5 L14.2 18.5 L22.5 18.5 Z" fill="#fff" stroke="#000" stroke-width="2.2" stroke-linejoin="round"/></svg>';

  // Constructable stylesheets are not blocked by a page's style-src CSP,
  // a <style> element would be. Fall back to <style> on old engines.
  function addStyle(root, text, id) {
    try {
      if (G.CSSStyleSheet && root.adoptedStyleSheets !== undefined && G.CSSStyleSheet.prototype.replaceSync) {
        var sheet = new G.CSSStyleSheet();
        sheet.replaceSync(text);
        root.adoptedStyleSheets = root.adoptedStyleSheets.concat([sheet]);
        return;
      }
    } catch (e) {}
    var st = D.createElement('style');
    if (id) st.id = id;
    st.textContent = text;
    (root.head || root.documentElement || root).appendChild(st);
  }

  var CSS = [
    ':host{all:initial}',
    '*{box-sizing:border-box;font-family:Arial,Helvetica,sans-serif}',
    '.toast{position:fixed;left:50%;bottom:7%;transform:translateX(-50%);background:rgba(18,18,18,.94);color:#fff;border:3px solid #ffb300;border-radius:14px;padding:14px 30px;font-size:30px;line-height:1.3;text-align:center;max-width:82%;display:none;z-index:40}',
    '.toast small{display:block;font-size:20px;color:#bbb;margin-top:4px}',
    '.ov{position:fixed;left:0;top:0;width:100%;height:100%;background:#000;color:#fff;display:none;pointer-events:auto;overflow:hidden;z-index:10}',
    '.ov video{position:absolute;left:0;top:0;width:100%;height:100%;background:#000;object-fit:contain}',
    '.ov.av{background:transparent}',
    '.ov.av video{display:none}',
    // frame engine: the player runs inside the iframe, this overlay only shows status messages over it
    '.ov.fr{background:transparent;pointer-events:none}',
    '.ov.fr video,.ov.fr .osd,.ov.fr .spin,.ov.fr .list,.ov.fr .pi,.ov.fr .rp{display:none!important}',
    '.osd{position:absolute;left:0;width:100%;padding:0 4%;transition:opacity .2s;pointer-events:none}',
    '.osd.hide{opacity:0}',
    '.top{top:0;padding-top:2.5%;padding-bottom:3%;background:linear-gradient(rgba(0,0,0,.85),rgba(0,0,0,0))}',
    '.bot{bottom:0;padding-bottom:2.5%;padding-top:5%;background:linear-gradient(rgba(0,0,0,0),rgba(0,0,0,.85))}',
    '.title{font-size:34px;font-weight:bold;text-shadow:0 2px 6px #000;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.sub{font-size:22px;color:#ccc;margin-top:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.chips{margin-top:10px;white-space:nowrap}',
    '.chip{display:inline-block;background:rgba(255,179,0,.2);border:2px solid #ffb300;border-radius:10px;padding:3px 14px;font-size:22px;margin-right:14px;color:#fff}',
    '.barw{position:relative;padding:44px 0 14px;pointer-events:auto;cursor:pointer}',
    '.bar{position:relative;height:16px;background:rgba(255,255,255,.25);border-radius:8px;overflow:hidden}',
    '.mk{position:absolute;top:34px;width:8px;height:38px;margin-left:-4px;background:#fff;border-radius:4px;box-shadow:0 0 8px #000;display:none}',
    '.mkl{position:absolute;top:0;transform:translateX(-50%);font-size:30px;font-weight:bold;background:rgba(0,0,0,.85);border:2px solid #ffb300;border-radius:8px;padding:1px 14px;white-space:nowrap;display:none}',
    '.buf{position:absolute;left:0;top:0;height:100%;background:rgba(255,255,255,.35);width:0}',
    '.fill{position:absolute;left:0;top:0;height:100%;background:#ffb300;width:0}',
    '.row{display:flex;justify-content:space-between;font-size:28px;margin-top:10px;text-shadow:0 2px 6px #000}',
    '.keys{font-size:18px;color:#aaa;margin-top:8px}',
    '.pi{position:absolute;left:50%;top:50%;width:170px;height:170px;margin:-85px 0 0 -85px;border-radius:50%;background:rgba(0,0,0,.6);border:4px solid rgba(255,255,255,.85);display:none;align-items:center;justify-content:center;pointer-events:none}',
    '.pi svg{width:90px;height:90px;display:block}',
    '.rp{position:absolute;left:50%;bottom:22%;transform:translateX(-50%);background:rgba(18,18,18,.94);color:#fff;border:3px solid #ffb300;border-radius:14px;padding:14px 30px;font-size:30px;line-height:1.3;text-align:center;white-space:nowrap;display:none}',
    '.spin{position:absolute;left:50%;top:50%;width:90px;height:90px;margin:-45px 0 0 -45px;border:10px solid rgba(255,255,255,.25);border-top-color:#ffb300;border-radius:50%;animation:s 1s linear infinite;display:none}',
    '@keyframes s{to{transform:rotate(360deg)}}',
    '.msg{position:absolute;left:8%;right:8%;top:50%;transform:translateY(-50%);background:rgba(0,0,0,.88);border:3px solid #ff5252;border-radius:12px;padding:22px 28px;font-size:26px;line-height:1.4;word-break:break-all;display:none}',
    '.msg.info{border-color:#ffb300}',
    '.list{position:absolute;right:0;top:0;width:46%;height:100%;background:rgba(10,10,10,.96);border-left:3px solid #ffb300;display:none;flex-direction:column}',
    '.lh{padding:18px 24px;font-size:24px;color:#ffb300;border-bottom:1px solid #333}',
    '.lb{flex:1;overflow:hidden;position:relative}',
    '.li{padding:14px 24px;font-size:28px;border-left:8px solid transparent;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.li.sel{background:#2d2d2d;border-left-color:#ffb300}',
    '.li.now{color:#ffb300}',
    '.li.dir:after{content:"  >";color:#888}',
    '.dbg{position:fixed;left:0;top:0;width:100%;max-height:100%;overflow:hidden;background:rgba(0,0,0,.92);color:#9f9;font:21px/1.18 monospace;padding:6px 14px;white-space:pre-wrap;word-break:break-all;display:none;pointer-events:none;z-index:50}',
    '.cur{position:fixed;left:0;top:0;width:34px;height:34px;display:none;pointer-events:none;z-index:70;will-change:transform}',
    '.cur svg{display:block;width:34px;height:34px;filter:drop-shadow(0 0 3px rgba(0,0,0,.9))}',
    '.badge{position:fixed;right:26px;top:18px;display:none;align-items:center;background:rgba(0,0,0,.66);color:#fff;border:2px solid rgba(255,179,0,.85);border-radius:14px;padding:6px 18px 6px 12px;font-size:26px;z-index:30;transition:opacity .4s}',
    '.badge svg{width:30px;height:30px;margin-right:10px;flex:none}',
    '.badge small{font-size:18px;color:#bbb;margin-left:16px}',
    '.badge.dim{opacity:.35}',
    '.badge.dim small{display:none}',
    '.menu{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:980px;max-width:96%;background:rgba(16,18,22,.97);border:4px solid #ffb300;border-radius:18px;padding:20px 26px 16px;z-index:45;color:#fff}',
    '.mh{font-size:30px;color:#ffb300;margin-bottom:12px}',
    '.mrow{display:flex;justify-content:space-between;padding:9px 20px;font-size:34px;border-left:8px solid transparent;border-radius:8px;white-space:nowrap;overflow:hidden}',
    '.mrow.sel{background:#2d3139;border-left-color:#ffb300}',
    '.mrow.dis{color:#666}',
    '.ml{overflow:hidden;text-overflow:ellipsis}',
    '.mv{color:#ffb300;margin-left:24px;flex:none;max-width:50%;overflow:hidden;text-overflow:ellipsis}',
    '.mf{font-size:20px;color:#aaa;margin-top:12px;min-height:26px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.tbox{position:fixed;right:20px;bottom:20px;width:400px;background:#000;border:3px solid #ffb300;border-radius:10px;z-index:60;pointer-events:none;overflow:hidden}',
    '.tbox video{display:block;width:400px;height:225px;background:#111}',
    '.tbox div{font-size:20px;padding:6px 10px;color:#fff;background:#222;white-space:pre-wrap}'
  ].join('');

  function ensureHost() {
    if (UI.host && UI.host.isConnected) return true;
    var de = D.documentElement;
    if (!de) return false;
    var host = D.createElement('div');
    host.id = 'tbp-host';
    host.style.cssText = 'all:initial!important;position:fixed!important;left:0!important;top:0!important;width:100%!important;height:100%!important;z-index:2147483647!important;pointer-events:none!important;';
    var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    addStyle(root, CSS);
    root.innerHTML = '<div class="toast"></div><div class="dbg"></div><div class="cur">' + CUR_SVG + '</div><div class="badge"></div>';
    de.appendChild(host);
    UI.host = host;
    UI.root = root;
    UI.toast = root.querySelector('.toast');
    UI.dbg = root.querySelector('.dbg');
    UI.cur = root.querySelector('.cur');
    UI.badge = root.querySelector('.badge');
    return true;
  }

  function q(sel) { return UI.root ? UI.root.querySelector(sel) : null; }

  // ---- toast ----------------------------------------------------------------
  var toastTimer = null;
  function showToast(it) {
    if (OV) return;
    if (!ensureHost()) { setTimeout(function () { showToast(it); }, 500); return; }
    var leaves = it.list ? countLeaves(it.list) : 0;
    var html = '\u25B6 OK: play in TV player';
    var sub = leaves > 1 ? leaves + ' episodes in playlist' : 'Blue key also opens it';
    UI.toast.innerHTML = html + '<small>' + sub + '</small>';
    UI.toast.style.display = 'block';
    S.toastUntil = Date.now() + CFG.toastMs;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, CFG.toastMs);
  }
  function hideToast() {
    S.toastUntil = 0;
    if (UI.toast) UI.toast.style.display = 'none';
  }
  function toastVisible() { return S.toastUntil > Date.now(); }

  // ---------------------------------------------------------------------
  // Player overlay
  // ---------------------------------------------------------------------
  var OV = null;

  var PI_PAUSE = '<svg viewBox="0 0 24 24"><rect x="5" y="3" width="5" height="18" rx="1" fill="#fff"/><rect x="14" y="3" width="5" height="18" rx="1" fill="#fff"/></svg>';
  var PI_PLAY = '<svg viewBox="0 0 24 24"><path d="M7 3 L21 12 L7 21 Z" fill="#fff"/></svg>';

  var OV_HTML = '<div class="ov">' +
    '<video playsinline></video>' +
    '<div class="osd top"><div class="title"></div><div class="sub"></div><div class="chips"><span class="chip ce"></span><span class="chip cq"></span></div></div>' +
    '<div class="osd bot"><div class="barw"><div class="mkl"></div><div class="bar"><div class="buf"></div><div class="fill"></div></div><div class="mk"></div></div>' +
    '<div class="row"><span class="pos"></span><span class="state"></span><span class="dur"></span></div>' +
    '<div class="keys">OK play/pause  |  Left/Right scrub, OK seek  |  Up/Down 5min  |  Green quality  |  Yellow engine  |  Blue episodes  |  Red debug  |  Back close</div></div>' +
    '<div class="pi"></div><div class="spin"></div><div class="rp"></div><div class="msg"></div>' +
    '<div class="list"><div class="lh"></div><div class="lb"></div></div></div>';

  function exitPageFullscreen() {
    try {
      var fe = D.fullscreenElement || D.webkitFullscreenElement;
      if (fe) (D.exitFullscreen || D.webkitExitFullscreen).call(D);
    } catch (e) {}
  }

  function hidePageFrames(on) {
    try {
      var els = D.querySelectorAll('iframe,video,object,embed');
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        if (on) {
          if (el.__tbpVis === undefined) el.__tbpVis = el.style.visibility;
          el.style.visibility = 'hidden';
        } else if (el.__tbpVis !== undefined) {
          el.style.visibility = el.__tbpVis;
          delete el.__tbpVis;
        }
      }
    } catch (e) {}
  }

  function openPlayer(it, leaf) {
    if (OV) return;
    it = it || S.cur;
    if (!it || !it.url) { flashToast('No stream captured yet'); return; }
    if (!ensureHost()) return;
    hideToast();
    exitPageFullscreen();
    try { if (D.activeElement && D.activeElement.blur) D.activeElement.blur(); G.focus(); } catch (e) {}
    var div = D.createElement('div');
    div.innerHTML = OV_HTML;
    var ovEl = div.firstChild;
    UI.root.appendChild(ovEl);
    var v = ovEl.querySelector('video');
    OV = {
      item: it, el: ovEl, v: v, vid: v, leaf: null, token: 0,
      cur: null,            // { url (page stream), master, title, key, chosen, resolved, lvl, nProbed, variants, vIdx, tried }
      osdUntil: Date.now() + CFG.osdMs,
      pendingSeek: null, seekTimer: null, repeat: 0,
      list: null, root: null, listOpen: false, nav: null,
      lastT: -1, lastTAt: Date.now(), lastSave: 0, stuck: false,
      timer: null, resumeAt: 0, resumeKey: null,
      engine: null, engCursor: null, engTok: 0, engStart: 0, engNote: '', auto: true, manual: false,
      played: false, moved: 0, confirmed: false, hls: null, hl: null, sw: null, flashTok: 0, userPause: false, wasPaused: false, playIconUntil: 0, piMode: '', lastKey: null, resumeFromStore: false, resumeRecAt: 0, resumePrompt: null, av: null, fp: null, hlsRecovered: false, lastFail: '', scrub: null
    };
    ovEl.querySelector('.barw').addEventListener('click', barClick, false);
    ownVideo = v;
    closeMenu();
    curHide();
    badgeHide();
    ovEl.style.display = 'block';
    hidePageFrames(true);
    setQuiet(true);
    wireVideo(v);
    OV.timer = setInterval(ovTick, 250);

    var tree = it.list;
    if (tree && countLeaves(tree) > 1) {
      OV.list = tree;
      OV.root = it.root;
      var start = pickStartLeaf(it);
      if (leaf) start = leaf;
      if (start) playLeaf(start);
      else openList();
    } else {
      var only = tree && countLeaves(tree) === 1 ? findLeaf(tree, function () { return true; }) : null;
      if (only) { OV.list = tree; OV.root = it.root; playLeaf(only); }
      else playUrl(it.url, itemTitle(it), null);
    }
    log('player open', it.url);
  }

  function pickStartLeaf(it) {
    var tree = it.list, last = lsGet('last', {}), lk = listKey(tree), leaf = null;
    if (last[lk]) leaf = findLeaf(tree, function (n) { return streamKey(n.url) === last[lk]; });
    if (!leaf && it.hint) leaf = findLeaf(tree, function (n) { return n.url === it.hint; });
    if (!leaf && it.start) leaf = findLeaf(tree, function (n) { return n.id != null && n.id === it.start; });
    return leaf;
  }

  function listKey(tree) { return streamKey(firstLeafUrl(tree) || '') + '#' + countLeaves(tree); }

  function closePlayer() {
    if (!OV) return;
    var info = null;
    if (FP) { try { info = { key: OV.cur && OV.cur.key, t: OV.v.currentTime, d: OV.v.duration, played: !!OV.played && !(OV.resumeAt > 0) && !(OV.cur && OV.cur.cleared), title: OV.cur && OV.cur.title }; } catch (e) {} }
    try { savePos(true); } catch (e) {}
    var o = OV;
    stopEngine();
    OV = null;
    ownActive = false;
    clearInterval(o.timer);
    clearTimeout(o.seekTimer);
    ownVideo = null;
    try { o.el.parentNode.removeChild(o.el); } catch (e) {}
    setQuiet(false);
    hidePageFrames(false);
    if (FP) fpDone(info);
    curShow();
    badgeShow(false);
    log('player closed');
  }

  function flashToast(text) {
    if (!ensureHost()) return;
    UI.toast.innerHTML = text;
    UI.toast.style.display = 'block';
    S.toastUntil = 0;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { UI.toast.style.display = 'none'; }, 2500);
  }

  // ---- playback ---------------------------------------------------------------
  function setMsg(text, info) {
    var m = OV && OV.el.querySelector('.msg');
    if (!m) return;
    if (!text) { m.style.display = 'none'; return; }
    m.className = 'msg' + (info ? ' info' : '');
    m.textContent = text;
    m.style.display = 'block';
  }

  function leafTitle(leaf) {
    var parts = [], n = leaf;
    while (n) { if (n.title) parts.unshift(n.title); n = n.parent; }
    return parts.join(' / ');
  }

  function playLeaf(leaf) {
    if (!OV) return;
    OV.leaf = leaf;
    closeList();
    var all = leafTitle(leaf);
    var tree = OV.list;
    if (tree) {
      var last = lsGet('last', {});
      last[listKey(tree)] = streamKey(leaf.url);
      lsSet('last', last);
    }
    playUrl(leaf.url, all, leaf);
  }

  // ---- playback engines ---------------------------------------------------------
  //   frame  : the player runs inside the iframe that owns the stream (hls.js over MSE, or native there),
  //            so segment requests carry the embed's own origin and pass CORS. Top frame only
  //   native : plain <video src=...> (the TV's own HLS engine)
  //   avplay : Samsung AVPlay (webapis.avplay): only when a page exposes it; manual cycle only
  //   hlsjs  : hls.js 1.5.x over MSE (needs a CORS-enabled stream)
  var ENG_LABEL = { frame: 'frame', native: 'native', avplay: 'AVPlay', hlsjs: 'hls.js' };
  var MEDIA_ERR = { 1: 'MEDIA_ERR_ABORTED', 2: 'MEDIA_ERR_NETWORK', 3: 'MEDIA_ERR_DECODE', 4: 'MEDIA_ERR_SRC_NOT_SUPPORTED' };
  var HLS = { ctor: null, ver: '', state: 'not loaded', promise: null };
  var FP = null;   // set inside an iframe while it runs the frame player (engine "frame" of the top frame)

  // Engines in cycle order for this frame. In the player iframe only hls.js and native exist.
  function engineList() {
    if (FP) return FP.engines;
    var l = ['frame', 'native'];
    if (avpApi()) l.push('avplay');
    l.push('hlsjs');
    return l;
  }
  // The automatic fallback chain never includes AVPlay.
  function autoChain() { return engineList().filter(function (e) { return e !== 'avplay'; }); }
  function engLabel(name) { return (FP ? 'frame ' : '') + (ENG_LABEL[name] || name) + (!FP && name === 'hlsjs' ? ' (top page)' : ''); }

  // Per-engine results for the current stream, shown in the debug panel:
  // "frame-hlsjs: stall@0.1 | native: decode err 3 | hlsjs-top: fragLoadError"
  var RES = { key: '', map: {}, fmap: {} };
  function resKey(name) { return FP ? 'frame-' + name : (name === 'hlsjs' ? 'hlsjs-top' : name); }
  function setResult(name, text) { RES.map[resKey(name)] = String(text).replace(/\s+/g, ' ').slice(0, 70); }
  function resultsLine() {
    var out = [], k;
    for (k in RES.fmap) out.push(k + ': ' + RES.fmap[k]);
    for (k in RES.map) out.push(k + ': ' + RES.map[k]);
    return out.join(' | ');
  }

  function errText(e) {
    if (e == null) return 'unknown';
    if (typeof e === 'string') return e;
    return (e.name ? e.name + ': ' : '') + (e.message || String(e));
  }

  function playSafe(v) {
    var p;
    try { p = v.play(); } catch (e) { p = null; }
    if (p && p.catch) p.catch(function (e) { if (e && e.name === 'AbortError') return; log('play() rejected', String(e)); });
  }

  // Replace the <video> element: a fresh element per engine start avoids stale decoder / MSE state.
  function freshVideo() {
    var old = OV.vid, nv = D.createElement('video');
    nv.setAttribute('playsinline', '');
    if (old && old.parentNode) {
      try { old.pause(); } catch (e) {}
      old.parentNode.replaceChild(nv, old);
      try { old.removeAttribute('src'); old.load(); } catch (e) {}
    } else {
      OV.el.insertBefore(nv, OV.el.firstChild);
    }
    OV.vid = OV.v = nv;
    ownVideo = nv;
    wireVideo(nv);
    return nv;
  }

  // ---- AVPlay ----
  function avpApi() {
    try {
      var w = G.webapis;
      return w && w.avplay && typeof w.avplay.open === 'function' ? w.avplay : null;
    } catch (e) { return null; }
  }

  // AVPlay draws on a video plane behind the web layer: everything above must be transparent.
  var planeSaved = null;
  function avPlane(on) {
    try {
      var html = D.documentElement, body = D.body;
      if (on && !planeSaved) {
        planeSaved = {
          h: html.style.getPropertyValue('background'), hp: html.style.getPropertyPriority('background'),
          b: body ? body.style.getPropertyValue('background') : '', bp: body ? body.style.getPropertyPriority('background') : '',
          bv: body ? body.style.getPropertyValue('visibility') : '', bvp: body ? body.style.getPropertyPriority('visibility') : '',
          obj: D.createElement('object')
        };
        html.style.setProperty('background', 'transparent', 'important');
        if (body) { body.style.setProperty('background', 'transparent', 'important'); body.style.setProperty('visibility', 'hidden', 'important'); }
        var o = planeSaved.obj;
        o.setAttribute('type', 'application/avplayer');
        o.style.cssText = 'position:fixed;left:0;top:0;width:100%;height:100%;border:0;margin:0;padding:0;background:transparent;';
        html.appendChild(o);
      } else if (!on && planeSaved) {
        var p = planeSaved;
        planeSaved = null;
        if (p.h) html.style.setProperty('background', p.h, p.hp); else html.style.removeProperty('background');
        if (body) {
          if (p.b) body.style.setProperty('background', p.b, p.bp); else body.style.removeProperty('background');
          if (p.bv) body.style.setProperty('visibility', p.bv, p.bvp); else body.style.removeProperty('visibility');
        }
        if (p.obj.parentNode) p.obj.parentNode.removeChild(p.obj);
      }
    } catch (e) { err('avPlane', e); }
  }

  function avRect() {
    var cw = D.documentElement.clientWidth || G.innerWidth || 1920, k = 1920 / cw;
    return [0, 0, 1920, Math.round((G.innerHeight || 1080) * k)];
  }

  function avEmit(a, type) {
    if (OV && OV.v === a) { try { onVideoEvent({ type: type, target: a }); } catch (e) { err('avEmit:' + type, e); } }
  }

  // A <video>-like facade over webapis.avplay so the OSD, seeking and resume code are engine independent.
  function makeAvAdapter(av, url) {
    var a = {
      kind: 'avplay', url: url, t: 0, d: NaN, paused: true, ended: false, seeking: false, readyState: 0,
      videoWidth: 0, videoHeight: 0, error: null, networkState: 0, buffered: { length: 0 }, currentSrc: url, closed: false,
      getAttribute: function () { return url; },
      removeAttribute: function () {}, load: function () {},
      play: function () { if (a.closed) return; try { av.play(); a.paused = false; a.ended = false; } catch (e) { log('avplay play', errText(e)); } },
      pause: function () { if (a.closed) return; try { av.pause(); a.paused = true; } catch (e) { log('avplay pause', errText(e)); } },
      poll: function () {
        if (a.closed) return;
        try {
          var st = av.getState();
          a.paused = st !== 'PLAYING';
          if ((st === 'PLAYING' || st === 'PAUSED') && !a.seeking) a.t = av.getCurrentTime() / 1000;
          a.state = st;
        } catch (e) {}
      }
    };
    Object.defineProperty(a, 'duration', { get: function () { return a.d; } });
    Object.defineProperty(a, 'currentTime', {
      get: function () { return a.t; },
      set: function (sec) {
        if (a.closed || !isFinite(sec)) return;
        var ms = Math.max(0, Math.floor(sec * 1000)), from = a.t * 1000;
        a.seeking = true;
        a.t = ms / 1000;
        var done = function () { a.seeking = false; avEmit(a, 'seeked'); };
        try { av.seekTo(ms, done, done); } catch (e) {
          try {
            var delta = Math.round(ms - from);
            if (delta >= 0) av.jumpForward(delta, done, done); else av.jumpBackward(-delta, done, done);
          } catch (e2) { a.seeking = false; log('avplay seek failed', errText(e2)); }
        }
      }
    });
    return a;
  }

  function avStart(url, tok) {
    var av = avpApi();
    if (!av) { engineFail('avplay', 'webapis.avplay disappeared', tok, true); return; }
    var a = makeAvAdapter(av, url);
    OV.av = a;
    OV.v = a;
    OV.el.className = 'ov av';
    avPlane(true);
    try { av.stop(); } catch (e) {}
    try { av.close(); } catch (e) {}
    var fail = function (why) { engineFail('avplay', why, tok); };
    try {
      av.open(url);
      av.setListener({
        onbufferingstart: function () { a.readyState = 2; avEmit(a, 'waiting'); },
        onbufferingprogress: function () {},
        onbufferingcomplete: function () { a.readyState = 4; avEmit(a, 'playing'); },
        oncurrentplaytime: function (ms) { if (!a.seeking) a.t = ms / 1000; },
        onstreamcompleted: function () { a.ended = true; a.paused = true; avEmit(a, 'ended'); },
        onevent: function (type, data) { log('avplay event', type, data); },
        onerror: function (type) { a.error = { code: 0, message: String(type) }; fail('onerror ' + type + (a.errMsg ? ' (' + a.errMsg + ')' : '')); },
        onerrormsg: function (type, msg) { a.errMsg = type + ': ' + msg; log('avplay errormsg', type, msg); },
        ondrmevent: function () {},
        onsubtitlechange: function () {},
        onresourceconflicted: function () { log('avplay resource conflict'); }
      });
      var r = avRect();
      av.setDisplayRect(r[0], r[1], r[2], r[3]);
      try { av.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX'); } catch (e) {}
      if (OV.cur && url === OV.cur.master) { try { av.setStreamingProperty('ADAPTIVE_INFO', 'STARTBITRATE=HIGHEST'); } catch (e) {} }
      av.prepareAsync(function () {
        if (!OV || OV.engTok !== tok) return;
        try {
          a.d = av.getDuration() / 1000;
          var infos = av.getCurrentStreamInfo() || [];
          for (var i = 0; i < infos.length; i++) {
            if (infos[i].type === 'VIDEO') {
              var ei = JSON.parse(infos[i].extra_info || '{}');
              a.videoWidth = +(ei.Width || ei.width || 0);
              a.videoHeight = +(ei.Height || ei.height || 0);
            }
          }
        } catch (e) { log('avplay stream info', errText(e)); }
        a.readyState = 4;
        var resume = OV.resumeAt;
        OV.resumeAt = 0;
        setMsg('');
        var go = function () {
          if (!OV || OV.engTok !== tok) return;
          a.seeking = false;
          try { av.play(); a.paused = false; avEmit(a, 'playing'); } catch (e) { fail('play() failed: ' + errText(e)); }
        };
        if (resume > 0 && isFinite(a.d) && resume < a.d - 5) {
          a.seeking = true;
          a.t = resume;
          try { av.seekTo(Math.floor(resume * 1000), go, go); } catch (e) { go(); }
        } else go();
      }, function (e) { fail('prepareAsync failed: ' + errText(e)); });
    } catch (e) { fail('open/prepare threw: ' + errText(e)); }
  }

  // ---- hls.js ----
  function loadScript(url) {
    return new Promise(function (resolve, reject) {
      var s = D.createElement('script'), done = false, t;
      var fin = function (ok, why) {
        if (done) return;
        done = true;
        clearTimeout(t);
        try { if (s.parentNode) s.parentNode.removeChild(s); } catch (e) {}
        if (ok) resolve(); else reject(new Error(why));
      };
      t = setTimeout(function () { fin(false, 'timeout'); }, 20000);
      s.onload = function () { fin(true); };
      s.onerror = function () { fin(false, 'script tag blocked or failed'); };
      s.async = true;
      s.src = url;
      (D.head || D.documentElement).appendChild(s);
    }).catch(function (e) {
      // A strict page CSP can block the script tag; fetch + indirect eval is the second try.
      if (!nativeFetch) throw e;
      return nativeFetch(url, { credentials: 'omit' }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      }).then(function (tx) { (0, G.eval)(tx); });
    });
  }

  function loadHls() {
    if (HLS.ctor) return Promise.resolve(HLS.ctor);
    if (HLS.promise) return HLS.promise;
    HLS.state = 'loading';
    var prev = G.Hls;   // the page may ship its own hls.js: keep it intact
    HLS.promise = loadScript(CFG.hlsUrl).then(function () {
      var ours = G.Hls;
      if (!ours || typeof ours.isSupported !== 'function') throw new Error('hls.js did not register');
      HLS.ctor = ours;
      HLS.ver = ours.version || '?';
      HLS.state = 'loaded ' + HLS.ver;
      if (prev && prev !== ours) { try { G.Hls = prev; } catch (e) {} }
      return ours;
    }, function (e) {
      HLS.state = 'failed: ' + errText(e);
      HLS.promise = null;
      throw e;
    });
    return HLS.promise;
  }

  // hls.js settings tuned for the TV (small buffers, worker on). The player is not sized to the picture
  // (capLevelToPlayerSize off) and Auto mode assumes a fast link at the start instead of hls.js' 500 kbit/s guess,
  // which parked ABR on the lowest level. A fixed level (the default) is forced in hlInit() and disables ABR.
  function hlsConfig() {
    return {
      enableWorker: true, maxBufferLength: 30, maxMaxBufferLength: 60, backBufferLength: 30, startLevel: -1,
      capLevelToPlayerSize: false, abrEwmaDefaultEstimate: 5e6, abrEwmaDefaultEstimateMax: 2e7
    };
  }

  // ---- quality: levels, default, per-host memory ----------------------------------------------------
  // The default is the highest level ("best"), a fixed level or Auto ("master"); stored in SETTINGS.quality
  // (the frame player gets it from the top frame and reports changes back).
  function curQualitySetting() { return FP ? FP.quality : SETTINGS.quality; }

  // Remembered per stream host: the highest level (nominal p) that is known to play without stalls. Only
  // consulted for the "best" default. Set when a stall made us step down, raised after 60 s of smooth playback.
  function lvlHost() {
    var h = '';
    try { h = new URL(OV && OV.cur ? OV.cur.url : loc.href).hostname; } catch (e) {}
    return h || loc.hostname;
  }
  function capGet() { var c = lsGet('lvl', {})[lvlHost()]; return c > 0 ? +c : 0; }
  function capSet(p) {
    var m = lsGet('lvl', {});
    if (p > 0) m[lvlHost()] = p; else delete m[lvlHost()];
    lsSet('lvl', m);
  }

  // The "p" ceiling for a quality setting: 0 = no ceiling (the top level).
  function wantHeight(q) {
    var want = parseInt(q, 10);
    if (want > 0) return want;
    return q === 'best' ? capGet() : 0;
  }

  // The user's choice (Green) becomes the default: stored here, or by the top frame for the frame player.
  function persistQuality(q) {
    if (FP) { FP.quality = q; sendTop({ type: 'fp-quality', id: FP.id, q: q }); }
    else { SETTINGS.quality = q; saveSettings(); }
  }

  // hls.js level info for the current stream: levels[i] is hls.js' level i (it sorts by bitrate, low first),
  // order lists the indexes best first. cur is the forced level, -1 = Auto (ABR); now the level that plays.
  function hlLevels(h) {
    var out = [], src = h.levels || [], i, lv, u;
    for (i = 0; i < src.length; i++) {
      lv = src[i];
      u = lv.uri || (Array.isArray(lv.url) ? lv.url[0] : lv.url) || '';
      out.push({ i: i, w: lv.width || 0, h: lv.height || 0, bw: lv.bitrate || lv.maxBitrate || 0, p: nominalP(lv.width || 0, lv.height || 0, String(u)) });
    }
    return out;
  }

  function lvName(l) { return l.p ? l.p + 'p' : (l.h ? l.h + 'p' : (l.bw ? fmtMbps(l.bw) : 'level ' + (l.i + 1))); }
  function lvDetail(l) {
    var bits = [];
    if (l.w && l.h) bits.push(l.w + 'x' + l.h);
    if (l.bw > 1000) bits.push(fmtMbps(l.bw));
    return lvName(l) + (bits.length ? ' (' + bits.join(', ') + ')' : '');
  }

  // Index of the level to start on, or -1 = Auto.
  function hlTarget(hl) {
    var q = curQualitySetting();
    if (q === 'master') return -1;
    var want = wantHeight(q), i;
    if (want) for (i = 0; i < hl.order.length; i++) if (hl.levels[hl.order[i]].p <= want) return hl.order[i];
    return want ? hl.order[hl.order.length - 1] : hl.order[0];
  }

  var DOWNS = [];   // automatic quality step-downs since the page loaded (shown in the debug panel)

  function newSw(now) { return { t: -1, at: now, last: now, smooth: 0, recorded: false, bufStalls: [] }; }

  // MANIFEST_PARSED of the master playlist: learn the levels, then force the wanted one (unless Auto).
  function hlInit(h) {
    var levels = hlLevels(h), order = [], i;
    for (i = 0; i < levels.length; i++) order.push(i);
    order.sort(function (a, b) { return (levels[b].p - levels[a].p) || (levels[b].bw - levels[a].bw); });
    var hl = OV.hl = { levels: levels, order: order, cur: -1, now: -1, setAt: 0 };
    if (levels.length < 2) { hl.now = 0; hl.cur = 0; return; }
    var li = hlTarget(hl);
    log('levels', levels.map(function (l) { return l.i + ':' + lvDetail(l); }).join(' | '), '-> start ' + (li < 0 ? 'Auto (ABR)' : lvName(levels[li])));
    if (li < 0) { hl.cur = -1; return; }
    hl.cur = hl.now = li;
    hl.setAt = Date.now();
    try { h.autoLevelCapping = -1; } catch (e) {}
    try { h.startLevel = li; } catch (e) {}
    try { h.currentLevel = li; } catch (e) {}   // a manual level also switches ABR off
    try { h.nextLevel = li; } catch (e) {}
    hlSyncVidx();
  }

  // hls.js reports a level it switched to. On a forced level only hls.js' own error fallback (segments that time out
  // or fail) moves it: a lower level is adopted and logged as an automatic downswitch; a higher one is undone.
  function hlOnSwitched(h, li) {
    var hl = OV.hl, now = Date.now();
    hl.now = li;
    if (hl.cur < 0 || li === hl.cur || now - hl.setAt < 3000) return;
    var from = hl.levels[hl.cur], to = hl.levels[li];
    if (!to) return;
    if (hl.order.indexOf(li) > hl.order.indexOf(hl.cur)) {
      var text = lvName(from) + ' stalled \u2192 ' + lvName(to);
      hl.cur = li;
      hl.setAt = now;
      OV.sw = newSw(now);
      capSet(to.p);
      hlSyncVidx();
      DOWNS.push(text + ' (hls.js error fallback) at ' + fmtTime(isFinite(OV.v.currentTime) ? OV.v.currentTime : 0));
      if (DOWNS.length > 8) DOWNS.shift();
      log('auto-downswitch by hls.js', text);
      OV.osdUntil = now + CFG.osdMs;
      flashOv(text, 5000);
    } else {
      hl.setAt = now;
      log('hls.js moved up by itself, forcing', lvName(from));
      try { h.currentLevel = hl.cur; } catch (e) {}
    }
  }

  // Switch the playing hls.js level without a reload: li = level index, -1 = Auto (ABR on).
  function hlApply(li) {
    var h = OV.hls, hl = OV.hl;
    if (!h || !hl) return;
    hl.cur = li;
    hl.setAt = Date.now();
    if (li >= 0) {
      hl.now = li;
      try { h.autoLevelCapping = -1; } catch (e) {}
      try { h.currentLevel = li; } catch (e) {}
    } else {
      try { h.currentLevel = -1; } catch (e) {}
    }
    OV.sw = newSw(Date.now());
    hlSyncVidx();
  }

  // Keep the variant list's selection (used when the engine is switched, or hls.js falls back) in step with the level.
  function hlSyncVidx() {
    var c = OV.cur, hl = OV.hl, vs = c && c.variants, i, l;
    if (!vs || !vs.length || !hl) return;
    if (hl.cur < 0) { if (vs[vs.length - 1].master) c.vIdx = vs.length - 1; return; }
    l = hl.levels[hl.cur];
    for (i = 0; i < vs.length; i++) if (!vs[i].master && variantHeight(vs[i]) === l.p) { c.vIdx = i; return; }
  }

  function hlsStart(url, tok) {
    loadHls().then(function (Hls) {
      if (!OV || OV.engTok !== tok) return;
      if (!Hls.isSupported()) { engineFail('hlsjs', 'MediaSource / MSE not supported', tok, true, 'no MSE'); return; }
      var v = freshVideo();
      ownActive = true;
      ownUrls[url] = 1;
      var lvlMode = !!OV.cur.lvl;   // the master playlist is loaded and hls.js manages the levels
      var h = new Hls(hlsConfig());
      OV.hls = h;
      OV.hl = null;
      OV.hlsRecovered = false;
      h.on(Hls.Events.ERROR, function (ev, d) {
        if (!OV || OV.engTok !== tok || OV.hls !== h) return;
        if (d && d.details === 'bufferStalledError') hlBufStall();
        if (!d || !d.fatal) { log('hls.js non-fatal', d && d.details); return; }
        if (d.type === Hls.ErrorTypes.MEDIA_ERROR && !OV.hlsRecovered) {
          OV.hlsRecovered = true;
          log('hls.js media error, recovering', d.details);
          hlsRecover(h, function () { return OV && OV.v; }, function () { return OV && OV.hls === h; });
          return;
        }
        engineFail('hlsjs', 'hls.js ' + d.type + ' / ' + d.details + (d.response && d.response.code ? ' HTTP ' + d.response.code : ''), tok, false, d.details || d.type);
      });
      h.on(Hls.Events.LEVEL_SWITCHED, function (ev, d) {
        if (OV && OV.engTok === tok && OV.hls === h && OV.hl && d && typeof d.level === 'number') hlOnSwitched(h, d.level);
      });
      h.on(Hls.Events.MANIFEST_PARSED, function () {
        if (OV && OV.engTok === tok && OV.hls === h && lvlMode) { try { hlInit(h); } catch (e) { err('hlInit', e); } }
        playSafe(v);
      });
      h.attachMedia(v);
      h.loadSource(url);
      playSafe(v);
    }, function (e) { engineFail('hlsjs', 'hls.js failed to load: ' + errText(e), tok, true, 'load failed'); });
  }

  // hls.js recoverMediaError() re-attaches the media element, and loading a new source pauses it: resume after.
  function hlsRecover(h, getVideo, isCurrent) {
    try { h.recoverMediaError(); } catch (e) { err('recoverMediaError', e); return; }
    [400, 1500].forEach(function (ms) {
      setTimeout(function () { var v = getVideo(); if (v && isCurrent() && v.paused) playSafe(v); }, ms);
    });
  }

  // ---- "MSE stall": the playhead is stuck although data is buffered (seen in the Samsung browser) ----
  function bufferedEnd(v) {
    var be = 0;
    try { for (var b = 0; b < v.buffered.length; b++) if (v.buffered.start(b) <= v.currentTime + 1) be = Math.max(be, v.buffered.end(b)); } catch (e) {}
    return be;
  }

  function mseStall(now) {
    var v = OV.v, t = v.currentTime, dec = '?';
    try { var qd = v.getVideoPlaybackQuality && v.getVideoPlaybackQuality(); if (qd) dec = qd.totalVideoFrames + '/' + qd.droppedVideoFrames; } catch (e) {}
    var text = 'MSE stall: playhead stuck at ' + t.toFixed(2) + ' s for ' + Math.round((now - OV.lastTAt) / 1000) + ' s, readyState ' + v.readyState +
      ', buffered to ' + bufferedEnd(v).toFixed(1) + ' s, frames decoded/dropped ' + dec + ' (hls.js ' + HLS.ver + ', ' + engLabel('hlsjs') + ')';
    log(text);
    // Safety net: on a fixed quality level a lower level is tried before the engine is blamed.
    if (stepDown('MSE stall')) { OV.lastTAt = now; return; }
    setResult('hlsjs', 'stall@' + t.toFixed(1));
    if (!OV.hlsRecovered && OV.hls) {
      OV.hlsRecovered = true;
      pushErr(text + ' -> recoverMediaError()');
      var h0 = OV.hls;
      hlsRecover(h0, function () { return OV && OV.v; }, function () { return OV && OV.hls === h0; });
      OV.lastTAt = now;
      return;
    }
    engineFail('hlsjs', text, OV.engTok, false, 'stall@' + t.toFixed(1));
  }

  // ---- engine control ----
  var ENG_AVAIL = {
    frame: function () { return Promise.resolve(!!(OV && frameTarget(OV.item))); },
    native: function () { return Promise.resolve(true); },
    avplay: function () { return Promise.resolve(!!avpApi()); },
    hlsjs: function () { return loadHls().then(function () { return true; }, function () { return false; }); }
  };
  var ENG_WHY = {
    frame: function () { return 'not available: ' + (FRAME_WHY || 'no injected player iframe for this stream'); },
    native: function () { return 'native engine unavailable'; },
    avplay: function () { return 'not available: webapis.avplay is not exposed to this page'; },
    hlsjs: function () { return 'not available: hls.js ' + HLS.state; }
  };

  function stopEngine() {
    if (!OV) return;
    if (OV.fp) frameStop();
    if (OV.hls) { try { OV.hls.destroy(); } catch (e) {} OV.hls = null; }
    OV.hl = null;
    ownActive = false;
    if (OV.av) {
      var a = OV.av;
      OV.av = null;
      a.closed = true;
      var av = avpApi();
      if (av) { try { av.stop(); } catch (e) {} try { av.close(); } catch (e) {} }
      avPlane(false);
      OV.v = OV.vid;
    }
    OV.el.className = 'ov';
    try { OV.vid.pause(); OV.vid.removeAttribute('src'); OV.vid.load(); } catch (e) {}
  }

  // The frame engine plays in the iframe and resolves the stream there; every other engine needs the
  // playlist resolved (variants, quality) here first.
  function resolveCur(cb) {
    var token = OV.token;
    setMsg('Resolving stream...', true);
    resolveBest(OV.cur.url).then(function (res) {
      if (!OV || OV.token !== token) return;
      OV.cur.variants = res.variants;
      OV.cur.master = res.master;
      OV.cur.nProbed = res.nProbed || 0;
      OV.cur.vIdx = pickQualityIdx(res.variants);
      OV.cur.note = res.note;
      OV.cur.resolved = true;
      log('resolved', res.note);
      cb();
    });
  }

  // What the engine loads. hls.js gets the master playlist and manages the levels itself (level mode: forced
  // default level, seamless switching), unless the master is degraded (variants had to be probed): then, like
  // the other engines, it plays the chosen variant and a quality change reloads it.
  function chooseFor(name) {
    var c = OV.cur;
    c.lvl = name === 'hlsjs' && !c.nProbed;
    c.chosen = c.lvl ? c.master : (c.variants.length ? c.variants[c.vIdx].url : c.url);
  }

  function launch(name) {
    if (!OV || !OV.cur) return;
    if (name !== 'frame') {
      if (!OV.cur.resolved) { resolveCur(function () { launch(name); }); return; }
      chooseFor(name);
    }
    var tok = ++OV.engTok;
    stopEngine();
    OV.engine = name;
    OV.engCursor = name;
    OV.cur.tried[name] = 1;
    OV.engStart = Date.now();
    OV.played = false;
    OV.moved = 0;
    OV.stuck = false;
    OV.lastT = -1;
    OV.lastTAt = Date.now();
    OV.sw = newSw(Date.now());
    OV.userPause = false;
    OV.osdUntil = Date.now() + 60000;
    if (name === 'frame') OV.el.className = 'ov fr';
    setMsg('Loading (' + engLabel(name) + ')...', true);
    log('engine', name, OV.cur.chosen || OV.cur.url);
    ENG_AVAIL[name]().then(function (ok) {
      if (!OV || OV.engTok !== tok) return;
      if (!ok) { engineFail(name, ENG_WHY[name](), tok, true, 'unavailable'); return; }
      try {
        if (name === 'frame') frameStart(tok);
        else if (name === 'native') nativeStart(OV.cur.chosen);
        else if (name === 'avplay') avStart(OV.cur.chosen, tok);
        else hlsStart(OV.cur.chosen, tok);
      } catch (e) { engineFail(name, 'start threw: ' + errText(e), tok); }
    });
  }

  function nativeStart(src) {
    var v = freshVideo();
    ownUrls[src] = 1;
    selfSet = true;
    try { v.src = src; } finally { selfSet = false; }
    try { v.load(); } catch (e) {}
    playSafe(v);
  }

  // short: compact reason for the per-engine results line of the debug panel.
  function engineFail(name, reason, tok, unavailable, short) {
    if (!OV || OV.engTok !== tok) return;
    var label = engLabel(name) + ': ' + reason;
    if (short !== 'switched') pushErr('engine ' + label);
    if (short !== null && short !== 'switched') setResult(name, short || (unavailable ? 'unavailable' : reason.split('\n')[0]));
    log('engine failed', name, reason);
    var quick = !OV.played || (OV.engStart > 0 && Date.now() - OV.engStart < CFG.fallbackMs);
    // The next engine continues from where this one got to (never from the stored point again).
    if (OV.played) { var cp = curPos(); if (cp) { OV.resumeAt = cp; OV.resumeFromStore = false; } }
    OV.engTok++;               // ignore late events of the failed engine
    OV.engStart = 0;
    stopEngine();
    spinner(false);
    OV.osdUntil = Date.now() + 600000;
    var rest = autoChain().filter(function (e) { return !OV.cur.tried[e]; });
    if ((OV.auto && quick || unavailable) && rest.length) {
      OV.lastFail = label;
      fallbackNext(rest, label);
      return;
    }
    if (FP && OV.auto && !rest.length) { fpGiveUp(label); return; }
    var hint = '\nGreen: other quality   Yellow: other engine   Back: close';
    var rl = resultsLine();
    if (!unavailable && OV.auto && !rest.length) {
      var tried = autoChain().filter(function (e) { return OV.cur.tried[e]; }).map(engLabel);
      setMsg('All engines failed (' + tried.join(', ') + ').\nLast: ' + label + (rl ? '\n' + rl : '') + hint, false);
    } else {
      setMsg(label + hint, false);
    }
  }

  function fallbackNext(cands, why) {
    var tok = OV.engTok, from = OV.engine;
    (function tryNext(i) {
      if (!OV || OV.engTok !== tok) return;
      if (i >= cands.length) {
        if (FP && OV.auto) { fpGiveUp(why); return; }
        setMsg('No other engine available.\nLast: ' + why + '\nGreen: other quality   Back: close', false);
        return;
      }
      var name = cands[i];
      setMsg('Trying ' + engLabel(name) + '...\n' + why, true);
      ENG_AVAIL[name]().then(function (ok) {
        if (!OV || OV.engTok !== tok) return;
        if (!ok) { OV.cur.tried[name] = 1; setResult(name, 'unavailable'); log('engine skipped', name, ENG_WHY[name]()); tryNext(i + 1); return; }
        OV.engNote = OV.auto ? 'auto: ' + engLabel(from) + ' failed' : '';
        launch(name);
      });
    })(0);
  }

  // The engine that actually played for a while becomes the default for this host (auto mode).
  function rememberEngine() {
    if (!OV || OV.confirmed) return;
    OV.confirmed = true;
    if (FP) return;   // the iframe reports it, the top frame stores it (frameMessage)
    var m = lsGet('eng', {});
    if (m[loc.hostname] !== OV.engine) { m[loc.hostname] = OV.engine; lsSet('eng', m); log('engine remembered', OV.engine); }
  }

  function pickQualityIdx(vs) {
    if (!vs || !vs.length) return 0;
    var q = curQualitySetting();
    if (q === 'master') return vs[vs.length - 1].master ? vs.length - 1 : 0;
    var want = wantHeight(q);
    if (!want) return 0;
    var last = 0;
    for (var i = 0; i < vs.length; i++) {
      if (vs[i].master) break;
      last = i;
      if (variantHeight(vs[i]) && variantHeight(vs[i]) <= want) return i;
    }
    return last;
  }

  function beginEngine() {
    if (!OV) return;
    OV.cur.tried = {};
    OV.engNote = '';
    var list = engineList(), name;
    if (OV.manual && OV.engine && list.indexOf(OV.engine) >= 0) { name = OV.engine; OV.auto = false; }
    else if (FP) { name = FP.engines[0]; OV.auto = FP.auto; }
    else if (SETTINGS.engine !== 'auto' && list.indexOf(SETTINGS.engine) >= 0) { name = SETTINGS.engine; OV.auto = false; }
    else {
      var remembered = lsGet('eng', {})[loc.hostname];
      name = list.indexOf(remembered) >= 0 ? remembered : list[0];
      OV.auto = true;
    }
    // Auto mode skips the frame engine silently when this stream has no player iframe (stream in the top page).
    if (name === 'frame' && OV.auto && !frameTarget(OV.item)) {
      OV.cur.tried.frame = 1;
      log('frame engine skipped:', FRAME_WHY);
      name = autoChain().filter(function (e) { return e !== 'frame'; })[0] || 'native';
    }
    launch(name);
  }

  function playUrl(url, title, leaf) {
    if (!OV) return;
    var token = ++OV.token;
    savePos(true);
    var key = posKey(url);
    OV.cur = { url: url, title: title, key: key, master: url, chosen: null, resolved: false, lvl: false, nProbed: 0, variants: [], vIdx: 0, note: '', tried: {}, cleared: false };
    OV.stuck = false;
    OV.lastT = -1;
    OV.lastTAt = Date.now();
    OV.resumeKey = key;
    OV.resumeAt = 0;
    OV.resumeFromStore = false;
    OV.resumeRecAt = 0;
    hideResumePrompt();
    OV.engTok++;
    OV.engStart = 0;
    stopEngine();
    RES = { key: key, map: {}, fmap: {} };
    OV.osdUntil = Date.now() + 60000;
    setMsg('Loading...', true);
    // The resume point is read once, here, as the newest of what the stores hold (and what the top frame passed to a
    // frame player). It is applied once, when the media is ready (applyResume).
    posGet(key, 2000).then(function (rec) {
      if (!OV || OV.token !== token) return;
      if (FP && FP.start && FP.startKey === key) {
        var fr = { pos: FP.start, updatedAt: FP.startAt || 0, dur: 0 };
        FP.start = 0;
        if (!rec || fr.updatedAt > rec.updatedAt) rec = fr;
      }
      POSDBG.key = key;
      POSDBG.rec = rec;
      if (posUsable(rec)) { OV.resumeAt = rec.pos; OV.resumeFromStore = true; OV.resumeRecAt = rec.updatedAt; }
      log('resume point', rec ? (rec.cleared ? 'cleared' : fmtTime(rec.pos)) + ' updated ' + Math.round((Date.now() - rec.updatedAt) / 1000) + ' s ago' : 'none', 'key', key);
      beginEngine();
    });
  }

  function wireVideo(v) {
    ['loadedmetadata', 'durationchange', 'canplay', 'playing', 'pause', 'waiting', 'seeking', 'seeked', 'stalled', 'ended', 'error', 'timeupdate', 'emptied', 'progress']
      .forEach(function (n) {
        v.addEventListener(n, function (ev) {
          if (!OV || ev.target !== OV.v) return;
          try { onVideoEvent(ev); } catch (e) { err('video:' + n, e); }
        });
      });
  }

  function onVideoEvent(ev) {
    if (!OV) return;
    var v = OV.v;
    switch (ev.type) {
      case 'loadedmetadata':
        if (v.kind !== 'avplay') setMsg('');
        applyResume();
        break;
      case 'durationchange':
        applyResume();
        break;
      case 'canplay':
      case 'playing':
      case 'seeked':
        spinner(false);
        if (ev.type === 'seeked') { savePos(true); if (FP) fpReport(true); }
        if (ev.type === 'playing') {
          setMsg('');
          OV.stuck = false;
          if (OV.wasPaused) {   // resumed after a user pause: a brief play icon, the OSD hides after ~3 s
            OV.wasPaused = false;
            OV.userPause = false;
            OV.playIconUntil = Date.now() + 900;
            OV.osdUntil = Date.now() + 3000;
          }
        }
        break;
      case 'waiting':
      case 'seeking':
        spinner(true);
        break;
      case 'pause':
        if (OV.userPause) OV.wasPaused = true;
        OV.osdUntil = Date.now() + 60000;
        savePos(true);   // a pause is where people stop watching: save right away
        if (FP) fpReport(true);
        break;
      case 'ended':
        onEnded();
        break;
      case 'error':
        onVideoError();
        break;
      case 'timeupdate':
        if (Date.now() - OV.lastSave > CFG.saveEveryMs) savePos(false);
        break;
    }
    ovRender();
  }

  function onVideoError() {
    var v = OV.v, e = v.error;
    if (!e || !v.getAttribute('src')) return;
    var text = 'Media error ' + e.code + ' (' + (MEDIA_ERR[e.code] || '?') + ')' + (e.message ? ': ' + e.message : '') + '\n' + (v.currentSrc || v.src);
    log('media error', text);
    var short = e.code === 3 ? 'decode err 3' : e.code === 4 ? 'src not supported 4' : e.code === 2 ? 'network err 2' : 'media err ' + e.code;
    engineFail(OV.engine, text, OV.engTok, false, short);
  }

  function onEnded() {
    savePos(true, true);
    var next = OV.leaf ? nextLeaf(OV.leaf, 1) : null;
    if (next) {
      setMsg('Next: ' + leafTitle(next), true);
      var tok = OV.token;
      setTimeout(function () { if (OV && OV.token === tok) playLeaf(next); }, 1200);
    } else {
      OV.osdUntil = Date.now() + 60000;
    }
  }

  function spinner(on) {
    var s = OV && OV.el.querySelector('.spin');
    if (s) s.style.display = on ? 'block' : 'none';
  }

  // ---- resume position store ---------------------------------------------------------------------
  // One record per episode: { pos, dur, updatedAt, title, cleared }, key = posKey(stream url). Every writer
  // stamps updatedAt and the NEWEST record wins wherever two meet (local storage, the shared store page, the
  // top frame and the player iframe), so a stale writer can never put an older position over a newer one.
  // Written to this origin's localStorage and, when reachable, to the shared store page (the bookmarks iframe).
  var POSDBG = { key: '', rec: null, savedAt: 0, savedPos: 0, via: '-', applied: '' };

  function posLocalGet(key) { var r = lsGet('pos2', {})[key]; return r && typeof r === 'object' && typeof r.updatedAt === 'number' ? r : null; }

  function posLocalPut(key, rec) {
    var all = lsGet('pos2', {}), cur = all[key];
    if (cur && cur.updatedAt > rec.updatedAt) return false;
    all[key] = rec;
    var keys = Object.keys(all);
    if (keys.length > 300) {
      keys.sort(function (a, b) { return (all[a].updatedAt || 0) - (all[b].updatedAt || 0); });
      for (var i = 0; i < keys.length - 250; i++) delete all[keys[i]];
    }
    lsSet('pos2', all);
    return true;
  }

  function posNewest(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    return b.updatedAt > a.updatedAt ? b : a;
  }

  // -> Promise<record|null>, newest of this origin's storage and the shared store; never waits more than ms.
  function posGet(key, ms) {
    var local = posLocalGet(key);
    return new Promise(function (resolve) {
      var done = false, t = null;
      var fin = function (shared) {
        if (done) return;
        done = true;
        clearTimeout(t);
        var rec = posNewest(local, shared && typeof shared.updatedAt === 'number' ? shared : null);
        POSDBG.key = key;
        POSDBG.rec = rec;
        resolve(rec);
      };
      t = setTimeout(function () { fin(null); }, ms || 2000);
      bmCall('pos-get', { key: key }).then(function (res) { fin(res && res.ok ? res.pos : null); });
    });
  }

  function posUsable(rec) {
    return !!rec && !rec.cleared && rec.pos > 15 && (!rec.dur || rec.pos < rec.dur - CFG.finishedSec);
  }

  // clear = the episode is finished or the user started over; an episode within finishedSec of its end is cleared too.
  // at = when the position was sampled (a relayed frame status keeps its own time, so it cannot look newer than it is).
  function posSave(key, t, d, title, clear, at) {
    if (!key) return;
    var done = !clear && isFinite(d) && d > 0 && t > d - CFG.finishedSec;
    var rec = { pos: clear || done ? 0 : Math.floor(t), dur: isFinite(d) ? Math.floor(d) : 0, updatedAt: at || Date.now(),
      title: String(title || '').slice(0, 120), cleared: !!(clear || done) };
    posLocalPut(key, rec);
    POSDBG.key = key; POSDBG.rec = rec; POSDBG.savedAt = Date.now(); POSDBG.savedPos = rec.pos; POSDBG.via = 'local';
    bmCall('pos-put', { key: key, rec: rec }).then(function (res) { if (res && res.ok && POSDBG.rec === rec) POSDBG.via = 'local+shared'; });
  }

  function posDebug() {
    var r = POSDBG.rec, ago = function (ts) { return ts ? Math.round((Date.now() - ts) / 1000) + ' s ago' : 'never'; };
    return 'resume key=' + (POSDBG.key || '-') + '  stored=' + (r ? (r.cleared ? 'cleared' : fmtTime(r.pos)) + ' (updated ' + ago(r.updatedAt) + ')' : 'none') +
      '  last save ' + (POSDBG.savedAt ? fmtTime(POSDBG.savedPos) + ' ' + ago(POSDBG.savedAt) + ' via ' + POSDBG.via : 'none yet') + (POSDBG.applied ? '  applied ' + POSDBG.applied : '');
  }

  // Saves the playing position. Never before the resume seek has happened (the player still sits at 0 then and would
  // overwrite the stored position), and never for an episode that was cleared (finished / next episode).
  function savePos(force, clear) {
    if (!OV || !OV.cur || !OV.cur.key) return;
    if (OV.engine === 'frame') return;   // the frame engine reports its position (frameMessage)
    if (!OV.cur.chosen) return;
    OV.lastSave = Date.now();
    if (clear) { OV.cur.cleared = true; posSave(OV.cur.key, 0, 0, OV.cur.title, true); return; }
    if (OV.cur.cleared || OV.resumeAt > 0 || !OV.played) return;
    var v = OV.v, t = v.currentTime, d = v.duration;
    if (!isFinite(t) || !(t > 0)) return;
    posSave(OV.cur.key, t, d, OV.cur.title, false);
  }

  // Resume exactly once per open: called at loadedmetadata / durationchange, consumes OV.resumeAt.
  function applyResume() {
    if (!OV || !(OV.resumeAt > 0)) return;
    var v = OV.v, t = OV.resumeAt;
    if (!isFinite(v.duration) || !(v.duration > 0)) return;   // duration not known yet: durationchange calls again
    OV.resumeAt = 0;
    var stored = OV.resumeFromStore;
    OV.resumeFromStore = false;
    if (t >= v.duration - 5) return;
    try { v.currentTime = t; } catch (e) {}
    POSDBG.applied = fmtTime(t) + (stored ? ' (stored)' : ' (switch)');
    log('resume at', fmtTime(t), stored ? '(stored position)' : '(same position after a switch)');
    if (stored) showResumePrompt(t);
  }

  function showResumePrompt(t) {
    OV.resumePrompt = { t: t, until: Date.now() + CFG.resumePromptMs };
    var rp = OV.el.querySelector('.rp');
    rp.textContent = 'Resume from ' + fmtTime(t) + '?   OK = resume   Back = start over';
    rp.style.display = 'block';
  }

  function hideResumePrompt() {
    if (!OV) return;
    OV.resumePrompt = null;
    var rp = OV.el.querySelector('.rp');
    if (rp) rp.style.display = 'none';
  }

  function startOver() {
    hideResumePrompt();
    try { OV.v.currentTime = 0; } catch (e) {}
    OV.cur.cleared = false;
    posSave(OV.cur.key, 0, 0, OV.cur.title, true);
    OV.resumeAt = 0;
    flashOv('Starting from the beginning', 1800);
  }

  // ---- seeking ----------------------------------------------------------------
  function seekBy(delta) {
    if (!OV) return;
    var v = OV.v;
    if (!isFinite(v.duration)) return;
    var base = OV.pendingSeek == null ? v.currentTime : OV.pendingSeek;
    OV.pendingSeek = Math.max(0, Math.min(v.duration - 1, base + delta));
    OV.osdUntil = Date.now() + CFG.osdMs;
    clearTimeout(OV.seekTimer);
    OV.seekTimer = setTimeout(function () {
      if (!OV || OV.pendingSeek == null) return;
      try { OV.v.currentTime = OV.pendingSeek; } catch (e) {}
      OV.pendingSeek = null;
    }, 350);
    ovRender();
  }

  // ---- scrub-to-seek -----------------------------------------------------------------
  // Left/Right/Up/Down move a marker on the progress bar; playback continues; OK applies, Back cancels.
  var SCRUB_STEPS = [[0, 10], [700, 30], [1800, 60], [3200, 120]];   // [key held for ms, seconds per press]
  var SCRUB_IDLE_MS = 5000;

  function scrubStep(held) {
    var st = 10;
    for (var i = 0; i < SCRUB_STEPS.length; i++) if (held >= SCRUB_STEPS[i][0]) st = SCRUB_STEPS[i][1];
    return st;
  }

  // dir: +1 / -1. jump: fixed seconds (Up/Down), 0 = step grows while the key is held (Left/Right).
  function scrubMove(dir, jump, rep) {
    if (!OV) return;
    var v = OV.v, dur = v.duration, now = Date.now();
    if (!isFinite(dur) || dur <= 0) { flashOv('Seeking not available yet'); return; }
    var sc = OV.scrub;
    if (!sc) sc = OV.scrub = { target: v.currentTime || 0, holdStart: now, lastAt: 0, dir: dir, until: 0 };
    if (jump && rep && now - sc.lastAt < 250) return;   // holding Up/Down: a few jumps per second at most
    if (!rep || dir !== sc.dir || now - sc.lastAt > 700) sc.holdStart = now;
    sc.dir = dir;
    sc.lastAt = now;
    sc.until = now + SCRUB_IDLE_MS;
    sc.target = Math.max(0, Math.min(Math.max(0, dur - 1), sc.target + dir * (jump || scrubStep(now - sc.holdStart))));
    OV.osdUntil = now + SCRUB_IDLE_MS;
    ovRender();
  }

  function scrubApply() {
    var sc = OV && OV.scrub;
    if (!sc) return;
    OV.scrub = null;
    log('scrub seek', Math.round(sc.target));
    try { OV.v.currentTime = sc.target; } catch (e) { err('scrub seek', e); }
    OV.stuck = false;
    OV.lastT = -1;
    OV.lastTAt = Date.now();
    if (!OV.played && OV.engStart) OV.engStart = Date.now();
    OV.osdUntil = Date.now() + 2000;
    ovRender();
  }

  function scrubCancel() {
    if (!OV || !OV.scrub) return;
    OV.scrub = null;
    OV.osdUntil = Date.now() + 800;
    ovRender();
  }

  // Desktop convenience: clicking the progress bar seeks right away.
  function barClick(ev) {
    if (!OV) return;
    var v = OV.v, dur = v.duration, bar = OV.el.querySelector('.bar');
    if (!isFinite(dur) || dur <= 0) return;
    var r = bar.getBoundingClientRect(), f = (ev.clientX - r.left) / r.width;
    OV.scrub = null;
    try { v.currentTime = Math.max(0, Math.min(dur - 1, f * dur)); } catch (e) {}
    OV.osdUntil = Date.now() + 2000;
    ovRender();
  }

  function togglePlay() {
    if (!OV) return;
    var v = OV.v;
    if (v.paused || v.ended) {
      if (!OV.played && OV.engStart) OV.engStart = Date.now();   // a start the user triggered (autoplay was refused) gets its full time
      if (OV.userPause) OV.wasPaused = true;
      var p = v.play();
      if (p && p.catch) p.catch(function () {});
    } else {
      OV.userPause = true;
      v.pause();
    }
    if (v.kind === 'avplay') ovRender();
    OV.osdUntil = Date.now() + CFG.osdMs;
  }

  // Stop key: pause (never close) and show the OSD.
  function pausePlayer() {
    if (!OV) return;
    if (!OV.v.paused) togglePlay();
    OV.osdUntil = Date.now() + CFG.osdMs;
  }

  // ---- OSD ----------------------------------------------------------------------
  function ovTick() {
    if (!OV) return;
    var v = OV.v, now = Date.now();
    if (OV.engine === 'frame') { frameTick(now); ovRender(); return; }
    if (v.poll) v.poll();
    if (OV.scrub && now > OV.scrub.until) scrubCancel();
    if (!v.paused && !v.seeking && v.readyState >= 2) {
      if (Math.abs(v.currentTime - OV.lastT) > 0.01) {
        if (OV.lastT >= 0 && v.currentTime > OV.lastT) OV.moved++;
        OV.lastT = v.currentTime; OV.lastTAt = now; OV.stuck = false;
        if (!OV.played && OV.moved >= 4) {
          OV.played = true;
          setResult(OV.engine, 'plays' + (v.videoWidth ? ' ' + v.videoWidth + 'x' + v.videoHeight : ''));
          if (FP) fpReleasePage();
        }
        if (OV.moved >= 8) rememberEngine();
      }
      else if (now - OV.lastTAt > CFG.stuckMs && !OV.stuck && OV.played) {
        OV.stuck = true;
        log('playback stuck at', v.currentTime, 'readyState', v.readyState);
        setMsg('Playback seems stuck (no progress for ' + Math.round(CFG.stuckMs / 1000) + ' s).\nGreen = other quality, Yellow = other engine, Back = close.', false);
        OV.osdUntil = now + 600000;
      }
    } else { OV.lastTAt = now; }
    if (OV.resumePrompt && now > OV.resumePrompt.until) hideResumePrompt();
    swWatch(now);
    if (!OV) return;
    // hls.js: playhead stuck with data buffered ("MSE stall"): recover once, then give up on the engine.
    if (OV.engine === 'hlsjs' && OV.hls && !v.paused && !v.seeking && v.readyState >= 3 && now - OV.lastTAt >= CFG.mseStallMs && !OV.stalling) {
      OV.stalling = true;
      try { mseStall(now); } finally { if (OV) OV.stalling = false; }
      if (!OV) return;
    }
    // The engine never got going: count it as failed (auto mode then tries the next engine).
    // (A paused video is waiting for the user, for example after a rejected autoplay: not a failure.)
    if (!OV.played && OV.engine && OV.engStart && now - OV.engStart > CFG.startMs && !v.paused) {
      // Starved at a fixed level (not decoding trouble: readyState < 3): a lower level may start where this one cannot.
      if (v.readyState < 3 && stepDown('no data for ' + Math.round(CFG.startMs / 1000) + ' s')) { OV.engStart = Date.now(); return; }
      engineFail(OV.engine, 'no playback progress for ' + Math.round(CFG.startMs / 1000) + ' s (readyState ' + v.readyState + ', t=' + Math.round(v.currentTime) + ')', OV.engTok, false, 'no progress');
    }
    ovRender();
  }

  function ovRender() {
    if (!OV) return;
    var v = OV.v, el = OV.el, now = Date.now();
    var osds = el.querySelectorAll('.osd');
    var show = now < OV.osdUntil || v.paused || OV.stuck || !!OV.scrub;
    for (var i = 0; i < osds.length; i++) osds[i].className = osds[i].className.replace(/\s*hide/, '') + (show ? '' : ' hide');
    var cur = OV.pendingSeek != null ? OV.pendingSeek : v.currentTime;
    var dur = v.duration;
    el.querySelector('.title').textContent = (OV.cur && OV.cur.title) || '';
    var q = v.videoWidth ? v.videoWidth + 'x' + v.videoHeight : '';
    var note = OV.cur ? OV.cur.note : '';
    el.querySelector('.sub').textContent = (q ? q : 'resolution n/a') + (OV.engNote ? '   (' + OV.engNote + ')' : '') + (note ? '   ' + note : '');
    el.querySelector('.ce').textContent = 'Engine: ' + (OV.engine ? engLabel(OV.engine) : '-') + (OV.auto ? ' (auto)' : '') + '   [Yellow]';
    el.querySelector('.cq').textContent = 'Quality: ' + qualityText() + '   [Green]';
    el.querySelector('.pos').textContent = fmtTime(cur);
    el.querySelector('.dur').textContent = isFinite(dur) ? fmtTime(dur) : 'live';
    var st = v.error ? 'ERROR' : (v.seeking || (v.readyState < 3 && !v.paused)) ? 'buffering' : v.paused ? '|| paused' : '\u25B6';
    if (OV.pendingSeek != null) st = (OV.pendingSeek >= v.currentTime ? '>> ' : '<< ') + fmtTime(OV.pendingSeek);
    var sc = OV.scrub, mk = el.querySelector('.mk'), mkl = el.querySelector('.mkl');
    if (sc && isFinite(dur) && dur > 0) {
      var delta = sc.target - v.currentTime, pct = Math.max(0, Math.min(100, sc.target / dur * 100));
      st = (delta >= 0 ? '>> ' : '<< ') + 'OK: seek   Back: cancel';
      mk.style.display = 'block';
      mk.style.left = pct + '%';
      mkl.style.display = 'block';
      mkl.style.left = Math.max(9, Math.min(91, pct)) + '%';
      mkl.textContent = fmtTime(sc.target) + '  (' + (delta >= 0 ? '+' : '-') + fmtTime(Math.abs(delta)) + ')';
    } else { mk.style.display = 'none'; mkl.style.display = 'none'; }
    el.querySelector('.state').textContent = st;
    // Big icon: pause bars while the user's pause lasts, a play triangle for a moment after resuming.
    var pm = v.paused && OV.userPause && !v.error && !OV.listOpen ? 'pause' : (now < OV.playIconUntil && !v.paused ? 'play' : '');
    if (pm !== OV.piMode) {
      OV.piMode = pm;
      var pi = el.querySelector('.pi');
      pi.innerHTML = pm === 'pause' ? PI_PAUSE : pm === 'play' ? PI_PLAY : '';
      pi.style.display = pm ? 'flex' : 'none';
    }
    var fill = el.querySelector('.fill'), buf = el.querySelector('.buf');
    if (isFinite(dur) && dur > 0) {
      fill.style.width = Math.min(100, cur / dur * 100) + '%';
      var be = 0;
      be = bufferedEnd(v);
      buf.style.width = Math.min(100, be / dur * 100) + '%';
    }
    if (v.readyState < 3 && !v.paused && !v.error && OV.cur && OV.cur.chosen) spinner(true);
    else if (v.readyState >= 3 && !v.seeking) spinner(false);
  }

  // ---- quality (Green) and engine (Yellow) ------------------------------------------
  function curPos() {
    if (!OV) return 0;
    var t = OV.pendingSeek != null ? OV.pendingSeek : (OV.engine === 'frame' && OV.fp && OV.fp.st ? OV.fp.st.t : OV.v.currentTime);
    return isFinite(t) && t > 1 ? t : 0;
  }

  // The playing quality for the OSD, for example "1080p (1920x800, 2.1 Mbps)" or "Auto (now 720p)".
  function qualityText() {
    if (!OV || !OV.cur) return '-';
    var c = OV.cur, v = OV.v, hl = OV.hl, vw = v ? v.videoWidth : 0, vh = v ? v.videoHeight : 0;
    if (c.lvl) {
      if (!hl) return 'loading...';
      if (hl.cur < 0) {
        var nl = hl.now >= 0 ? hl.levels[hl.now] : null;
        return 'Auto' + (nl ? ' (now ' + lvName(nl) + ')' : (vh ? ' (now ' + nominalP(vw, vh) + 'p)' : ''));
      }
      return lvDetail(hl.levels[hl.cur]);
    }
    var vs = c.variants, vcur = vs.length ? vs[c.vIdx] : null;
    if (!vcur) return 'single' + (vw ? ' (' + vw + 'x' + vh + ')' : '');
    if (vcur.master) return 'Auto' + (vh ? ' (now ' + nominalP(vw, vh) + 'p)' : '');
    var bits = [], w = vcur.w || vw, h = vcur.h || vh;
    if (w && h) bits.push(w + 'x' + h);
    if (vcur.bw > 1000) bits.push(fmtMbps(vcur.bw));
    return (variantHeight(vcur) ? variantHeight(vcur) + 'p' : vcur.label) + (bits.length ? ' (' + bits.join(', ') + ')' : '');
  }

  // Debug lines about the quality: level, ABR state, automatic step-downs.
  function qualityDebug() {
    var out = [];
    if (!OV || !OV.cur) return out;
    var c = OV.cur, hl = OV.hl, cap = capGet();
    if (c.lvl && hl) {
      var n = hl.levels.length, li = hl.cur >= 0 ? hl.cur : hl.now, l = li >= 0 ? hl.levels[li] : null;
      out.push('level ' + (l ? (l.i + 1) + '/' + n + ' ' + (l.w || '?') + 'x' + (l.h || '?') + ' ' + (l.bw > 1000 ? (l.bw / 1e6).toFixed(2) + ' Mbps' : '?') + (l.i === hl.order[0] ? ' (top)' : '') : '?/' + n) +
        '  ABR ' + (hl.cur < 0 ? 'on (Auto)' : 'off (forced ' + lvName(hl.levels[hl.cur]) + ')') + '  default=' + curQualitySetting() + (cap ? '  host cap ' + cap + 'p' : ''));
    } else {
      var vs = c.variants, vc = vs.length ? vs[c.vIdx] : null;
      out.push('variant ' + (vc ? (c.vIdx + 1) + '/' + vs.length + ' ' + (vc.master ? 'master (Auto)' : variantHeight(vc) + 'p') : 'single') +
        '  reload-switch  default=' + curQualitySetting() + (cap ? '  host cap ' + cap + 'p' : ''));
    }
    var d = DOWNS;
    out.push('auto-downswitch: ' + d.length + (d.length ? '  last: ' + d[d.length - 1] : ''));
    return out;
  }

  // One Green press: 1080p -> 720p -> 480p -> Auto -> 1080p ... (every level, best first, then Auto).
  // hls.js: hls.currentLevel = i, seamless; other engines reload the variant at the same position.
  function cycleQuality() {
    if (!OV || !OV.cur || !OV.cur.chosen) return;
    var c = OV.cur, hl = OV.hl, q;
    if (c.lvl) {
      if (!hl || hl.levels.length < 2) { flashOv(hl ? 'Only one quality available' : 'Quality: loading...'); return; }
      var seq = hl.order.concat([-1]), pos = seq.indexOf(hl.cur), next = seq[(pos + 1) % seq.length];
      hlApply(next);
      q = next < 0 ? 'master' : next === hl.order[0] ? 'best' : String(hl.levels[next].p);
      if (next >= 0) {   // an explicit pick overrides the per-host cap that a stall left behind
        var cap = capGet(), np = hl.levels[next].p;
        if (cap && np > cap) capSet(next === hl.order[0] ? 0 : np);
      }
      persistQuality(q);
      OV.stuck = false;
      log('quality ->', qualityText(), '(hls.js level ' + next + ')');
      flashOv('Quality: ' + qualityText() + '\n(saved as default)', 2500);
      return;
    }
    var vs = c.variants;
    if (!vs || vs.length < 2) { flashOv('Only one quality available'); return; }
    applyVariant((c.vIdx + 1) % vs.length, true);
  }

  // Variant mode (native, or hls.js on a degraded master): play variant i at the same position.
  function applyVariant(i, byUser) {
    var c = OV.cur, vs = c.variants, nv = vs[i];
    c.vIdx = i;
    c.chosen = nv.url;
    c.note = 'quality ' + nv.label;
    var pos = curPos();
    if (pos) OV.resumeAt = pos;
    OV.stuck = false;
    c.tried = {};
    log('quality ->', nv.label, nv.url);
    if (byUser) {
      var q = nv.master ? 'master' : i === 0 ? 'best' : String(variantHeight(nv));
      var cap = capGet(), np = variantHeight(nv);
      if (!nv.master && cap && np > cap) capSet(i === 0 ? 0 : np);
      persistQuality(q);
      flashOv('Quality: ' + (nv.master ? 'Auto' : variantHeight(nv) + 'p (loading...)') + '\n(saved as default)', 2500);
    }
    launch(OV.engine || 'native');
  }

  // ---- safety net: step the quality down when a fixed level stalls ---------------------------------
  // Never steps up by itself (Auto mode, where ABR rules, is the only exception). The level that worked is
  // remembered per host (capSet) so the next start begins there.
  function stepDown(reason) {
    if (!OV || !OV.cur) return false;
    var c = OV.cur, now = Date.now(), from, to, text;
    if (c.lvl) {
      var hl = OV.hl;
      if (!hl || hl.cur < 0 || !OV.hls) return false;      // Auto: ABR decides
      var pos = hl.order.indexOf(hl.cur);
      if (pos < 0 || pos >= hl.order.length - 1) return false;
      from = hl.levels[hl.cur]; to = hl.levels[hl.order[pos + 1]];
      text = lvName(from) + ' stalled \u2192 ' + lvName(to);
      hlApply(to.i);
      capSet(to.p);
    } else {
      var vs = c.variants, i = c.vIdx;
      if (!vs.length || vs[i].master || i + 1 >= vs.length || vs[i + 1].master) return false;
      from = vs[i]; to = vs[i + 1];
      text = variantHeight(from) + 'p stalled \u2192 ' + variantHeight(to) + 'p';
      capSet(variantHeight(to));
      applyVariant(i + 1, false);
    }
    var line = text + ' (' + reason + ') at ' + fmtTime(isFinite(OV.v.currentTime) ? OV.v.currentTime : 0);
    DOWNS.push(line);
    if (DOWNS.length > 8) DOWNS.shift();
    log('auto-downswitch', line);
    OV.stuck = false;
    OV.osdUntil = now + CFG.osdMs;
    flashOv(text, 5000);
    return true;
  }

  // hls.js bufferStalledError (non-fatal): N within the window means this level is too heavy.
  function hlBufStall() {
    var sw = OV && OV.sw;
    if (!sw || OV.v.paused) return;   // a user pause is not a stall
    var now = Date.now();
    sw.bufStalls.push(now);
    sw.smooth = 0;
    sw.bufStalls = sw.bufStalls.filter(function (t) { return now - t <= CFG.bufStallWinMs; });
    if (sw.bufStalls.length >= CFG.bufStallN) {
      sw.bufStalls = [];
      stepDown(CFG.bufStallN + ' buffer stalls in ' + Math.round(CFG.bufStallWinMs / 1000) + ' s');
    }
  }

  // Called every tick. A stall = the playhead stuck for 4 s with readyState < 3 while playing (the playhead stuck
  // with data buffered is the MSE stall detector's case). Also times smooth playback for the per-host memory.
  // A paused, seeking or scrubbing player is never a stall.
  function swWatch(now) {
    var v = OV.v, sw = OV.sw;
    if (!sw) sw = OV.sw = newSw(now);
    if (v.paused || v.seeking || !OV.played || OV.pendingSeek != null) { sw.t = v.currentTime; sw.at = now; sw.last = now; return; }
    var dt = Math.min(now - sw.last, 1000);
    sw.last = now;
    if (Math.abs(v.currentTime - sw.t) > 0.01) {
      sw.t = v.currentTime; sw.at = now; sw.smooth += dt;
    } else if (v.readyState < 3 && now - sw.at >= CFG.stallStepMs) {
      sw.smooth = 0;
      sw.at = now;
      stepDown('stalled ' + Math.round(CFG.stallStepMs / 1000) + ' s, readyState ' + v.readyState);
      return;
    }
    if (sw.smooth >= CFG.smoothMs && !sw.recorded) {
      sw.recorded = true;
      var cap = capGet(), c = OV.cur, p = 0, top = 0;
      if (c.lvl && OV.hl && OV.hl.cur >= 0) { p = OV.hl.levels[OV.hl.cur].p; top = OV.hl.levels[OV.hl.order[0]].p; }
      else if (!c.lvl && c.variants.length && !c.variants[c.vIdx].master) { p = variantHeight(c.variants[c.vIdx]); top = variantHeight(c.variants[0]); }
      if (cap && p > cap) { capSet(p >= top ? 0 : p); log('level ' + p + 'p played smoothly for ' + Math.round(CFG.smoothMs / 1000) + ' s: host cap ' + (p >= top ? 'removed' : 'raised to ' + p + 'p')); }
    }
  }

  function cycleEngine() {
    if (!OV || !OV.cur || !OV.engine) return;
    var list = engineList(), i = list.indexOf(OV.engCursor || OV.engine);
    if (FP && i === list.length - 1) { fpHandover(); return; }   // past the last in-frame engine: back to the top frame's chain
    var next = list[(i + 1) % list.length];
    OV.engCursor = next;
    if (next === 'hlsjs' && !HLS.ctor) setMsg('Loading hls.js...', true);
    var tok = OV.engTok;
    ENG_AVAIL[next]().then(function (ok) {
      if (!OV || OV.engTok !== tok) return;
      if (!ok) {
        OV.osdUntil = Date.now() + CFG.osdMs;
        setMsg(engLabel(next) + ': ' + ENG_WHY[next]() + '\n(Yellow: next engine)', false);
        setTimeout(function () { if (OV && OV.engTok === tok && !OV.stuck && !OV.v.error) setMsg(''); }, 4000);
        return;
      }
      OV.manual = true;
      OV.auto = false;
      OV.engNote = '';
      var pos = curPos();
      if (pos) OV.resumeAt = pos;
      OV.cur.tried = {};
      launch(next);
    });
  }

  // ---- playlist (episode list) -------------------------------------------------------
  function looksLikeEpisode(t) { return /(серія|серия|епізод|эпизод|episode|\bep\b|\be\d+|^\s*\d+\s*$)/i.test(t || ''); }

  function nextLeaf(leaf, dir) {
    var p = leaf.parent;
    var sibs = p ? p.children : null;
    if (!sibs) return null;
    var allLeaves = sibs.every(function (c) { return !!c.url; });
    var voices = allLeaves && !sibs.some(function (c) { return looksLikeEpisode(c.title); }) && p.parent && looksLikeEpisode(p.title);
    if (!voices) {
      var j = sibs.indexOf(leaf) + dir;
      return sibs[j] && sibs[j].url ? sibs[j] : null;
    }
    var gp = p.parent.children, np = gp[gp.indexOf(p) + dir];
    if (!np || !np.children) return null;
    var same = np.children.filter(function (c) { return c.url && c.title === leaf.title; })[0];
    return same || np.children[Math.min(sibs.indexOf(leaf), np.children.length - 1)] || null;
  }

  function openList() {
    if (!OV || !OV.list) { setMsg('No playlist for this stream', true); setTimeout(function () { if (OV && !OV.v.error && !OV.stuck) setMsg(''); }, 1500); return; }
    var node = OV.root, idx = 0;
    if (OV.leaf && OV.leaf.parent) { node = OV.leaf.parent; idx = node.children.indexOf(OV.leaf); }
    OV.nav = { node: node, idx: Math.max(0, idx) };
    OV.listOpen = true;
    OV.el.querySelector('.list').style.display = 'flex';
    renderList();
  }

  function closeList() {
    if (!OV) return;
    OV.listOpen = false;
    var l = OV.el.querySelector('.list');
    if (l) l.style.display = 'none';
  }

  function renderList() {
    var nav = OV.nav, kids = nav.node.children;
    var crumbs = [], n = nav.node;
    while (n && !n.isRoot) { if (n.title) crumbs.unshift(n.title); n = n.parent; }
    OV.el.querySelector('.lh').textContent = (crumbs.length ? crumbs.join(' / ') : 'Playlist') + '  (' + kids.length + ')';
    var body = OV.el.querySelector('.lb');
    var from = Math.max(0, Math.min(nav.idx - 5, kids.length - 12)), to = Math.min(kids.length, from + 12);
    var html = '';
    for (var i = from; i < to; i++) {
      var k = kids[i];
      html += '<div class="li' + (i === nav.idx ? ' sel' : '') + (k === OV.leaf ? ' now' : '') + (k.children ? ' dir' : '') + '"></div>';
    }
    body.innerHTML = html;
    var rows = body.children;
    for (var r = 0; r < rows.length; r++) rows[r].textContent = kids[from + r].title || '(untitled)';
  }

  function handleListKey(kc) {
    var nav = OV.nav, kids = nav.node.children;
    switch (kc) {
      case K.UP: nav.idx = Math.max(0, nav.idx - 1); break;
      case K.DOWN: nav.idx = Math.min(kids.length - 1, nav.idx + 1); break;
      case K.REW: nav.idx = Math.max(0, nav.idx - 10); break;
      case K.FF: nav.idx = Math.min(kids.length - 1, nav.idx + 10); break;
      case K.LEFT:
      case K.BACK:
      case K.ESC:
        if (nav.node.parent) {
          var up = nav.node.parent;
          nav.idx = Math.max(0, up.children.indexOf(nav.node));
          nav.node = up;
        } else if (OV.cur && OV.cur.chosen) closeList();
        else closePlayer();
        break;
      case K.RIGHT:
      case K.ENTER:
        var k = kids[nav.idx];
        if (!k) break;
        if (k.children) { nav.node = k; nav.idx = 0; } else playLeaf(k);
        break;
      case K.GREEN:
      case K.BLUE:
        closeList();
        return;
    }
    if (OV && OV.listOpen) renderList();
  }

  // ---------------------------------------------------------------------
  // Frame engine
  //
  // Some embeds only allow their own origin to fetch the stream's segments (CORS), so hls.js in
  // the top page cannot play them. The frame engine runs the same player code inside the iframe
  // that owns the stream (where the requests are same-origin), and the top frame makes that iframe
  // cover the whole viewport and forwards the remote's keys to it.
  //
  //   top -> iframe : fp-open, fkey (a key), fp-close
  //   iframe -> top : fp-ack, fp-status (every second), fp-closed (position), fp-fail (hand back)
  // ---------------------------------------------------------------------
  var FRAME_WHY = '';
  var COVER = null;      // { el, undo: [functions], info }
  var FPLAST = null;     // last status of the frame player, for the debug panel

  function postTo(win, msg, origin) {
    msg.tbp = 1;
    try { win.postMessage(msg, origin && origin !== 'null' ? origin : '*'); return true; } catch (e) { return false; }
  }

  function plainTree(nodes) {
    return nodes.map(function (n) {
      var o = { title: n.title };
      if (n.children) o.children = plainTree(n.children);
      else { o.url = n.url; o.id = n.id == null ? null : n.id; }
      return o;
    });
  }

  function leafPath(leaf) {
    var path = [], n = leaf;
    while (n && n.parent) { path.unshift(n.parent.children.indexOf(n)); n = n.parent; }
    return path;
  }

  function leafAt(tree, path) {
    var nodes = tree, n = null;
    if (!Array.isArray(path)) return null;
    for (var i = 0; i < path.length; i++) {
      n = nodes && nodes[path[i]];
      if (!n) return null;
      nodes = n.children;
    }
    return n && n.url ? n : null;
  }

  function iframeOf(win) {
    var els = D.querySelectorAll('iframe,frame');
    for (var i = 0; i < els.length; i++) { try { if (els[i].contentWindow === win) return els[i]; } catch (e) {} }
    return null;
  }

  // The iframe element (a direct child of this document) that reported the stream.
  function frameTarget(it) {
    FRAME_WHY = '';
    if (!IS_TOP) { FRAME_WHY = 'only the top frame starts it'; return null; }
    if (!it || !it.srcs || !it.srcs.length) { FRAME_WHY = 'the stream was found in the top page, not in an injected iframe'; return null; }
    var host = '';
    try { host = new URL(it.url).hostname; } catch (e) {}
    var best = null, bs = -1, nested = 0, gone = 0;
    for (var i = 0; i < it.srcs.length; i++) {
      var s = it.srcs[i], direct = false;
      try { direct = s.win.parent === G && s.win !== G; } catch (e) {}
      if (!direct) { nested++; continue; }
      var el = iframeOf(s.win);
      if (!el) { gone++; continue; }
      var sh = '';
      try { sh = new URL(s.origin).hostname; } catch (e) {}
      // the iframe whose origin matches the stream host (embed on x.vip, segments on y.x.vip) wins
      var score = 1 + (sh && host && (host === sh || host.slice(-(sh.length + 1)) === '.' + sh) ? 2 : 0);
      if (score > bs) { bs = score; best = { el: el, win: s.win, origin: s.origin }; }
    }
    if (!best) FRAME_WHY = nested ? 'the player iframe is nested inside another iframe' : gone ? 'the player iframe is no longer in the page' : 'no player iframe found';
    return best;
  }

  function setImp(node, prop, val, undo) {
    var st = node.style, v = st.getPropertyValue(prop), p = st.getPropertyPriority(prop);
    undo.push(function () { if (v) st.setProperty(prop, v, p); else st.removeProperty(prop); });
    st.setProperty(prop, val, 'important');
  }

  var COVER_PROPS = [['position', 'fixed'], ['left', '0'], ['top', '0'], ['right', 'auto'], ['bottom', 'auto'], ['width', '100vw'], ['height', '100vh'],
    ['min-width', '0'], ['min-height', '0'], ['max-width', 'none'], ['max-height', 'none'], ['margin', '0'], ['border', '0'], ['float', 'none'],
    ['z-index', '2147483646'], ['display', 'block'], ['visibility', 'visible'], ['opacity', '1'], ['transform', 'none'], ['pointer-events', 'auto']];

  // Makes the iframe element fill the viewport. Original inline styles are restored by uncoverFrame().
  function coverFrame(el) {
    uncoverFrame();
    var undo = [], a, cs, i;
    for (i = 0; i < COVER_PROPS.length; i++) setImp(el, COVER_PROPS[i][0], COVER_PROPS[i][1], undo);
    // An ancestor with transform / filter / contain becomes the containing block of position:fixed and a stacking
    // context: neutralise those, otherwise the iframe would not reach the viewport or stay below page chrome.
    for (a = el.parentElement; a && a.nodeType === 1; a = a.parentElement) {
      try {
        cs = G.getComputedStyle(a);
        if (cs.transform && cs.transform !== 'none') setImp(a, 'transform', 'none', undo);
        if (cs.filter && cs.filter !== 'none') setImp(a, 'filter', 'none', undo);
        if (cs.perspective && cs.perspective !== 'none') setImp(a, 'perspective', 'none', undo);
        if (cs.backdropFilter && cs.backdropFilter !== 'none') setImp(a, 'backdrop-filter', 'none', undo);
        if (cs.clipPath && cs.clipPath !== 'none') setImp(a, 'clip-path', 'none', undo);
        if (cs.contain && /paint|layout|strict|content/.test(cs.contain)) setImp(a, 'contain', 'none', undo);
        if (cs.willChange && /transform|filter|perspective|opacity/.test(cs.willChange)) setImp(a, 'will-change', 'auto', undo);
        if (cs.opacity && cs.opacity !== '1') setImp(a, 'opacity', '1', undo);
        if (cs.isolation === 'isolate') setImp(a, 'isolation', 'auto', undo);
        if (cs.position !== 'static' && cs.zIndex !== 'auto') setImp(a, 'z-index', '2147483645', undo);
      } catch (e) {}
    }
    COVER = { el: el, undo: undo, info: '' };
    try { el.focus(); } catch (e) {}
    try { el.contentWindow.focus(); } catch (e) {}
    // verify: the rectangle matches the viewport and nothing of the page is drawn above the iframe
    try {
      var r = el.getBoundingClientRect(), hit = D.elementFromPoint(Math.floor(G.innerWidth / 2), Math.floor(G.innerHeight / 2));
      COVER.info = Math.round(r.width) + 'x' + Math.round(r.height) + '+' + Math.round(r.left) + ',' + Math.round(r.top) +
        ' viewport ' + G.innerWidth + 'x' + G.innerHeight + ' top-hit=' + (hit === el ? 'iframe' : hit ? hit.tagName : 'none');
      log('frame cover', COVER.info);
    } catch (e) {}
  }

  function uncoverFrame() {
    var c = COVER;
    COVER = null;
    if (!c) return;
    for (var i = c.undo.length - 1; i >= 0; i--) { try { c.undo[i](); } catch (e) {} }
    try { G.focus(); } catch (e) {}
  }

  // ---- top frame side ----
  function frameStart(tok) {
    var t = frameTarget(OV.item);
    if (!t) { engineFail('frame', ENG_WHY.frame(), tok, true, 'unavailable'); return; }
    coverFrame(t.el);
    var fp = OV.fp = { id: 'fp' + tok + Math.random().toString(36).slice(2, 6), tok: tok, win: t.win, el: t.el, origin: t.origin, href: '',
      acked: false, st: null, lastAt: Date.now(), posAt: 0, confirmed: false, closing: false, timer: null };
    var sub = lsGet('feng', {})[loc.hostname];
    postTo(t.win, {
      type: 'fp-open', id: fp.id, url: OV.cur.url, title: itemTitle(OV.item),
      list: OV.list ? plainTree(OV.list) : null, leafPath: OV.leaf ? leafPath(OV.leaf) : null,
      engine: sub === 'native' ? 'native' : 'hlsjs', auto: true, quality: SETTINGS.quality,
      start: OV.resumeAt || 0, startAt: OV.resumeAt ? OV.resumeRecAt : 0, startKey: OV.cur.key
    }, t.origin);
    setMsg('Opening the player inside the video frame (' + t.origin + ')...', true);
    fp.timer = setTimeout(function () {
      if (OV && OV.engTok === tok && OV.fp === fp && !fp.acked) {
        engineFail('frame', 'the iframe (' + t.origin + ') did not answer within ' + Math.round(CFG.frameAckMs / 1000) +
          ' s: module script not injected there?', tok, true, 'no answer');
      }
    }, CFG.frameAckMs);
  }

  // Called from stopEngine(): the iframe goes back to its normal place and its player is closed.
  function frameStop() {
    var fp = OV && OV.fp;
    if (!fp) return;
    OV.fp = null;
    clearTimeout(fp.timer);
    if (fp.st) {
      FPLAST = { st: fp.st, origin: fp.origin };
      var ls = fp.st;
      if (!fp.closing && ls.key && ls.t > 0 && ls.played && !ls.rp) posSave(ls.key, ls.t, ls.d, ls.title, false, ls.at);
    }
    if (!fp.closing) postTo(fp.win, { type: 'fp-close', id: fp.id }, fp.origin);
    uncoverFrame();
  }

  function frameTick(now) {
    var fp = OV.fp;
    if (fp && fp.acked && now - fp.lastAt > CFG.frameDeadMs) {
      engineFail('frame', 'the iframe stopped reporting for ' + Math.round((now - fp.lastAt) / 1000) + ' s', fp.tok, false, 'frame died');
    }
  }

  // Remote keys reach the top document (or the iframe, when it has focus). Top forwards them to the player.
  function frameKey(e, kc) {
    var fp = OV.fp, rep = !!e.repeat;
    if (!fp || !fp.acked || Date.now() - fp.lastAt > CFG.frameDeadMs) {
      if ((kc === K.BACK || kc === K.ESC || kc === K.STOP) && !rep) closePlayer();   // iframe not reachable: Back cancels
      return;
    }
    postTo(fp.win, { type: 'fkey', id: fp.id, keyCode: kc, repeat: rep }, fp.origin);
  }

  function frameMessage(m, e) {
    var fp = OV && OV.fp;
    if (!fp || !e || e.source !== fp.win || m.id !== fp.id) return;
    var now = Date.now();
    fp.lastAt = now;
    if (m.type === 'fp-ack') { fp.acked = true; setMsg(''); log('frame engine: the iframe took over the player'); return; }
    if (m.type === 'fp-status') {
      var st = m.st || {};
      if (!fp.acked) { fp.acked = true; setMsg(''); }
      fp.st = st;
      fp.href = m.frame || fp.href;
      if (st.results && typeof st.results === 'object') RES.fmap = st.results;
      if (st.played && !OV.played) OV.played = true;
      if (st.confirmed && !fp.confirmed) {
        fp.confirmed = true;
        var eng = lsGet('eng', {}), feng = lsGet('feng', {});
        eng[loc.hostname] = 'frame';
        if (st.engine) feng[loc.hostname] = st.engine;
        lsSet('eng', eng);
        lsSet('feng', feng);
        log('engine remembered: frame /', st.engine);
      }
      if (st.key && st.t > 0 && st.played && !st.rp && (st.force || now - fp.posAt > CFG.saveEveryMs)) { fp.posAt = now; posSave(st.key, st.t, st.d, st.title, false, st.at); }
      // The player moved to another episode by itself: keep this side's notion of "current" in step.
      if (st.leaf && OV.list) {
        var lf = leafAt(OV.list, st.leaf);
        if (lf && lf !== OV.leaf) {
          OV.leaf = lf;
          OV.cur.url = OV.cur.master = lf.url;
          OV.cur.title = leafTitle(lf);
          OV.cur.key = posKey(lf.url);
          OV.cur.chosen = null;
          OV.cur.resolved = false;
          OV.cur.variants = [];
          var last = lsGet('last', {});
          last[listKey(OV.list)] = streamKey(lf.url);
          lsSet('last', last);
        }
      }
      return;
    }
    if (m.type === 'fp-quality') {   // Green inside the frame player: the choice becomes the default
      if (QUALITY_OPTS.indexOf(m.q) >= 0) { SETTINGS.quality = m.q; saveSettings(); log('default quality ->', m.q, '(from the frame player)'); }
      return;
    }
    if (m.type === 'fp-closed') {
      fp.closing = true;
      if (m.key && m.t > 0 && m.played) posSave(m.key, m.t, m.d, m.title, false, m.at);
      if (m.results && typeof m.results === 'object') RES.fmap = m.results;
      log('frame engine: the player in the iframe was closed');
      closePlayer();
      return;
    }
    if (m.type === 'fp-fail') {
      fp.closing = true;   // the iframe already closed its player
      if (m.results && typeof m.results === 'object') RES.fmap = m.results;
      if (m.manual) { OV.manual = true; OV.auto = false; }
      engineFail('frame', String(m.reason || 'frame player failed'), fp.tok, true, m.manual ? 'switched' : null);
    }
  }

  // ---- iframe side ----
  function fpOpen(m, e) {
    if (typeof m.url !== 'string' || !/^https?:\/\//i.test(m.url) || typeof m.id !== 'string') return;
    if (OV) { if (FP) FP.exit = { kind: 'closed', byTop: true }; closePlayer(); }
    FP = null;
    FP = {
      id: m.id, title: String(m.title || '').slice(0, 200), engines: m.engine === 'native' ? ['native', 'hlsjs'] : ['hlsjs', 'native'],
      auto: m.auto !== false, quality: typeof m.quality === 'string' ? m.quality : 'best',
      start: +m.start > 0 ? +m.start : 0, startAt: +m.startAt > 0 ? +m.startAt : 0, startKey: String(m.startKey || ''), timer: null, exit: null, released: false
    };
    sendTop({ type: 'fp-ack', id: FP.id });
    log('frame player requested by the top frame', m.url);
    try {
      var tree = Array.isArray(m.list) && m.list.length ? m.list : null;
      var it = { url: m.url, alt: [], list: tree, root: null, start: null, hint: null, ts: Date.now() };
      if (tree) { it.root = { title: '', children: tree, parent: null, isRoot: true }; linkTree(tree, it.root); }
      openPlayer(it, tree ? leafAt(tree, m.leafPath) : null);
    } catch (x) { err('frame player', x); }
    if (!OV) {
      var id = FP.id;
      FP = null;
      sendTop({ type: 'fp-fail', id: id, reason: 'the iframe could not create the player' + (ERRS.length ? ': ' + ERRS[ERRS.length - 1] : ''), results: RES.map });
      return;
    }
    FP.timer = setInterval(function () { fpReport(false); }, CFG.frameStatusMs);
    fpReport(false);
  }

  function fpKey(e, kc) {
    if (kc === K.RED || kc === K.ZERO) {   // the debug panel lives in the top frame
      swallow(e);
      if (!e.repeat) sendTop({ type: 'key', keyCode: K.RED, repeat: false });
      return;
    }
    overlayKey(e, kc);
  }

  function fpReport(force) {
    if (!FP || !OV) return;
    var v = OV.v, cur = OV.cur, st = {};
    st.at = Date.now();
    st.force = !!force;
    st.rp = OV.resumeAt > 0 || !!(cur && cur.cleared);   // resume pending / episode cleared: the top frame must not save this position
    st.title = cur ? cur.title : '';
    st.pd = posDebug();
    st.engine = OV.engine;
    st.auto = !!OV.auto;
    st.played = !!OV.played;
    st.confirmed = !!OV.confirmed;
    st.t = isFinite(v.currentTime) ? Math.round(v.currentTime * 10) / 10 : 0;
    st.d = isFinite(v.duration) ? Math.floor(v.duration) : 0;
    st.paused = !!v.paused;
    st.rs = v.readyState;
    st.w = v.videoWidth || 0;
    st.h = v.videoHeight || 0;
    try { var qd = v.getVideoPlaybackQuality && v.getVideoPlaybackQuality(); if (qd) { st.dec = qd.totalVideoFrames; st.drop = qd.droppedVideoFrames; } } catch (x) {}
    st.err = v.error ? v.error.code : 0;
    st.key = cur ? cur.key : '';
    st.leaf = OV.leaf ? leafPath(OV.leaf) : null;
    st.ql = qualityText();
    st.qd = qualityDebug();
    st.src = cur ? (cur.chosen || cur.url) : '';
    st.note = cur ? cur.note : '';
    var mg = OV.el.querySelector('.msg');
    st.msg = mg && mg.style.display !== 'none' ? mg.textContent.slice(0, 220) : '';
    st.stuck = !!OV.stuck;
    st.hls = HLS.state;
    st.results = RES.map;
    st.log = LOG.slice(-4).map(function (x) { return x.slice(0, 150); });
    sendTop({ type: 'fp-status', id: FP.id, st: st });
  }

  // Once our player runs, the site's own player in this iframe is silenced for good: no decoder is held,
  // no second hls.js keeps fetching. (Until then it is only paused, muted and hidden.)
  function fpReleasePage() {
    if (!FP || FP.released) return;
    FP.released = true;
    var els, n = 0;
    try { els = D.querySelectorAll('video,audio'); } catch (e) { return; }
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      try {
        el.pause();
        el.muted = true;
        if (el.getAttribute('src') || el.currentSrc) { el.removeAttribute('src'); el.load(); n++; }
      } catch (e) {}
    }
    log('frame player: released ' + n + ' media element(s) of the page player');
  }

  // Auto mode and every in-frame engine failed: hand the stream back to the top frame's next engine.
  function fpGiveUp(why) {
    if (!FP) return;
    FP.exit = { kind: 'fail', reason: 'in-frame engines failed: ' + why };
    closePlayer();
  }

  function fpHandover() {
    if (!FP) return;
    FP.exit = { kind: 'fail', reason: 'switched by the user to the top frame engines', manual: true };
    closePlayer();
  }

  // The player is gone: tell the top frame (position for resume, or "failed" so it can try its next engine).
  function fpDone(info) {
    var fp = FP;
    FP = null;
    if (!fp) return;
    clearInterval(fp.timer);
    var ex = fp.exit || { kind: 'closed' };
    if (ex.byTop) return;
    var msg = {
      id: fp.id, key: info && info.key || '', t: info && isFinite(info.t) ? info.t : 0, d: info && isFinite(info.d) ? info.d : 0, results: RES.map,
      played: !!(info && info.played), title: info && info.title || '', at: Date.now()
    };
    if (ex.kind === 'fail') { msg.type = 'fp-fail'; msg.reason = ex.reason; msg.manual = !!ex.manual; } else msg.type = 'fp-closed';
    sendTop(msg);
  }

  // ---------------------------------------------------------------------
  // Test streams (Yellow menu): does native HLS / hls.js (MSE) work at all in this webview?
  // Plays a public, CORS-enabled test stream in the top page, first natively, then through hls.js.
  // ---------------------------------------------------------------------
  var TEST = { running: false, id: 0, res: {}, order: [], abort: null, box: null, at: 0 };

  function testSet(k, text) {
    if (!(k in TEST.res)) TEST.order.push(k);
    TEST.res[k] = text;
    renderDebug();
  }

  function testPlay(mode, id) {
    return new Promise(function (resolve) {
      var box = TEST.box, old = box.querySelector('video'), cap = box.querySelector('div'), v = D.createElement('video');
      v.setAttribute('playsinline', '');
      box.replaceChild(v, old);
      ownVideo = v;
      var url = CFG.testUrl, h = null, done = false, t0 = Date.now(), lastT = -1, lastAt = t0, moved = 0;
      var recovered = false, stallT = -1, mutedNote = '', iv = null;
      var finish = function (txt) {
        if (done) return;
        done = true;
        clearInterval(iv);
        if (h) { try { h.destroy(); } catch (e) {} ownActive = false; }
        try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) {}
        resolve(txt);
      };
      TEST.abort = function () { finish('aborted (Back)'); };
      var dec = function () {
        try { var qd = v.getVideoPlaybackQuality && v.getVideoPlaybackQuality(); if (qd) return qd.totalVideoFrames + '/' + qd.droppedVideoFrames; } catch (e) {}
        return '?';
      };
      v.addEventListener('error', function () {
        var e = v.error;
        if (e && (mode === 'native' || h)) finish('error ' + e.code + ' ' + (MEDIA_ERR[e.code] || '') + (e.message ? ' (' + e.message + ')' : ''));
      });
      var go = function () {
        var p;
        try { p = v.play(); } catch (e) { p = null; }
        if (p && p.catch) p.catch(function (e) {
          if (done) return;
          if (e && e.name === 'NotAllowedError') { v.muted = true; mutedNote = ' (muted: autoplay policy)'; try { v.play().catch(function () {}); } catch (x) {} }
          else if (!e || e.name !== 'AbortError') log('test play() rejected', String(e));
        });
      };
      iv = setInterval(function () {
        if (id !== TEST.id) { finish('aborted'); return; }
        var now = Date.now(), t = v.currentTime;
        cap.textContent = (mode === 'native' ? 'native' : 'hls.js') + '   t=' + t.toFixed(1) + '  readyState ' + v.readyState + '  ' + v.videoWidth + 'x' + v.videoHeight;
        if (!v.paused && !v.seeking && v.readyState >= 2) {
          if (Math.abs(t - lastT) > 0.01) { if (lastT >= 0 && t > lastT) moved++; lastT = t; lastAt = now; }
        } else lastAt = now;
        if (t >= 6 && moved >= 4) {
          finish('plays: ' + v.videoWidth + 'x' + v.videoHeight + ', t=' + t.toFixed(1) + ' s, frames decoded/dropped ' + dec() +
            (recovered && stallT >= 0 ? ', after stall@' + stallT.toFixed(1) + ' + recoverMediaError()' : '') + mutedNote);
        } else if (!v.paused && v.readyState >= 3 && now - lastAt >= CFG.mseStallMs) {
          if (mode === 'hlsjs' && h && !recovered) {
            recovered = true;
            stallT = t;
            log('test: MSE stall at ' + t.toFixed(2) + ', trying recoverMediaError()');
            hlsRecover(h, function () { return v; }, function () { return !done; });
            lastAt = now;
          } else {
            finish('stall@' + t.toFixed(1) + (recovered ? ' (recoverMediaError() did not help)' : '') + ', readyState ' + v.readyState +
              ', buffered to ' + bufferedEnd(v).toFixed(1) + ' s, frames decoded/dropped ' + dec());
          }
        } else if (now - t0 > 20000) {
          finish('no progress after 20 s (t=' + t.toFixed(1) + ', readyState ' + v.readyState + ', networkState ' + v.networkState + ')' + mutedNote);
        }
      }, 250);
      ownUrls[url] = 1;
      if (mode === 'native') {
        selfSet = true;
        try { v.src = url; } finally { selfSet = false; }
        try { v.load(); } catch (e) {}
        go();
      } else {
        loadHls().then(function (Hls) {
          if (done) return;
          if (!Hls.isSupported()) { finish('MediaSource / MSE not supported'); return; }
          ownActive = true;
          h = new Hls(hlsConfig());
          h.on(Hls.Events.ERROR, function (ev, d) {
            if (done || !d) return;
            if (!d.fatal) { log('test hls.js non-fatal', d.details); return; }
            if (d.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) {
              recovered = true;
              stallT = v.currentTime;
              hlsRecover(h, function () { return v; }, function () { return !done; });
              return;
            }
            finish('hls.js ' + d.type + ' / ' + d.details + (d.response && d.response.code ? ' HTTP ' + d.response.code : ''));
          });
          h.on(Hls.Events.MANIFEST_PARSED, go);
          h.attachMedia(v);
          h.loadSource(url);
          go();
        }, function (e) { finish('hls.js failed to load: ' + errText(e)); });
      }
    });
  }

  function runTest() {
    if (TEST.running || OV || !ensureHost()) return;
    var id = ++TEST.id;
    TEST.running = true;
    TEST.res = {};
    TEST.order = [];
    TEST.at = Date.now();
    var box = D.createElement('div');
    box.className = 'tbox';
    box.innerHTML = '<video playsinline></video><div></div>';
    UI.root.appendChild(box);
    TEST.box = box;
    hideToast();
    curHide();
    badgeHide();
    setQuiet(true);
    if (!dbgOn) toggleDebug();
    log('test streams: start', CFG.testUrl);
    var finish = function () {
      TEST.running = false;
      TEST.abort = null;
      try { box.parentNode.removeChild(box); } catch (e) {}
      TEST.box = null;
      ownVideo = null;
      setQuiet(false);
      curShow();
      badgeShow(false);
      lsSet('test', { at: Date.now(), res: TEST.res, order: TEST.order });
      log('test streams: done', JSON.stringify(TEST.res).slice(0, 300));
      renderDebug();
    };
    var steps = [['native', 'native'], ['hls.js', 'hlsjs']];
    (function next(i) {
      if (id !== TEST.id) return;
      if (i >= steps.length || !TEST.running || (TEST.res.native && /^aborted/.test(TEST.res.native))) { finish(); return; }
      testSet(steps[i][0], 'running...');
      testPlay(steps[i][1], id).then(function (txt) { if (id !== TEST.id) return; testSet(steps[i][0], txt); next(i + 1); });
    })(0);
  }

  // ---------------------------------------------------------------------
  // Debug panel (Red key / "0")
  // ---------------------------------------------------------------------
  var dbgOn = false, dbgTimer = null;

  function toggleDebug() {
    if (!ensureHost()) return;
    dbgOn = !dbgOn;
    UI.dbg.style.display = dbgOn ? 'block' : 'none';
    if (dbgOn) { renderDebug(); dbgTimer = setInterval(renderDebug, 1000); }
    else { clearInterval(dbgTimer); dbgTimer = null; }
  }

  var DBG_CACHE = null;

  function tryStr(fn) { try { var v = fn(); return v == null ? '?' : String(v); } catch (e) { return 'n/a'; } }

  // Static capability facts: computed once per page, they do not change.
  function dbgCaps() {
    if (DBG_CACHE) return DBG_CACHE;
    var c = {}, vv = null;
    try { vv = D.createElement('video'); } catch (e) {}
    var cp = function (t) { return vv ? (vv.canPlayType(t) || '-') : 'n/a'; };
    c.play = 'hls(apple)=' + cp('application/vnd.apple.mpegurl') + ' x-mpegURL=' + cp('application/x-mpegURL') +
      ' mp2t=' + cp('video/mp2t') + ' 640028=' + cp('video/mp4; codecs="avc1.640028"') + ' 64001f=' + cp('video/mp4; codecs="avc1.64001f"');
    var ms = function (t) { return tryStr(function () { return G.MediaSource ? G.MediaSource.isTypeSupported(t) : 'no MediaSource'; }); };
    c.mse = 'avc1.640028=' + ms('video/mp4; codecs="avc1.640028"') + ' avc1.64001f+aac=' + ms('video/mp4; codecs="avc1.64001f,mp4a.40.2"');
    DBG_CACHE = c;
    return c;
  }

  function renderDebug() {
    if (!dbgOn || !UI.dbg) return;
    var L = [], c = dbgCaps();
    var cut = function (x, n) { x = String(x); return x.length > n ? x.slice(0, n - 1) + '~' : x; };
    L.push('TV Player ' + TBP_VERSION + '  mode=' + MODE + '  ' + loc.host + '  bookmarks: ' + BM.mode);
    L.push('UA: ' + navigator.userAgent);
    var wa = tryStr(function () { return typeof G.webapis; }), tz = tryStr(function () { return typeof G.tizen; });
    L.push('webapis=' + wa + ' avplay=' + (avpApi() ? 'yes' : 'no') + ' tizen=' + tz + (avpApi() ? '' : '   (AVPlay not reachable from a site-mod page; not used)'));
    if (wa !== 'undefined') {
      L.push('productinfo: model=' + tryStr(function () { return G.webapis.productinfo.getModel(); }) +
        ' real=' + tryStr(function () { return G.webapis.productinfo.getRealModel(); }) +
        ' fw=' + tryStr(function () { return G.webapis.productinfo.getFirmware(); }));
    }
    L.push('canPlayType: ' + c.play);
    L.push('MSE: ' + c.mse + '   hls.js: ' + HLS.state);
    var fr = Object.keys(S.frames);
    L.push('frames injected: ' + fr.length + ' / iframes in page: ' + D.querySelectorAll('iframe').length + '   ' +
      fr.map(function (id) { return S.frames[id].href.replace(/^https?:\/\//, '').slice(0, 26); }).slice(0, 5).join(' | '));
    L.push('streams: ' + S.items.length);
    S.items.slice(-3).forEach(function (it, i) {
      L.push(' #' + i + (it === S.cur ? '*' : ' ') + cut(it.url || '-', 105) + (it.list ? ' [list ' + countLeaves(it.list) + ']' : '') + (it.alt.length ? ' +' + it.alt.length + ' alt' : ''));
    });
    var rl = resultsLine();
    L.push('engines (this stream): ' + (rl || '-'));
    if (OV) {
      var v = OV.v, cur = OV.cur;
      var fs = OV.engine === 'frame' && OV.fp ? OV.fp.st : null;
      if (OV.engine === 'frame') {
        var fp = OV.fp;
        L.push('PLAYER engine=frame' + (fs && fs.engine ? '>' + ENG_LABEL[fs.engine] : '') + (OV.auto ? '(auto)' : '(manual)') + ' iframe=' + (fp ? fp.origin + (fp.acked ? ' acked' : ' NOT acked yet') +
          ' status ' + Math.round((Date.now() - fp.lastAt) / 100) / 10 + 's ago' : 'gone') + (fs ? ' played=' + fs.played : ''));
        if (COVER) L.push(' cover: ' + COVER.info);
        if (fs) {
          L.push(' src: ' + cut(fs.src || '-', 140));
          L.push(' ' + fs.w + 'x' + fs.h + ' readyState=' + fs.rs + ' t=' + fmtTime(fs.t) + '/' + (fs.d ? fmtTime(fs.d) : '?') + ' paused=' + fs.paused +
            ' quality=' + fs.ql + (fs.dec != null ? ' decoded=' + fs.dec + ' dropped=' + fs.drop : '') + (fs.err ? ' ERROR code ' + fs.err : ''));
          (fs.qd || []).forEach(function (x) { L.push(' ' + cut(x, 170)); });
          if (fs.pd) L.push(' frame: ' + cut(fs.pd, 170));
          L.push(' top: ' + cut(posDebug(), 170));
          if (fs.msg) L.push(' frame msg: ' + cut(fs.msg.replace(/\s+/g, ' '), 150));
          (fs.log || []).slice(-3).forEach(function (x) { L.push(' frame log: ' + cut(x, 140)); });
        }
      } else {
        L.push('PLAYER engine=' + (OV.engine ? engLabel(OV.engine) : '-') + (OV.auto ? '(auto)' : '(manual)') +
          ' quality=' + qualityText() + ' played=' + OV.played + ' ' + (cur ? cut(cur.note, 40) : ''));
        qualityDebug().forEach(function (x) { L.push(' ' + cut(x, 170)); });
        L.push(' ' + cut(posDebug(), 170));
        L.push(' src: ' + cut((cur && cur.chosen) || '-', 140));
        L.push(' ' + (v.videoWidth || 0) + 'x' + (v.videoHeight || 0) + ' readyState=' + v.readyState + ' t=' + fmtTime(v.currentTime) + '/' +
          (isFinite(v.duration) ? fmtTime(v.duration) : '?') + ' paused=' + v.paused + ' networkState=' + v.networkState);
        try { var qd = v.getVideoPlaybackQuality && v.getVideoPlaybackQuality(); if (qd) L.push(' decoded=' + qd.totalVideoFrames + ' dropped=' + qd.droppedVideoFrames); } catch (e) {}
        if (v.error) L.push(' ERROR code ' + v.error.code + ' ' + cut(v.error.message || '', 100));
      }
    } else if (FPLAST && FPLAST.st && FPLAST.st.log) {
      L.push('last frame player (' + FPLAST.origin + '): ' + cut(FPLAST.st.log[FPLAST.st.log.length - 1] || '', 120));
    }
    var tl = TEST.order.length ? TEST : lsGet('test', null);
    if (tl && tl.order && tl.order.length) {
      var res = tl.res || {};
      L.push('TEST STREAMS' + (TEST.running ? ' (running, Back aborts)' : TEST.order.length ? '' : ' (last run ' + new Date(tl.at).toLocaleString() + ')') + '  ' + cut(CFG.testUrl.replace(/^https:\/\//, ''), 50));
      tl.order.forEach(function (k) { L.push(' ' + k + ': ' + cut(res[k] || '', 150)); });
    }
    if (KEYS_SEEN.length) L.push('keys: ' + KEYS_SEEN.slice(-12).join(' '));
    var errs = ERRS.concat(S.frameErrs).slice(-7);
    L.push('errors (' + errs.length + '):' + (errs.length ? '' : ' none'));
    errs.forEach(function (x) { L.push(' ! ' + cut(x, 150)); });
    if (PAGE_ERRS.n) {
      L.push('page script errors (not ours): ' + PAGE_ERRS.n);
      PAGE_ERRS.list.slice(-3).forEach(function (x) { L.push(' ~ ' + cut(x, 160)); });
    }
    L.push('log:');
    LOG.slice(-6).forEach(function (x) { L.push(' ' + cut(x, 150)); });
    UI.dbg.textContent = L.join('\n');
  }

  dbgDirty = function () { if (dbgOn && IS_TOP) { /* refreshed by timer */ } };

  // ---------------------------------------------------------------------
  // D-pad spatial navigation (top frame, overlay closed)
  // ---------------------------------------------------------------------
  var NAV = { el: null, cache: null, cacheAt: 0, dirty: true, mo: null };

  var CAND_SEL = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[tabindex],[role=button],[role=link],[role=menuitem],[role=tab],[role=option],[role=checkbox],[role=radio],[role=switch],[onclick],[contenteditable=""],[contenteditable=true]';
  var PTR_SEL = 'li,div,span,img,td,p,h1,h2,h3,h4,h5,h6,i,figure,article,section';

  var navStyled = false;
  function ensureNavStyle() {
    if (navStyled) return;
    navStyled = true;
    addStyle(D, '[data-tbp-focus]{outline:4px solid #ffb300!important;outline-offset:3px!important;box-shadow:0 0 0 7px rgba(255,179,0,.35)!important;}', 'tbp-nav-style');
  }

  function isTextInput(el) {
    if (!el || el.nodeType !== 1) return false;
    var t = el.tagName;
    if (t === 'TEXTAREA') return true;
    if (el.isContentEditable) return true;
    if (t !== 'INPUT') return false;
    return !/^(button|submit|reset|checkbox|radio|image|file|color|range)$/i.test(el.type || 'text');
  }

  function isEditing() {
    var a = D.activeElement;
    return !!a && (isTextInput(a) || a.tagName === 'SELECT');
  }

  function navCandidates() {
    var now = Date.now();
    if (NAV.cache && !NAV.dirty && now - NAV.cacheAt < 4000) return NAV.cache;
    if (NAV.cache && now - NAV.cacheAt < 500) return NAV.cache;
    var t0 = now, out = [], seen = new Set(), i, el, list;
    list = D.querySelectorAll(CAND_SEL);
    for (i = 0; i < list.length; i++) {
      el = list[i];
      if (el.disabled || (el.hasAttribute('tabindex') && el.tabIndex < 0)) continue;
      seen.add(el);
      out.push(el);
    }
    list = D.querySelectorAll(PTR_SEL);
    var n = Math.min(list.length, CFG.maxCandidates);
    for (i = 0; i < n; i++) {
      el = list[i];
      if (seen.has(el)) continue;
      var r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) continue;
      if (G.getComputedStyle(el).cursor !== 'pointer') continue;
      var par = el.parentElement;
      if (par && G.getComputedStyle(par).cursor === 'pointer') continue;
      if (el.querySelector(CAND_SEL)) continue;
      out.push(el);
      if (Date.now() - t0 > 150) break;
    }
    NAV.cache = out;
    NAV.cacheAt = Date.now();
    NAV.dirty = false;
    return out;
  }

  function startNavObserver() {
    try {
      NAV.mo = new G.MutationObserver(function () { NAV.dirty = true; });
      NAV.mo.observe(D.documentElement, { childList: true, subtree: true });
    } catch (e) {}
  }

  function rectOf(el) {
    var r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return null;
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2 };
  }

  function rangeGap(a1, a2, b1, b2) {
    if (b1 >= a2) return b1 - a2;
    if (a1 >= b2) return a1 - b2;
    return 0;
  }

  // Returns a score (lower = better) or -1 when c is not in direction dir.
  function navScore(f, c, dir) {
    var gap, orth, axis, off;
    if (dir === K.RIGHT) { axis = c.cx - f.cx; if (axis <= 2) return -1; gap = c.left - f.right; orth = rangeGap(f.top, f.bottom, c.top, c.bottom); off = Math.abs(c.cy - f.cy); }
    else if (dir === K.LEFT) { axis = f.cx - c.cx; if (axis <= 2) return -1; gap = f.left - c.right; orth = rangeGap(f.top, f.bottom, c.top, c.bottom); off = Math.abs(c.cy - f.cy); }
    else if (dir === K.DOWN) { axis = c.cy - f.cy; if (axis <= 2) return -1; gap = c.top - f.bottom; orth = rangeGap(f.left, f.right, c.left, c.right); off = Math.abs(c.cx - f.cx); }
    else { axis = f.cy - c.cy; if (axis <= 2) return -1; gap = f.top - c.bottom; orth = rangeGap(f.left, f.right, c.left, c.right); off = Math.abs(c.cx - f.cx); }
    if (gap < 0) gap = 0;
    return gap + axis * 0.25 + orth * 4 + off * 0.35;
  }

  function usable(el, r) {
    try {
      var cs = G.getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.opacity === '0' || cs.display === 'none') return false;
      var vw = G.innerWidth, vh = G.innerHeight;
      if (r.cx >= 0 && r.cx < vw && r.cy >= 0 && r.cy < vh) {
        var t = D.elementFromPoint(r.cx, r.cy);
        if (t && t !== el && !el.contains(t) && !t.contains(el)) return false;
      }
      return true;
    } catch (e) { return true; }
  }

  function navPickFirst() {
    var list = navCandidates(), best = null, bs = 1e12;
    var vw = G.innerWidth, vh = G.innerHeight;
    for (var i = 0; i < list.length; i++) {
      var r = rectOf(list[i]);
      if (!r || r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
      var s = Math.max(0, r.top) * 2 + Math.max(0, r.left);
      if (s < bs && usable(list[i], r)) { bs = s; best = list[i]; }
    }
    return best;
  }

  function navFind(from, dir) {
    var list = navCandidates(), scored = [];
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el === NAV.el || !el.isConnected) continue;
      var r = rectOf(el);
      if (!r) continue;
      var s = navScore(from, r, dir);
      if (s >= 0) scored.push({ el: el, s: s, r: r });
    }
    scored.sort(function (a, b) { return a.s - b.s; });
    for (var k = 0; k < scored.length && k < 15; k++) {
      if (usable(scored[k].el, scored[k].r)) return scored[k].el;
    }
    return null;
  }

  function fireMouse(el, type, bubbles) {
    try { el.dispatchEvent(new G.MouseEvent(type, { bubbles: bubbles, cancelable: true, view: G })); } catch (e) {}
  }

  function navSet(el) {
    var prev = NAV.el;
    if (prev && prev !== el) {
      prev.removeAttribute('data-tbp-focus');
      if (CFG.hoverSim) { fireMouse(prev, 'mouseout', true); fireMouse(prev, 'mouseleave', false); }
    }
    NAV.el = el;
    ensureNavStyle();
    el.setAttribute('data-tbp-focus', '1');
    var t = el.tagName;
    if (!isTextInput(el) && (t === 'A' || t === 'BUTTON' || t === 'SELECT' || t === 'SUMMARY' || el.hasAttribute('tabindex'))) {
      try { el.focus({ preventScroll: true }); } catch (e) {}
    }
    if (CFG.hoverSim) { fireMouse(el, 'mouseover', true); fireMouse(el, 'mouseenter', false); }
    var r = el.getBoundingClientRect(), vw = G.innerWidth, vh = G.innerHeight, m = 60;
    if (r.top < m || r.bottom > vh - m || r.left < 0 || r.right > vw) {
      try { el.scrollIntoView({ block: (r.top < 0 || r.bottom > vh) ? 'center' : 'nearest', inline: 'nearest' }); } catch (e) { el.scrollIntoView(); }
    }
  }

  function navMove(dir) {
    var cur = NAV.el && NAV.el.isConnected ? NAV.el : null;
    var from = cur ? rectOf(cur) : null;
    if (!cur || !from) {
      if (D.activeElement && D.activeElement !== D.body && D.activeElement !== D.documentElement && !isTextInput(D.activeElement)) {
        cur = D.activeElement;
        from = rectOf(cur);
      }
    }
    if (!cur || !from) {
      var first = navPickFirst();
      if (first) navSet(first);
      return !!first;
    }
    if (NAV.el !== cur) { NAV.el = cur; }
    var next = navFind(from, dir);
    if (next) { navSet(next); return true; }
    if (dir === K.UP || dir === K.DOWN) {
      var before = G.pageYOffset;
      G.scrollBy(0, (dir === K.DOWN ? 1 : -1) * Math.round(G.innerHeight * 0.7));
      return G.pageYOffset !== before;
    }
    return false;
  }

  function navActivate() {
    var el = NAV.el;
    if (!el || !el.isConnected) return false;
    var t = el.tagName;
    if (isTextInput(el) || t === 'SELECT') {
      try { el.focus(); } catch (e) {}
      try { el.click(); } catch (e) {}
      return true;
    }
    if (t === 'A' && el.href && /^_(blank|new)$/i.test(el.target || '') && /^https?:/i.test(el.href)) {
      loc.href = el.href;
      return true;
    }
    if (t === 'A' || t === 'BUTTON' || t === 'INPUT' || t === 'SUMMARY') {
      el.click();
    } else {
      fireMouse(el, 'mousedown', true);
      fireMouse(el, 'mouseup', true);
      el.click();
    }
    NAV.dirty = true;
    return true;
  }

  // ---------------------------------------------------------------------
  // Mouse mode: a virtual pointer moved by the arrow keys (default mode)
  // ---------------------------------------------------------------------
  var PT = { x: -1, y: -1, hold: 0, lastAt: 0, lastDir: 0 };
  var HOVER = { el: null };   // element of THIS document the virtual pointer currently hovers
  var FWD = { frame: null };  // iframe element the pointer was last forwarded to

  function isFrameEl(el) { return !!el && (el.tagName === 'IFRAME' || el.tagName === 'FRAME'); }

  function chainOf(el) {
    var a = [];
    while (el && el.nodeType === 1 && a.length < 40) { a.push(el); el = el.parentElement; }
    return a;
  }

  function mk(type, el, x, y, rel, buttons) {
    var init = {
      bubbles: !/enter$|leave$/.test(type), cancelable: true, composed: true, view: G,
      clientX: x, clientY: y, screenX: x, screenY: y, button: 0, buttons: buttons | 0,
      detail: type === 'click' ? 1 : 0, relatedTarget: rel || null
    };
    var ev;
    try {
      if (/^pointer/.test(type) && G.PointerEvent) {
        init.pointerId = 1; init.pointerType = 'mouse'; init.isPrimary = true;
        ev = new G.PointerEvent(type, init);
      } else ev = new G.MouseEvent(type, init);
      el.dispatchEvent(ev);
    } catch (e) {}
    return ev;
  }

  // Moves the hover state to el (null = pointer left the document), firing the enter/leave pairs.
  function hoverTo(el, x, y) {
    var prev = HOVER.el;
    if (prev === el) return;
    if (prev && !prev.isConnected) prev = null;
    var pc = chainOf(prev), ec = chainOf(el), i;
    if (prev) { mk('pointerout', prev, x, y, el); mk('mouseout', prev, x, y, el); }
    for (i = 0; i < pc.length; i++) if (ec.indexOf(pc[i]) < 0) { mk('pointerleave', pc[i], x, y, el); mk('mouseleave', pc[i], x, y, el); }
    if (el) {
      mk('pointerover', el, x, y, prev); mk('mouseover', el, x, y, prev);
      for (i = ec.length - 1; i >= 0; i--) if (pc.indexOf(ec[i]) < 0) { mk('pointerenter', ec[i], x, y, prev); mk('mouseenter', ec[i], x, y, prev); }
    }
    HOVER.el = el;
  }

  // Translates a point into an iframe's own viewport and posts it to the frame's copy of this script.
  function fwdToFrame(el, op, x, y, extra) {
    try {
      var w = el.contentWindow;
      if (!w) return false;
      var r = el.getBoundingClientRect();
      var sx = el.offsetWidth ? r.width / el.offsetWidth : 1, sy = el.offsetHeight ? r.height / el.offsetHeight : 1;
      var msg = { tbp: 1, type: op, x: (x - r.left) / (sx || 1) - (el.clientLeft || 0), y: (y - r.top) / (sy || 1) - (el.clientTop || 0) };
      if (extra) for (var k in extra) msg[k] = extra[k];
      w.postMessage(msg, '*');
      return true;
    } catch (e) { return false; }
  }

  function fwdLeave() {
    var f = FWD.frame;
    FWD.frame = null;
    if (!f) return;
    try { f.contentWindow.postMessage({ tbp: 1, type: 'leave' }, '*'); } catch (e) {}
  }

  function ptrMove(x, y) {
    var el;
    try { el = D.elementFromPoint(x, y); } catch (e) { return; }
    if (!el) return;
    if (isFrameEl(el)) {
      hoverTo(null, x, y);
      if (FWD.frame && FWD.frame !== el) fwdLeave();
      FWD.frame = el;
      fwdToFrame(el, 'move', x, y);
      return;
    }
    if (FWD.frame) fwdLeave();
    hoverTo(el, x, y);
    mk('pointermove', el, x, y);
    mk('mousemove', el, x, y);
  }

  function focusAt(t) {
    var f = t.closest ? t.closest('input,textarea,select,button,[tabindex],[contenteditable=""],[contenteditable=true],a[href]') : null;
    if (f) { try { f.focus({ preventScroll: true }); } catch (e) {} }
    else {
      var ae = D.activeElement;
      if (ae && ae !== D.body && ae !== D.documentElement && ae.blur) { try { ae.blur(); } catch (e) {} }
    }
    return f;
  }

  function ptrClick(x, y) {
    var el;
    try { el = D.elementFromPoint(x, y); } catch (e) { return false; }
    if (!el) return false;
    if (isFrameEl(el)) {
      try { el.focus(); } catch (e) {}
      return fwdToFrame(el, 'click', x, y);
    }
    ptrMove(x, y);
    mk('pointerdown', el, x, y, null, 1);
    mk('mousedown', el, x, y, null, 1);
    focusAt(el);
    mk('pointerup', el, x, y, null, 0);
    mk('mouseup', el, x, y, null, 0);
    var a = el.closest ? el.closest('a[href]') : null;
    if (a && /^_(blank|new)$/i.test(a.target || '') && /^https?:/i.test(a.href)) a.setAttribute('target', '_self');
    mk('click', el, x, y, null, 0);
    NAV.dirty = true;
    return true;
  }

  function scrollableAt(el, dy) {
    for (var e = el; e && e !== D.body && e !== D.documentElement && e.nodeType === 1; e = e.parentElement) {
      var cs;
      try { cs = G.getComputedStyle(e); } catch (x) { continue; }
      if (!/(auto|scroll|overlay)/.test(cs.overflowY) || e.scrollHeight <= e.clientHeight + 1) continue;
      if (dy < 0 ? e.scrollTop > 0 : e.scrollTop + e.clientHeight < e.scrollHeight - 1) return e;
    }
    return null;
  }

  // true = scrolled, 'frame' = handed to an iframe (it reports back when it cannot scroll), false = nothing to scroll
  function ptrScroll(x, y, dy) {
    var el = null;
    try { el = D.elementFromPoint(x, y); } catch (e) {}
    if (isFrameEl(el) && fwdToFrame(el, 'scroll', x, y, { dy: dy })) return 'frame';
    var sc = scrollableAt(el, dy);
    if (sc) { var b = sc.scrollTop; sc.scrollTop += dy; if (sc.scrollTop !== b) return true; }
    var before = G.pageYOffset;
    G.scrollBy(0, dy);
    return G.pageYOffset !== before;
  }

  function curShow() {
    if (!IS_TOP || MODE !== 'mouse' || OV || MENU || !ensureHost()) return;
    if (PT.x < 0) { PT.x = Math.round(G.innerWidth / 2); PT.y = Math.round(G.innerHeight / 2); }
    UI.cur.style.display = 'block';
    curRender();
  }
  function curHide() {
    if (UI.cur) UI.cur.style.display = 'none';
    try { hoverTo(null, 0, 0); fwdLeave(); } catch (e) {}
  }
  function curRender() {
    if (UI.cur) UI.cur.style.transform = 'translate(' + (PT.x - 3) + 'px,' + (PT.y - 2) + 'px)';
  }

  function mouseArrow(dir, rep) {
    if (!ensureHost()) return;
    var now = Date.now(), vw = G.innerWidth, vh = G.innerHeight;
    if (PT.x < 0) { PT.x = Math.round(vw / 2); PT.y = Math.round(vh / 2); }
    if (UI.cur && UI.cur.style.display !== 'block') UI.cur.style.display = 'block';
    if (!rep || dir !== PT.lastDir || now - PT.lastAt > 1000) PT.hold = now;
    PT.lastDir = dir;
    PT.lastAt = now;
    var step = Math.round(8 + 32 * Math.min(1, (now - PT.hold) / 600));
    var edge = 60;
    if ((dir === K.UP && PT.y <= edge) || (dir === K.DOWN && PT.y >= vh - edge)) {
      var r = ptrScroll(PT.x, PT.y, (dir === K.DOWN ? 1 : -1) * Math.max(80, step * 3));
      if (r) { ptrMove(PT.x, PT.y); return; }
    }
    if (dir === K.LEFT) PT.x -= step;
    else if (dir === K.RIGHT) PT.x += step;
    else if (dir === K.UP) PT.y -= step;
    else PT.y += step;
    PT.x = Math.max(0, Math.min(vw - 1, PT.x));
    PT.y = Math.max(0, Math.min(vh - 1, PT.y));
    curRender();
    ptrMove(PT.x, PT.y);
  }

  function mouseClick() {
    if (PT.x < 0) return;
    if (badgeHit(PT.x, PT.y)) { openMenu(); return; }
    ptrClick(PT.x, PT.y);
  }

  // ---------------------------------------------------------------------
  // Mode switching and the on-screen badge
  // ---------------------------------------------------------------------
  var badgeTimer = null;
  var BADGE_ICON = {
    mouse: '<svg viewBox="0 0 34 34"><path d="M5 3 L5 27 L11 21 L16 32 L21 30 L16 19 L25 19 Z" fill="#fff" stroke="#000" stroke-width="2" stroke-linejoin="round"/></svg>',
    link: '<svg viewBox="0 0 34 34"><rect x="2" y="11" width="18" height="12" rx="6" fill="none" stroke="#fff" stroke-width="3"/><rect x="14" y="11" width="18" height="12" rx="6" fill="none" stroke="#ffb300" stroke-width="3"/></svg>',
    off: '<svg viewBox="0 0 34 34"><circle cx="17" cy="17" r="12" fill="none" stroke="#fff" stroke-width="3"/><path d="M8 26 L26 8" stroke="#fff" stroke-width="3"/></svg>'
  };
  var MODE_LABEL = { mouse: 'Mouse', link: 'Links', off: 'Keys off' };

  function badgeShow(flash) {
    if (!IS_TOP || OV || MENU || !ensureHost()) return;
    var b = UI.badge;
    b.innerHTML = BADGE_ICON[MODE] + '<span>' + MODE_LABEL[MODE] + '</span><small>Green switch &middot; Yellow menu</small>';
    b.style.display = 'flex';
    b.className = 'badge';
    clearTimeout(badgeTimer);
    badgeTimer = setTimeout(function () { if (UI.badge) UI.badge.className = 'badge dim'; }, flash ? 4500 : 3000);
  }
  function badgeHide() {
    clearTimeout(badgeTimer);
    if (UI.badge) UI.badge.style.display = 'none';
  }
  function badgeHit(x, y) {
    if (!UI.badge || UI.badge.style.display === 'none') return false;
    var r = UI.badge.getBoundingClientRect();
    return x >= r.left - 6 && x <= r.right + 6 && y >= r.top - 6 && y <= r.bottom + 6;
  }

  function setMode(m, quiet) {
    if (m !== 'mouse' && m !== 'link' && m !== 'off') return;
    MODE = m;
    var all = lsGet('mode', {});
    all[loc.hostname] = m;
    lsSet('mode', all);
    if (NAV.el) { try { NAV.el.removeAttribute('data-tbp-focus'); } catch (e) {} NAV.el = null; }
    if (m === 'mouse') curShow(); else curHide();
    broadcast({ type: 'mode', mouse: m === 'mouse' });
    if (!quiet) {
      badgeShow(true);
      flashToast(m === 'mouse' ? 'Mouse mode' : m === 'link' ? 'Link mode' : 'Page keys (navigation off)');
    }
  }

  function toggleModeQuick() { setMode(MODE === 'mouse' ? 'link' : 'mouse'); }

  // ---------------------------------------------------------------------
  // Bookmarks: shared across sites through a hidden iframe on the start page origin
  // ---------------------------------------------------------------------
  var STORE_ORIGIN = 'https://flexoman.github.io';
  var STORE_URL = STORE_ORIGIN + '/tizenbrew-player/store.html';
  var START_URL = STORE_ORIGIN + '/tizenbrew-player/';
  var BM = { ready: null, pending: {}, seq: 0, mode: 'not used yet' };
  var BM_SEED = [{ title: 'UAKino', url: 'https://uakino.best/' }];

  function bmKey(u) { return String(u).split('#')[0]; }
  function bmClean(it) {
    if (!it || typeof it.url !== 'string' || !/^https?:\/\//i.test(it.url)) return null;
    var host = '';
    try { host = new URL(it.url).hostname; } catch (e) { return null; }
    var icon = typeof it.icon === 'string' && /^https?:\/\//i.test(it.icon) ? it.icon.slice(0, 1000) : '';
    return { title: trim(it.title).replace(/\s+/g, ' ').slice(0, 120) || host, url: it.url.slice(0, 1500), icon: icon };
  }

  // Direct localStorage access (this origin only).
  function bmLocal(op, it) {
    if (/^pos-/.test(op)) return { ok: false, error: 'no shared store' };
    var list = lsGet('bookmarks', null);
    if (!Array.isArray(list)) list = BM_SEED.slice();
    var res = { ok: true, list: list }, c, i;
    if (op === 'add') {
      c = bmClean(it);
      if (!c) return { ok: false, error: 'bad bookmark', list: list };
      for (i = 0; i < list.length; i++) if (bmKey(list[i].url) === bmKey(c.url)) break;
      res.added = i >= list.length;
      if (res.added) list.push(c); else list[i] = c;
      if (list.length > 100) list.shift();
    } else if (op === 'remove') {
      list = list.filter(function (b) { return bmKey(b.url) !== bmKey(it && it.url || ''); });
      res.list = list;
    }
    if (op === 'add' || op === 'remove') lsSet('bookmarks', list);
    return res;
  }

  function bmFrame() {
    if (BM.ready) return BM.ready;
    BM.ready = new Promise(function (resolve) {
      var f = D.createElement('iframe'), done = false;
      var t = setTimeout(function () { if (!done) { done = true; resolve(null); } }, 6000);
      f.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;border:0;visibility:hidden;';
      f.setAttribute('aria-hidden', 'true');
      f.tabIndex = -1;
      f.onload = function () { if (!done) { done = true; clearTimeout(t); resolve(f.contentWindow); } };
      f.src = STORE_URL;
      try { (D.body || D.documentElement).appendChild(f); } catch (e) { done = true; clearTimeout(t); resolve(null); }
    });
    return BM.ready;
  }

  function bmOnMessage(e) {
    if (e.origin !== STORE_ORIGIN) return;
    var m = e.data;
    if (!m || typeof m !== 'object' || m.tbp !== 1 || m.kind !== 'bm-res' || typeof m.id !== 'string') return;
    var cb = BM.pending[m.id];
    if (cb) cb(m);
  }

  // -> Promise<{ ok, list, added?, error? }>, never rejects
  function bmCall(op, it) {
    if (loc.origin === STORE_ORIGIN) { BM.mode = 'shared (start page origin)'; return Promise.resolve(bmLocal(op, it)); }
    var local = function (why) { BM.mode = 'this site only (' + why + ')'; return bmLocal(op, it); };
    if (BM.broken) return Promise.resolve(local('store unreachable'));
    return bmFrame().then(function (w) {
      if (!w) { BM.broken = true; return local('store frame blocked'); }
      return new Promise(function (resolve) {
        var id = 'r' + (++BM.seq) + Math.random().toString(36).slice(2, 7);
        var t = setTimeout(function () { delete BM.pending[id]; BM.broken = true; resolve(local('store timeout')); }, 5000);
        BM.pending[id] = function (res) {
          clearTimeout(t);
          delete BM.pending[id];
          BM.mode = 'shared';
          resolve(res);
        };
        try { w.postMessage({ tbp: 1, kind: 'bm', op: op, id: id, item: it || null }, STORE_ORIGIN); }
        catch (e) { clearTimeout(t); delete BM.pending[id]; BM.broken = true; resolve(local('postMessage failed')); }
      });
    });
  }

  function pageFavicon() {
    try {
      var l = D.querySelector('link[rel~="icon"],link[rel="shortcut icon"]');
      var u = l ? abs(l.getAttribute('href')) : loc.origin + '/favicon.ico';
      return u && /^https?:/.test(u) ? u : '';
    } catch (e) { return ''; }
  }

  // ---------------------------------------------------------------------
  // Quick menu (Yellow outside the player)
  // ---------------------------------------------------------------------
  var MENU = null;
  function engineOpts() { return ['auto', 'frame', 'native'].concat(avpApi() ? ['avplay'] : [], ['hlsjs']); }
  var QUALITY_OPTS = ['best', '1080', '720', '480', 'master'];
  var QUALITY_LABEL = { best: 'Best (top level)', '1080': '1080p', '720': '720p', '480': '480p', master: 'Auto (ABR)' };

  function openMenu() {
    if (OV || MENU || !IS_TOP || !ensureHost()) return;
    hideToast();
    curHide();
    badgeHide();
    try { if (D.activeElement && D.activeElement.blur) D.activeElement.blur(); G.focus(); } catch (e) {}
    var el = D.createElement('div');
    el.className = 'menu';
    UI.root.appendChild(el);
    MENU = { el: el, view: 'main', idx: 0, subIdx: 0, rows: [], marks: null, status: '' };
    renderMenu();
    bmCall('list').then(function (r) { if (MENU) { MENU.marks = r.list || []; renderMenu(); } });
  }

  function closeMenu() {
    if (!MENU) return;
    try { MENU.el.parentNode.removeChild(MENU.el); } catch (e) {}
    MENU = null;
    curShow();
    badgeShow(false);
  }

  function menuRows() {
    var m = MENU, rows;
    if (m.view === 'streams') {
      rows = S.items.map(function (it, i2) {
        var host = ''; try { host = new URL(it.url).hostname; } catch (e) {}
        return { id: 'stream', idx: i2, label: (i2 + 1) + '. ' + host + (it.list ? '  [' + countLeaves(it.list) + ' items]' : '') };
      });
      return rows.length ? rows : [{ id: 'none', label: '(nothing captured yet)', disabled: true }];
    }
    if (m.view === 'marks') {
      rows = (m.marks || []).map(function (b) {
        var host = ''; try { host = new URL(b.url).hostname; } catch (e) {}
        return { id: 'mark', url: b.url, label: b.title, value: host };
      });
      return rows.length ? rows : [{ id: 'none', label: '(no bookmarks yet)', disabled: true }];
    }
    var nStreams = S.items.length, nMarks = m.marks ? m.marks.length : '...';
    return [
      { id: 'mode', label: 'Navigation mode', value: MODE === 'mouse' ? 'Mouse' : MODE === 'link' ? 'Links' : 'Off (page keys)', opt: true },
      { id: 'engine', label: 'Player engine', value: SETTINGS.engine === 'auto' ? 'Auto' : SETTINGS.engine === 'hlsjs' ? 'hls.js (top page)' : ENG_LABEL[SETTINGS.engine] || SETTINGS.engine, opt: true },
      { id: 'quality', label: 'Default quality', value: QUALITY_LABEL[SETTINGS.quality] || SETTINGS.quality, opt: true },
      { id: 'debug', label: 'Debug panel', value: dbgOn ? 'On' : 'Off', opt: true },
      { id: 'play', label: 'Play captured stream', value: nStreams ? nStreams + ' found' : 'none yet', disabled: !nStreams },
      { id: 'test', label: 'Test streams (diagnostics)', value: TEST.running ? 'running' : TEST.order.length ? 'see debug panel' : '' },
      { id: 'bmadd', label: 'Add this page to bookmarks' },
      { id: 'bmlist', label: 'Bookmarks', value: String(nMarks) },
      { id: 'home', label: 'Home (start page)' },
      { id: 'close', label: 'Close' }
    ];
  }

  function renderMenu() {
    var m = MENU;
    if (!m) return;
    m.rows = menuRows();
    var key = m.view === 'main' ? 'idx' : 'subIdx';
    m[key] = Math.max(0, Math.min(m.rows.length - 1, m[key]));
    var head = m.view === 'main' ? 'TV Player ' + TBP_VERSION + ' - quick menu' : m.view === 'streams' ? 'Captured streams' : 'Bookmarks';
    var foot = m.status || (m.view === 'main' ? 'Up/Down select   Left/Right change   OK apply   Yellow or Back close'
      : m.view === 'marks' ? 'OK open   Red remove   Back return' : 'OK play   Back return');
    var per = 9, from = Math.max(0, Math.min(m[key] - 4, m.rows.length - per)), to = Math.min(m.rows.length, from + per);
    while (m.el.firstChild) m.el.removeChild(m.el.firstChild);
    var h = D.createElement('div');
    h.className = 'mh';
    h.textContent = head;
    m.el.appendChild(h);
    for (var i = from; i < to; i++) {
      var r = m.rows[i], row = D.createElement('div');
      row.className = 'mrow' + (i === m[key] ? ' sel' : '') + (r.disabled ? ' dis' : '');
      var l = D.createElement('span');
      l.className = 'ml';
      l.textContent = r.label;
      row.appendChild(l);
      if (r.value != null) {
        var v = D.createElement('span');
        v.className = 'mv';
        v.textContent = (r.opt ? '< ' : '') + r.value + (r.opt ? ' >' : '');
        row.appendChild(v);
      }
      m.el.appendChild(row);
    }
    var f = D.createElement('div');
    f.className = 'mf';
    f.textContent = foot;
    m.el.appendChild(f);
  }

  function cycleOpt(id, d) {
    var L, i;
    if (id === 'mode') { L = ['mouse', 'link', 'off']; setMode(L[(L.indexOf(MODE) + d + L.length) % L.length], true); }
    else if (id === 'engine') { L = engineOpts(); i = L.indexOf(SETTINGS.engine); SETTINGS.engine = L[(i + d + L.length) % L.length]; saveSettings(); }
    else if (id === 'quality') { i = QUALITY_OPTS.indexOf(SETTINGS.quality); SETTINGS.quality = QUALITY_OPTS[(i + d + QUALITY_OPTS.length) % QUALITY_OPTS.length]; saveSettings(); }
    else if (id === 'debug') toggleDebug();
  }

  function menuStatus(text) {
    if (!MENU) return;
    MENU.status = text;
    renderMenu();
    var t = text;
    setTimeout(function () { if (MENU && MENU.status === t) { MENU.status = ''; renderMenu(); } }, 4000);
  }

  function addBookmark() {
    var item = { title: trim(D.title).replace(/\s+/g, ' ') || loc.hostname, url: loc.href, icon: pageFavicon() };
    menuStatus('Saving bookmark...');
    bmCall('add', item).then(function (r) {
      if (MENU && r.list) MENU.marks = r.list;
      menuStatus(r.ok ? (r.added ? 'Bookmarked: ' : 'Bookmark updated: ') + item.title.slice(0, 60) + '  (' + BM.mode + ')' : 'Could not save: ' + (r.error || 'unknown error'));
    });
  }

  function menuActivate(r) {
    var m = MENU;
    if (!r || r.disabled) return;
    if (m.view === 'streams') {
      var it = S.items[r.idx];
      closeMenu();
      if (it) { S.cur = it; openPlayer(it); }
      return;
    }
    if (m.view === 'marks') { if (r.url) { closeMenu(); loc.href = r.url; } return; }
    switch (r.id) {
      case 'mode': case 'engine': case 'quality': case 'debug': cycleOpt(r.id, 1); renderMenu(); break;
      case 'test': closeMenu(); runTest(); break;
      case 'play': m.view = 'streams'; m.subIdx = Math.max(0, S.items.indexOf(S.cur)); renderMenu(); break;
      case 'bmadd': addBookmark(); break;
      case 'bmlist':
        m.view = 'marks'; m.subIdx = 0; renderMenu();
        bmCall('list').then(function (res) { if (MENU) { MENU.marks = res.list || []; renderMenu(); } });
        break;
      case 'home': closeMenu(); loc.href = START_URL; break;
      case 'close': closeMenu(); break;
    }
  }

  function menuKey(e, kc) {
    swallow(e);
    var m = MENU, rep = !!e.repeat, key = m.view === 'main' ? 'idx' : 'subIdx', r = m.rows[m[key]];
    switch (kc) {
      case K.UP: m[key] = Math.max(0, m[key] - 1); break;
      case K.DOWN: m[key] = Math.min(m.rows.length - 1, m[key] + 1); break;
      case K.LEFT: case K.RIGHT:
        if (m.view === 'main' && r && r.opt) cycleOpt(r.id, kc === K.RIGHT ? 1 : -1);
        break;
      case K.ENTER: if (!rep) menuActivate(r); return;
      case K.BACK: case K.ESC: case K.YELLOW:
        if (rep) return;
        if (m.view !== 'main') { m.view = 'main'; m.status = ''; } else { closeMenu(); return; }
        break;
      case K.RED:
        if (m.view === 'marks' && r && r.url) {
          if (rep) return;
          bmCall('remove', { url: r.url }).then(function (res) { if (MENU) { MENU.marks = res.list || []; menuStatus('Removed: ' + r.label.slice(0, 50)); } });
          return;
        }
        if (!rep) toggleDebug();
        break;
      case K.ZERO:
        if (!rep) toggleDebug();
        break;
    }
    renderMenu();
  }

  // ---------------------------------------------------------------------
  // Keyboard handling
  // ---------------------------------------------------------------------
  function fakeKey(code, repeat) {
    return {
      keyCode: code, key: '', repeat: !!repeat, __fake: true,
      preventDefault: function () {}, stopPropagation: function () {}, stopImmediatePropagation: function () {},
      target: null
    };
  }

  function swallow(e) {
    try { e.preventDefault(); e.stopPropagation(); if (e.stopImmediatePropagation) e.stopImmediatePropagation(); } catch (x) {}
  }

  function keyCodeOf(e) {
    var k = e.keyCode;
    if (k) return k;
    switch (e.key) {
      case 'Enter': return K.ENTER;
      case 'Escape': return K.ESC;
      case 'ArrowLeft': return K.LEFT;
      case 'ArrowUp': return K.UP;
      case 'ArrowRight': return K.RIGHT;
      case 'ArrowDown': return K.DOWN;
      case 'MediaPlayPause': return K.PLAYPAUSE;
      case 'MediaPlay': return K.PLAY;
      case 'MediaPause': return K.PAUSE;
      case 'MediaStop': return K.STOP;
      case 'MediaRewind': return K.REW;
      case 'MediaFastForward': return K.FF;
    }
    return 0;
  }

  // Arrow / OK handling on the page (overlay and menu closed). Returns true when the key was consumed.
  function pageNavKey(e, kc) {
    if (MODE === 'off' || e.ctrlKey || e.altKey || e.metaKey) return false;
    var dir = (kc === K.LEFT || kc === K.UP || kc === K.RIGHT || kc === K.DOWN) ? kc : 0;
    if (dir) {
      if (isEditing()) {
        // Left/Right move the caret; Up/Down leave the field.
        if (dir === K.LEFT || dir === K.RIGHT) return false;
        if (D.activeElement.tagName === 'SELECT') return false;
        var ae = D.activeElement;
        if (MODE === 'link') {
          if (NAV.el && NAV.el !== ae) NAV.el.removeAttribute('data-tbp-focus');
          NAV.el = ae;
        }
        try { ae.blur(); } catch (x) {}
      }
      swallow(e);
      if (MODE === 'mouse') mouseArrow(dir, !!e.repeat); else navMove(dir);
      return true;
    }
    if (kc === K.ENTER && !isEditing()) {
      if (MODE === 'mouse') { swallow(e); if (!e.repeat) mouseClick(); return true; }
      if (NAV.el && navActivate()) { swallow(e); return true; }
    }
    return false;
  }

  function onKey(e, fromFrame) {
    var kc = keyCodeOf(e);
    if (!fromFrame) {
      KEYS_SEEN.push(kc + (e.key ? '(' + e.key + ')' : ''));
      if (KEYS_SEEN.length > 30) KEYS_SEEN.shift();
    }

    // The quick menu is modal.
    if (MENU) { menuKey(e, kc); return; }

    // Debug panel works everywhere.
    if (kc === K.RED || (kc === K.ZERO && !isEditing() && !e.ctrlKey && !e.altKey)) {
      swallow(e);
      if (!e.repeat) toggleDebug();
      return;
    }

    if (TEST.running && (kc === K.BACK || kc === K.ESC || kc === K.STOP)) {
      swallow(e);
      if (!e.repeat && TEST.abort) TEST.abort();
      return;
    }

    if (OV) { overlayKey(e, kc); return; }

    if (kc === K.BLUE) { swallow(e); if (!e.repeat) openPlayer(); return; }

    if (kc === K.YELLOW && !isEditing()) {
      swallow(e);
      if (!e.repeat) openMenu();
      return;
    }

    if ((kc === K.GREEN || (kc === K.ONE && !e.ctrlKey && !e.altKey)) && !isEditing()) {
      swallow(e);
      if (!e.repeat) toggleModeQuick();
      return;
    }

    if (kc === K.ENTER && toastVisible() && !isEditing()) {
      swallow(e);
      if (!e.repeat) openPlayer();
      return;
    }

    if ((kc === K.PLAYPAUSE || kc === K.PLAY) && S.cur && toastVisible()) {
      swallow(e);
      openPlayer();
      return;
    }

    if (e.__fake) {
      // Keys forwarded from iframes: Back always, arrows and OK only in mouse mode.
      if (kc === K.BACK) goBack();
      else if (MODE === 'mouse') pageNavKey(e, kc);
      return;
    }

    if (kc === K.BACK) {
      if (isEditing()) { try { D.activeElement.blur(); } catch (x) {} swallow(e); return; }
      swallow(e);
      goBack();
      return;
    }

    pageNavKey(e, kc);
  }

  function goBack() {
    try {
      if (G.history.length > 1) { G.history.back(); return; }
      if (G.tizen && G.tizen.application) G.tizen.application.getCurrentApplication().exit();
    } catch (e) {}
  }

  function overlayKey(e, kc) {
    swallow(e);
    if (OV.engine === 'frame') { frameKey(e, kc); return; }
    var rep = !!e.repeat;
    OV.repeat = rep ? OV.repeat + 1 : 0;
    var accel = rep ? Math.min(6, 1 + Math.floor(OV.repeat / 4)) : 1;

    if (OV.listOpen) { handleListKey(kc); return; }
    OV.osdUntil = Date.now() + CFG.osdMs;
    // The same press can arrive twice (the iframe's own key event and the top frame's forwarded copy): act once.
    if (!rep && (kc === K.ENTER || kc === K.SPACE || kc === K.PLAYPAUSE || kc === K.PLAY || kc === K.PAUSE || kc === K.STOP)) {
      var nowK = Date.now();
      if (OV.lastKey && OV.lastKey.kc === kc && nowK - OV.lastKey.at < 250) return;
      OV.lastKey = { kc: kc, at: nowK };
    }
    if (OV.resumePrompt && !rep) {   // "Resume from ...?": resume is the default, Back starts over, OK confirms
      if (kc === K.BACK || kc === K.ESC) { startOver(); return; }
      if (kc === K.ENTER) { hideResumePrompt(); return; }
    }
    switch (kc) {
      case K.ENTER:
        if (rep) break;
        if (OV.scrub) scrubApply(); else togglePlay();
        break;
      case K.SPACE:
      case K.PLAYPAUSE:
        if (!rep) togglePlay();
        break;
      case K.PLAY:
        if (OV.v.paused) togglePlay();
        break;
      case K.PAUSE:
        if (!OV.v.paused) togglePlay();
        break;
      case K.STOP:
        pausePlayer();
        break;
      case K.LEFT: scrubMove(-1, 0, rep); break;
      case K.RIGHT: scrubMove(1, 0, rep); break;
      case K.UP: scrubMove(-1, CFG.scrubJump, rep); break;
      case K.DOWN: scrubMove(1, CFG.scrubJump, rep); break;
      case K.REW: OV.scrub = null; seekBy(-CFG.seekMedia * accel); break;
      case K.FF: OV.scrub = null; seekBy(CFG.seekMedia * accel); break;
      case K.NEXT:
      case K.PREV:
        if (!rep && OV.leaf) {
          var n = nextLeaf(OV.leaf, kc === K.NEXT ? 1 : -1);
          if (n && kc === K.NEXT) savePos(true, true);   // moving on: this episode counts as watched
          if (n) playLeaf(n); else flashOv(kc === K.NEXT ? 'No next episode' : 'No previous episode');
        }
        break;
      case K.GREEN:
        if (!rep) cycleQuality();
        break;
      case K.YELLOW:
        if (!rep) cycleEngine();
        break;
      case K.BLUE:
        if (!rep) openList();
        break;
      case K.BACK:
      case K.ESC:
        if (rep) break;
        if (OV.scrub) scrubCancel(); else closePlayer();
        break;
      default:
        break;
    }
    if (OV) ovRender();
  }

  function flashOv(text, ms) {
    if (!OV) return;
    var tok = ++OV.flashTok;
    setMsg(text, true);
    OV.osdUntil = Math.max(OV.osdUntil, Date.now() + (ms || 1500));
    setTimeout(function () { if (OV && OV.flashTok === tok && !OV.stuck && !OV.v.error) setMsg(''); }, ms || 1500);
  }

  var FR = { mouse: false };   // frames: top frame is in mouse mode (so arrows / OK are forwarded)

  function typingHere() {
    var a = D.activeElement;
    return !!a && (isTextInput(a) || a.tagName === 'SELECT');
  }

  function onKeyDown(e) {
    try {
      if (IS_TOP) { onKey(e, false); return; }
      if (FP && OV) { fpKey(e, keyCodeOf(e)); return; }   // this frame runs the player: keys are handled here
      // Frames: forward the keys the top frame cares about.
      var kc = keyCodeOf(e);
      if (quietOn) { sendTop({ type: 'key', keyCode: kc, repeat: !!e.repeat }); swallow(e); return; }
      if (typingHere()) {
        // Digits, arrows and OK belong to the field. Back leaves it; in mouse mode Up/Down do too.
        if (kc === K.BACK) { try { D.activeElement.blur(); } catch (x) {} swallow(e); return; }
        if (FR.mouse && (kc === K.UP || kc === K.DOWN) && D.activeElement.tagName !== 'SELECT') {
          try { D.activeElement.blur(); } catch (x) {}
          sendTop({ type: 'key', keyCode: kc, repeat: !!e.repeat });
          swallow(e);
        }
        return;
      }
      var arrow = kc === K.LEFT || kc === K.UP || kc === K.RIGHT || kc === K.DOWN;
      if (FR.mouse && (arrow || kc === K.ENTER) && !e.ctrlKey && !e.altKey && !e.metaKey) {
        sendTop({ type: 'key', keyCode: kc, repeat: !!e.repeat });
        swallow(e);
        return;
      }
      if (kc === K.RED || kc === K.BLUE || kc === K.YELLOW || kc === K.GREEN || kc === K.BACK || kc === K.ZERO ||
          kc === K.ONE || kc === K.ENTER || kc === K.PLAYPAUSE || kc === K.PLAY) {
        sendTop({ type: 'key', keyCode: kc, repeat: !!e.repeat });
      }
    } catch (x) { err('keydown', x); }
  }

  function onKeyOther(e) {
    // While the overlay is open the page must not see any key traffic.
    if ((IS_TOP || FP) && OV) swallow(e);
  }

  // ---------------------------------------------------------------------
  // Frame side: messages from the top frame
  // ---------------------------------------------------------------------
  function onMessage(e) {
    var m = e.data;
    if (!m || typeof m !== 'object' || m.tbp !== 1) return;
    try {
      if (IS_TOP) {
        if (!e.source || e.source === G) return;
        // A frame that just started learns the navigation mode (keys are forwarded in mouse mode).
        if (m.type === 'hello') { try { e.source.postMessage({ tbp: 1, type: 'mode', mouse: MODE === 'mouse' }, '*'); } catch (x) {} }
        onTopMessage(m, e);
        return;
      }
      var fromParent = e.source === G.parent, fromTop = false;
      try { fromTop = e.source === G.top; } catch (x) {}
      if (!fromParent && !(fromTop && m.type === 'mode')) return;
      switch (m.type) {
        case 'quiet': setQuiet(m.on); break;
        case 'mode': FR.mouse = !!m.mouse; broadcast({ type: 'mode', mouse: FR.mouse }); break;
        case 'move': if (isFinite(m.x) && isFinite(m.y)) ptrMove(+m.x, +m.y); break;
        case 'click': if (isFinite(m.x) && isFinite(m.y)) ptrClick(+m.x, +m.y); break;
        case 'scroll':
          if (isFinite(m.x) && isFinite(m.y) && isFinite(m.dy) && !ptrScroll(+m.x, +m.y, +m.dy)) sendTop({ type: 'noscroll', dy: +m.dy });
          break;
        case 'leave': hoverTo(null, 0, 0); fwdLeave(); break;
        case 'fp-open': fpOpen(m, e); break;
        case 'fkey': if (FP && OV && m.id === FP.id) fpKey(fakeKey(+m.keyCode, !!m.repeat), +m.keyCode); break;
        case 'fp-close': if (FP && m.id === FP.id) { FP.exit = { kind: 'closed', byTop: true }; closePlayer(); } break;
      }
    } catch (x) { err('message', x); }
  }

  // ---------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------
  function init() {
    try { hookXhr(); } catch (e) { err('hookXhr', e); }
    try { hookFetch(); } catch (e) { err('hookFetch', e); }
    try { hookSrcProp(G.HTMLMediaElement, 'media.src'); hookSrcProp(G.HTMLSourceElement, 'source.src'); } catch (e) { err('hookSrc', e); }
    try { hookSetAttribute(); } catch (e) { err('hookSetAttribute', e); }
    try { hookPlay(); } catch (e) { err('hookPlay', e); }
    try { trapHls(); } catch (e) { err('trapHls', e); }

    G.addEventListener('message', onMessage, false);
    if (IS_TOP) G.addEventListener('message', bmOnMessage, false);
    G.addEventListener('keydown', onKeyDown, true);
    G.addEventListener('keyup', onKeyOther, true);
    G.addEventListener('keypress', onKeyOther, true);
    // This script carries a sourceURL (last line), so errors with any other file name
    // come from the page's own scripts (for example a site script touching a
    // cross-origin frame). They are only counted, not reported as module errors.
    G.addEventListener('error', function (ev) {
      var msg = String(ev.message || (ev.error && ev.error.message) || 'error');
      var stack = ev.error && ev.error.stack ? String(ev.error.stack) : '';
      var fromPage = ev.filename && !/(?:^|\/)tbp\.js(?:[?#]|$)/.test(ev.filename);
      if (fromPage || (!ev.filename && /^(?:Uncaught )?Script error\.?$/.test(msg))) {
        // Thrown by a page script. When a frame of this script is on its call stack, one of our synthetic
        // events (pointer / hover / click) ran the site's handler: say so, it narrows the cause down.
        var tb = /tbp\.js:(\d+)/.exec(stack);
        var where = String(ev.filename || 'cross-origin script').replace(/^https?:\/\//, '').slice(0, 44) + ':' + (ev.lineno || 0) + ':' + (ev.colno || 0);
        PAGE_ERRS.n++;
        PAGE_ERRS.last = msg.slice(0, 90) + ' @' + where + (tb ? ' [run from tbp.js:' + tb[1] + ']' : '');
        if (PAGE_ERRS.list.length < 4 && PAGE_ERRS.list.indexOf(PAGE_ERRS.last) < 0) PAGE_ERRS.list.push(PAGE_ERRS.last);
        return;
      }
      pushErr('window.onerror: ' + msg + (/tbp\.js/.test(stack) ? ' @' + (/tbp\.js:\d+:\d+/.exec(stack) || [''])[0] : ''));
    });
    G.addEventListener('unhandledrejection', function (ev) {
      var r = ev.reason;
      if (r && (r.name === 'AbortError' || /interrupted by a call to pause|The play\(\) request/i.test(String(r.message || r)))) return;
      err('unhandledrejection', r);
    });
    var saveNow = function () {
      if (!OV) return;
      savePos(true);
      if (FP) fpReport(true);
      else if (OV.fp && OV.fp.st) { var ls = OV.fp.st; if (ls.key && ls.t > 0 && ls.played && !ls.rp) posSave(ls.key, ls.t, ls.d, ls.title, false, ls.at); }
    };
    G.addEventListener('pagehide', saveNow);
    G.addEventListener('beforeunload', saveNow);
    D.addEventListener('visibilitychange', function () { if (D.hidden) saveNow(); });

    var started = false;
    var startObs = function () { if (started || !D.documentElement) return; started = true; try { hookObservers(); } catch (e) {} };
    startObs();

    var ready = function () {
      startObs();
      scanDocument();
      scanHtmlOnce();
      sendTop({ type: 'hello', href: loc.href });
      if (IS_TOP) {
        startNavObserver();
        topIframesChanged();
        checkIframesSoon();
        curShow();
        badgeShow(true);
        G.addEventListener('resize', function () {
          PT.x = Math.min(PT.x, G.innerWidth - 1);
          PT.y = Math.min(PT.y, G.innerHeight - 1);
          curRender();
        });
      }
      setTimeout(scanDocument, 1500);
      setTimeout(scanDocument, 4000);
      setTimeout(scanDocument, 10000);
    };

    if (D.readyState === 'loading') D.addEventListener('DOMContentLoaded', ready, false);
    else ready();
    G.addEventListener('load', function () { scanDocument(); if (IS_TOP) topIframesChanged(); }, false);

    log('init v' + TBP_VERSION + ' ' + (IS_TOP ? 'TOP' : 'frame') + ' ' + loc.href.slice(0, 100));
  }

  function checkIframesSoon() { setTimeout(checkIframes, 4000); setTimeout(checkIframes, 9000); }

  init();
})();
//# sourceURL=tbp.js
