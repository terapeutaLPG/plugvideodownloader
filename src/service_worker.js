/**
 * GrabIt — service worker (MV3, moduł ES).
 *
 * Odpowiada za:
 *  - rejestr wykrytych strumieni per karta (hooki z injected.js + webRequest + ekstraktory),
 *  - centralny rejestr ekstraktorów (extractors/index.js: hostname -> moduł),
 *  - kolejkę pobrań (stan trwały w storage.local, pauza/wznów/anuluj, limit równoległych zadań),
 *  - reguły DNR (Referer/Origin) dla żądań pobierania,
 *  - odświeżanie wygasłych tokenów (403/410) przez ekstraktor lub przeładowanie strony w tle,
 *  - zapis plików wynikowych przez chrome.downloads (+ sidecar .json), badge, log zdarzeń.
 *
 * Wybór architektury: samo pobieranie segmentów, deszyfrowanie i remux działają w dokumencie
 * offscreen, bo service worker MV3 może zostać uśpiony w trakcie długiego pobierania, a dokument
 * offscreen żyje, dopóki go nie zamkniemy; SW jest koordynatorem i przechowuje stan kolejki.
 */
import { getSettings, updateSettings, DEFAULT_SETTINGS } from './lib/settings.js';
import { addRefererRule, removeRules, withReferer } from './lib/dnr.js';
import { classifyUrl, isAdUrl } from './lib/classify.js';
import { EventLog, uid, hostOf, renderTemplate, dateParts, sanitizeFilename } from './lib/util.js';
import { findExtractor, getExtractorById } from './extractors/index.js';
import { buildFromDetection } from './extractors/universal.js';

const log = new EventLog(400);
const OFFSCREEN_PATH = 'src/offscreen/offscreen.html';
const MAIN_SCRIPT_ID = 'grabit-main-world';
const ACTIVE_STATES = new Set(['running', 'refreshing', 'muxing', 'saving']);

/* =============================================================================
 * Ustawienia (cache w pamięci SW)
 * ========================================================================== */
let settings = { ...DEFAULT_SETTINGS };
const settingsReady = getSettings().then((s) => { settings = s; });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) {
    const prev = settings;
    settings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
    if (JSON.stringify(prev.excludedDomains) !== JSON.stringify(settings.excludedDomains)) registerMainWorldScript(true);
    if (prev.queuePaused && !settings.queuePaused) runQueue();
  }
});

/* =============================================================================
 * Rejestracja injected.js w świecie MAIN
 * ========================================================================== */

/** Wzorce wykluczeń dla registerContentScripts z listy domen. */
function excludeMatchesFor(domains) {
  const out = [];
  for (const d of domains || []) {
    const dom = String(d).trim().toLowerCase().replace(/^\*\./, '');
    if (!/^[a-z0-9.-]+$/.test(dom)) continue;
    out.push(`*://${dom}/*`, `*://*.${dom}/*`);
  }
  return out;
}

/**
 * Rejestruje (lub odświeża) skrypt MAIN world. Wybór: registerContentScripts zamiast
 * wstrzykiwania <script> z content scriptu, bo działa na document_start przed skryptami strony i omija CSP strony.
 * @param {boolean} [force] wyrejestruj i zarejestruj ponownie (zmiana wykluczeń)
 */
async function registerMainWorldScript(force = false) {
  await settingsReady;
  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [MAIN_SCRIPT_ID] });
    if (existing.length && !force) return;
    if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: [MAIN_SCRIPT_ID] });
    const excludeMatches = excludeMatchesFor(settings.excludedDomains);
    await chrome.scripting.registerContentScripts([{
      id: MAIN_SCRIPT_ID,
      js: ['src/injected.js'],
      matches: ['<all_urls>'],
      ...(excludeMatches.length ? { excludeMatches } : {}),
      runAt: 'document_start',
      world: 'MAIN',
      allFrames: true,
      matchOriginAsFallback: true,
      persistAcrossSessions: true
    }]);
    log.info('Zarejestrowano injected.js (MAIN world)');
  } catch (e) {
    log.error('Rejestracja injected.js nie powiodła się', { err: String(e) });
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  const s = await getSettings();
  await chrome.storage.local.set({ settings: s });
  await registerMainWorldScript(true);
});
chrome.runtime.onStartup.addListener(() => registerMainWorldScript());
registerMainWorldScript();

/* =============================================================================
 * Stan kart i wykrytych strumieni
 * ========================================================================== */

/**
 * @typedef {Object} TabState
 * @property {string} pageUrl
 * @property {string} [title]
 * @property {string} [thumbnail]
 * @property {number} [duration]
 * @property {Record<string, object>} streams id -> stream
 * @property {string[]} children URL-e (i ścieżki bez query) playlist podrzędnych
 * @property {string[]} notes komunikaty ekstraktorów
 * @property {boolean} mse czy strona używa MediaSource
 */

/** @type {Map<number, TabState>} */
const tabs = new Map();
/** @type {Map<number, Set<string>>} przetwarzane właśnie detekcje (nie trwałe) */
const inFlight = new Map();
/** @type {Array<{tabId:number, test:(url:string)=>boolean, resolve:(url:string)=>void}>} */
const refreshWaiters = [];

let jobs = [];

const stateReady = (async () => {
  const [{ tabsState }, { jobsState }] = await Promise.all([
    chrome.storage.session.get('tabsState').catch(() => ({})),
    chrome.storage.local.get('jobsState')
  ]);
  for (const [id, st] of Object.entries(tabsState || {})) tabs.set(Number(id), st);
  jobs = Array.isArray(jobsState) ? jobsState : [];
  await reconcileJobsAfterRestart();
})();

