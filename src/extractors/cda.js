/**
 * GrabIt — ekstraktor cda.pl.
 *
 * Źródło danych: atrybut player_data elementu playera (JSON z id, listą jakości,
 * zaciemnionym URL-em pliku dla bieżącej jakości oraz ts/hash2 do API).
 * Pozostałe jakości pobieramy przez JSON-RPC "videoGetLink" na https://www.cda.pl/.
 * Wybór: najpierw czytamy DOM karty (ma sesję użytkownika, więc materiały premium
 * dostępne na koncie są widoczne), a dopiero potem pobieramy stronę embed — to najbardziej
 * odporne na zmiany layoutu strony głównej.
 *
 * Diagnoza (2026-12-02, publiczne filmy 19395817d2 i 2409564768, ffprobe na plikach reprezentacji):
 *  - player_data: { id, ads, video, nextVideo, autoplay, seekTo, premium, api, user, plista, ... }.
 *    W video NIE ma pól "audio", "drm", "manifest_dash" ani "premium" (premium jest na górnym poziomie;
 *    DRM sygnalizują manifest_drm_proxy / manifest_drm_header / manifest_drm_pr_* / manifest_drm_apple_*).
 *  - video.file = "" (pusty), video.quality = "auto",
 *    qualities = { "360p":"vl", "480p":"lq", "1080p":"hd", "auto":"auto" }.
 *  - video.manifest = DASH (.mpd, shaka-packager, profil on-demand / SegmentBase),
 *    video.manifest_apple = HLS (.m3u8) — te same pliki przez EXT-X-BYTERANGE.
 *  - videoGetLink dla vl/lq/hd zwraca URL .mpd (nie plik MP4!), dla "auto" — "bad param".
 *    Stary kod traktował ten URL jako kind:'file', więc „plik" był manifestem bez audio.
 *  - Pliki reprezentacji wideo (hd…mp4, lq…mp4, vl…mp4) są WIDEO-ONLY (jeden strumień h264) —
 *    dotyczy wszystkich jakości. Audio to osobny plik "a_lq….mp4" (AAC 44,1 kHz, stereo),
 *    dostępny wyłącznie jako reprezentacja audio w manifest / manifest_apple.
 *  - HLS: jedna grupa audio z DEFAULT=NO (żadna ścieżka nie ma isDefault!).
 * Wniosek: audio da się wziąć tylko z manifestu, więc gdy jest manifest, używamy ścieżki DASH (HLS jako zapas).
 * Gałąź "file" zostaje dla starszych materiałów, w których video.file / videoGetLink zwracają zwykły plik MP4
 * (te historycznie miały audio wbudowane — osobnego URL-a audio nie ma, więc audio = null).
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

/**
 * Czy URL wskazuje manifest (DASH/HLS), a nie plik wideo.
 * @param {string} url
 * @returns {'dash'|'hls'|null}
 */
