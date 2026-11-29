/**
 * GrabIt — wspólne narzędzia (używane w service workerze i dokumencie offscreen).
 * Moduł nie korzysta z DOM, więc działa w obu kontekstach.
 */

/**
 * Rozwiązuje ścieżkę względną względem bazowego URL-a, zachowując tokeny.
 * Jeśli URL wynikowy jest na tym samym hoście i nie ma własnego query,
 * dziedziczy query bazy — CDN-y z tokenami (Akamai hdnts, CloudFront Policy,
 * Wowza wowzatoken) często podpisują tylko playlistę, a segmenty wymagają tego samego tokenu.
 * @param {string} rel ścieżka z playlisty
 * @param {string} base URL playlisty
 * @returns {string}
 */
export function resolveUrl(rel, base) {
  const r = String(rel).trim();
  let out;
  try { out = new URL(r, base); } catch (_) { return r; }
  try {
    const b = new URL(base);
    const relHasScheme = /^[a-z][a-z0-9+.-]*:/i.test(r);
    if (!relHasScheme && !out.search && b.search && out.host === b.host) out.search = b.search;
  } catch (_) { /* baza niepoprawna — zwracamy co mamy */ }
  return out.href;
}

/**
 * Usuwa znaki niedozwolone w nazwach plików Windows/macOS/Linux.
 * @param {string} name
 * @param {number} [max=150] maksymalna długość
 * @returns {string}
 */
export function sanitizeFilename(name, max = 150) {
  let s = String(name || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = '_' + s;
  if (s.length > max) s = s.slice(0, max).trim();
  return s || 'video';
}

/**
 * Wypełnia szablon nazwy pliku. Obsługiwane tokeny: {title} {quality} {date} {time} {host} {id}.
 * @param {string} tpl np. "{title} [{quality}] {date}"
 * @param {Record<string,string>} vars
 * @returns {string}
 */
export function renderTemplate(tpl, vars) {
  const out = String(tpl || '{title}').replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : ''));
  return sanitizeFilename(out.replace(/\[\s*\]|\(\s*\)/g, ''));
}

/** @param {Date} [d] @returns {{date:string,time:string}} */
export function dateParts(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return {
    date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
    time: `${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`
  };
}

/** @param {number} n bajty @returns {string} */
export function formatBytes(n) {
  if (!n || n < 0) return '?';
  const u = ['B', 'kB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
}

/** @param {number} sec @returns {string} */
export function formatDuration(sec) {
  if (!sec || !Number.isFinite(sec)) return '?';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}

/** @param {number} ms @returns {Promise<void>} */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Opóźnienie wykładnicze z jitterem: 1s, 2s, 4s, ... max 60s.
 * @param {number} attempt numer próby od 0
 * @returns {number} ms
 */
export function backoffDelay(attempt) {
  const base = Math.min(60000, 1000 * 2 ** attempt);
  return Math.round(base * (0.75 + Math.random() * 0.5));
}

/**
 * Szybki, deterministyczny hash tekstu (FNV-1a 32-bit) w hex.
 * @param {string} s
 * @returns {string}
 */
export function hashString(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** @returns {string} losowy identyfikator */
export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/** @param {string} url @returns {string} host bez "www." */
export function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return 'unknown'; }
}

/**
 * Dekoduje encje HTML w tekście (bez DOM — działa w service workerze).
 * @param {string} s
 * @returns {string}
 */
export function decodeHtmlEntities(s) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return named[e.toLowerCase()] ?? m;
  });
}

/**
 * Prosty logger z buforem kołowym (ostatnie N zdarzeń), widoczny w popupie.
 */
export class EventLog {
  /** @param {number} [max=300] */
  constructor(max = 300) { this.max = max; this.items = []; this.listeners = new Set(); }
  /**
   * @param {'info'|'warn'|'error'} level
   * @param {string} msg
   * @param {object} [data]
   */
  add(level, msg, data) {
    const e = { t: Date.now(), level, msg, data: data ?? null };
    this.items.push(e);
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
    (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)('[GrabIt]', msg, data ?? '');
    this.listeners.forEach((fn) => { try { fn(e); } catch (_) {} });
  }
  info(m, d) { this.add('info', m, d); }
  warn(m, d) { this.add('warn', m, d); }
  error(m, d) { this.add('error', m, d); }
}