function debounce(fn, ms) {
  let t = null;
  return () => { clearTimeout(t); t = setTimeout(fn, ms); };
}

const persistTabs = debounce(() => {
  const obj = {};
  for (const [id, st] of tabs) {
    const streams = {};
    for (const [sid, s] of Object.entries(st.streams)) {
      streams[sid] = s.manifestText && s.manifestText.length > 200000 ? { ...s, manifestText: null } : s;
    }
    obj[id] = { ...st, streams };
  }
  chrome.storage.session.set({ tabsState: obj }).catch((e) => log.warn('Zapis stanu kart nie powiódł się', { err: String(e) }));
}, 500);

const persistJobs = debounce(() => {
  chrome.storage.local.set({ jobsState: jobs });
}, 400);

/** @param {number} tabId @param {string} [pageUrl] @returns {TabState} */
function getTab(tabId, pageUrl) {
  let st = tabs.get(tabId);
  if (!st) {
    st = { pageUrl: pageUrl || '', streams: {}, children: [], notes: [], mse: false };
    tabs.set(tabId, st);
  }
  if (pageUrl && !st.pageUrl) st.pageUrl = pageUrl;
  return st;
}

/** @param {number} tabId @param {string} url */
function resetTab(tabId, url) {
  tabs.set(tabId, { pageUrl: url || '', streams: {}, children: [], notes: [], mse: false });
  inFlight.delete(tabId);
  persistTabs();
  updateBadge(tabId);
}

/** Widok strumieni dla UI (bez ciężkich pól). */
function publicStreams(tabId) {
  const st = tabs.get(tabId);
  if (!st) return [];
  return Object.values(st.streams)
    .map(({ manifestText, ...rest }) => rest)
    .sort((a, b) => (b.source.startsWith('extractor') ? 1 : 0) - (a.source.startsWith('extractor') ? 1 : 0) || a.createdAt - b.createdAt);
}

function updateBadge(tabId) {
  const n = tabs.get(tabId) ? Object.keys(tabs.get(tabId).streams).length : 0;
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#e8590c' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => {});
}

function notifyTab(tabId) {
  updateBadge(tabId);
  const st = tabs.get(tabId);
  chrome.tabs.sendMessage(tabId, { type: 'streams:updated', streams: publicStreams(tabId), notes: st ? st.notes : [] }, { frameId: 0 }).catch(() => {});
}

const pathOf = (u) => String(u).split('?')[0].split('#')[0];

/**
 * Dodaje (lub scala) strumień w stanie karty.
 * @param {number} tabId
 * @param {import('./extractors/universal.js').StreamDraft} draft
 */
function addStream(tabId, draft) {
  const st = getTab(tabId);
  const id = draft.key;
  const childSet = new Set(st.children);
  if (childSet.has(draft.url) || childSet.has(pathOf(draft.url))) return;
  // Strumienie ekstraktora mają pierwszeństwo przed tymi samymi plikami z przechwycenia.
  for (const c of draft.childUrls || []) { childSet.add(c); childSet.add(pathOf(c)); }
  st.children = [...childSet];
  for (const [sid, s] of Object.entries(st.streams)) {
    if (sid !== id && (childSet.has(s.url) || childSet.has(pathOf(s.url)))) delete st.streams[sid];
  }
  const prev = st.streams[id];
  if (prev && prev.source.startsWith('extractor') && !draft.source.startsWith('extractor')) return;
  st.streams[id] = {
    ...draft,
    id,
    tabId,
    title: draft.title || st.title || hostOf(st.pageUrl),
    thumbnail: draft.thumbnail || st.thumbnail || null,
    duration: draft.duration || st.duration || null,
    pageUrl: st.pageUrl,
    createdAt: prev ? prev.createdAt : Date.now()
  };
  if (!prev) log.info('Wykryto strumień', { tabId, kind: draft.kind, url: draft.url, source: draft.source });
  persistTabs();
  notifyTab(tabId);
}

/* =============================================================================
 * Sieć: fetch z Refererem, sonda rozmiaru
 * ========================================================================== */

/**
 * fetch z tymczasową regułą DNR ustawiającą Referer/Origin.
 * @param {string} url
 * @param {{referer?:string,method?:string,body?:any,headers?:object,credentials?:RequestCredentials,timeout?:number,range?:string}} [o]
 * @returns {Promise<Response>}
 */
async function fetchWithReferer(url, o = {}) {
  const run = async () => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), o.timeout || 20000);
    try {
      const headers = { ...(o.headers || {}) };
      if (o.range) headers.Range = o.range;
      const res = await fetch(url, {
        method: o.method || 'GET', body: o.body, headers, credentials: o.credentials || 'include',
        cache: 'no-store', redirect: 'follow', signal: ctl.signal
      });
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      return res;
    } finally { clearTimeout(timer); }
  };
  return o.referer ? withReferer([url], o.referer, run) : run();
}

/**
 * Ustala rozmiar i typ pliku zapytaniem Range bytes=0-0.
 * @returns {Promise<{size:number|null,contentType:string|null,ranges:boolean}>}
 */
async function probe(url, o = {}) {
  const res = await fetchWithReferer(url, { ...o, range: 'bytes=0-0', timeout: 15000 });
  const cr = res.headers.get('content-range');
  const total = cr && /\/(\d+)$/.exec(cr);
  const size = total ? Number(total[1]) : Number(res.headers.get('content-length') || 0) || null;
  try { res.body && res.body.cancel(); } catch (_) {}
  return { size, contentType: res.headers.get('content-type'), ranges: res.status === 206 };
}

