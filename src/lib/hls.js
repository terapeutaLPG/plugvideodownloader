/**
 * GrabIt — parser playlist HLS (RFC 8216 + popularne rozszerzenia).
 * Bez zależności od DOM: działa w service workerze i w dokumencie offscreen.
 */
import { resolveUrl } from './util.js';

/**
 * Parsuje listę atrybutów HLS: KEY=VALUE,KEY="quoted, value",...
 * @param {string} s
 * @returns {Record<string,string>}
 */
export function parseAttributes(s) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
  let m;
  while ((m = re.exec(s))) {
    let v = m[2];
    if (v.startsWith('"')) v = v.slice(1, -1);
    out[m[1].toUpperCase()] = v;
  }
  return out;
}

/**
 * Parsuje "długość[@offset]" z EXT-X-BYTERANGE / atrybutu BYTERANGE.
 * @param {string} s
 * @param {number} nextOffset domyślny offset (koniec poprzedniego zakresu)
 * @returns {{offset:number,length:number}}
 */
function parseByteRange(s, nextOffset) {
  const [len, off] = String(s).split('@');
  return { length: Number(len), offset: off != null && off !== '' ? Number(off) : nextOffset };
}

/** @param {string} text @returns {boolean} */
export function isHls(text) {
  return typeof text === 'string' && text.trimStart().startsWith('#EXTM3U');
}

/** @param {string} text @returns {boolean} czy to playlista master */
export function isMaster(text) {
  return /#EXT-X-STREAM-INF/i.test(text);
}

/**
 * Rozpoznaje schemat DRM po KEYFORMAT / METHOD.
 * @param {Record<string,string>} attrs
 * @returns {null|'widevine'|'playready'|'fairplay'|'sample-aes'}
 */
function drmOfKey(attrs) {
  const fmt = (attrs.KEYFORMAT || '').toLowerCase();
  const uri = (attrs.URI || '').toLowerCase();
  if (fmt.includes('edef8ba9-79d6-4ace-a3c8-27dcd51d21ed') || uri.startsWith('data:text/plain;base64') && fmt.includes('widevine')) return 'widevine';
  if (fmt.includes('com.microsoft.playready') || fmt.includes('9a04f079-9840-4286-ab92-e65be0885f95')) return 'playready';
  if (fmt.includes('com.apple.streamingkeydelivery') || uri.startsWith('skd://')) return 'fairplay';
  if (attrs.METHOD === 'SAMPLE-AES' || attrs.METHOD === 'SAMPLE-AES-CTR') return 'sample-aes';
  return null;
}

/**
 * @typedef {Object} HlsVariant
 * @property {string} id
 * @property {string} url URL playlisty media
 * @property {number} bandwidth
 * @property {number} [avgBandwidth]
 * @property {number} [width]
 * @property {number} [height]
 * @property {string} [codecs]
 * @property {number} [frameRate]
 * @property {string} [audioGroup]
 * @property {string} [subtitlesGroup]
 * @property {string} label
 */

/**
 * @typedef {Object} HlsRendition
 * @property {string} id
 * @property {'AUDIO'|'SUBTITLES'} type
 * @property {string} groupId
 * @property {string} name
 * @property {string} [lang]
 * @property {string|null} url null = ścieżka wbudowana w strumień wariantu
 * @property {boolean} isDefault
 * @property {string} label
 */

/**
 * Parsuje playlistę master.
 * @param {string} text
 * @param {string} baseUrl URL playlisty (do rozwiązywania ścieżek względnych)
 * @returns {{variants:HlsVariant[],audio:HlsRendition[],subtitles:HlsRendition[],drm:string|null}}
 */
