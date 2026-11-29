/**
 * GrabIt — parser manifestów MPEG-DASH (MPD).
 * Service worker MV3 nie ma DOMParser, więc używamy własnego, minimalnego parsera XML
 * (wystarczającego dla MPD), dzięki czemu ten sam kod działa w SW i offscreen.
 */
import { resolveUrl } from './util.js';

/**
 * @typedef {Object} XmlNode
 * @property {string} name nazwa lokalna (bez prefiksu przestrzeni nazw)
 * @property {Record<string,string>} attrs
 * @property {XmlNode[]} children
 * @property {string} text
 */

/**
 * Minimalny parser XML → drzewo węzłów.
 * @param {string} xml
 * @returns {XmlNode} korzeń dokumentu
 */
export function parseXml(xml) {
  const root = { name: '#document', attrs: {}, children: [], text: '' };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/\s*([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/gi;
  const attrRe = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const local = (n) => { const i = n.indexOf(':'); return i >= 0 ? n.slice(i + 1) : n; };
  let m;
  while ((m = re.exec(xml))) {
    const top = stack[stack.length - 1];
    if (m[1] != null) { top.text += m[1]; continue; }
    if (m[2]) {
      const nm = local(m[2]);
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].name === nm) { stack.length = i; break; }
      }
      continue;
    }
    if (m[3]) {
      const node = { name: local(m[3]), attrs: {}, children: [], text: '' };
      let a;
      attrRe.lastIndex = 0;
      while ((a = attrRe.exec(m[4] || ''))) node.attrs[local(a[1])] = decode(a[3] != null ? a[3] : a[4]);
      top.children.push(node);
      if (!m[5]) stack.push(node);
      continue;
    }
    if (m[6] != null && m[6].trim()) top.text += decode(m[6]);
  }
  return root;
}

const kids = (n, name) => (n ? n.children.filter((c) => c.name === name) : []);
const kid = (n, name) => (n ? n.children.find((c) => c.name === name) : undefined);

/**
 * Parsuje czas ISO 8601 (np. PT1H2M3.5S, P1DT2H) do sekund.
 * @param {string} s
 * @returns {number}
 */
export function parseIsoDuration(s) {
  if (!s) return 0;
  const m = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(s.trim());
  if (!m) return 0;
  const n = (i) => parseFloat(m[i] || '0');
  return n(1) * 31536000 + n(2) * 2592000 + n(3) * 86400 + n(4) * 3600 + n(5) * 60 + n(6);
}

/**
 * Podstawia zmienne szablonu SegmentTemplate ($Number%05d$, $Time$, $RepresentationID$, $Bandwidth$).
 * @param {string} tpl
 * @param {Record<string, string|number>} vars
 * @returns {string}
 */
export function fillTemplate(tpl, vars) {
  return tpl.replace(/\$(\w*)(?:%0(\d+)d)?\$/g, (all, name, width) => {
    if (name === '') return '$';
    const v = vars[name];
    if (v == null) return all;
    const s = String(v);
    return width ? s.padStart(Number(width), '0') : s;
  });
}

/** Rozwiązuje łańcuch BaseURL od korzenia do węzła. */
function resolveBase(base, node) {
  const b = kid(node, 'BaseURL');
  return b && b.text.trim() ? resolveUrl(b.text.trim(), base) : base;
}

/** Łączy atrybuty SegmentTemplate z poziomów nadrzędnych (dziedziczenie wg ISO/IEC 23009-1). */
function mergeTemplate(...nodes) {
  let attrs = null;
  let timeline = null;
  for (const n of nodes) {
    const t = kid(n, 'SegmentTemplate');
    if (!t) continue;
    attrs = { ...(attrs || {}), ...t.attrs };
    const tl = kid(t, 'SegmentTimeline');
    if (tl) timeline = tl;
    const init = kid(t, 'Initialization');
    if (init && init.attrs.sourceURL) attrs.initialization = init.attrs.sourceURL;
  }
  return attrs ? { attrs, timeline } : null;
}

/** Rozpoznaje DRM z ContentProtection. */
function drmOf(...nodes) {
  for (const n of nodes) {
    for (const cp of kids(n, 'ContentProtection')) {
      const s = (cp.attrs.schemeIdUri || '').toLowerCase();
      if (s.includes('edef8ba9-79d6-4ace-a3c8-27dcd51d21ed')) return 'widevine';
      if (s.includes('9a04f079-9840-4286-ab92-e65be0885f95')) return 'playready';
      if (s.includes('94ce86fb-07ff-4f43-adb8-93d2fa968ca2')) return 'fairplay';
      if (s.includes('mp4protection')) return 'cenc';
    }
  }
  return null;
}

