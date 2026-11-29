/**
 * GrabIt — ekstraktor cda.pl.
 *
 * Źródło danych: atrybut player_data elementu playera (JSON z id, listą jakości,
 * zaciemnionym URL-em pliku dla bieżącej jakości oraz ts/hash2 do API).
 * Pozostałe jakości pobieramy przez JSON-RPC "videoGetLink" na https://www.cda.pl/.
 * Wybór: najpierw czytamy DOM karty (ma sesję użytkownika, więc materiały premium
 * dostępne na koncie są widoczne), a dopiero potem pobieramy stronę embed — to najbardziej
 * odporne na zmiany layoutu strony głównej.
 */
import { buildFromDetection } from './universal.js';
import { decodeHtmlEntities } from '../lib/util.js';

const VIDEO_ID_RE = [
  /cda\.pl\/video\/([0-9a-z]+)/i,
  /ebd\.cda\.pl\/[0-9]+x[0-9]+\/([0-9a-z]+)/i,
  /cda\.pl\/[^/]+\/folder\/[^/]+\/vfilm\/([0-9a-z]+)/i
];

/**
 * Wyciąga ID materiału z URL-a cda.pl.
 * @param {string} url
 * @returns {string|null}
 */
export function cdaVideoId(url) {
  for (const re of VIDEO_ID_RE) {
    const m = re.exec(url);
    if (m) return m[1];
  }
  return null;
}

/**
 * Odszyfrowuje zaciemniony URL pliku z player_data.video.file
 * (ten sam algorytm co w odtwarzaczu cda: usunięcie wstawek, unescape, przesunięcie znaków ASCII o 47 w zakresie 33–126).
 * @param {string} a
 * @returns {string}
 */
export function cdaDecryptFile(a) {
  if (!a) return '';
  if (/^https?:\/\//.test(a)) return a;
  if (a.startsWith('uggc')) {
    // Stary wariant: ROT13.
    const rot = a.replace(/[a-z]/gi, (c) => {
      const b = c <= 'Z' ? 65 : 97;
      return String.fromCharCode(((c.charCodeAt(0) - b + 13) % 26) + b);
    });
    return rot;
  }
  for (const p of ['_XDDD', '_CDA', '_ADC', '_CXD', '_QWE', '_Q5', '_IKSDE']) a = a.split(p).join('');
  try { a = decodeURIComponent(a); } catch (_) { /* zostaw */ }
  let out = '';
  for (const ch of a) {
    const f = ch.charCodeAt(0);
    out += f >= 33 && f <= 126 ? String.fromCharCode(33 + ((f + 14) % 94)) : ch;
  }
  out = out.replace('.cda.mp4', '').replace('.2cda.pl', '.cda.pl').replace('.3cda.pl', '.cda.pl');
  if (out.includes('/upstream')) return 'https://' + out.replace('/upstream', '.mp4/upstream');
  return 'https://' + out + '.mp4';
}

/** Szuka player_data w HTML (atrybut w apostrofach lub cudzysłowach). */
function playerDataFromHtml(html) {
  const out = [];
  const re = /player_data\s*=\s*(?:'([^']+)'|"([^"]+)")/g;
  let m;
  while ((m = re.exec(html))) {
    const raw = decodeHtmlEntities(m[1] || m[2]);
    try { out.push(JSON.parse(raw)); } catch (_) { /* uszkodzony blok — pomijamy */ }
  }
  return out;
}

/**
 * Pobiera player_data: najpierw z DOM karty, potem ze strony embed.
 * @param {object} ctx
 * @param {string} id
 */
async function loadPlayerData(ctx, id) {
  if (ctx.tabId != null && ctx.tabId >= 0) {
    try {
      const raws = await ctx.execInFrame(() =>
        Array.from(document.querySelectorAll('[player_data]')).map((e) => e.getAttribute('player_data'))
      );
      for (const raw of raws || []) {
        try {
          const pd = JSON.parse(raw);
          if (pd && pd.video && (!id || pd.video.id === id)) return pd;
        } catch (_) {}
      }
    } catch (e) {
      ctx.log.warn('cda: odczyt DOM nie powiódł się, używam strony embed', { err: String(e) });
    }
  }
  const pages = [`https://ebd.cda.pl/620x368/${id}`, `https://www.cda.pl/video/${id}`];
  for (const url of pages) {
    try {
      const html = await ctx.fetchText(url, { referer: 'https://www.cda.pl/', credentials: 'include' });
      const found = playerDataFromHtml(html).find((pd) => pd && pd.video && pd.video.id === id) || playerDataFromHtml(html)[0];
      if (found) return found;
    } catch (e) {
      ctx.log.warn('cda: nie udało się pobrać strony', { url, err: String(e) });
    }
  }
  return null;
}

/**
 * Wywołuje API cda zwracające bezpośredni link dla danej jakości.
 * @returns {Promise<string|null>}
 */