/** Kontekst przekazywany ekstraktorom. */
function makeCtx({ tabId, frameId = 0, pageUrl, pageTitle }) {
  return {
    tabId, frameId, pageUrl, pageTitle, settings, log,
    fetchText: (url, o) => fetchWithReferer(url, o).then((r) => r.text()),
    fetchJson: (url, o) => fetchWithReferer(url, o).then((r) => r.json()),
    probe: (url, o) => probe(url, o),
    async execInFrame(func) {
      const [res] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func, world: 'MAIN' });
      return res ? res.result : undefined;
    }
  };
}

/* =============================================================================
 * Detekcja
 * ========================================================================== */

/**
 * Przetwarza listę wykrytych zasobów z jednej ramki.
 * @param {number} tabId
 * @param {number} frameId
 * @param {Array<object>} items
 * @param {{url?:string,title?:string,thumbnail?:string,duration?:number,isTop?:boolean}} page
 */
async function handleDetections(tabId, frameId, items, page = {}) {
  await stateReady;
  await settingsReady;
  const st = getTab(tabId, page.isTop ? page.url : undefined);
  if (page.isTop) {
    if (page.title) st.title = page.title;
    if (page.thumbnail) st.thumbnail = page.thumbnail;
    if (page.duration) st.duration = page.duration;
  }
  let flying = inFlight.get(tabId);
  if (!flying) { flying = new Set(); inFlight.set(tabId, flying); }

  await Promise.all(items.map(async (det) => {
    // Odświeżanie tokenów czeka na nowe wystąpienie tego samego zasobu.
    for (let i = refreshWaiters.length - 1; i >= 0; i--) {
      const w = refreshWaiters[i];
      if (w.tabId === tabId && w.test(det.url)) { refreshWaiters.splice(i, 1); w.resolve(det.url); }
    }
    if (isAdUrl(det.url)) return;
    const children = new Set(st.children);
    if (children.has(det.url) || children.has(pathOf(det.url))) return;
    const key = det.kind + '|' + pathOf(det.url);
    if (flying.has(key) && !det.body) return;
    flying.add(key);
    try {
      const ctx = makeCtx({ tabId, frameId, pageUrl: det.frameUrl || st.pageUrl, pageTitle: st.title });
      const draft = await buildFromDetection(det, ctx);
      if (draft) addStream(tabId, { ...draft, source: draft.source || 'universal', via: det.via });
    } catch (e) {
      log.warn('Nie udało się przetworzyć zasobu', { url: det.url, err: String(e) });
      flying.delete(key);
    }
  }));
}

/**
 * Uruchamia ekstraktor dla URL-a strony/ramki, jeśli jakiś pasuje.
 * @param {number} tabId
 * @param {number} frameId
 * @param {string} url
 */
async function runExtractor(tabId, frameId, url) {
  await stateReady;
  const ex = findExtractor(url);
  if (!ex) return;
  const st = getTab(tabId);
  log.info(`Ekstraktor ${ex.id}`, { url });
  try {
    const { streams, notes } = await ex.extract(makeCtx({ tabId, frameId, pageUrl: url, pageTitle: st.title }));
    for (const n of notes || []) if (!st.notes.includes(n)) st.notes.push(n);
    for (const s of streams || []) addStream(tabId, { ...s, extractorId: ex.id });
    notifyTab(tabId);
  } catch (e) {
    log.error(`Ekstraktor ${ex.id} zgłosił błąd`, { err: String(e) });
  }
}

/* -------------------------- webRequest (sieć) -------------------------- */
// Wybór: webRequest uzupełnia hooki JS, bo widzi też żądania z workerów i natywnego playera.
chrome.webRequest.onHeadersReceived.addListener((d) => {
  if (d.tabId < 0 || d.statusCode >= 400) return;
  const h = (name) => {
    const x = (d.responseHeaders || []).find((y) => y.name.toLowerCase() === name);
    return x ? x.value : '';
  };
  const ct = h('content-type');
  const kind = classifyUrl(d.url, ct);
  if (kind !== 'hls' && kind !== 'dash' && kind !== 'file') return;
  if (isAdUrl(d.url)) return;
  const cr = h('content-range');
  const total = cr && /\/(\d+)$/.exec(cr);
  const size = total ? Number(total[1]) : Number(h('content-length') || 0) || null;
  if (kind === 'file' && size && size < (settings.minSizeKB || 0) * 1024) return;
  if (settings.excludedDomains.length) {
    const host = (() => { try { return new URL(d.initiator || d.url).hostname; } catch (_) { return ''; } })();
    if (settings.excludedDomains.some((x) => host === x || host.endsWith('.' + x))) return;
  }
  chrome.tabs.get(d.tabId).then((tab) => {
    const tabUrl = tab.url || '';
    let frameUrl = tabUrl;
    if (d.frameId !== 0 && d.initiator && !tabUrl.startsWith(d.initiator)) frameUrl = d.initiator + '/';
    handleDetections(d.tabId, d.frameId, [{ kind, url: d.url, contentType: ct, size, via: 'webRequest', frameUrl }], { url: tabUrl, title: tab.title, isTop: true });
  }).catch(() => {});
}, { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other', 'object'] }, ['responseHeaders']);

/* --------------------------- cykl życia kart --------------------------- */
chrome.tabs.onRemoved.addListener((tabId) => {
  tabs.delete(tabId);
  inFlight.delete(tabId);
  persistTabs();
});
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading' && info.url) resetTab(tabId, info.url);
  else if (info.status === 'loading' && !info.url) {
    // Przeładowanie tej samej strony — czyścimy listę, ekstraktor zadziała po tab:hello.
    chrome.tabs.get(tabId).then((t) => resetTab(tabId, t.url)).catch(() => {});
  }
});