export function cdaManifestKind(url) {
  const path = String(url || '').split('?')[0].split('#')[0].toLowerCase();
  if (path.endsWith('.mpd')) return 'dash';
  if (path.endsWith('.m3u8')) return 'hls';
  return null;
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
    // "auto" to adaptacja playera, a nie jakość — videoGetLink zwraca dla niej "bad param".
    .filter(([label, code]) => code !== 'auto' && label !== 'auto')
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

  const hasManifest = ['manifest', 'manifest_dash', 'manifest_apple', 'manifest_hls'].some((f) => typeof v[f] === 'string' && v[f]);
  /** URL-e manifestów zwrócone przez videoGetLink (zapas, gdy player_data ich nie podaje). */
  const apiManifests = [];
  const variants = [];
  // Gdy plik jest pusty, a manifest istnieje, videoGetLink zwraca tylko ten sam manifest z innym tokenem —
  // nie odpytujemy wtedy API dla każdej jakości.
  if (v.file || !hasManifest) {
    for (const q of qualityList(v)) {
      let url = null;
      if (q.code === v.quality && v.file) url = cdaDecryptFile(v.file);
      if (!url) {
        try { url = await apiGetLink(ctx, v, q.code); } catch (e) { ctx.log.warn('cda: videoGetLink nie powiódł się', { q: q.label, err: String(e) }); }
      }
      if (!url) continue;
      const mk = cdaManifestKind(url);
      if (mk) {
        if (!apiManifests.some((x) => x.kind === mk)) apiManifests.push({ kind: mk, url });
        continue;
      }
      variants.push({ id: q.code, label: q.label, url, height: q.height || undefined });
    }
    if (!variants.length && v.file) {
      const url = cdaDecryptFile(v.file);
      if (!cdaManifestKind(url)) variants.push({ id: v.quality || 'src', label: v.quality || 'oryginalna', url });
    }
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
      // Stare pliki MP4 z cda mają audio wbudowane; osobnego URL-a audio nie znamy.
      audio: null,
      subtitles: [],
      drm: null,
      encryption: null,
      childUrls: variants.map((x) => x.url),
      source: 'extractor:cda',
      ext: 'mp4',
      extractorRef: { id: v.id || id }
    });
  }

  // Materiały DASH/HLS (obecnie wszystkie publiczne): audio jest osobną reprezentacją w manifeście.
  // DASH ma pierwszeństwo; HLS dodajemy tylko, gdy DASH się nie udał (to te same pliki — nie dublujemy pozycji).
  const isDrm = !!(v.manifest_drm_proxy || v.manifest_drm_header || v.manifest_drm_pr_proxy || v.manifest_drm_apple_license || v.drm);
  const candidates = [];
  for (const [field, kind] of [['manifest', 'dash'], ['manifest_dash', 'dash'], ['manifest_apple', 'hls'], ['manifest_hls', 'hls']]) {
    const murl = v[field];
    if (murl && typeof murl === 'string') candidates.push({ field, kind, url: murl.startsWith('//') ? 'https:' + murl : murl });
  }
  for (const m of apiManifests) candidates.push({ field: 'videoGetLink', kind: m.kind, url: m.url });
  const got = new Set();
  for (const c of candidates) {
    if (got.has(c.kind) || (c.kind === 'hls' && got.has('dash'))) continue;
    try {
      const d = await buildFromDetection({ kind: c.kind, url: c.url, frameUrl: referer }, ctx);
      if (d) {
        d.key = `cda:${v.id || id}:${c.kind}`;
        d.title = title;
        d.thumbnail = v.thumb || undefined;
        d.duration = d.duration || Number(v.duration) || undefined;
        d.source = 'extractor:cda';
        d.extractorRef = { id: v.id || id, field: c.field };
        if (isDrm) d.drm = d.drm || 'widevine';
        if (!d.audio) ctx.log.warn('cda: manifest bez osobnej ścieżki audio', { field: c.field });
        streams.push(d);
        got.add(c.kind);
      }
    } catch (e) {
      ctx.log.warn('cda: manifest nie do sparsowania', { field: c.field, err: String(e) });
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
 * Odświeża wygasły link: ponowna ekstrakcja i wybór tej samej jakości oraz tej samej ścieżki audio.
 * Dla DASH/HLS audio pochodzi z manifestu, więc wystarcza nowy URL manifestu (audioUrl = null);
 * dla plików zwracamy komplet { url, audioUrl }, żeby downloader nie łączył nowego wideo ze starym (wygasłym) audio.
 * @param {{kind:string,variantId:string,audio?:{id:string,lang?:string}|null}} job
 * @param {object} ctx
 * @returns {Promise<{url:string,audioUrl:string|null}|null>}
 */
async function refresh(job, ctx) {
  const { streams } = await extract(ctx);
  for (const s of streams) {
    if (s.kind !== job.kind) continue;
    if (s.kind === 'file') {
      const va = s.variants.find((x) => x.id === job.variantId) || s.variants[0];
      if (!va) continue;
      let audioUrl = null;
      if (job.audio && s.audio) {
        const a = s.audio.find((x) => x.id === job.audio.id) || s.audio.find((x) => job.audio.lang && x.lang === job.audio.lang);
        audioUrl = a && a.url ? a.url : null;
      }
      return { url: va.url, audioUrl };
    }
    return { url: s.url, audioUrl: null };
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
