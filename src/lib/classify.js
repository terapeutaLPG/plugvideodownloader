/**
 * GrabIt — klasyfikacja URL-i i filtr reklam po stronie service workera
 * (lustrzana logika do injected.js/content.js, które są skryptami klasycznymi i nie importują modułów).
 */

const AD_PATTERNS = [
  /doubleclick\.net/i, /googlesyndication\.com/i, /googleadservices\.com/i, /imasdk\.googleapis\.com/i,
  /adnxs\.com/i, /adsrvr\.org/i, /advertising\.com/i, /spotx(change)?\.(com|tv)/i, /springserve\.com/i,
  /smartadserver\.com/i, /teads\.tv/i, /adform\.net/i, /pubmatic\.com/i, /rubiconproject\.com/i,
  /criteo\.(com|net)/i, /outbrain\.com/i, /taboola\.com/i, /moatads\.com/i, /innovid\.com/i,
  /flashtalking\.com/i, /serving-sys\.com/i, /yieldmo\.com/i, /vidoomy\.com/i, /adtelligent\.com/i,
  /aniview\.com/i, /connatix\.com/i, /primis\.tech/i, /gemius\.pl/i, /adocean\.pl/i,
  /[/._-](vast|vpaid|preroll|midroll|postroll|adbreak|ad[-_]?video|advert)[/._-]/i
];

/** @param {string} url @returns {boolean} */
export const isAdUrl = (url) => AD_PATTERNS.some((re) => re.test(url));

/**
 * @param {string} url
 * @param {string} [contentType]
 * @returns {'hls'|'dash'|'file'|'segment'|'key'|null}
 */
export function classifyUrl(url, contentType) {
  if (!url || url.startsWith('blob:') || url.startsWith('data:')) return null;
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('mpegurl')) return 'hls';
  if (ct.includes('dash+xml')) return 'dash';
  let path;
  try { path = new URL(url).pathname.toLowerCase(); } catch (_) { return null; }
  if (/\.m3u8?$/.test(path)) return 'hls';
  if (/\.mpd$/.test(path)) return 'dash';
  if (/\.(m4s|ts|m4v|m4a|aac|cmfv|cmfa)$/.test(path)) return 'segment';
  if (/\.key$/.test(path)) return 'key';
  if (ct.startsWith('video/') && !ct.includes('mp2t')) return 'file';
  if (/\.(mp4|webm|mkv|mov|flv|ogv|3gp)$/.test(path)) return 'file';
  if (ct.includes('mp2t') || ct.includes('iso.segment')) return 'segment';
  return null;
}
