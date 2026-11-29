/**
 * GrabIt — ekstraktory dla YouTube / Vimeo / Twitter(X).
 * Podstawą jest przechwytywanie (injected.js + webRequest); te moduły dodają
 * tylko to, czego samo przechwycenie nie daje: metadane, konfigurację playera Vimeo
 * i czytelną informację, gdy serwis nie udostępnia zwykłych manifestów.
 */
import { buildFromDetection } from './universal.js';

/* ------------------------------ Vimeo ------------------------------ */

function vimeoIds(url) {
  let m = /player\.vimeo\.com\/video\/(\d+)(?:.*[?&]h=([0-9a-f]+))?/i.exec(url);
  if (m) return { id: m[1], hash: m[2] || null };
  m = /vimeo\.com\/(?:.*\/)?(\d{5,})(?:\/([0-9a-f]{6,}))?/i.exec(url);
  if (m) return { id: m[1], hash: m[2] || null };
  return null;
}

/**
 * Vimeo: publiczny endpoint konfiguracji playera zwraca URL-e HLS i DASH.
 * Wybór: config playera zamiast scrapowania strony, bo ma stabilny format i działa też dla osadzeń.
 */
const vimeo = {
  id: 'vimeo',
  hosts: ['vimeo.com', 'player.vimeo.com'],
  matches: (url) => !!vimeoIds(url),
  async extract(ctx) {
    const ids = vimeoIds(ctx.pageUrl);
    if (!ids) return { streams: [], notes: [] };
    const cfgUrl = `https://player.vimeo.com/video/${ids.id}/config${ids.hash ? `?h=${ids.hash}` : ''}`;
    let cfg;
    try {
      cfg = await ctx.fetchJson(cfgUrl, { referer: ctx.pageUrl, credentials: 'include' });
    } catch (e) {
      return { streams: [], notes: [`Vimeo: konfiguracja playera niedostępna (${e.message}) — używam przechwytywania.`] };
    }
    const files = (cfg && cfg.request && cfg.request.files) || {};
    const title = (cfg.video && cfg.video.title) || ctx.pageTitle;
    const thumb = cfg.video && cfg.video.thumbs && (cfg.video.thumbs.base || cfg.video.thumbs['1280'] || cfg.video.thumbs['640']);
    const duration = cfg.video && cfg.video.duration;
    const streams = [];
    const pick = (group) => {
      if (!group || !group.cdns) return null;
      const cdn = group.cdns[group.default_cdn] || Object.values(group.cdns)[0];
      return cdn && (cdn.avc_url || cdn.url);
    };
    const hlsUrl = pick(files.hls);
    if (hlsUrl) {
      const d = await buildFromDetection({ kind: 'hls', url: hlsUrl, frameUrl: 'https://player.vimeo.com/' }, ctx).catch(() => null);
      if (d) streams.push({ ...d, title, thumbnail: thumb, duration: duration || d.duration, source: 'extractor:vimeo' });
    }
    for (const p of (files.progressive || [])) {
      if (!p.url) continue;
      streams.push({
        key: 'vimeo-prog:' + ids.id + ':' + p.quality,
        kind: 'file', url: p.url, referer: 'https://player.vimeo.com/', title, thumbnail: thumb, duration,
        variants: [{ id: p.quality, label: p.quality, url: p.url, height: p.height, width: p.width }],
        audio: [], subtitles: [], drm: null, encryption: null, childUrls: [], source: 'extractor:vimeo', ext: 'mp4'
      });
    }
    return { streams, notes: [] };
  }
};

/* ------------------------------ YouTube ------------------------------ */

const youtube = {
  id: 'youtube',
  hosts: ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'],
  matches: () => true,
  async extract() {
    return {
      streams: [],
      notes: ['YouTube podaje wideo przez protokół SABR/UMP z podpisanymi, krótkotrwałymi URL-ami — przechwytywanie zadziała tylko dla transmisji/klipów wystawionych jako zwykły HLS/DASH.']
    };
  }
};

/* ------------------------------ Twitter / X ------------------------------ */

const twitter = {
  id: 'twitter',
  hosts: ['twitter.com', 'x.com', 'mobile.twitter.com'],
  matches: () => true,
  async extract() {
    // Wideo z video.twimg.com jest zwykłym HLS (fMP4/TS) — w pełni obsługiwane przez przechwytywanie.
    return { streams: [], notes: [] };
  }
};

export default [vimeo, youtube, twitter];