/* =============================================================================
 * Dokument offscreen
 * ========================================================================== */
let creatingOffscreen = null;

/** Tworzy dokument offscreen, jeśli nie istnieje, i czeka na jego gotowość. */
async function ensureOffscreen() {
  const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (!ctxs.length) {
    if (!creatingOffscreen) {
      creatingOffscreen = (async () => {
        // Chrome/Brave czasem zgłasza „Page failed to load." przy starcie dokumentu (np. tuż po
        // przeładowaniu wtyczki lub gdy poprzedni dokument jeszcze się zamyka) — ponawiamy.
        let lastErr;
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            await chrome.offscreen.createDocument({
              url: OFFSCREEN_PATH,
              reasons: ['WORKERS', 'BLOBS'],
              justification: 'Pobieranie segmentów wideo do OPFS, deszyfrowanie AES-128 i remux ffmpeg.wasm.'
            });
            return;
          } catch (e) {
            lastErr = e;
            const msg = String((e && e.message) || e);
            // Dokument już istnieje (wyścig) — to nie błąd.
            if (/single offscreen|already/i.test(msg)) return;
            log.warn('createDocument nie powiodło się — ponawiam', { attempt: attempt + 1, err: msg });
            await chrome.offscreen.closeDocument().catch(() => {});
            await new Promise((res) => setTimeout(res, 300 * (attempt + 1)));
          }
        }
        throw lastErr;
      })().finally(() => { creatingOffscreen = null; });
    }
    await creatingOffscreen;
  }
  for (let i = 0; i < 50; i++) {
    const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'ping' }).catch(() => null);
    if (r === 'pong') return;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('Dokument offscreen nie odpowiada');
}

/** @param {object} msg @returns {Promise<any>} */
async function toOffscreen(msg) {
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ target: 'offscreen', ...msg });
}

async function offscreenExists() {
  const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  return ctxs.length > 0;
}

/* =============================================================================
 * Kolejka pobrań
 * ========================================================================== */

/** Po restarcie SW/przeglądarki: zadania „w trakcie” bez żywego offscreen → wstrzymane (wznowialne z OPFS). */
async function reconcileJobsAfterRestart() {
  const active = jobs.filter((j) => ACTIVE_STATES.has(j.status));
  if (!active.length) return;
  let alive = [];
  if (await offscreenExists()) {
    alive = (await chrome.runtime.sendMessage({ target: 'offscreen', type: 'jobs:active' }).catch(() => [])) || [];
  }
  for (const j of active) {
    if (!alive.includes(j.id)) { j.status = 'paused'; j.error = 'Przerwane (restart) — kliknij Wznów'; }
  }
  persistJobs();
}

const findJob = (id) => jobs.find((j) => j.id === id);

/** Skraca etykietę jakości do nazwy pliku (np. "1080p · 5000 kb/s" -> "1080p"). */
function qualityTag(variant) {
  if (!variant) return '';
  if (variant.height) return `${variant.height}p`;
  return String(variant.label || '').split('·')[0].trim();
}

/** Dopisuje SxxEyy z adresu strony, jeśli tytuł go nie zawiera. */
function withEpisode(title, pageUrl) {
  const u = String(pageUrl || '').toLowerCase();
  const m = /s(\d{1,2})[-_]?e(\d{1,3})/.exec(u)
    || /sezon[-_/]?(\d{1,2}).*?odcinek[-_/]?(\d{1,3})/.exec(u);
  if (!m || /s\d{1,2}\s?e\d{1,3}|odcinek\s*\d/i.test(title || '')) return title;
  return `${title} S${m[1].padStart(2, '0')}E${m[2].padStart(2, '0')}`;
}

/**
 * Tworzy zadanie z żądania UI.
 * @param {number} tabId
 * @param {{streamId:string,variantId?:string,audioId?:string|null,subtitleIds?:string[]}} req
 * @returns {object|null}
 */