async function apiGetLink(ctx, video, quality) {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    method: 'videoGetLink',
    id: 2,
    params: [video.id, quality, video.ts, video.hash2, {}]
  });
  const res = await ctx.fetchJson('https://www.cda.pl/', {
    method: 'POST',
    body,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
    referer: `https://ebd.cda.pl/620x368/${video.id}`,
    credentials: 'include'
  });
  const r = res && res.result;
  if (r && r.status === 'ok' && r.resp) return /^https?:/.test(r.resp) ? r.resp : 'https://' + r.resp.replace(/^\/+/, '');
  return null;
}

/**
 * Ustala listę jakości: { "480p": "sd", "720p": "hd", "1080p": "fd" } → posortowane malejąco.
 */
function qualityList(video) {
  const q = video.qualities || {};
  return Object.entries(q)
    .map(([label, code]) => ({ label, code, height: parseInt(label, 10) || 0 }))
    .sort((a, b) => b.height - a.height);
}

/**
 * Główna ekstrakcja.
 * @param {object} ctx
 * @returns {Promise<{streams:import('./universal.js').StreamDraft[],notes:string[]}>}
 */
async function extract(ctx) {
  const id = cdaVideoId(ctx.pageUrl);
  if (!id) return { streams: [], notes: [] };
  const pd = await loadPlayerData(ctx, id);
  if (!pd || !pd.video) {
    return { streams: [], notes: ['cda.pl: nie znaleziono danych playera. Materiał może wymagać zalogowania (premium) lub strona się zmieniła — przechwytywanie sieci nadal działa.'] };
  }
  const v = pd.video;
  const title = (() => { try { return decodeURIComponent(v.title || ''); } catch (_) { return v.title || ''; } })() || ctx.pageTitle || `cda ${id}`;
  const referer = `https://ebd.cda.pl/620x368/${v.id || id}`;
  const notes = [];
  const streams = [];

  const qualities = qualityList(v);
  const variants = [];
  for (const q of qualities) {
    let url = null;
    if (q.code === v.quality && v.file) url = cdaDecryptFile(v.file);
    if (!url) {
      try { url = await apiGetLink(ctx, v, q.code); } catch (e) { ctx.log.warn('cda: videoGetLink nie powiódł się', { q: q.label, err: String(e) }); }
    }
    if (url) variants.push({ id: q.code, label: q.label, url, height: q.height || undefined });
  }
  if (!variants.length && v.file) {
    variants.push({ id: v.quality || 'src', label: v.quality || 'oryginalna', url: cdaDecryptFile(v.file) });
  }
  if (variants.length) {
    // Rozmiary równolegle (Range 0-0), nie blokujemy przy błędzie.
    await Promise.all(variants.map(async (va) => {
      try { const info = await ctx.probe(va.url, { referer }); va.size = info.size || undefined; } catch (_) {}
    }));
    streams.push({
      key: 'cda:' + (v.id || id),
      kind: 'file',
      url: variants[0].url,
      referer,
      title,
      thumbnail: v.thumb || undefined,
      duration: Number(v.duration) || undefined,
      variants,
      audio: [],
      subtitles: [],
      drm: null,
      encryption: null,
      childUrls: variants.map((x) => x.url),
      source: 'extractor:cda',
      ext: 'mp4',
      extractorRef: { id: v.id || id }
    });
  }

  // Nowsze materiały (zwłaszcza premium / filmy) bywają serwowane jako DASH/HLS.
  for (const [field, kind] of [['manifest', 'dash'], ['manifest_dash', 'dash'], ['manifest_apple', 'hls'], ['manifest_hls', 'hls']]) {
    const murl = v[field];
    if (!murl || typeof murl !== 'string') continue;
    try {
      const d = await buildFromDetection({ kind, url: murl.startsWith('//') ? 'https:' + murl : murl, frameUrl: referer }, ctx);
      if (d) {
        d.title = title;
        d.thumbnail = v.thumb || undefined;
        d.source = 'extractor:cda';
        if (v.manifest_drm_proxy || v.manifest_drm_header || v.drm) d.drm = d.drm || 'widevine';
        streams.push(d);
      }
    } catch (e) {
      ctx.log.warn('cda: manifest nie do sparsowania', { field, err: String(e) });
    }
  }

  if (!streams.length) {
    notes.push(v.premium || pd.premium
      ? 'cda.pl: materiał premium — zaloguj się w tej przeglądarce na konto z dostępem i odśwież stronę.'
      : 'cda.pl: brak dostępnych źródeł w danych playera.');
  }
  return { streams, notes };
}

/**
 * Odświeża wygasły link: ponowna ekstrakcja i wybór tej samej jakości.
 * @param {{variantId:string}} job
 * @param {object} ctx
 * @returns {Promise<{url:string}|null>}
 */
async function refresh(job, ctx) {
  const { streams } = await extract(ctx);
  for (const s of streams) {
    if (s.kind !== job.kind) continue;
    if (s.kind === 'file') {
      const va = s.variants.find((x) => x.id === job.variantId) || s.variants[0];
      if (va) return { url: va.url };
    } else {
      return { url: s.url };
    }
  }
  return null;
}

export default {
  id: 'cda',
  hosts: ['cda.pl', 'www.cda.pl', 'ebd.cda.pl', 'm.cda.pl'],
  /** @param {string} url */
  matches: (url) => !!cdaVideoId(url),
  extract,
  refresh
};