export function parseMaster(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const variants = [];
  const audio = [];
  const subtitles = [];
  let drm = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const a = parseAttributes(line.slice(18));
      let uri = '';
      while (++i < lines.length) {
        const nxt = lines[i].trim();
        if (nxt && !nxt.startsWith('#')) { uri = nxt; break; }
      }
      if (!uri) continue;
      const [w, h] = (a.RESOLUTION || '').split('x').map(Number);
      const bw = Number(a.BANDWIDTH) || 0;
      variants.push({
        id: 'v' + variants.length,
        url: resolveUrl(uri, baseUrl),
        bandwidth: bw,
        avgBandwidth: Number(a['AVERAGE-BANDWIDTH']) || undefined,
        width: w || undefined,
        height: h || undefined,
        codecs: a.CODECS || undefined,
        frameRate: Number(a['FRAME-RATE']) || undefined,
        audioGroup: a.AUDIO || undefined,
        subtitlesGroup: a.SUBTITLES || undefined,
        label: (h ? `${h}p` : (a.RESOLUTION || 'auto')) + (bw ? ` · ${Math.round(bw / 1000)} kb/s` : '')
      });
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttributes(line.slice(13));
      const type = (a.TYPE || '').toUpperCase();
      if (type !== 'AUDIO' && type !== 'SUBTITLES') continue;
      const r = {
        id: (type === 'AUDIO' ? 'a' : 's') + (type === 'AUDIO' ? audio.length : subtitles.length),
        type,
        groupId: a['GROUP-ID'] || '',
        name: a.NAME || a.LANGUAGE || type.toLowerCase(),
        lang: a.LANGUAGE || undefined,
        url: a.URI ? resolveUrl(a.URI, baseUrl) : null,
        isDefault: a.DEFAULT === 'YES',
        label: [a.NAME, a.LANGUAGE && `(${a.LANGUAGE})`].filter(Boolean).join(' ') || type.toLowerCase()
      };
      (type === 'AUDIO' ? audio : subtitles).push(r);
    } else if (line.startsWith('#EXT-X-SESSION-KEY:')) {
      drm = drm || drmOfKey(parseAttributes(line.slice(19)));
    }
  }
  // Sortowanie po paśmie malejąco: pierwszy wariant = najlepsza jakość.
  variants.sort((x, y) => (y.height || 0) - (x.height || 0) || y.bandwidth - x.bandwidth);
  // Usuwamy duplikaty (te same URL-e wariantów z różnych CDN-ów zostawiamy, identyczne URL-e nie).
  const seen = new Set();
  const uniq = variants.filter((v) => (seen.has(v.url) ? false : (seen.add(v.url), true)));
  return { variants: uniq, audio, subtitles, drm };
}

/**
 * @typedef {Object} HlsKey
 * @property {'NONE'|'AES-128'|'SAMPLE-AES'|'SAMPLE-AES-CTR'} method
 * @property {string|null} uri
 * @property {string|null} iv hex bez "0x"
 * @property {string|null} drm
 */

/**
 * @typedef {Object} HlsSegment
 * @property {number} index pozycja w playliście
 * @property {number} seq numer sekwencji mediów (do wyliczenia IV)
 * @property {string} url
 * @property {number} duration
 * @property {{offset:number,length:number}|null} byterange
 * @property {HlsKey|null} key
 * @property {{url:string,byterange:{offset:number,length:number}|null,key:HlsKey|null}|null} map init segment (fMP4)
 * @property {boolean} discontinuity
 */

/**
 * Parsuje playlistę media (lista segmentów).
 * @param {string} text
 * @param {string} baseUrl
 * @returns {{segments:HlsSegment[],targetDuration:number,mediaSequence:number,endList:boolean,totalDuration:number,
 *   encryption:'none'|'aes-128'|'sample-aes',drm:string|null,container:'ts'|'fmp4'|'aac'|'vtt'|'unknown',totalBytes:number|null}}
 */