function createJob(tabId, req) {
  const st = tabs.get(tabId);
  const s = st && st.streams[req.streamId];
  if (!s) return null;
  if (s.drm) {
    log.warn('Strumień chroniony DRM — pomijam', { drm: s.drm, url: s.url });
    return { id: uid(), status: 'error', error: `Chronione DRM (${s.drm}) — niepobieralne`, title: s.title, createdAt: Date.now(), progress: {} };
  }
  const variant = s.variants.find((v) => v.id === req.variantId) || s.variants[0];
  // s.audio === null oznacza brak osobnych ścieżek; req.audioId === null oznacza „domyślne".
  const audioList = s.audio || [];
  let audio = req.audioId ? audioList.find((a) => a.id === req.audioId) || null : null;
  if (!audio && s.kind === 'hls' && variant && variant.audioGroup) {
    // Wariant HLS z grupą audio bez ścieżki wbudowanej — bierzemy domyślną z grupy (albo pierwszą: cda.pl ma DEFAULT=NO).
    const group = audioList.filter((a) => a.groupId === variant.audioGroup);
    audio = group.find((a) => a.isDefault) || group[0] || null;
  }
  if (!audio && (s.kind === 'dash' || s.kind === 'file') && audioList.length) audio = audioList.find((a) => a.isDefault) || audioList[0];
  const subtitles = (req.subtitleIds || []).map((id) => s.subtitles.find((x) => x.id === id)).filter(Boolean);
  const { date, time } = dateParts();
  const host = hostOf(s.pageUrl || st.pageUrl);
  const quality = qualityTag(variant);
  const base = renderTemplate(settings.filenameTemplate, { title: withEpisode(s.title, s.pageUrl || st.pageUrl), quality, date, time, host, id: s.id });
  const folder = [sanitizeFilename(settings.rootFolder || 'GrabIt'), settings.subfolderPerDomain ? sanitizeFilename(host) : null].filter(Boolean).join('/');
  const estimatedSize = (variant && variant.size || 0) + (audio && audio.size || 0) || null;
  return {
    id: uid(),
    createdAt: Date.now(),
    status: 'queued',
    error: null,
    progress: { phase: 'queued', done: 0, total: 0, bytes: 0, speed: 0 },
    tabId,
    pageUrl: s.pageUrl || st.pageUrl,
    referer: s.referer || s.pageUrl || st.pageUrl,
    extractorId: s.extractorId || 'universal',
    kind: s.kind,
    url: s.url,
    manifestText: s.manifestText || null,
    variantId: variant ? variant.id : null,
    video: variant ? { id: variant.id, url: variant.url || null, label: variant.label } : null,
    audio: audio ? { id: audio.id, url: audio.url || null, label: audio.label, lang: audio.lang } : null,
    // Dla kind:'file' osobny plik audio (składany w offscreen z wideo, -c copy).
    audioUrl: s.kind === 'file' && audio && audio.url ? audio.url : null,
    audioRequested: req.audioId ? 'wybrane' : 'domyślne',
    subtitles: subtitles.map((x) => ({ id: x.id, url: x.url || null, label: x.label, lang: x.lang })),
    title: s.title,
    quality,
    duration: s.duration || null,
    thumbnail: s.thumbnail || null,
    ext: s.ext || null,
    filenameBase: base,
    folder,
    estimatedSize,
    ruleIds: [],
    downloads: [],
    outputs: []
  };
}

/** Uruchamia zadania z kolejki do limitu równoległości. */
async function runQueue() {
  await stateReady;
  await settingsReady;
  if (settings.queuePaused) return;
  // 'saving' nie zajmuje slotu: sieć już skończyła, a zapis może długo czekać (np. na okno „Zapisz jako").
  let running = jobs.filter((j) => ACTIVE_STATES.has(j.status) && j.status !== 'saving').length;
  for (const job of jobs) {
    if (running >= settings.parallelJobs) break;
    if (job.status !== 'queued') continue;
    if (settings.maxJobMB > 0 && job.estimatedSize && job.estimatedSize > settings.maxJobMB * 1024 * 1024) {
      job.status = 'error';
      job.error = `Szacowany rozmiar przekracza limit ${settings.maxJobMB} MB`;
      continue;
    }
    running++;
    startJob(job).catch((e) => {
      job.status = 'error';
      job.error = String(e && e.message || e);
      log.error('Start zadania nie powiódł się', { id: job.id, err: job.error });
      persistJobs();
      pushJobsToTab(job.tabId);
    });
  }
  persistJobs();
}

/** @param {object} job */
async function startJob(job) {
  job.status = 'running';
  job.error = null;
  job.progress = { ...job.progress, phase: 'resolving' };
  persistJobs();
  pushJobsToTab(job.tabId);
  const urls = [job.url, job.video && job.video.url, job.audio && job.audio.url, ...job.subtitles.map((x) => x.url)].filter(Boolean);
  const rid = await addRefererRule(urls, job.referer, 3);
  if (rid) job.ruleIds.push(rid);
  log.info('Start pobierania', { id: job.id, title: job.title, kind: job.kind });
  await toOffscreen({ type: 'job:run', job: offscreenSpec(job), settings });
}

/** Dane zadania potrzebne w offscreen. */
function offscreenSpec(job) {
  return {
    id: job.id, kind: job.kind, url: job.url, manifestText: job.manifestText, referer: job.referer,
    video: job.video, audio: job.audio, audioUrl: job.audioUrl || null, subtitles: job.subtitles, ext: job.ext, title: job.title,
    duration: job.duration, filenameBase: job.filenameBase, finishOnly: !!job.finishOnly
  };
}

async function finishJobRules(job) {
  await removeRules(job.ruleIds || []);
  job.ruleIds = [];
}

/** @param {string} id */
async function pauseJob(id) {
  const job = findJob(id);
  if (!job) return;
  if (ACTIVE_STATES.has(job.status)) await toOffscreen({ type: 'job:pause', jobId: id }).catch(() => {});
  if (job.status === 'queued' || ACTIVE_STATES.has(job.status)) job.status = 'paused';
  await finishJobRules(job);
  persistJobs();
  runQueue();
}

/** @param {string} id */
function resumeJob(id) {
  const job = findJob(id);
  if (!job || !['paused', 'error'].includes(job.status)) return;
  job.status = 'queued';
  job.error = null;
  persistJobs();
  runQueue();
}

/** Kończy nagrywanie live i zapisuje to, co pobrano (także dla wstrzymanych i błędnych). @param {string} id */
async function finishJob(id) {
  const job = findJob(id);
  if (!job) return;
  job.finishOnly = true;
  if (ACTIVE_STATES.has(job.status)) await toOffscreen({ type: 'job:finish', jobId: id });
  else resumeJob(id);
  persistJobs();
}

