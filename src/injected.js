/**
 * GrabIt — injected.js (MAIN world)
 *
 * Rejestrowany przez chrome.scripting.registerContentScripts z world: "MAIN"
 * i runAt: "document_start", więc hooki są zakładane zanim player strony
 * zdąży zapisać sobie referencje do fetch / XHR / MSE.
 *
 * Wykryte zasoby wysyła przez window.postMessage do content.js (ISOLATED world).
 * Oryginalne funkcje trzymamy w WeakMap (klucz = prototyp), dzięki czemu
 * ponowne nadpisanie przez stronę nie odcina nas od natywnych implementacji,
 * a podwójne wstrzyknięcie (np. iframe about:blank) nie owija hooków drugi raz.
 */
(() => {
  'use strict';

  const CHANNEL = '__grabit_v1__';
  const MANIFEST_BODY_LIMIT = 2 * 1024 * 1024;

  // Strażnik przed podwójnym wstrzyknięciem — symbol niewidoczny dla enumeracji.
  const GUARD = Symbol.for('grabit.injected');
  if (window[GUARD]) return;
  Object.defineProperty(window, GUARD, { value: true, enumerable: false });

  /** @type {WeakMap<object, Record<string, Function>>} */
  const originals = new WeakMap();

  /**
   * Zapamiętuje oryginał metody i podmienia ją na wrapper.
   * @param {object} owner obiekt/prototyp
   * @param {string} name nazwa metody
   * @param {(orig: Function) => Function} factory tworzy wrapper z oryginału
   */
  function hookMethod(owner, name, factory) {
    if (!owner) return;
    const desc = Object.getOwnPropertyDescriptor(owner, name);
    if (!desc || typeof desc.value !== 'function') return;
    let store = originals.get(owner);
    if (!store) { store = {}; originals.set(owner, store); }
    if (store[name]) return;
    store[name] = desc.value;
    const wrapped = factory(desc.value);
    Object.defineProperty(owner, name, { ...desc, value: wrapped });
  }

  /**
   * Podmienia setter właściwości (np. HTMLMediaElement.src).
   * @param {object} owner prototyp
   * @param {string} prop nazwa właściwości
   * @param {(value: any, el: any) => void} onSet callback przed natywnym setterem
   */
  function hookSetter(owner, prop, onSet) {
    if (!owner) return;
    const desc = Object.getOwnPropertyDescriptor(owner, prop);
    if (!desc || typeof desc.set !== 'function') return;
    let store = originals.get(owner);
    if (!store) { store = {}; originals.set(owner, store); }
    const key = 'set:' + prop;
    if (store[key]) return;
    store[key] = desc.set;
    const origSet = desc.set;
    Object.defineProperty(owner, prop, {
      ...desc,
      set(value) {
        try { onSet(value, this); } catch (_) { /* nigdy nie psujemy strony */ }
        return origSet.call(this, value);
      }
    });
  }

  const post = (payload) => {
    try {
      window.postMessage({ [CHANNEL]: true, ...payload }, '*');
    } catch (_) { /* np. obiekt nie do sklonowania */ }
  };

  /**
   * Klasyfikuje URL (i opcjonalnie Content-Type) jako typ zasobu wideo.
   * @param {string} url
   * @param {string} [contentType]
   * @returns {'hls'|'dash'|'file'|'segment'|'key'|null}
   */
  function classify(url, contentType) {
    if (!url || typeof url !== 'string') return null;
    if (url.startsWith('blob:') || url.startsWith('data:')) return null;
    const ct = (contentType || '').toLowerCase();
    if (ct.includes('mpegurl')) return 'hls';
    if (ct.includes('dash+xml')) return 'dash';
    let path;
    try { path = new URL(url, location.href).pathname.toLowerCase(); } catch (_) { return null; }
    if (/\.m3u8?$/.test(path)) return 'hls';
    if (/\.mpd$/.test(path)) return 'dash';
    if (/\.(m4s|ts|m4v|m4a|aac|cmfv|cmfa)$/.test(path) || /\/seg(ment)?[-_]?\d+/.test(path)) return 'segment';
    if (/\.key$/.test(path) || /\/(key|keys|enc\.key)(\/|$)/.test(path)) return 'key';
    if (ct.startsWith('video/') && !ct.includes('mp2t')) return 'file';
    if (/\.(mp4|webm|mkv|mov|flv|ogv|3gp)$/.test(path)) return 'file';
    if (ct.includes('mp2t') || ct.includes('iso.segment')) return 'segment';
    return null;
  }

  const absolute = (u) => { try { return new URL(u, location.href).href; } catch (_) { return null; } };

  /**
   * Zgłasza wykryty zasób do content scriptu.
   * @param {string} url
   * @param {string} via skąd wykryto
   * @param {object} [extra] dodatkowe pola (contentType, body, size)
   */
  function report(url, via, extra = {}) {
    const abs = absolute(url);
    if (!abs) return;
    const kind = classify(abs, extra.contentType);
    if (!kind) return;
    post({ type: 'resource', kind, url: abs, via, ...extra });
  }

  /* ------------------------------ fetch ------------------------------ */
  hookMethod(window, 'fetch', (origFetch) => function fetch(input, init) {
    let url;
    try { url = typeof input === 'string' ? input : (input && input.url) || String(input); } catch (_) { url = null; }
    const p = origFetch.apply(this, arguments);
    if (url) {
      p.then((res) => {
        try {
          const ct = res.headers.get('content-type') || '';
          const finalUrl = res.url || url;
          const kind = classify(finalUrl, ct);
          if (!kind) return;
          if ((kind === 'hls' || kind === 'dash') && res.ok) {
            const len = Number(res.headers.get('content-length') || 0);
            if (len && len > MANIFEST_BODY_LIMIT) { report(finalUrl, 'fetch', { contentType: ct }); return; }
            res.clone().text().then((body) => {
              report(finalUrl, 'fetch', { contentType: ct, body: body.length <= MANIFEST_BODY_LIMIT ? body : undefined });
            }, () => report(finalUrl, 'fetch', { contentType: ct }));
          } else {
            report(finalUrl, 'fetch', { contentType: ct, size: Number(res.headers.get('content-length') || 0) || undefined });
          }
        } catch (_) { /* ignorujemy */ }
      }, () => {});
    }
    return p;
  });

  /* ---------------------------- XMLHttpRequest ---------------------------- */
  const xhrUrls = new WeakMap();
  const XHRProto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  hookMethod(XHRProto, 'open', (origOpen) => function open(method, url) {
    try { xhrUrls.set(this, String(url)); } catch (_) {}
    return origOpen.apply(this, arguments);
  });
  hookMethod(XHRProto, 'send', (origSend) => function send() {
    const xhr = this;
    const startUrl = xhrUrls.get(xhr);
    // Nasłuch dla każdego XHR: o typie decyduje dopiero responseURL + Content-Type.
    if (startUrl) {
      xhr.addEventListener('load', () => {
        try {
          const finalUrl = xhr.responseURL || startUrl;
          const ct = xhr.getResponseHeader('content-type') || '';
          const kind = classify(absolute(finalUrl) || '', ct);
          if (!kind) return;
          let body;
          if ((kind === 'hls' || kind === 'dash') && xhr.status >= 200 && xhr.status < 300) {
            if (xhr.responseType === '' || xhr.responseType === 'text') {
              body = xhr.responseText;
            } else if (xhr.responseType === 'arraybuffer' && xhr.response && xhr.response.byteLength <= MANIFEST_BODY_LIMIT) {
              body = new TextDecoder().decode(xhr.response);
            }
            if (body && body.length > MANIFEST_BODY_LIMIT) body = undefined;
          }
          const size = Number(xhr.getResponseHeader('content-length') || 0) || undefined;
          report(finalUrl, 'xhr', { contentType: ct, body, size });
        } catch (_) {}
      });
    }
    return origSend.apply(this, arguments);
  });

  /* ------------------------- HTMLMediaElement.src ------------------------- */
  const onMediaSrc = (value) => {
    if (typeof value === 'string' && value && !value.startsWith('blob:')) report(value, 'media.src');
  };
  hookSetter(window.HTMLMediaElement && HTMLMediaElement.prototype, 'src', onMediaSrc);
  hookSetter(window.HTMLSourceElement && HTMLSourceElement.prototype, 'src', onMediaSrc);
  hookMethod(window.Element && Element.prototype, 'setAttribute', (origSet) => function setAttribute(name, value) {
    try {
      if (String(name).toLowerCase() === 'src' && (this instanceof HTMLMediaElement || this instanceof HTMLSourceElement)) onMediaSrc(String(value));
    } catch (_) {}
    return origSet.apply(this, arguments);
  });

  /* ------------------------------ MSE ------------------------------ */
  const sbInfo = new WeakMap();
  const MSProto = window.MediaSource && window.MediaSource.prototype;
  hookMethod(MSProto, 'addSourceBuffer', (origAdd) => function addSourceBuffer(mime) {
    const sb = origAdd.apply(this, arguments);
    try {
      sbInfo.set(sb, { mime: String(mime), bytes: 0, lastReport: 0 });
      post({ type: 'mse', event: 'addSourceBuffer', mime: String(mime) });
    } catch (_) {}
    return sb;
  });
  const SBProto = window.SourceBuffer && window.SourceBuffer.prototype;
  hookMethod(SBProto, 'appendBuffer', (origAppend) => function appendBuffer(data) {
    try {
      const info = sbInfo.get(this);
      if (info) {
        info.bytes += (data && data.byteLength) || 0;
        const now = Date.now();
        if (now - info.lastReport > 5000) {
          info.lastReport = now;
          post({ type: 'mse', event: 'append', mime: info.mime, bytes: info.bytes });
        }
      }
    } catch (_) {}
    return origAppend.apply(this, arguments);
  });

  /* --------------------- performance resource entries --------------------- */
  const seenPerf = new Set();
  const handlePerfEntry = (e) => {
    if (!e || !e.name || seenPerf.has(e.name)) return;
    seenPerf.add(e.name);
    const size = e.encodedBodySize || e.transferSize || undefined;
    report(e.name, 'performance', { size });
  };
  try {
    (performance.getEntriesByType('resource') || []).forEach(handlePerfEntry);
    const po = new PerformanceObserver((list) => list.getEntries().forEach(handlePerfEntry));
    po.observe({ type: 'resource', buffered: true });
  } catch (_) {}

  /* ------------------ elementy <video> już obecne w DOM ------------------ */
  // Metadane (czas, miniatura) — content.js używa ich do opisu strumieni.
  const scanMedia = () => {
    try {
      const vids = document.querySelectorAll('video, audio');
      const meta = [];
      vids.forEach((v) => {
        const src = v.currentSrc || v.src;
        if (src && !src.startsWith('blob:')) report(src, 'media.scan');
        v.querySelectorAll('source[src]').forEach((s) => report(s.src, 'media.scan'));
        meta.push({
          duration: Number.isFinite(v.duration) ? v.duration : null,
          poster: v.poster || null,
          width: v.videoWidth || null,
          height: v.videoHeight || null,
          blob: !!(src && src.startsWith('blob:'))
        });
      });
      if (meta.length) post({ type: 'media-meta', items: meta });
    } catch (_) {}
  };
  setInterval(scanMedia, 4000);
  document.addEventListener('loadedmetadata', scanMedia, true);

  /* ------------------------------ SPA ------------------------------ */
  const notifyNav = () => post({ type: 'nav', url: location.href });
  const HistProto = window.History && History.prototype;
  hookMethod(HistProto, 'pushState', (orig) => function pushState() {
    const r = orig.apply(this, arguments);
    notifyNav();
    return r;
  });
  hookMethod(HistProto, 'replaceState', (orig) => function replaceState() {
    const before = location.href;
    const r = orig.apply(this, arguments);
    if (location.href !== before) notifyNav();
    return r;
  });
  window.addEventListener('popstate', notifyNav, true);
  window.addEventListener('hashchange', notifyNav, true);

  post({ type: 'ready', url: location.href });
})();
