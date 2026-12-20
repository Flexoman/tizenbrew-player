/*!
 * TV Player (tizenbrew-player) - TizenBrew site-mod
 *
 * Injected by TizenBrew into every frame of every page opened through the
 * module. It does three things:
 *   1. captures HLS (.m3u8) streams and Playerjs playlists inside any frame,
 *   2. plays them in a plain native <video> overlay (the TV's own HLS engine,
 *      highest quality variant), which works where hls.js / MSE players freeze,
 *   3. gives ordinary websites D-pad (spatial) navigation.
 *
 * Constraints: classic script, ES2017 only, no build step, no dependencies.
 */
(function () {
  'use strict';

  var TBP_VERSION = '0.1.0';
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
    seekSmall: 10,       // Left / Right
    seekBig: 60,         // Up / Down
    seekMedia: 30,       // Rewind / Fast forward keys
    saveEveryMs: 5000,   // resume position save interval
    stuckMs: 9000,       // "playhead not moving" detection
    hoverSim: true,      // dispatch mouseover/mouseout when focus moves (hover menus)
    maxCandidates: 4000  // upper bound for the pointer-cursor scan
  };

  var K = {
    ENTER: 13, ESC: 27, SPACE: 32, LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ZERO: 48,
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
  function err(where, e) {
    var text = where + ': ' + (e && e.message ? e.message : String(e));
    ERRS.push(text);
    if (ERRS.length > 30) ERRS.shift();
    try { console.log('[tbp] ERROR', text); } catch (x) {}
    if (!IS_TOP && errSent < 15) { errSent++; sendTop({ type: 'err', text: text }); }
    dbgDirty();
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
  var nativeFetch = G.fetch ? G.fetch.bind(G) : null;

  function considerUrl(u, how) {
    if (selfSet || !u || typeof u !== 'string') return;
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

  function onTopMessage(m) {
    try {
      if (m.type === 'hello') {
        S.frames[m.docId] = { href: m.frame, ver: m.ver, ts: Date.now() };
        dbgDirty();
        return;
      }
      if (m.type === 'err') { S.frameErrs.push(m.frame + ' ' + m.text); if (S.frameErrs.length > 15) S.frameErrs.shift(); dbgDirty(); return; }
      if (m.type === 'key') { onKey(fakeKey(m.keyCode, m.repeat), true); return; }
      if (m.type !== 'stream') return;

      var it = S.byDoc[m.docId];
      var isNew = false;
      if (!it) {
        it = { docId: m.docId, frame: m.frame, url: null, alt: [], list: null, start: null, ts: Date.now(), hint: null };
        S.byDoc[m.docId] = it;
        S.items.push(it);
        isNew = true;
      }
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
        if (!src || !/^https?:/.test(src) || S.iframeFetched[src]) continue;
        var injected = false, org = new URL(src).origin;
        for (var id in S.frames) {
          if (id !== DOC_ID && abs(S.frames[id].href) && new URL(S.frames[id].href).origin === org) { injected = true; break; }
        }
        if (injected) continue;
        S.iframeFetched[src] = 1;
        log('iframe not injected, fetching', src);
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
    }, function (e) { log('iframe fetch blocked', src, String(e)); });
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
  // publish a degraded master. Probe the conventional higher-quality paths.
  function probeCandidates(masterUrl, best) {
    var out = [], m;
    if (best && (m = /^(.*\/hls\/)(\d{3,4})(\/.*)$/.exec(best.url))) {
      if (+m[2] < 1080) out.push(m[1] + '1080' + m[3]);
      if (+m[2] < 720) out.push(m[1] + '720' + m[3]);
    } else if ((m = /^(.*\/hls\/)([^\/]+\/index\.m3u8.*)$/.exec(masterUrl)) && !/^\d+$/.test(m[2].split('/')[0])) {
      out.push(m[1] + '1080/' + m[2], m[1] + '720/' + m[2]);
    }
    return out;
  }

  function probeOne(list, i) {
    if (i >= list.length) return Promise.resolve(null);
    return fetchText(list[i], 6000).then(function (tx) {
      if (tx.indexOf('#EXTINF') >= 0) return list[i];
      return probeOne(list, i + 1);
    }, function () { return probeOne(list, i + 1); });
  }

  // -> Promise<{ url, variants:[{url,bw,w,h,label}], isMaster, note }>
  function resolveBest(url) {
    if (!M3U8_RE.test(url)) return Promise.resolve({ url: url, variants: [], isMaster: false, note: 'direct media' });
    return fetchText(url).then(function (text) {
      if (text.indexOf('#EXT-X-STREAM-INF') < 0) {
        return { url: url, variants: [], isMaster: false, note: 'media playlist' };
      }
      var vs = parseMaster(text, url).sort(function (a, b) { return (b.bw - a.bw) || (b.h - a.h); });
      vs.forEach(function (v) { v.label = (v.w && v.h ? v.w + 'x' + v.h : '?') + ' ' + Math.round(v.bw / 1000) + 'k'; });
      var best = vs[0] || null;
      var cands = (!best || best.h < 1000) ? probeCandidates(url, best) : [];
      var chain = cands.length ? probeOne(cands, 0) : Promise.resolve(null);
      return chain.then(function (probed) {
        if (probed) {
          var pv = { url: probed, bw: (best ? best.bw : 0) + 1, w: 0, h: +(/\/hls\/(\d+)\//.exec(probed) || [0, 0])[1], label: 'probe ' + probed.replace(/^.*\/hls\//, '').split('/')[0] };
          vs.unshift(pv);
          return { url: probed, variants: vs, isMaster: true, note: 'probed ' + pv.label };
        }
        if (!best) return { url: url, variants: [], isMaster: true, note: 'master without variants' };
        // Demuxed audio renditions only work through the master playlist.
        if (best.audio) return { url: url, variants: [], isMaster: true, note: 'separate audio groups: playing master (TV picks quality)' };
        vs.push({ url: url, bw: 0, w: 0, h: 0, label: 'master (TV auto)' });
        return { url: best.url, variants: vs, isMaster: true, note: 'best of ' + (vs.length - 1) + ' variants' };
      });
    }, function (e) {
      return { url: url, variants: [], isMaster: null, note: 'master fetch failed: ' + (e && e.message ? e.message : e) };
    });
  }

  // ---------------------------------------------------------------------
  // Shadow-DOM UI host (top frame only): toast, player overlay, debug panel
  // ---------------------------------------------------------------------
  var UI = { host: null, root: null };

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
    '.toast{position:fixed;left:50%;bottom:7%;transform:translateX(-50%);background:rgba(18,18,18,.94);color:#fff;border:3px solid #ffb300;border-radius:14px;padding:14px 30px;font-size:30px;line-height:1.3;text-align:center;max-width:82%;display:none}',
    '.toast small{display:block;font-size:20px;color:#bbb;margin-top:4px}',
    '.ov{position:fixed;left:0;top:0;width:100%;height:100%;background:#000;color:#fff;display:none;pointer-events:auto;overflow:hidden}',
    '.ov video{position:absolute;left:0;top:0;width:100%;height:100%;background:#000;object-fit:contain}',
    '.osd{position:absolute;left:0;width:100%;padding:0 4%;transition:opacity .2s;pointer-events:none}',
    '.osd.hide{opacity:0}',
    '.top{top:0;padding-top:2.5%;padding-bottom:3%;background:linear-gradient(rgba(0,0,0,.85),rgba(0,0,0,0))}',
    '.bot{bottom:0;padding-bottom:2.5%;padding-top:5%;background:linear-gradient(rgba(0,0,0,0),rgba(0,0,0,.85))}',
    '.title{font-size:34px;font-weight:bold;text-shadow:0 2px 6px #000;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.sub{font-size:22px;color:#ccc;margin-top:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.bar{position:relative;height:10px;background:rgba(255,255,255,.25);border-radius:5px;overflow:hidden}',
    '.buf{position:absolute;left:0;top:0;height:100%;background:rgba(255,255,255,.35);width:0}',
    '.fill{position:absolute;left:0;top:0;height:100%;background:#ffb300;width:0}',
    '.row{display:flex;justify-content:space-between;font-size:28px;margin-top:10px;text-shadow:0 2px 6px #000}',
    '.keys{font-size:18px;color:#aaa;margin-top:8px}',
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
    '.dbg{position:fixed;left:0;top:0;width:62%;max-height:96%;overflow:hidden;background:rgba(0,0,0,.88);color:#8f8;font:16px/1.25 monospace;padding:10px 14px;white-space:pre-wrap;word-break:break-all;display:none;pointer-events:none}'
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
    root.innerHTML = '<div class="toast"></div><div class="dbg"></div>';
    de.appendChild(host);
    UI.host = host;
    UI.root = root;
    UI.toast = root.querySelector('.toast');
    UI.dbg = root.querySelector('.dbg');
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

  var OV_HTML = '<div class="ov">' +
    '<video playsinline></video>' +
    '<div class="osd top"><div class="title"></div><div class="sub"></div></div>' +
    '<div class="osd bot"><div class="bar"><div class="buf"></div><div class="fill"></div></div>' +
    '<div class="row"><span class="pos"></span><span class="state"></span><span class="dur"></span></div>' +
    '<div class="keys">OK play/pause  |  Left/Right 10s  |  Up/Down 1min  |  Green episodes  |  Yellow quality  |  Red debug  |  Back close</div></div>' +
    '<div class="spin"></div><div class="msg"></div>' +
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
      item: it, el: ovEl, v: v, leaf: null, token: 0,
      cur: null,            // { url (page stream), title, key, chosen, variants, vIdx }
      osdUntil: Date.now() + CFG.osdMs,
      pendingSeek: null, seekTimer: null, repeat: 0,
      list: null, root: null, listOpen: false, nav: null,
      lastT: -1, lastTAt: Date.now(), lastSave: 0, stuck: false,
      timer: null, resumeAt: 0, resumeKey: null
    };
    ownVideo = v;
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
    try { savePos(true); } catch (e) {}
    var o = OV;
    OV = null;
    clearInterval(o.timer);
    clearTimeout(o.seekTimer);
    try { o.v.pause(); o.v.removeAttribute('src'); o.v.load(); } catch (e) {}
    ownVideo = null;
    try { o.el.parentNode.removeChild(o.el); } catch (e) {}
    setQuiet(false);
    hidePageFrames(false);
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

  function playUrl(url, title, leaf) {
    if (!OV) return;
    var token = ++OV.token;
    savePos(true);
    var key = streamKey(url);
    OV.cur = { url: url, title: title, key: key, chosen: null, variants: [], vIdx: 0, note: '' };
    OV.stuck = false;
    OV.lastT = -1;
    OV.lastTAt = Date.now();
    OV.resumeKey = key;
    var saved = lsGet('pos', {})[key];
    OV.resumeAt = saved && saved.t > 15 && (!saved.d || saved.t < saved.d - 45) ? saved.t : 0;
    setMsg('Resolving stream...', true);
    OV.osdUntil = Date.now() + 60000;
    resolveBest(url).then(function (res) {
      if (!OV || OV.token !== token) return;
      OV.cur.chosen = res.url;
      OV.cur.variants = res.variants;
      OV.cur.vIdx = 0;
      OV.cur.note = res.note;
      log('resolved', res.note, res.url);
      startVideo(res.url);
    });
  }

  function startVideo(src) {
    var v = OV.v;
    setMsg('Loading...', true);
    try { v.pause(); } catch (e) {}
    ownUrls[src] = 1;
    selfSet = true;
    try { v.src = src; } finally { selfSet = false; }
    try { v.load(); } catch (e) {}
    var p;
    try { p = v.play(); } catch (e) { p = null; }
    if (p && p.catch) p.catch(function (e) { log('play() rejected', String(e)); });
  }

  function wireVideo(v) {
    ['loadedmetadata', 'durationchange', 'canplay', 'playing', 'pause', 'waiting', 'seeking', 'seeked', 'stalled', 'ended', 'error', 'timeupdate', 'emptied', 'progress']
      .forEach(function (n) { v.addEventListener(n, function (ev) { try { onVideoEvent(ev); } catch (e) { err('video:' + n, e); } }); });
  }

  function onVideoEvent(ev) {
    if (!OV) return;
    var v = OV.v;
    switch (ev.type) {
      case 'loadedmetadata':
        setMsg('');
        if (OV.resumeAt > 0 && isFinite(v.duration) && OV.resumeAt < v.duration - 5) {
          try { v.currentTime = OV.resumeAt; log('resume at', OV.resumeAt); } catch (e) {}
        }
        OV.resumeAt = 0;
        break;
      case 'canplay':
      case 'playing':
      case 'seeked':
        spinner(false);
        if (ev.type === 'playing') { setMsg(''); OV.stuck = false; }
        break;
      case 'waiting':
      case 'seeking':
        spinner(true);
        break;
      case 'pause':
        OV.osdUntil = Date.now() + 60000;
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

  var MEDIA_ERR = { 1: 'MEDIA_ERR_ABORTED', 2: 'MEDIA_ERR_NETWORK', 3: 'MEDIA_ERR_DECODE', 4: 'MEDIA_ERR_SRC_NOT_SUPPORTED' };

  function onVideoError() {
    var v = OV.v, e = v.error;
    if (!e || !v.getAttribute('src')) return;
    var text = 'Media error ' + e.code + ' (' + (MEDIA_ERR[e.code] || '?') + ')' + (e.message ? ': ' + e.message : '') + '\n' + (v.currentSrc || v.src);
    log('media error', text);
    spinner(false);
    setMsg(text, false);
    OV.osdUntil = Date.now() + 600000;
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

  function savePos(force, clear) {
    if (!OV || !OV.cur || !OV.cur.key) return;
    var v = OV.v;
    if (!OV.cur.chosen) return;
    OV.lastSave = Date.now();
    var t = v.currentTime, d = v.duration;
    if (!isFinite(t) || !(t > 0) && !clear) return;
    var all = lsGet('pos', {});
    if (clear || (isFinite(d) && t > d - 45)) delete all[OV.cur.key];
    else all[OV.cur.key] = { t: Math.floor(t), d: isFinite(d) ? Math.floor(d) : 0, ts: Date.now() };
    var keys = Object.keys(all);
    if (keys.length > 200) {
      keys.sort(function (a, b) { return (all[a].ts || 0) - (all[b].ts || 0); });
      for (var i = 0; i < keys.length - 150; i++) delete all[keys[i]];
    }
    lsSet('pos', all);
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

  function togglePlay() {
    if (!OV) return;
    var v = OV.v;
    if (v.paused || v.ended) { var p = v.play(); if (p && p.catch) p.catch(function () {}); }
    else v.pause();
    OV.osdUntil = Date.now() + CFG.osdMs;
  }

  // ---- OSD ----------------------------------------------------------------------
  function ovTick() {
    if (!OV) return;
    var v = OV.v, now = Date.now();
    if (!v.paused && !v.seeking && v.readyState >= 2) {
      if (Math.abs(v.currentTime - OV.lastT) > 0.01) { OV.lastT = v.currentTime; OV.lastTAt = now; OV.stuck = false; }
      else if (now - OV.lastTAt > CFG.stuckMs && !OV.stuck) {
        OV.stuck = true;
        log('playback stuck at', v.currentTime, 'readyState', v.readyState);
        setMsg('Playback seems stuck (no progress for ' + Math.round(CFG.stuckMs / 1000) + ' s).\nYellow = try another quality, Back = close.', false);
        OV.osdUntil = now + 600000;
      }
    } else { OV.lastTAt = now; }
    ovRender();
  }

  function ovRender() {
    if (!OV) return;
    var v = OV.v, el = OV.el, now = Date.now();
    var osds = el.querySelectorAll('.osd');
    var show = now < OV.osdUntil || v.paused || OV.stuck;
    for (var i = 0; i < osds.length; i++) osds[i].className = osds[i].className.replace(/\s*hide/, '') + (show ? '' : ' hide');
    var cur = OV.pendingSeek != null ? OV.pendingSeek : v.currentTime;
    var dur = v.duration;
    el.querySelector('.title').textContent = (OV.cur && OV.cur.title) || '';
    var q = v.videoWidth ? v.videoWidth + 'x' + v.videoHeight : '';
    var note = OV.cur ? OV.cur.note : '';
    el.querySelector('.sub').textContent = (q ? q : 'quality: n/a') + (OV.cur && OV.cur.variants.length > 1 ? '  (' + (OV.cur.vIdx + 1) + '/' + OV.cur.variants.length + ')' : '') + (note ? '   ' + note : '');
    el.querySelector('.pos').textContent = fmtTime(cur);
    el.querySelector('.dur').textContent = isFinite(dur) ? fmtTime(dur) : 'live';
    var st = v.error ? 'ERROR' : (v.seeking || (v.readyState < 3 && !v.paused)) ? 'buffering' : v.paused ? '|| paused' : '\u25B6';
    if (OV.pendingSeek != null) st = (OV.pendingSeek >= v.currentTime ? '>> ' : '<< ') + fmtTime(OV.pendingSeek);
    el.querySelector('.state').textContent = st;
    var fill = el.querySelector('.fill'), buf = el.querySelector('.buf');
    if (isFinite(dur) && dur > 0) {
      fill.style.width = Math.min(100, cur / dur * 100) + '%';
      var be = 0;
      try { for (var b = 0; b < v.buffered.length; b++) if (v.buffered.start(b) <= v.currentTime + 1) be = Math.max(be, v.buffered.end(b)); } catch (e) {}
      buf.style.width = Math.min(100, be / dur * 100) + '%';
    }
    if (OV.v.readyState < 3 && !v.paused && !v.error && OV.cur && OV.cur.chosen) spinner(true);
  }

  // ---- quality ------------------------------------------------------------------
  function cycleQuality() {
    if (!OV || !OV.cur) return;
    var vs = OV.cur.variants;
    if (!vs || vs.length < 2) { setMsg('Only one quality available', true); setTimeout(function () { if (OV && !OV.stuck && !OV.v.error) setMsg(''); }, 1800); return; }
    OV.cur.vIdx = (OV.cur.vIdx + 1) % vs.length;
    var nv = vs[OV.cur.vIdx];
    OV.cur.chosen = nv.url;
    OV.cur.note = 'variant ' + nv.label;
    OV.resumeAt = OV.v.currentTime;
    OV.stuck = false;
    log('quality ->', nv.label, nv.url);
    startVideo(nv.url);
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
        closeList();
        return;
    }
    if (OV && OV.listOpen) renderList();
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

  function renderDebug() {
    if (!dbgOn || !UI.dbg) return;
    var L = [];
    L.push('TV Player ' + TBP_VERSION + '   nav:' + (NAV.on ? 'on' : 'off') + '   ' + loc.host);
    L.push('UA: ' + (navigator.userAgent.match(/(Chrome|Tizen|SamsungBrowser)[^ ]*/g) || []).join(' '));
    var fr = Object.keys(S.frames);
    L.push('frames injected: ' + fr.length + '  ' + fr.map(function (id) { return S.frames[id].href.replace(/^https?:\/\//, '').slice(0, 44); }).join(' | '));
    var ifr = D.querySelectorAll('iframe').length;
    L.push('iframes in page: ' + ifr);
    L.push('streams: ' + S.items.length);
    S.items.slice(-4).forEach(function (it, i) {
      L.push(' #' + i + (it === S.cur ? '*' : ' ') + (it.url || '-').slice(0, 110) + (it.list ? '  [list ' + countLeaves(it.list) + ']' : '') + (it.alt.length ? '  +' + it.alt.length + ' alt' : ''));
    });
    if (OV) {
      var v = OV.v;
      L.push('player: ' + (OV.cur ? OV.cur.note : ''));
      L.push(' src: ' + ((OV.cur && OV.cur.chosen) || '-').slice(0, 120));
      L.push(' t=' + fmtTime(v.currentTime) + '/' + (isFinite(v.duration) ? fmtTime(v.duration) : '?') + ' paused=' + v.paused + ' rs=' + v.readyState + ' ns=' + v.networkState + ' ' + v.videoWidth + 'x' + v.videoHeight);
      try { var qd = v.getVideoPlaybackQuality && v.getVideoPlaybackQuality(); if (qd) L.push(' decoded=' + qd.totalVideoFrames + ' dropped=' + qd.droppedVideoFrames); } catch (e) {}
      if (v.error) L.push(' ERROR code ' + v.error.code + ' ' + (v.error.message || ''));
    }
    if (KEYS_SEEN.length) L.push('keys: ' + KEYS_SEEN.slice(-10).join(' '));
    var errs = ERRS.concat(S.frameErrs).slice(-4);
    if (errs.length) { L.push('errors:'); errs.forEach(function (x) { L.push(' ! ' + x.slice(0, 140)); }); }
    L.push('log:');
    LOG.slice(-12).forEach(function (x) { L.push(' ' + x.slice(0, 150)); });
    UI.dbg.textContent = L.join('\n');
  }

  dbgDirty = function () { if (dbgOn && IS_TOP) { /* refreshed by timer */ } };

  // ---------------------------------------------------------------------
  // D-pad spatial navigation (top frame, overlay closed)
  // ---------------------------------------------------------------------
  var NAV = { on: lsGet('nav', true), el: null, cache: null, cacheAt: 0, dirty: true, mo: null };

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

  function onKey(e, fromFrame) {
    var kc = keyCodeOf(e);
    if (!fromFrame) {
      KEYS_SEEN.push(kc + (e.key ? '(' + e.key + ')' : ''));
      if (KEYS_SEEN.length > 30) KEYS_SEEN.shift();
    }

    // Debug panel works everywhere.
    if (kc === K.RED || (kc === K.ZERO && !isEditing() && !e.ctrlKey && !e.altKey)) {
      swallow(e);
      if (!e.repeat) toggleDebug();
      return;
    }

    if (OV) { overlayKey(e, kc); return; }

    if (kc === K.BLUE) { swallow(e); if (!e.repeat) openPlayer(); return; }

    if (kc === K.YELLOW && !isEditing()) {
      swallow(e);
      if (!e.repeat) {
        NAV.on = !NAV.on;
        lsSet('nav', NAV.on);
        if (!NAV.on && NAV.el) { NAV.el.removeAttribute('data-tbp-focus'); NAV.el = null; }
        flashToast('D-pad navigation: ' + (NAV.on ? 'ON' : 'OFF (Yellow to enable)'));
      }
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

    if (e.__fake) { if (kc === K.BACK) goBack(); return; }

    if (kc === K.BACK) {
      if (isEditing()) { try { D.activeElement.blur(); } catch (x) {} swallow(e); return; }
      swallow(e);
      goBack();
      return;
    }

    if (!NAV.on) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;

    var dir = (kc === K.LEFT || kc === K.UP || kc === K.RIGHT || kc === K.DOWN) ? kc : 0;
    if (dir) {
      if (isEditing()) {
        // Left/Right move the caret; Up/Down leave the field.
        if (dir === K.LEFT || dir === K.RIGHT) return;
        if (D.activeElement.tagName === 'SELECT') return;
        var ae = D.activeElement;
        if (NAV.el && NAV.el !== ae) NAV.el.removeAttribute('data-tbp-focus');
        NAV.el = ae;
        try { ae.blur(); } catch (x) {}
      }
      swallow(e);
      navMove(dir);
      return;
    }
    if (kc === K.ENTER && NAV.el && !isEditing()) {
      if (navActivate()) swallow(e);
    }
  }

  function goBack() {
    try {
      if (G.history.length > 1) { G.history.back(); return; }
      if (G.tizen && G.tizen.application) G.tizen.application.getCurrentApplication().exit();
    } catch (e) {}
  }

  function overlayKey(e, kc) {
    swallow(e);
    var rep = !!e.repeat;
    OV.repeat = rep ? OV.repeat + 1 : 0;
    var accel = rep ? Math.min(6, 1 + Math.floor(OV.repeat / 4)) : 1;

    if (OV.listOpen) { handleListKey(kc); return; }
    OV.osdUntil = Date.now() + CFG.osdMs;
    switch (kc) {
      case K.ENTER:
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
        closePlayer();
        break;
      case K.LEFT: seekBy(-CFG.seekSmall * accel); break;
      case K.RIGHT: seekBy(CFG.seekSmall * accel); break;
      case K.UP: seekBy(-CFG.seekBig * accel); break;
      case K.DOWN: seekBy(CFG.seekBig * accel); break;
      case K.REW: seekBy(-CFG.seekMedia * accel); break;
      case K.FF: seekBy(CFG.seekMedia * accel); break;
      case K.NEXT:
      case K.PREV:
        if (!rep && OV.leaf) {
          var n = nextLeaf(OV.leaf, kc === K.NEXT ? 1 : -1);
          if (n) playLeaf(n); else flashOv(kc === K.NEXT ? 'No next episode' : 'No previous episode');
        }
        break;
      case K.GREEN:
        if (!rep) openList();
        break;
      case K.YELLOW:
        if (!rep) cycleQuality();
        break;
      case K.BACK:
      case K.ESC:
        if (!rep) closePlayer();
        break;
      default:
        break;
    }
    ovRender();
  }

  function flashOv(text) {
    setMsg(text, true);
    setTimeout(function () { if (OV && !OV.stuck && !OV.v.error) setMsg(''); }, 1500);
  }

  function onKeyDown(e) {
    try {
      if (IS_TOP) { onKey(e, false); return; }
      // Frames: forward the few keys the top frame cares about.
      var kc = keyCodeOf(e);
      if (quietOn) { sendTop({ type: 'key', keyCode: kc, repeat: !!e.repeat }); swallow(e); return; }
      if (kc === K.RED || kc === K.BLUE || kc === K.YELLOW || kc === K.BACK || kc === K.ZERO || kc === K.ENTER || kc === K.PLAYPAUSE || kc === K.PLAY) {
        if (kc === K.ZERO && /^(INPUT|TEXTAREA)$/.test((D.activeElement || {}).tagName || '')) return;
        sendTop({ type: 'key', keyCode: kc });
      }
    } catch (x) { err('keydown', x); }
  }

  function onKeyOther(e) {
    // While the overlay is open the page must not see any key traffic.
    if (IS_TOP && OV) swallow(e);
  }

  // ---------------------------------------------------------------------
  // Frame side: messages from the top frame
  // ---------------------------------------------------------------------
  function onMessage(e) {
    var m = e.data;
    if (!m || typeof m !== 'object' || m.tbp !== 1) return;
    try {
      if (IS_TOP) {
        if (e.source && e.source !== G) onTopMessage(m);
        return;
      }
      if (e.source !== G.parent) return;
      if (m.type === 'quiet') {
        setQuiet(m.on);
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
    G.addEventListener('keydown', onKeyDown, true);
    G.addEventListener('keyup', onKeyOther, true);
    G.addEventListener('keypress', onKeyOther, true);
    G.addEventListener('error', function (ev) { err('window.onerror', ev.message || ev.error || 'error'); });
    G.addEventListener('unhandledrejection', function (ev) { err('unhandledrejection', ev.reason); });
    G.addEventListener('pagehide', function () { if (OV) savePos(true); });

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