/** @param {string} id */
async function cancelJob(id) {
  const job = findJob(id);
  if (!job) return;
  if (await offscreenExists()) await chrome.runtime.sendMessage({ target: 'offscreen', type: 'job:cancel', jobId: id }).catch(() => {});
  await finishJobRules(job);
  job.status = 'canceled';
  persistJobs();
  runQueue();
}

/** Zapisuje pliki wynikowe przez chrome.downloads. */
async function saveOutputs(job, outputs) {
  job.status = 'saving';
  job.progress = { ...job.progress, phase: 'saving' };
  const base = `${job.folder}/${job.filenameBase}`;
  job.downloads = [];
  const files = [];
  for (const o of outputs) {
    const filename = `${base}${o.suffix || ''}.${o.ext}`;
    try {
      const downloadId = await chrome.downloads.download({ url: o.blobUrl, filename, conflictAction: 'uniquify', saveAs: false });
      job.downloads.push({ id: downloadId, state: 'in_progress', filename });
      files.push({ file: filename.split('/').pop(), kind: o.kind, size: o.size || null });
    } catch (e) {
      log.error('chrome.downloads.download nie powiodło się', { filename, err: String(e) });
      job.error = `Zapis ${filename}: ${e.message}`;
    }
  }
  if (settings.sidecarJson) {
    const meta = {
      title: job.title,
      pageUrl: job.pageUrl,
      sourceUrl: job.url,
      kind: job.kind,
      quality: job.quality,
      video: job.video && { id: job.video.id, label: job.video.label },
      audio: job.audio && { id: job.audio.id, label: job.audio.label, lang: job.audio.lang },
      // Skąd realnie wzięto audio w offscreen (manifest DASH/HLS, osobny plik) i czy był to wybór awaryjny.
      audioSource: job.audioInfo
        ? {
          source: job.audioInfo.source,
          id: job.audioInfo.id ?? null,
          label: job.audioInfo.label ?? null,
          lang: job.audioInfo.lang ?? null,
          fallback: !!job.audioInfo.fallback,
          requested: job.audioRequested || null,
          verifiedInOutput: job.audioInfo.verified ?? null
        }
        : { source: 'brak-osobnej-ścieżki', fallback: false, requested: job.audioRequested || null },
      subtitles: job.subtitles.map((s) => ({ label: s.label, lang: s.lang })),
      duration: job.duration,
      thumbnail: job.thumbnail,
      extractor: job.extractorId,
      downloadedAt: new Date().toISOString(),
      files,
      notes: outputs.filter((o) => o.note).map((o) => o.note)
    };
    const url = 'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(meta, null, 2));
    try {
      const downloadId = await chrome.downloads.download({ url, filename: `${base}.json`, conflictAction: 'uniquify', saveAs: false });
      job.downloads.push({ id: downloadId, state: 'in_progress', filename: `${base}.json` });
    } catch (e) {
      log.warn('Zapis sidecar .json nie powiódł się', { err: String(e) });
    }
  }
  if (!job.downloads.length) {
    job.status = 'error';
    job.error = job.error || 'Nie udało się zapisać plików';
  }
  persistJobs();
}

chrome.downloads.onChanged.addListener(async (delta) => {
  await stateReady;
  if (!delta.state) return;
  const job = jobs.find((j) => (j.downloads || []).some((d) => d.id === delta.id));
  if (!job) return;
  const d = job.downloads.find((x) => x.id === delta.id);
  d.state = delta.state.current;
  if (job.downloads.every((x) => x.state !== 'in_progress')) {
    const failed = job.downloads.filter((x) => x.state === 'interrupted');
    job.status = failed.length ? 'error' : 'done';
    if (failed.length) job.error = `Przerwano zapis: ${failed.map((x) => x.filename).join(', ')}`;
    job.progress = { ...job.progress, phase: job.status };
    await finishJobRules(job);
    // Pliki w OPFS sprzątamy dopiero po zakończeniu zapisu na dysk (blob URL musi żyć do końca).
    if (job.status === 'done') chrome.runtime.sendMessage({ target: 'offscreen', type: 'job:cleanup', jobId: job.id }).catch(() => {});
    log.info(job.status === 'done' ? 'Pobrano' : 'Błąd zapisu', { id: job.id, title: job.title });
    persistJobs();
    pushJobsToTab(job.tabId);
    runQueue();
  } else {
    persistJobs();
  }
});

/* -------------------- odświeżanie tokenów (403 / 410) -------------------- */

/**
 * Próbuje uzyskać świeże URL-e źródła dla zadania (wideo/manifest + osobne audio, jeśli jest).
 * Kolejność: ekstraktor.refresh() → przeładowanie karty źródłowej w tle → nowa nieaktywna karta.
 * Ścieżka generyczna zna tylko jeden URL, więc zwraca audioUrl = null.
 * @param {object} job
 * @returns {Promise<{url:string,audioUrl:string|null}|null>}
 */