export function parseMedia(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const segments = [];
  let targetDuration = 0;
  let mediaSequence = 0;
  let endList = false;
  let key = null;
  let map = null;
  let duration = 0;
  let byterange = null;
  let nextOffset = 0;
  let discontinuity = false;
  let encryption = 'none';
  let drm = null;
  let totalBytes = 0;
  let allRanged = true;
  let lastRangedUrl = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      if (line.startsWith('#EXT-X-TARGETDURATION:')) targetDuration = Number(line.slice(22)) || 0;
      else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) mediaSequence = Number(line.slice(22)) || 0;
      else if (line.startsWith('#EXT-X-ENDLIST')) endList = true;
      else if (line.startsWith('#EXTINF:')) duration = parseFloat(line.slice(8)) || 0;
      else if (line.startsWith('#EXT-X-DISCONTINUITY') && !line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE')) discontinuity = true;
      else if (line.startsWith('#EXT-X-BYTERANGE:')) {
        byterange = parseByteRange(line.slice(17), nextOffset);
      } else if (line.startsWith('#EXT-X-KEY:')) {
        const a = parseAttributes(line.slice(11));
        const method = (a.METHOD || 'NONE').toUpperCase();
        if (method === 'NONE') key = null;
        else {
          const d = drmOfKey(a);
          // Kilka EXT-X-KEY z rzędu (różne KEYFORMAT-y): AES-128 z identity wygrywa, bo umiemy go odszyfrować.
          if (method === 'AES-128' && (!a.KEYFORMAT || a.KEYFORMAT === 'identity')) {
            key = { method, uri: a.URI ? resolveUrl(a.URI, baseUrl) : null, iv: a.IV ? a.IV.replace(/^0x/i, '') : null, drm: null };
            encryption = 'aes-128';
          } else if (!key || key.method !== 'AES-128') {
            key = { method, uri: a.URI || null, iv: a.IV ? a.IV.replace(/^0x/i, '') : null, drm: d || 'sample-aes' };
            drm = drm || d || 'sample-aes';
            if (encryption === 'none') encryption = 'sample-aes';
          }
        }
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const a = parseAttributes(line.slice(11));
        map = {
          url: resolveUrl(a.URI, baseUrl),
          byterange: a.BYTERANGE ? parseByteRange(a.BYTERANGE, 0) : null,
          key
        };
      }
      continue;
    }
    // Linia URI segmentu.
    const url = resolveUrl(line, baseUrl);
    if (byterange) {
      if (byterange.offset == null || Number.isNaN(byterange.offset)) byterange.offset = lastRangedUrl === url ? nextOffset : 0;
      nextOffset = byterange.offset + byterange.length;
      totalBytes += byterange.length;
      lastRangedUrl = url;
    } else {
      allRanged = false;
    }
    segments.push({
      index: segments.length,
      seq: mediaSequence + segments.length,
      url,
      duration,
      byterange,
      key,
      map,
      discontinuity
    });
    duration = 0;
    byterange = null;
    discontinuity = false;
  }

  const first = segments[0];
  let container = 'unknown';
  if (first) {
    const p = (() => { try { return new URL(first.url).pathname.toLowerCase(); } catch (_) { return first.url; } })();
    if (first.map || /\.(m4s|mp4|m4v|m4a|cmfv|cmfa)$/.test(p)) container = 'fmp4';
    else if (/\.(aac|adts)$/.test(p)) container = 'aac';
    else if (/\.(vtt|webvtt)$/.test(p)) container = 'vtt';
    else container = 'ts';
  }
  return {
    segments,
    targetDuration,
    mediaSequence,
    endList,
    totalDuration: segments.reduce((s, x) => s + x.duration, 0),
    encryption,
    drm,
    container,
    totalBytes: allRanged && segments.length ? totalBytes : null
  };
}

/**
 * Buduje 16-bajtowy IV dla AES-128: z atrybutu IV albo z numeru sekwencji (big-endian).
 * @param {HlsKey} key
 * @param {number} seq
 * @returns {Uint8Array}
 */
export function ivFor(key, seq) {
  const iv = new Uint8Array(16);
  if (key && key.iv) {
    const hex = key.iv.padStart(32, '0').slice(-32);
    for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.substr(i * 2, 2), 16);
    return iv;
  }
  let n = BigInt(seq);
  for (let i = 15; i >= 0 && n > 0n; i--) { iv[i] = Number(n & 0xffn); n >>= 8n; }
  return iv;
}

/**
 * Generuje lokalną playlistę .m3u8 wskazującą na sklejony plik przez EXT-X-BYTERANGE
 * (fallback, gdy remux się nie powiódł — da się ją otworzyć w VLC/ffmpeg).
 * @param {string} fileName nazwa pliku z danymi (w tym samym folderze)
 * @param {{duration:number,length:number,discontinuity?:boolean}[]} parts
 * @param {{initLength?:number}} [opts]
 * @returns {string}
 */
export function buildLocalPlaylist(fileName, parts, opts = {}) {
  const target = Math.ceil(Math.max(1, ...parts.map((p) => p.duration || 0)));
  const out = ['#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-TARGETDURATION:${target}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
  let offset = 0;
  if (opts.initLength) {
    out.push(`#EXT-X-MAP:URI="${fileName}",BYTERANGE="${opts.initLength}@0"`);
    offset = opts.initLength;
  }
  for (const p of parts) {
    if (p.discontinuity) out.push('#EXT-X-DISCONTINUITY');
    out.push(`#EXTINF:${(p.duration || 0).toFixed(3)},`);
    out.push(`#EXT-X-BYTERANGE:${p.length}@${offset}`);
    out.push(fileName);
    offset += p.length;
  }
  out.push('#EXT-X-ENDLIST', '');
  return out.join('\n');
}
