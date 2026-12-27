/**
 * GrabIt — ekstraktor uniwersalny: zamienia przechwycony manifest HLS/DASH
 * albo bezpośredni plik wideo w opis strumienia (warianty, audio, napisy, DRM, rozmiar).
 * Działa dla każdej domeny; ekstraktory specyficzne mogą go wywoływać.
 */
import { isHls, isMaster, parseMaster, parseMedia } from '../lib/hls.js';
import { parseMpd } from '../lib/dash.js';
import { hashString } from '../lib/util.js';

/**
 * @typedef {Object} StreamDraft
 * @property {string} key klucz deduplikacji
 * @property {'hls'|'dash'|'file'} kind
 * @property {string} url
 * @property {string} referer
 * @property {string} [title]
 * @property {string} [thumbnail]
 * @property {number} [duration]
 * @property {Array<{id:string,label:string,url?:string,bandwidth?:number,width?:number,height?:number,codecs?:string,size?:number,audioGroup?:string,subtitlesGroup?:string}>} variants
 * @property {Array<{id:string,label:string,url?:string|null,lang?:string,groupId?:string,isDefault?:boolean}>|null} audio
 *   osobne ścieżki audio; null = brak osobnych ścieżek (audio wbudowane w wariant albo go nie ma).
 *   Nie używamy pustej tablicy: [] jest truthy i myliło logikę wyboru w downloaderze.
 * @property {Array<{id:string,label:string,url?:string|null,lang?:string,groupId?:string}>} subtitles
 * @property {string|null} drm
 * @property {string|null} encryption
 * @property {boolean} [live]
 * @property {string[]} childUrls URL-e playlist podrzędnych (ukrywane jako osobne pozycje)
 * @property {string} source
 * @property {string|null} [manifestText] treść manifestu (gdy token jednorazowy)
 * @property {string} [note]
 */

/**
 * Pobiera tekst z obsługą Referer (ctx.fetchText ustawia reguły DNR).
 * @param {object} ctx
 * @param {string} url
 * @param {string} referer
 */
async function getText(ctx, url, referer) {
  return ctx.fetchText(url, { referer });
}

/**
 * Buduje opis strumienia z HLS.
 * @param {{url:string,body?:string|null}} det
 * @param {object} ctx
 * @param {string} referer
 * @returns {Promise<StreamDraft|null>}
 */
async function fromHls(det, ctx, referer) {
  const text = det.body || await getText(ctx, det.url, referer);
  if (!isHls(text)) return null;
  const draft = {
    key: 'hls:' + hashString(det.url.split('?')[0]),
    kind: 'hls', url: det.url, referer, variants: [], audio: null, subtitles: [],
    drm: null, encryption: null, childUrls: [], source: 'universal', manifestText: det.body ? text : null
  };
  if (isMaster(text)) {
    const m = parseMaster(text, det.url);
    draft.drm = m.drm;
    draft.variants = m.variants.map((v) => ({ ...v }));
    const audio = m.audio.filter((a) => a.url).map((a) => ({ id: a.id, label: a.label, url: a.url, lang: a.lang, groupId: a.groupId, isDefault: a.isDefault }));
    draft.audio = audio.length ? audio : null;
    draft.subtitles = m.subtitles.filter((s) => s.url).map((s) => ({ id: s.id, label: s.label, url: s.url, lang: s.lang, groupId: s.groupId }));
    draft.childUrls = [...m.variants.map((v) => v.url), ...m.audio.map((a) => a.url), ...m.subtitles.map((s) => s.url)].filter(Boolean);
    const top = m.variants[0];
    if (top) {
      try {
        const mediaText = await getText(ctx, top.url, referer);
        const media = parseMedia(mediaText, top.url);
        draft.duration = media.endList ? media.totalDuration || undefined : undefined;
        draft.live = !media.endList;
        if (media.encryption === 'aes-128') draft.encryption = 'aes-128';
        if (media.drm) draft.drm = draft.drm || media.drm;
      } catch (e) {
        ctx.log.warn('Nie udało się pobrać playlisty wariantu (czas/szyfrowanie)', { url: top.url, err: String(e) });
      }
    }
    if (draft.duration) {
      draft.variants.forEach((v) => { v.size = Math.round(((v.avgBandwidth || v.bandwidth) * draft.duration) / 8); });
    }
  } else {
    const media = parseMedia(text, det.url);
    if (!media.segments.length) return null;
    // Playlisty napisów/audio przechwycone osobno nie są pełnoprawnym filmem.
    if (media.container === 'vtt') return null;
    draft.duration = media.endList ? media.totalDuration || undefined : undefined;
    draft.live = !media.endList;
    draft.encryption = media.encryption === 'aes-128' ? 'aes-128' : null;
    draft.drm = media.drm;
    draft.variants = [{ id: 'v0', label: media.container === 'aac' ? 'audio' : 'oryginalna', url: det.url, size: media.totalBytes || undefined }];
    draft.mediaContainer = media.container;
  }
  return draft;
}