async function refreshJobSource(job) {
  job.status = 'refreshing';
  persistJobs();
  const ex = getExtractorById(job.extractorId);
  if (ex && typeof ex.refresh === 'function') {
    try {
      const tab = await chrome.tabs.get(job.tabId).catch(() => null);
      const sameTab = tab && tab.url && pathOf(tab.url) === pathOf(job.pageUrl);
      const r = await ex.refresh(job, makeCtx({ tabId: sameTab ? job.tabId : null, pageUrl: job.pageUrl, pageTitle: job.title }));
      if (r && r.url) return { url: r.url, audioUrl: r.audioUrl || null };
    } catch (e) {
      log.warn('Odświeżenie przez ekstraktor nie powiodło się', { err: String(e) });
    }
  }
  // Generyczne: czekamy, aż strona ponownie zażąda zasobu o tej samej ścieżce.
  const target = job.kind === 'file' && job.video && job.video.url ? job.video.url : job.url;
  const targetPath = pathOf(target);
  const targetHost = hostOf(target);
  let tabId = null;
  let created = false;
  const tab = await chrome.tabs.get(job.tabId).catch(() => null);
  if (tab && tab.url && pathOf(tab.url) === pathOf(job.pageUrl) && !tab.active) {
    tabId = tab.id;
  } else {
    const t = await chrome.tabs.create({ url: job.pageUrl, active: false });
    tabId = t.id;
    created = true;
  }
  const waitFor = new Promise((resolve) => {
    const w = {
      tabId,
      test: (u) => pathOf(u) === targetPath || (hostOf(u) === targetHost && classifyUrl(u) === classifyUrl(target) && job.kind !== 'file'),
      resolve
    };
    refreshWaiters.push(w);
    setTimeout(() => {
      const i = refreshWaiters.indexOf(w);
      if (i >= 0) refreshWaiters.splice(i, 1);
      resolve(null);
    }, 45000);
  });
  if (!created) await chrome.tabs.reload(tabId).catch(() => {});
  // Ekstraktor strony (np. cda) zadziała po tab:hello; jego strumienie też spełniają waiter.
  const url = await waitFor;
  if (created) chrome.tabs.remove(tabId).catch(() => {});
  return url ? { url, audioUrl: null } : null;
}

/* =============================================================================
 * Wiadomości
 * ========================================================================== */

function jobsForTab(tabId) {
  return jobs.filter((j) => j.tabId === tabId).map((j) => ({ id: j.id, title: j.title, status: j.status, progress: j.progress, error: j.error }));
}

const lastTabPush = new Map();
function pushJobsToTab(tabId, force = true) {
  if (tabId == null) return;
  const now = Date.now();
  if (!force && now - (lastTabPush.get(tabId) || 0) < 1000) return;
  lastTabPush.set(tabId, now);
  chrome.tabs.sendMessage(tabId, { type: 'job:progress', jobs: jobsForTab(tabId) }, { frameId: 0 }).catch(() => {});
}

/** Obsługa wiadomości z dokumentu offscreen. */
async function onOffscreenMessage(msg) {
  await stateReady;
  const job = msg.jobId ? findJob(msg.jobId) : null;
  switch (msg.type) {
    case 'keepalive':
      return true;
    case 'log':
      log.add(msg.level || 'info', msg.msg, msg.data);
      return true;
    case 'job:progress':
      if (job && job.status !== 'paused' && job.status !== 'canceled') {
        job.progress = { ...job.progress, ...msg.progress };
        const ph = msg.progress.phase;
        if (ACTIVE_STATES.has(job.status) && job.status !== 'saving' && ph) {
          job.status = ph === 'muxing' ? 'muxing' : ph === 'refreshing' ? 'refreshing' : 'running';
        }
        persistJobs();
        pushJobsToTab(job.tabId, false);
      }
      return true;
    case 'job:hosts':
      if (job && job.referer) {
        const rid = await addRefererRule(msg.hosts || [], job.referer, 3);
        if (rid) job.ruleIds.push(rid);
        persistJobs();
      }
      return { ok: true };
    case 'job:refresh': {
      if (!job) return { error: 'brak zadania' };
      log.warn('Token wygasł — odświeżam źródło', { id: job.id, reason: msg.reason });
      const fresh = await refreshJobSource(job);
      if (!fresh) {
        job.status = 'running';
        return { error: 'Nie udało się odświeżyć tokenu' };
      }
      const { url, audioUrl } = fresh;
      if (job.kind === 'file' && job.video) {
        job.video.url = url;
        if (audioUrl) {
          job.audioUrl = audioUrl;
          if (job.audio) job.audio.url = audioUrl;
        }
      } else { job.url = url; job.manifestText = null; }
      const rid = await addRefererRule([url, audioUrl].filter(Boolean), job.referer, 3);
      if (rid) job.ruleIds.push(rid);
      job.status = 'running';
      persistJobs();
      log.info('Nowy URL źródła', { id: job.id, url, audioUrl });
      return { url, audioUrl };
    }
    case 'job:status':
      if (job) {
        if (msg.status === 'error') {
          job.status = 'error';
          job.error = msg.error || 'Błąd';
          await finishJobRules(job);
          log.error('Zadanie zakończone błędem', { id: job.id, err: job.error });
        } else if (msg.status === 'paused' && job.status !== 'canceled') {
          job.status = 'paused';
        }
        persistJobs();
        pushJobsToTab(job.tabId);
        runQueue();
      }
      return true;
    case 'job:outputs':
      if (job) {
        job.outputs = (msg.outputs || []).map(({ blobUrl, ...o }) => o);
        job.audioInfo = msg.audioInfo || null;
        await saveOutputs(job, msg.outputs || []);
        pushJobsToTab(job.tabId);
      }
      return true;
    default:
      return undefined;
  }
}