/**
 * @typedef {Object} DashSegment
 * @property {string} url
 * @property {{offset:number,length:number}|null} byterange
 * @property {number} duration sekundy
 */

/**
 * @typedef {Object} DashRepresentation
 * @property {string} id
 * @property {'video'|'audio'|'text'} type
 * @property {number} bandwidth
 * @property {number} [width]
 * @property {number} [height]
 * @property {string} [codecs]
 * @property {string} [mimeType]
 * @property {string} [lang]
 * @property {string} label
 * @property {{url:string,byterange:{offset:number,length:number}|null}|null} init
 * @property {DashSegment[]} segments
 * @property {boolean} singleFile cały plik jako jeden zasób (SegmentBase)
 * @property {string|null} drm
 * @property {number} duration
 */

function parseRange(r) {
  if (!r) return null;
  const [a, b] = r.split('-').map(Number);
  return { offset: a, length: b - a + 1 };
}

/**
 * Buduje listę segmentów reprezentacji w obrębie jednego Period.
 * @returns {{init:DashRepresentation['init'],segments:DashSegment[],singleFile:boolean}}
 */
function buildSegments({ base, rep, as, period, periodDuration }) {
  const repId = rep.attrs.id || '';
  const bandwidth = rep.attrs.bandwidth || '';
  // 1) SegmentTemplate (najczęstsze)
  const tpl = mergeTemplate(period, as, rep);
  if (tpl && tpl.attrs.media) {
    const a = tpl.attrs;
    const timescale = Number(a.timescale) || 1;
    const startNumber = a.startNumber != null ? Number(a.startNumber) : 1;
    const pto = Number(a.presentationTimeOffset) || 0;
    const vars = { RepresentationID: repId, Bandwidth: bandwidth };
    const init = a.initialization ? { url: resolveUrl(fillTemplate(a.initialization, vars), base), byterange: null } : null;
    const segments = [];
    if (tpl.timeline) {
      let t = 0;
      let num = startNumber;
      const ss = kids(tpl.timeline, 'S');
      for (let i = 0; i < ss.length; i++) {
        const s = ss[i];
        if (s.attrs.t != null) t = Number(s.attrs.t);
        const d = Number(s.attrs.d);
        let r = Number(s.attrs.r || 0);
        if (r < 0) {
          // r = -1: powtarzaj do następnego S albo do końca okresu.
          const nextT = ss[i + 1] && ss[i + 1].attrs.t != null ? Number(ss[i + 1].attrs.t) : pto + periodDuration * timescale;
          r = Math.max(0, Math.ceil((nextT - t) / d) - 1);
        }
        for (let k = 0; k <= r; k++) {
          segments.push({ url: resolveUrl(fillTemplate(a.media, { ...vars, Number: num, Time: t }), base), byterange: null, duration: d / timescale });
          t += d;
          num++;
        }
      }
    } else if (a.duration) {
      const segDur = Number(a.duration) / timescale;
      const count = Math.max(1, Math.ceil((periodDuration || segDur) / segDur - 1e-9));
      for (let i = 0; i < count; i++) {
        const num = startNumber + i;
        segments.push({ url: resolveUrl(fillTemplate(a.media, { ...vars, Number: num, Time: Math.round(i * Number(a.duration)) }), base), byterange: null, duration: segDur });
      }
    }
    return { init, segments, singleFile: false };
  }
  // 2) SegmentList
  const listNode = kid(rep, 'SegmentList') || kid(as, 'SegmentList') || kid(period, 'SegmentList');
  if (listNode) {
    const timescale = Number(listNode.attrs.timescale) || 1;
    const segDur = listNode.attrs.duration ? Number(listNode.attrs.duration) / timescale : 0;
    const initNode = kid(listNode, 'Initialization');
    const init = initNode
      ? { url: initNode.attrs.sourceURL ? resolveUrl(initNode.attrs.sourceURL, base) : base, byterange: parseRange(initNode.attrs.range) }
      : null;
    const segments = kids(listNode, 'SegmentURL').map((s) => ({
      url: s.attrs.media ? resolveUrl(s.attrs.media, base) : base,
      byterange: parseRange(s.attrs.mediaRange),
      duration: segDur
    }));
    return { init, segments, singleFile: false };
  }
  // 3) SegmentBase / sam BaseURL — cały plik (z indeksem sidx w środku).
  return { init: null, segments: [{ url: base, byterange: null, duration: periodDuration }], singleFile: true };
}

/**
 * Parsuje MPD do listy reprezentacji wideo/audio/napisów.
 * Wiele okresów (Period) jest sklejanych: segmenty tej samej reprezentacji (po id,
 * a gdy brak — po pozycji w posortowanej liście) są łączone w jedną ścieżkę.
 * @param {string} text treść MPD
 * @param {string} mpdUrl URL manifestu
 * @returns {{live:boolean,duration:number,video:DashRepresentation[],audio:DashRepresentation[],text:DashRepresentation[],drm:string|null}}
 */