/**
 * Buduje opis strumienia z DASH.
 * @returns {Promise<StreamDraft|null>}
 */
async function fromDash(det, ctx, referer) {
  const text = det.body || await getText(ctx, det.url, referer);
  if (!/<MPD[\s>]/.test(text)) return null;
  const mpd = parseMpd(text, det.url);
  if (!mpd.video.length && !mpd.audio.length) return null;
  const sizeOf = (r) => (mpd.duration ? Math.round((r.bandwidth * mpd.duration) / 8) : undefined);
  // Reprezentacje SegmentBase to pojedyncze pliki (np. cda.pl: wideo-only "hd….mp4" i osobne "a_….mp4").
  // Player pobiera je zakresami Range, więc przechwycenie sieci pokazałoby je jako osobne „pliki”
  // bez audio — oznaczamy je jako podrzędne wobec manifestu.
  const singleFiles = [...mpd.video, ...mpd.audio]
    .filter((r) => r.singleFile && r.segments[0] && r.segments[0].url)
    .map((r) => r.segments[0].url);
  return {
    key: 'dash:' + hashString(det.url.split('?')[0]),
    kind: 'dash',
    url: det.url,
    referer,
    duration: mpd.duration || undefined,
    live: mpd.live,
    variants: mpd.video.map((r) => ({ id: r.id, label: r.label, bandwidth: r.bandwidth, width: r.width, height: r.height, codecs: r.codecs, size: sizeOf(r), drm: r.drm })),
    audio: mpd.audio.length ? mpd.audio.map((r) => ({ id: r.id, label: r.label, lang: r.lang, bandwidth: r.bandwidth, size: sizeOf(r) })) : null,
    subtitles: mpd.text.map((r) => ({ id: r.id, label: r.label, lang: r.lang })),
    drm: mpd.drm,
    encryption: null,
    childUrls: singleFiles,
    source: 'universal',
    manifestText: det.body ? text : null
  };
}

/**
 * Sprawdza bezpośredni plik (rozmiar, typ) zakresem bytes=0-0.
 * @returns {Promise<StreamDraft|null>}
 */
async function fromFile(det, ctx, referer) {
  let size = det.size || 0;
  let type = det.contentType || '';
  if (!size) {
    try {
      const info = await ctx.probe(det.url, { referer });
      size = info.size || 0;
      type = info.contentType || type;
    } catch (_) { /* brak informacji — zostawiamy */ }
  }
  if (size && size < (ctx.settings.minSizeKB || 0) * 1024) return null;
  if (type && /mp2t|mpegurl|dash\+xml|text\/|json|image\//i.test(type)) return null;
  const ext = (() => {
    try { const m = /\.([a-z0-9]{2,4})$/i.exec(new URL(det.url).pathname); return m ? m[1].toLowerCase() : 'mp4'; } catch (_) { return 'mp4'; }
  })();
  return {
    key: 'file:' + hashString(det.url.split('?')[0]),
    kind: 'file',
    url: det.url,
    referer,
    variants: [{ id: 'file', label: ext.toUpperCase(), url: det.url, size: size || undefined }],
    audio: null,
    subtitles: [],
    drm: null,
    encryption: null,
    childUrls: [],
    source: 'universal',
    ext
  };
}

/**
 * Zamienia wykryty zasób w opis strumienia.
 * @param {{kind:'hls'|'dash'|'file',url:string,body?:string|null,size?:number|null,contentType?:string|null,frameUrl?:string}} det
 * @param {object} ctx kontekst z service workera (fetchText, probe, log, settings)
 * @returns {Promise<StreamDraft|null>}
 */
export async function buildFromDetection(det, ctx) {
  const referer = det.frameUrl || ctx.pageUrl;
  if (det.kind === 'hls') return fromHls(det, ctx, referer);
  if (det.kind === 'dash') return fromDash(det, ctx, referer);
  if (det.kind === 'file') return fromFile(det, ctx, referer);
  return null;
}

export default {
  id: 'universal',
  hosts: [],
  /** Uniwersalny ekstraktor nie robi nic aktywnie — działa na przechwyconych zasobach. */
  async extract() { return { streams: [], notes: [] }; }
};