/** Obsługa wiadomości z content scriptów, popupu i opcji. */
async function onUiMessage(msg, sender) {
  await stateReady;
  await settingsReady;
  const tabId = sender.tab ? sender.tab.id : msg.tabId;
  const frameId = sender.frameId || 0;
  switch (msg.type) {
    case 'media:detected':
      if (tabId != null) handleDetections(tabId, frameId, msg.items || [], msg.page || {});
      return true;
    case 'page:meta': {
      if (tabId == null || !msg.page || !msg.page.isTop) return true;
      const st = getTab(tabId, msg.page.url);
      st.title = msg.page.title || st.title;
      st.thumbnail = msg.page.thumbnail || st.thumbnail;
      st.duration = msg.page.duration || st.duration;
      let changed = false;
      for (const s of Object.values(st.streams)) {
        if (!s.duration && st.duration) { s.duration = st.duration; changed = true; }
        if (!s.thumbnail && st.thumbnail) { s.thumbnail = st.thumbnail; changed = true; }
      }
      persistTabs();
      if (changed) notifyTab(tabId);
      return true;
    }
    case 'page:mse':
      if (tabId != null) getTab(tabId).mse = true;
      return true;
    case 'tab:hello': {
      if (tabId == null) return true;
      const isTop = !msg.page || msg.page.isTop !== false;
      const st = getTab(tabId, isTop ? msg.url : undefined);
      if (isTop && msg.page && msg.page.title) st.title = msg.page.title;
      runExtractor(tabId, frameId, msg.url);
      notifyTab(tabId);
      return true;
    }
    case 'tab:navigated':
      if (tabId != null) {
        resetTab(tabId, msg.url);
        const st = getTab(tabId, msg.url);
        if (msg.page) { st.title = msg.page.title; st.thumbnail = msg.page.thumbnail; }
        runExtractor(tabId, 0, msg.url);
        notifyTab(tabId);
      }
      return true;
    case 'tab:rescan':
      if (tabId != null) {
        const st = getTab(tabId);
        st.notes = [];
        inFlight.delete(tabId);
        runExtractor(tabId, 0, msg.url || st.pageUrl);
      }
      return true;
    case 'tab:getStreams': {
      const st = tabs.get(tabId);
      return { streams: publicStreams(tabId), notes: st ? st.notes : [], mse: st ? st.mse : false, jobs: jobsForTab(tabId) };
    }
    case 'download:start': {
      // Jawne „Pobierz" zdejmuje globalną pauzę — inaczej zadanie wisiałoby „w kolejce" bez końca.
      if (settings.queuePaused) settings = await updateSettings({ queuePaused: false });
      const created = [];
      for (const req of msg.requests || []) {
        const job = createJob(tabId, req);
        if (job) { jobs.push(job); created.push(job.id); }
      }
      persistJobs();
      runQueue();
      pushJobsToTab(tabId);
      return { ok: true, jobIds: created };
    }
    case 'queue:get':
      return {
        jobs: jobs.map(({ manifestText, ...j }) => j),
        settings,
        log: log.items.slice(-80)
      };
    case 'job:pause': await pauseJob(msg.id); return { ok: true };
    case 'job:resume': resumeJob(msg.id); return { ok: true };
    case 'job:cancel': await cancelJob(msg.id); return { ok: true };
    case 'job:finish': await finishJob(msg.id); return { ok: true };
    case 'job:retry': resumeJob(msg.id); return { ok: true };
    case 'job:remove': {
      const job = findJob(msg.id);
      if (job && ACTIVE_STATES.has(job.status)) await cancelJob(msg.id);
      if (job && job.status !== 'done' && await offscreenExists()) {
        chrome.runtime.sendMessage({ target: 'offscreen', type: 'job:cleanup', jobId: msg.id }).catch(() => {});
      }
      jobs = jobs.filter((j) => j.id !== msg.id);
      persistJobs();
      return { ok: true };
    }
    case 'queue:clearFinished':
      jobs = jobs.filter((j) => !['done', 'canceled'].includes(j.status));
      persistJobs();
      // Sprzątanie osieroconych katalogów OPFS (np. po awarii przeglądarki).
      if (await offscreenExists()) {
        chrome.runtime.sendMessage({ target: 'offscreen', type: 'opfs:prune', keep: jobs.map((j) => j.id) }).catch(() => {});
      }
      return { ok: true };
    case 'queue:pauseAll':
      await updateSettings({ queuePaused: true });
      settings.queuePaused = true;
      for (const j of jobs) if (ACTIVE_STATES.has(j.status) || j.status === 'queued') await pauseJob(j.id);
      return { ok: true };
    case 'queue:resumeAll':
      await updateSettings({ queuePaused: false });
      settings.queuePaused = false;
      for (const j of jobs) if (j.status === 'paused') j.status = 'queued';
      persistJobs();
      runQueue();
      return { ok: true };
    case 'settings:update':
      settings = await updateSettings(msg.patch || {});
      return { ok: true, settings };
    case 'panel:open': {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab) return { ok: false };
      return chrome.tabs.sendMessage(tab.id, { type: 'panel:toggle' }, { frameId: 0 }).catch(() => ({ ok: false, reason: 'no-content-script' }));
    }
    case 'log:get':
      return { log: log.items };
    default:
      return undefined;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object' || msg.target === 'offscreen') return false;
  const handler = msg.source === 'offscreen' ? onOffscreenMessage(msg) : onUiMessage(msg, sender);
  handler.then((r) => sendResponse(r), (e) => {
    log.error('Błąd obsługi wiadomości', { type: msg.type, err: String(e) });
    sendResponse({ error: String(e) });
  });
  return true;
});

chrome.tabs.onActivated.addListener(({ tabId }) => updateBadge(tabId));

stateReady.then(() => runQueue());
