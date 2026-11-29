/**
 * GrabIt — content.js (ISOLATED world)
 *
 * Odbiera zdarzenia z injected.js (postMessage), deduplikuje je, odsiewa
 * reklamy i krótkie podglądy, zbiera metadane strony (tytuł, miniatura, czas)
 * i przekazuje wszystko do service workera. W górnej ramce wstrzykuje panel UI
 * (src/ui/panel.js, ładowany wcześniej w tej samej przestrzeni nazw).
 */
(() => {
  'use strict';

  const CHANNEL = '__grabit_v1__';
  const IS_TOP = window === window.top;

  /** Domeny i ścieżki typowe dla reklam / trackingu wideo (VAST, IMA itd.). */
  const AD_PATTERNS = [
    /doubleclick\.net/i, /googlesyndication\.com/i, /googleadservices\.com/i, /imasdk\.googleapis\.com/i,
    /adnxs\.com/i, /adsrvr\.org/i, /advertising\.com/i, /spotx(change)?\.(com|tv)/i, /springserve\.com/i,
    /smartadserver\.com/i, /teads\.tv/i, /adform\.net/i, /pubmatic\.com/i, /rubiconproject\.com/i,
    /criteo\.(com|net)/i, /outbrain\.com/i, /taboola\.com/i, /moatads\.com/i, /innovid\.com/i,
    /flashtalking\.com/i, /serving-sys\.com/i, /yieldmo\.com/i, /vidoomy\.com/i, /adtelligent\.com/i,
    /aniview\.com/i, /connatix\.com/i, /primis\.tech/i, /gemius\.pl/i, /adocean\.pl/i,
    /[/._-](vast|vpaid|preroll|midroll|postroll|adbreak|ad[-_]?video|advert)[/._-]/i
  ];

  let settings = { excludedDomains: [], silent: false, minSizeKB: 300 };
  let disabled = false;
  const seen = new Set();
  const pageMeta = { title: null, thumbnail: null, duration: null };
  let pendingQueue = [];
  let ready = false;

  const isAd = (url) => AD_PATTERNS.some((re) => re.test(url));

  const hostExcluded = (host, list) =>
    (list || []).some((d) => {
      const dom = String(d).trim().toLowerCase().replace(/^\*\./, '');
      return dom && (host === dom || host.endsWith('.' + dom));
    });

  /**
   * Wysyła wiadomość do service workera, połykając błąd unieważnionego kontekstu
   * (np. po przeładowaniu rozszerzenia).
   * @param {object} msg
   * @returns {Promise<any>}
   */
  function toWorker(msg) {
    try {
      return chrome.runtime.sendMessage(msg).catch(() => undefined);
    } catch (_) {
      return Promise.resolve(undefined);
    }
  }

  function readPageMeta() {
    const q = (sel) => document.querySelector(sel);
    const og = (p) => (q(`meta[property="${p}"]`) || q(`meta[name="${p}"]`) || {}).content || null;
    pageMeta.title = og('og:title') || og('twitter:title') || document.title || location.hostname;
    pageMeta.thumbnail = og('og:image') || og('twitter:image') || pageMeta.thumbnail;
    return pageMeta;
  }

  function flush() {
    if (!ready || disabled || !pendingQueue.length) return;
    const batch = pendingQueue;
    pendingQueue = [];
    readPageMeta();
    toWorker({ type: 'media:detected', items: batch, page: { url: location.href, ...pageMeta, isTop: IS_TOP } });
  }

  /**
   * Przyjmuje pojedynczy zasób z injected.js, filtruje i kolejkuje do wysłania.
   * @param {{kind:string,url:string,via:string,contentType?:string,body?:string,size?:number}} r
   */
  function accept(r) {
    if (!r || !r.url || disabled) return;
    if (r.kind !== 'hls' && r.kind !== 'dash' && r.kind !== 'file') return; // segmenty/klucze obsługuje parser playlist
    if (isAd(r.url)) return;
    if (r.kind === 'file' && r.size && r.size < settings.minSizeKB * 1024) return;
    const key = r.kind + '|' + r.url;
    if (seen.has(key)) {
      // Drugi raz ten sam manifest — przekazujemy tylko jeśli tym razem mamy treść.
      if (!r.body) return;
    }
    seen.add(key);
    pendingQueue.push({
      kind: r.kind, url: r.url, via: r.via, contentType: r.contentType || null,
      body: r.body || null, size: r.size || null, frameUrl: location.href
    });
    clearTimeout(accept.t);
    accept.t = setTimeout(flush, 250);
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || typeof d !== 'object' || d[CHANNEL] !== true) return;
    switch (d.type) {
      case 'resource':
        accept(d);
        break;
      case 'media-meta': {
        let changed = false;
        for (const m of d.items || []) {
          if (m.duration && m.duration !== Infinity && (!pageMeta.duration || m.duration > pageMeta.duration)) {
            pageMeta.duration = m.duration; changed = true;
          }
          if (m.poster && !pageMeta.thumbnail) { pageMeta.thumbnail = m.poster; changed = true; }
        }
        if (changed && !disabled) toWorker({ type: 'page:meta', page: { url: location.href, ...readPageMeta(), isTop: IS_TOP } });
        break;
      }
      case 'mse':
        if (!disabled && d.event === 'addSourceBuffer') toWorker({ type: 'page:mse', mime: d.mime, frameUrl: location.href });
        break;
      case 'nav':
        if (IS_TOP && !disabled) {
          seen.clear();
          pageMeta.duration = null;
          pageMeta.thumbnail = null;
          setTimeout(() => toWorker({ type: 'tab:navigated', url: location.href, page: readPageMeta() }), 600);
        }
        break;
      default:
        break;
    }
  });

  /* ------------------------------ Panel UI ------------------------------ */
  let panel = null;
  function ensurePanel() {
    if (!IS_TOP || disabled || settings.silent || panel) return panel;
    if (typeof window.GrabItPanel !== 'function') return null;
    const mount = () => {
      if (panel) return;
      panel = new window.GrabItPanel({
        onRefresh: () => toWorker({ type: 'tab:getStreams' }).then((r) => r && panel.setStreams(r.streams || [], r.notes || [], r.jobs)),
        onDownload: (requests) => toWorker({ type: 'download:start', requests }),
        onRescan: () => toWorker({ type: 'tab:rescan', url: location.href })
      });
      panel.mount();
      toWorker({ type: 'tab:getStreams' }).then((r) => r && panel.setStreams(r.streams || [], r.notes || [], r.jobs));
    };
    if (document.body) mount();
    else document.addEventListener('DOMContentLoaded', mount, { once: true });
    return panel;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'streams:updated' && IS_TOP) {
      if (panel) panel.setStreams(msg.streams || [], msg.notes || []);
      else if ((msg.streams || []).length) ensurePanel();
    } else if (msg.type === 'panel:toggle' && IS_TOP) {
      if (disabled) { sendResponse({ ok: false, reason: 'excluded' }); return; }
      const p = panel || (settings.silent ? null : ensurePanel());
      if (!p && settings.silent) {
        // W trybie cichym panel pokazujemy tylko na wyraźne żądanie z popupu.
        settings = { ...settings, silent: false };
        ensurePanel();
        settings = { ...settings, silent: true };
      }
      if (panel) panel.toggle(true);
      sendResponse({ ok: true });
    } else if (msg.type === 'page:getMeta') {
      sendResponse({ url: location.href, ...readPageMeta(), isTop: IS_TOP });
    } else if (msg.type === 'job:progress' && IS_TOP && panel) {
      panel.setJobs(msg.jobs || []);
    }
  });

  /* ------------------------------ Start ------------------------------ */
  chrome.storage.local.get('settings').then(({ settings: s }) => {
    settings = { ...settings, ...(s || {}) };
    disabled = hostExcluded(location.hostname.toLowerCase(), settings.excludedDomains);
    ready = true;
    if (disabled) { pendingQueue = []; return; }
    flush();
    // Każda ramka się przedstawia: ekstraktory działają też dla osadzeń (np. ebd.cda.pl w iframe).
    const hello = () => toWorker({ type: 'tab:hello', url: location.href, page: { ...readPageMeta(), isTop: IS_TOP } });
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', hello, { once: true });
    else hello();
  }).catch(() => { ready = true; flush(); });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    settings = { ...settings, ...(changes.settings.newValue || {}) };
    const nowDisabled = hostExcluded(location.hostname.toLowerCase(), settings.excludedDomains);
    if (nowDisabled && panel) { panel.destroy(); panel = null; }
    if (settings.silent && panel) { panel.destroy(); panel = null; }
    disabled = nowDisabled;
  });
})();