export function parseMpd(text, mpdUrl) {
  const doc = parseXml(text);
  const mpd = kid(doc, 'MPD');
  if (!mpd) throw new Error('To nie jest manifest MPD');
  const live = (mpd.attrs.type || 'static') === 'dynamic';
  const totalDuration = parseIsoDuration(mpd.attrs.mediaPresentationDuration);
  const mpdBase = resolveBase(mpdUrl, mpd);
  const periods = kids(mpd, 'Period');
  /** @type {Map<string, DashRepresentation>} */
  const tracks = new Map();
  let drm = null;

  periods.forEach((period, pIdx) => {
    const pBase = resolveBase(mpdBase, period);
    let pDur = parseIsoDuration(period.attrs.duration);
    if (!pDur) {
      const start = parseIsoDuration(period.attrs.start);
      const nextStart = periods[pIdx + 1] ? parseIsoDuration(periods[pIdx + 1].attrs.start) : totalDuration;
      pDur = Math.max(0, (nextStart || totalDuration) - start) || totalDuration;
    }
    const counters = { video: 0, audio: 0, text: 0 };
    for (const as of kids(period, 'AdaptationSet')) {
      const asBase = resolveBase(pBase, as);
      const asMime = as.attrs.mimeType || '';
      const asType = as.attrs.contentType || asMime.split('/')[0];
      const reps = kids(as, 'Representation').slice().sort((x, y) => Number(y.attrs.bandwidth || 0) - Number(x.attrs.bandwidth || 0));
      for (const rep of reps) {
        const mime = rep.attrs.mimeType || asMime;
        const codecs = rep.attrs.codecs || as.attrs.codecs || '';
        let type = rep.attrs.contentType || asType || mime.split('/')[0];
        if (/stpp|wvtt|ttml|vtt/i.test(codecs + mime)) type = 'text';
        if (type === 'application' && /mp4a|ac-3|ec-3|opus/i.test(codecs)) type = 'audio';
        if (type === 'application' && /avc|hvc|hev|vp0?9|av01/i.test(codecs)) type = 'video';
        if (type !== 'video' && type !== 'audio' && type !== 'text') continue;
        const repDrm = drmOf(rep, as);
        drm = drm || repDrm;
        const base = resolveBase(asBase, rep);
        const built = buildSegments({ base, rep, as, period, periodDuration: pDur });
        const lang = as.attrs.lang || rep.attrs.lang;
        const labelNode = kid(as, 'Label');
        const role = kid(as, 'Role');
        const idx = counters[type]++;
        const key = `${type}|${rep.attrs.id || '#' + idx}`;
        const existing = tracks.get(key) || (pIdx > 0 ? [...tracks.values()].filter((t) => t.type === type)[idx] : undefined);
        if (existing) {
          // Kolejne okresy: init z pierwszego okresu (zwykle identyczny), dokładamy segmenty.
          existing.segments.push(...built.segments);
          existing.duration += pDur;
          continue;
        }
        const bw = Number(rep.attrs.bandwidth) || 0;
        const width = Number(rep.attrs.width || as.attrs.width) || undefined;
        const height = Number(rep.attrs.height || as.attrs.height) || undefined;
        let label;
        if (type === 'video') label = `${height ? height + 'p' : (rep.attrs.id || 'wideo')} · ${Math.round(bw / 1000)} kb/s`;
        else if (type === 'audio') label = [labelNode && labelNode.text.trim(), lang, `${Math.round(bw / 1000)} kb/s`, codecs].filter(Boolean).join(' · ');
        else label = [labelNode && labelNode.text.trim(), lang, role && role.attrs.value].filter(Boolean).join(' · ') || 'napisy';
        tracks.set(key, {
          id: rep.attrs.id || `${type}${idx}`,
          type,
          bandwidth: bw,
          width,
          height,
          codecs: codecs || undefined,
          mimeType: mime || undefined,
          lang: lang || undefined,
          label,
          init: built.init,
          segments: built.segments,
          singleFile: built.singleFile,
          drm: repDrm,
          duration: pDur
        });
      }
    }
  });

  const all = [...tracks.values()];
  const video = all.filter((t) => t.type === 'video').sort((a, b) => (b.height || 0) - (a.height || 0) || b.bandwidth - a.bandwidth);
  const audio = all.filter((t) => t.type === 'audio').sort((a, b) => b.bandwidth - a.bandwidth);
  const textTracks = all.filter((t) => t.type === 'text');
  return { live, duration: totalDuration || Math.max(0, ...all.map((t) => t.duration)), video, audio, text: textTracks, drm };
}
