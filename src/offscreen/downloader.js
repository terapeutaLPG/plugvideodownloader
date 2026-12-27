/**
 * GrabIt — silnik pobierania jednego zadania (dokument offscreen).
 *
 * Etapy: plan (playlisty → ścieżki i segmenty) → pobieranie segmentów do OPFS
 * (pula równoległa, retry z backoffem, Range, odszyfrowanie AES-128, odświeżanie tokenu)
 * → składanie (muxer fMP4 / ffmpeg -c copy / zapis surowy + .m3u8).
 * Wznowienie: segmenty już zapisane w OPFS są pomijane, więc pauza/restart nie traci postępu.
 */
import { isHls, isMaster, parseMaster, parseMedia, ivFor, buildLocalPlaylist } from '../lib/hls.js';
import { parseMpd } from '../lib/dash.js';
import { backoffDelay } from '../lib/util.js';
import { jobDir, existingFile, openWrite, writeFile } from './opfs.js';
import { muxFragmented, isFragmentedMp4, NotFragmentedError } from './fmp4mux.js';
import { remuxToMp4 } from './remux.js';
import { mp4Tracks } from './mp4check.js';

/** Rozmiar kawałka przy pobieraniu bezpośrednich plików przez Range. */
const CHUNK = 8 * 1024 * 1024;
const AUTH_STATUSES = new Set([401, 403, 410]);
const MAX_REFRESHES = 3;

export class HttpError extends Error {
  /** @param {number} status @param {string} url */
  constructor(status, url) { super(`HTTP ${status}`); this.name = 'HttpError'; this.status = status; this.url = url; }
}

const abortError = () => new DOMException('Przerwano', 'AbortError');
const pad = (n) => String(n).padStart(6, '0');

function extFromType(ct) {
  const t = (ct || '').toLowerCase();
  if (t.includes('webm')) return 'webm';
  if (t.includes('matroska')) return 'mkv';
  if (t.includes('quicktime')) return 'mov';
  if (t.includes('x-flv')) return 'flv';
  if (t.includes('mp4')) return 'mp4';
  return null;
}

/**
 * @typedef {Object} Track
 * @property {string} name nazwa katalogu w OPFS
 * @property {'video'|'audio'|'text'} type
 * @property {'file'|'fmp4'|'mp4single'|'ts'|'aac'|'vtt'|'ttml'|'unknown'} container
 * @property {object|null} init segment inicjujący (fMP4)
 * @property {object[]} segments
 * @property {string} [ext]
 * @property {string} [label]
 * @property {string} [lang]
 * @property {FileSystemDirectoryHandle} [dir]
 */

export class JobRunner {
  /**
   * @param {object} spec opis zadania z service workera
   * @param {object} settings ustawienia
   * @param {{progress:(p:object)=>void, request:(m:object)=>Promise<any>, log:(level:string,msg:string,data?:object)=>void}} bridge
   */
  constructor(spec, settings, bridge) {
    this.spec = { ...spec };
    this.settings = settings;
    this.bridge = bridge;
    this.ctl = new AbortController();
    this.abortReason = null;
    this.keys = new Map();
    this.refreshes = 0;
    this.refreshing = null;
    this.storedManifestUsed = false;
    this.plan = null;
    this.done = 0;
    this.total = 0;
    this.bytes = 0;
    this.totalBytes = 0;
    this.samples = [];
    this.lastReport = 0;
    this.phase = 'resolving';
    this.notes = [];
    /**
     * Skąd wzięto audio (trafia do sidecara .json).
     * @type {{source:string,id?:string|null,label?:string|null,lang?:string|null,url?:string|null,fallback:boolean,verified?:boolean|null}|null}
     */
    this.audioInfo = null;
    /** Zakończ nagrywanie live i złóż to, co jest. */
    this.stopLive = !!spec.finishOnly;
    this.liveSeconds = null;
    this.hosts = new Set();
  }

  /** Przycisk „Zakończ i zapisz". */
  finish() { this.stopLive = true; }

  get signal() { return this.ctl.signal; }

  /** Przerywa zadanie ('pause' | 'cancel'). @param {string} reason */
  abort(reason) {
    this.abortReason = reason;
    this.ctl.abort();
  }

  throwIfAborted() { if (this.signal.aborted) throw abortError(); }

  /** Dodaje notatkę bez duplikatów (plan bywa wyliczany ponownie po odświeżeniu tokenu). @param {string} n */
  addNote(n) { if (!this.notes.includes(n)) this.notes.push(n); }

  /** Uśpienie przerywane pauzą. */
  sleep(ms) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      this.signal.addEventListener('abort', () => { clearTimeout(t); reject(abortError()); }, { once: true });
    });
  }

  /* ------------------------------ postęp ------------------------------ */

  addBytes(n) {
    this.bytes += n;
    this.samples.push([performance.now(), n]);
  }

  report(phase, force = false) {
    if (phase) this.phase = phase;
    const now = performance.now();
    if (!force && now - this.lastReport < 500) return;
    this.lastReport = now;
    while (this.samples.length && now - this.samples[0][0] > 5000) this.samples.shift();
    const win = this.samples.length ? Math.max(1000, now - this.samples[0][0]) : 1000;
    const speed = Math.round(this.samples.reduce((s, x) => s + x[1], 0) / (win / 1000));
    this.bridge.progress({ phase: this.phase, done: this.done, total: this.total, bytes: this.bytes, totalBytes: this.totalBytes || null, speed, liveSeconds: this.liveSeconds });
  }

  /* ------------------------------ sieć ------------------------------ */

  /**
   * Pobiera tekst z ponowieniami (playlisty).
   * @param {string} url
   * @returns {Promise<string>}
   */
  async fetchText(url) {
    for (let attempt = 0; ; attempt++) {
      this.throwIfAborted();
      try {
        const res = await fetch(url, { credentials: 'include', cache: 'no-store', signal: this.signal });
        if (!res.ok) throw new HttpError(res.status, url);
        return await res.text();
      } catch (e) {
        if (this.signal.aborted) throw abortError();
        if (e instanceof HttpError && (AUTH_STATUSES.has(e.status) || e.status === 404)) throw e;
        if (attempt >= Math.min(4, this.settings.maxRetries)) throw e;
        await this.sleep(backoffDelay(attempt));
      }
    }
  }

  /**
   * Sprawdza rozmiar i obsługę Range.
   * @param {string} url
   * @returns {Promise<{size:number|null,ranges:boolean,contentType:string|null}>}
   */
  async probe(url) {
    for (let attempt = 0; ; attempt++) {
      this.throwIfAborted();
      try {
        const res = await fetch(url, { headers: { Range: 'bytes=0-0' }, credentials: 'include', cache: 'no-store', signal: this.signal });
        if (!res.ok) throw new HttpError(res.status, url);
        const cr = res.headers.get('content-range');
        const total = cr && /\/(\d+)$/.exec(cr);
        const out = {
          size: total ? Number(total[1]) : (res.status === 200 ? Number(res.headers.get('content-length') || 0) || null : null),
          ranges: res.status === 206,
          contentType: res.headers.get('content-type')
        };
        try { await res.body.cancel(); } catch (_) {}
        return out;
      } catch (e) {
        if (this.signal.aborted) throw abortError();
        if (e instanceof HttpError && AUTH_STATUSES.has(e.status)) throw e;
        if (attempt >= Math.min(4, this.settings.maxRetries)) throw e;
        await this.sleep(backoffDelay(attempt));
      }
    }
  }

  /** Dzieli zasób na kawałki Range (albo jeden segment, gdy serwer nie wspiera Range). */
  async chunkedSegments(url) {
    const info = await this.probe(url);
    const segments = [];
    if (info.ranges && info.size && info.size > CHUNK * 2) {
      for (let off = 0, i = 0; off < info.size; off += CHUNK, i++) {
        segments.push({ index: i, url, byterange: { offset: off, length: Math.min(CHUNK, info.size - off) }, key: null, duration: 0, chunk: true });
      }
    } else {
      segments.push({ index: 0, url, byterange: null, key: null, duration: 0, whole: true });
    }
    return { segments, info };
  }

  /* ------------------------------ plan ------------------------------ */

  /** @returns {Promise<{tracks:Track[]}>} */
  async resolvePlan() {
    const s = this.spec;
    if (s.kind === 'file') {
      const url = (s.video && s.video.url) || s.url;
      const { segments, info } = await this.chunkedSegments(url);
      const tracks = [{ name: 'video', type: 'video', container: 'file', init: null, segments, ext: s.ext || extFromType(info.contentType) || 'mp4', expectedSize: info.size }];
      // Osobny plik audio (np. wideo-only + audio-only z tej samej strony) — składany w assemble().
      const audioUrl = s.audioUrl || (s.audio && s.audio.url) || null;
      if (audioUrl && audioUrl !== url) {
        const a = await this.chunkedSegments(audioUrl);
        const t = extFromType(a.info.contentType);
        tracks.push({
          name: 'audio', type: 'audio', container: 'file', init: null, segments: a.segments,
          ext: !t || t === 'mp4' ? 'm4a' : t, expectedSize: a.info.size,
          label: (s.audio && s.audio.label) || undefined, lang: (s.audio && s.audio.lang) || undefined
        });
        this.audioInfo = {
          source: 'file', id: (s.audio && s.audio.id) || null, label: (s.audio && s.audio.label) || null,
          lang: (s.audio && s.audio.lang) || null, url: audioUrl, fallback: false
        };
      }
      return { tracks };
    }
    if (s.kind === 'hls') return this.resolveHls();
    if (s.kind === 'dash') return this.resolveDash();
    throw new Error('Nieznany typ zadania: ' + s.kind);
  }

  /** Tekst manifestu głównego: zapisany przy wykryciu (tylko raz) albo pobrany. */
  async mainManifest() {
    if (this.spec.manifestText && !this.storedManifestUsed) {
      this.storedManifestUsed = true;
      return this.spec.manifestText;
    }
    return this.fetchText(this.spec.url);
  }

  async mediaTrack(name, type, url, extra = {}) {
    const text = await this.fetchText(url);
    if (!isHls(text)) throw new Error(`Niepoprawna playlista ${name}`);
    const m = parseMedia(text, url);
    if (m.drm) throw new Error(`Ścieżka ${name} jest chroniona DRM (${m.drm}) — nie da się jej odszyfrować`);
    const first = m.segments[0];
    return {
      name, type, container: type === 'text' ? 'vtt' : m.container,
      init: first && first.map ? { url: first.map.url, byterange: first.map.byterange, key: first.map.key } : null,
      segments: m.segments, live: !m.endList, url, targetDuration: m.targetDuration, ...extra
    };
  }

  async resolveHls() {
    const s = this.spec;
    let text = null;
    try { text = await this.mainManifest(); } catch (e) {
      if (!(s.video && s.video.url) || e.name === 'AbortError') throw e;
      this.bridge.log('warn', 'Playlista master niedostępna — używam zapamiętanego URL-a wariantu', { err: String(e) });
    }
    let videoUrl = s.video && s.video.url;
    let audioUrl = (s.audio && s.audio.url) || null;
    let audioLang = (s.audio && s.audio.lang) || undefined;
    if (audioUrl) this.audioInfo = { source: 'hls-url-z-zadania', id: s.audio.id || null, label: s.audio.label || null, lang: audioLang || null, url: audioUrl, fallback: false };
    let subs = s.subtitles || [];
    if (text && isMaster(text)) {
      const m = parseMaster(text, s.url);
      const want = s.video || {};
      const v = m.variants.find((x) => x.id === want.id)
        || m.variants.find((x) => want.label && x.label === want.label)
        || m.variants[0];
      if (!v) throw new Error('Playlista master bez wariantów');
      videoUrl = v.url;
      // Tylko rendycje z własną playlistą; bez URI audio jest wbudowane w wariant.
      const withUrl = m.audio.filter((x) => x.url);
      const inGroup = v.audioGroup ? withUrl.filter((x) => x.groupId === v.audioGroup) : withUrl;
      // Wariant bez grupy AUDIO, ale z kodekiem audio w CODECS, ma dźwięk wbudowany — bez jawnego wyboru
      // nie dokładamy drugiej ścieżki.
      const muxedAudio = !v.audioGroup && /mp4a|ac-3|ec-3|opus|flac/i.test(v.codecs || '');
      const pick = muxedAudio && !s.audio ? null : chooseAudio(inGroup.length ? inGroup : withUrl, s.audio);
      if (pick) {
        audioUrl = pick.track.url;
        audioLang = pick.track.lang || undefined;
        this.audioInfo = { source: 'hls-master', id: pick.track.id, label: pick.track.label || null, lang: pick.track.lang || null, url: audioUrl, fallback: pick.fallback };
        if (pick.fallback) this.addNote(fallbackNote(s.audio, pick.track));
      }
      subs = subs.map((sub) => {
        const x = m.subtitles.find((y) => y.id === sub.id);
        return { ...sub, url: x && x.url ? x.url : sub.url };
      });
    } else if (text && isHls(text)) {
      videoUrl = s.url;
    }
    if (!videoUrl) throw new Error('Brak URL-a playlisty wideo');
    const tracks = [await this.mediaTrack('video', 'video', videoUrl)];
    if (audioUrl && audioUrl !== videoUrl) tracks.push(await this.mediaTrack('audio', 'audio', audioUrl, { lang: audioLang }));
    else this.audioInfo = null;
    for (const sub of subs) {
      if (!sub.url) continue;
      try {
        tracks.push(await this.mediaTrack(`sub-${sub.id}`, 'text', sub.url, { label: sub.label, lang: sub.lang }));
      } catch (e) {
        this.notes.push(`Napisy ${sub.label}: ${e.message}`);
      }
    }
    return { tracks };
  }

  async resolveDash() {
    const s = this.spec;
    const text = await this.mainManifest();
    const mpd = parseMpd(text, s.url);
    const toTrack = async (rep, name, type) => {
      if (rep.drm) throw new Error(`Reprezentacja ${rep.label} jest chroniona DRM (${rep.drm}) — nie da się jej odszyfrować`);
      if (rep.singleFile) {
        const { segments } = await this.chunkedSegments(rep.segments[0].url);
        return { name, type, container: type === 'text' ? textContainer(rep) : 'mp4single', init: null, segments, label: rep.label, lang: rep.lang };
      }
      return {
        name, type,
        container: type === 'text' ? textContainer(rep) : 'fmp4',
        init: rep.init ? { url: rep.init.url, byterange: rep.init.byterange, key: null } : null,
        segments: rep.segments.map((x, i) => ({ index: i, url: x.url, byterange: x.byterange, key: null, duration: x.duration, seq: i })),
        label: rep.label, lang: rep.lang
      };
    };
    const tracks = [];
    const v = (s.video && mpd.video.find((r) => r.id === s.video.id)) || mpd.video[0];
    if (v) tracks.push(await toTrack(v, 'video', 'video'));
    // Wybór audio jawny: najpierw żądana reprezentacja (id, potem język), inaczej domyślna/pierwsza z ostrzeżeniem.
    // Wcześniej przy s.audio === null i istniejącym wideo audio było po cichu pomijane.
    const pick = chooseAudio(mpd.audio, s.audio);
    if (pick) {
      tracks.push(await toTrack(pick.track, 'audio', 'audio'));
      this.audioInfo = { source: 'dash-manifest', id: pick.track.id, label: pick.track.label || null, lang: pick.track.lang || null, url: null, fallback: pick.fallback };
      if (pick.fallback) this.addNote(fallbackNote(s.audio, pick.track));
    }
    for (const sub of s.subtitles || []) {
      const t = mpd.text.find((r) => r.id === sub.id);
      if (t) tracks.push(await toTrack(t, `sub-${sub.id}`, 'text'));
    }
    if (!tracks.length) throw new Error('Manifest DASH bez ścieżek do pobrania');
    if (mpd.live) this.notes.push('Transmisja DASH na żywo — pobrano segmenty dostępne w chwili startu.');
    return { tracks };
  }

  /** Zgłasza service workerowi hosty segmentów (reguła DNR z Refererem). */
  async reportHosts(plan) {
    const hosts = new Set();
    const add = (u) => { try { const h = new URL(u).hostname; if (!this.hosts.has(h)) hosts.add(h); } catch (_) {} };
    for (const t of plan.tracks) {
      if (t.init) add(t.init.url);
      if (t.init && t.init.key && t.init.key.uri) add(t.init.key.uri);
      for (const sg of t.segments) {
        add(sg.url);
        if (sg.key && sg.key.uri) add(sg.key.uri);
      }
    }
    if (!hosts.size) return;
    await this.bridge.request({ type: 'job:hosts', jobId: this.spec.id, hosts: [...hosts] });
    for (const h of hosts) this.hosts.add(h);
  }

  /* ------------------------------ AES-128 ------------------------------ */

  async getKey(uri) {
    if (!this.keys.has(uri)) {
      const p = (async () => {
        const res = await fetch(uri, { credentials: 'include', cache: 'no-store', signal: this.signal });
        if (!res.ok) throw new HttpError(res.status, uri);
        const raw = new Uint8Array(await res.arrayBuffer());
        if (raw.length !== 16) throw new Error(`Klucz AES ma ${raw.length} B zamiast 16 (${uri})`);
        return crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
      })();
      p.catch(() => this.keys.delete(uri));
      this.keys.set(uri, p);
    }
    return this.keys.get(uri);
  }

  /**
   * Odszyfrowuje segment AES-128-CBC (PKCS#7) przez WebCrypto.
   * @param {Uint8Array} buf
   * @param {{uri:string,iv:string|null}} key
   * @param {number} seq numer sekwencji (IV, gdy brak atrybutu)
   */
  async decrypt(buf, key, seq) {
    if (!key.uri) throw new Error('EXT-X-KEY bez URI');
    const k = await this.getKey(key.uri);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(key, seq) }, k, buf));
  }

  /* ------------------------------ segmenty ------------------------------ */

  /**
   * Pobiera jeden segment do pliku OPFS. Bez szyfrowania dane płyną strumieniowo prosto na dysk.
   * @param {{track:Track, seg:object, name:string, isInit:boolean}} task
   */
  async fetchToFile(task) {
    const { track, seg } = task;
    const headers = {};
    if (seg.byterange) headers.Range = `bytes=${seg.byterange.offset}-${seg.byterange.offset + seg.byterange.length - 1}`;
    const timeoutCtl = new AbortController();
    const timer = seg.whole ? null : setTimeout(() => timeoutCtl.abort(), 120000);
    const signal = AbortSignal.any([this.signal, timeoutCtl.signal]);
    let counted = 0;
    try {
      const res = await fetch(seg.url, { headers, credentials: 'include', cache: 'no-store', signal });
      if (!res.ok) throw new HttpError(res.status, seg.url);
      const key = seg.key;
      const needsDecrypt = key && key.method === 'AES-128';
      const rangeIgnored = seg.byterange && res.status === 200;
      if (rangeIgnored && seg.chunk) throw new Error('Serwer przestał obsługiwać Range');
      if (needsDecrypt || rangeIgnored) {
        let buf = new Uint8Array(await res.arrayBuffer());
        if (rangeIgnored) buf = buf.subarray(seg.byterange.offset, seg.byterange.offset + seg.byterange.length);
        if (needsDecrypt) {
          const seq = task.isInit ? ((track.segments[0] && track.segments[0].seq) || 0) : seg.seq;
          buf = await this.decrypt(buf, key, seq);
        }
        await writeFile(track.dir, task.name, buf);
        this.addBytes(buf.length);
        counted = buf.length;
      } else {
        const { writable } = await openWrite(track.dir, task.name);
        const self = this;
        const counter = new TransformStream({
          transform(chunk, ctl) { counted += chunk.byteLength; self.addBytes(chunk.byteLength); self.report(); ctl.enqueue(chunk); }
        });
        try {
          await res.body.pipeThrough(counter).pipeTo(writable, { signal });
        } catch (e) {
          try { await writable.abort(); } catch (_) {}
          throw e;
        }
        if (seg.byterange && res.status === 206 && counted !== seg.byterange.length) {
          throw new Error(`Niepełny kawałek: ${counted}/${seg.byterange.length} B`);
        }
      }
    } catch (e) {
      this.bytes -= counted;
      // Uszkodzony/niepełny plik nie może zostać uznany za gotowy przy wznowieniu.
      await track.dir.removeEntry(task.name).catch(() => {});
      if (timeoutCtl.signal.aborted && !this.signal.aborted) throw new Error('Przekroczono czas pobierania segmentu');
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Pobranie segmentu z ponowieniami, backoffem i odświeżaniem tokenu. */
  async downloadTask(task) {
    for (let attempt = 0; ; attempt++) {
      this.throwIfAborted();
      if (this.refreshing) await this.refreshing;
      try {
        await this.fetchToFile(task);
        this.refreshes = 0;
        return;
      } catch (e) {
        if (this.signal.aborted) throw abortError();
        if (e instanceof HttpError && AUTH_STATUSES.has(e.status)) {
          await this.refreshSource(e);
          continue;
        }
        if (e instanceof HttpError && e.status === 404 && attempt >= 2) throw new Error(`Segment nie istnieje (404): ${task.seg.url}`);
        if (attempt >= this.settings.maxRetries) throw new Error(`${e.message} — po ${attempt + 1} próbach (${task.track.name}/${task.name})`);
        this.bridge.log('warn', `Ponawiam segment ${task.track.name}/${task.name}`, { attempt: attempt + 1, err: String(e.message || e) });
        await this.sleep(backoffDelay(attempt));
      }
    }
  }

  /**
   * Odświeża źródło po 401/403/410 (jedno odświeżenie naraz, pozostałe wątki czekają).
   * @param {HttpError} err
   */
  async refreshSource(err) {
    if (!this.refreshing) {
      this.refreshing = (async () => {
        if (++this.refreshes > MAX_REFRESHES) throw new Error(`Dostęp zabroniony (HTTP ${err.status}) — odświeżanie tokenu nie pomogło`);
        this.report('refreshing', true);
        const r = await this.bridge.request({ type: 'job:refresh', jobId: this.spec.id, reason: `HTTP ${err.status}` });
        if (!r || !r.url) throw new Error((r && r.error) || 'Nie udało się odświeżyć tokenu');
        if (this.spec.kind === 'file') {
          this.spec.video = { ...(this.spec.video || {}), url: r.url };
          // Komplet { url, audioUrl }: osobny plik audio ma własny token i wygasa razem z wideo.
          if (r.audioUrl) {
            this.spec.audioUrl = r.audioUrl;
            if (this.spec.audio) this.spec.audio = { ...this.spec.audio, url: r.audioUrl };
          } else if (this.spec.audioUrl || (this.spec.audio && this.spec.audio.url)) {
            this.bridge.log('warn', 'Odświeżono tylko URL wideo — audio zostaje przy starym adresie');
          }
        } else { this.spec.url = r.url; this.spec.manifestText = null; }
        const fresh = await this.resolvePlan();
        await this.reportHosts(fresh);
        for (const t of fresh.tracks) {
          const old = this.plan.tracks.find((x) => x.name === t.name);
          if (!old) continue;
          const bySeq = old.live ? new Map(t.segments.map((x) => [x.seq, x])) : null;
          if (old.live) old.url = t.url;
          old.segments.forEach((sg, i) => {
            const n = bySeq ? bySeq.get(sg.seq) : t.segments[i];
            if (n) { sg.url = n.url; sg.key = n.key; sg.byterange = n.byterange; }
          });
          if (old.init && t.init) { old.init.url = t.init.url; old.init.key = t.init.key; }
        }
        this.keys.clear();
        this.bridge.log('info', 'Źródło odświeżone', { url: r.url });
        this.report('downloading', true);
      })();
      this.refreshing.then(() => { this.refreshing = null; }, () => { this.refreshing = null; });
    }
    await this.refreshing;
  }

  /** Pobiera wszystkie segmenty wszystkich ścieżek pulą o zadanej równoległości. */
  async downloadAll() {
    if (this.plan.tracks.some((t) => t.live)) return this.downloadLive();
    const tasks = [];
    for (const t of this.plan.tracks) {
      t.dir = await jobDir(this.spec.id, t.name);
      if (t.init) tasks.push({ track: t, seg: t.init, name: 'init', isInit: true });
      t.segments.forEach((sg) => tasks.push({ track: t, seg: sg, name: pad(sg.index), isInit: false }));
      // Znany rozmiar tylko dla zakresów bajtowych (kawałki plików, EXT-X-BYTERANGE).
      this.totalBytes += t.segments.reduce((s, x) => s + (x.byterange ? x.byterange.length : 0), 0);
    }
    this.total = tasks.length;
    const pending = [];
    for (const task of tasks) {
      const f = await existingFile(task.track.dir, task.name);
      if (f) { this.done++; this.bytes += f.size; } else pending.push(task);
    }
    if (this.done) this.bridge.log('info', `Wznawiam: ${this.done}/${this.total} segmentów już na dysku`);
    this.report('downloading', true);
    let next = 0;
    let fatal = null;
    const worker = async () => {
      while (next < pending.length && !fatal) {
        const task = pending[next++];
        try {
          await this.downloadTask(task);
        } catch (e) {
          if (!fatal && e.name !== 'AbortError') { fatal = e; this.ctl.abort(); }
          throw e;
        }
        this.done++;
        this.report('downloading');
      }
    };
    const n = Math.max(1, Math.min(this.settings.concurrency || 4, pending.length));
    const results = await Promise.allSettled(Array.from({ length: n }, worker));
    if (fatal) throw fatal;
    const rej = results.find((r) => r.status === 'rejected');
    if (rej) throw rej.reason;
    this.report('assembling', true);
  }

  /* ------------------------------ live / EVENT ------------------------------ */

  /**
   * Playlisty bez EXT-X-ENDLIST (ruchome okno): odświeżamy je w pętli, dokładamy tylko nowe segmenty
   * i pobieramy je od razu, zanim wypadną z okna. Lista segmentów trafia do OPFS, więc wznowienie
   * dopisuje do tego, co już jest.
   */
  async downloadLive() {
    const queue = [];
    const running = new Set();
    const limit = Math.max(1, Math.min(6, this.settings.concurrency || 4));
    const startedAt = Date.now();
    const maxMs = (this.settings.maxRecordHours || 6) * 3600000;
    let fatal = null;

    for (const t of this.plan.tracks) {
      t.dir = await jobDir(this.spec.id, t.name);
      const window = t.segments;
      const saved = await existingFile(t.dir, 'state.json');
      const state = saved ? JSON.parse(await saved.text()) : null;
      t.segments = state ? state.segments : [];
      if (state && state.init) t.init = state.init;
      t.seen = new Set(t.segments.map(segId));
      t.lastSeq = t.segments.length ? t.segments[t.segments.length - 1].seq : null;
      if (t.init && !(await existingFile(t.dir, 'init'))) queue.push({ track: t, seg: t.init, name: 'init', isInit: true });
      for (const sg of t.segments) {
        const f = await existingFile(t.dir, pad(sg.index));
        if (f) { this.done++; this.bytes += f.size; } else queue.push({ track: t, seg: sg, name: pad(sg.index), isInit: false });
      }
      t.stale = 0;
      t.changedAt = Date.now();
      this.mergeSegments(t, window, queue);
    }

    const pump = () => {
      while (running.size < limit && queue.length && !fatal) {
        const task = queue.shift();
        const p = this.downloadTask(task).then(
          () => { this.done++; this.report('downloading'); },
          (e) => {
            if (e.name === 'AbortError') return;
            // Segment, który wypadł z okna, jest nie do odzyskania — dziura zamiast utraty całości.
            if (task.isInit) { fatal = e; return; }
            task.seg.lost = true;
            this.addNote('Część segmentów przepadła (wypadły z okna playlisty) — w nagraniu są dziury.');
            this.bridge.log('warn', `Pomijam segment ${task.track.name}/${task.name}`, { err: String(e.message || e) });
          }
        ).finally(() => { running.delete(p); pump(); });
        running.add(p);
      }
    };

    const saveState = async () => {
      const meta = this.plan.tracks.map(({ name, type, container, label, lang }) => ({ name, type, container, label, lang }));
      await writeFile(await jobDir(this.spec.id), 'live.json', JSON.stringify(meta));
      for (const t of this.plan.tracks) {
        await writeFile(t.dir, 'state.json', JSON.stringify({ init: t.init, segments: t.segments }));
      }
    };

    const live = () => this.plan.tracks.filter((t) => t.live);
    while (!this.stopLive && live().length) {
      this.throwIfAborted();
      if (fatal) throw fatal;
      this.total = this.plan.tracks.reduce((s, t) => s + t.segments.length + (t.init ? 1 : 0), 0);
      this.liveSeconds = Math.round(this.plan.tracks[0].segments.reduce((s, x) => s + x.duration, 0));
      await saveState();
      pump();
      this.report('recording', true);
      if (Date.now() - startedAt > maxMs) { this.addNote('Osiągnięto limit czasu nagrywania.'); break; }

      const target = Math.max(1, Math.min(...live().map((t) => t.targetDuration || 4)));
      await this.sleep(target * 1000);

      for (const t of live()) {
        let m;
        try {
          const text = await this.fetchText(t.url);
          if (!isHls(text)) throw new Error('to nie jest playlista');
          m = parseMedia(text, t.url);
          t.stale = 0;
        } catch (e) {
          if (this.signal.aborted) throw abortError();
          if (e instanceof HttpError && (AUTH_STATUSES.has(e.status) || e.status === 404)) {
            await this.refreshSource(e);
          } else if (++t.stale > 5) {
            throw new Error(`Playlista przestała odpowiadać (${e.message}). Wznów albo „Zakończ i zapisz".`);
          }
          continue;
        }
        const added = this.mergeSegments(t, m.segments, queue);
        if (added) await saveState();
        if (added) { t.changedAt = Date.now(); await this.reportHosts({ tracks: [{ segments: m.segments, init: null }] }); }
        if (m.endList) t.live = false;
        // Brak ENDLIST i brak nowych segmentów przez długi czas = koniec materiału.
        else if (Date.now() - t.changedAt > Math.max(60000, (t.targetDuration || 4) * 8000)) {
          t.live = false;
          this.addNote('Playlista przestała rosnąć bez #EXT-X-ENDLIST — uznano za zakończoną.');
        }
      }
    }

    this.report('downloading', true);
    pump();
    while (running.size) {
      await Promise.race(running);
      this.throwIfAborted();
    }
    if (fatal) throw fatal;
    await saveState();
    for (const t of this.plan.tracks) {
      const have = [];
      for (const sg of t.segments) if (await existingFile(t.dir, pad(sg.index))) have.push(sg);
      if (!have.length) throw new Error(`Nie pobrano żadnego segmentu (${t.name})`);
      t.segments = have;
    }
    this.report('assembling', true);
  }

  /** Plan z dysku — „Zakończ i zapisz" działa także, gdy link już wygasł. */
  async savedPlan() {
    const meta = await existingFile(await jobDir(this.spec.id), 'live.json');
    if (!meta) return null;
    const tracks = [];
    for (const info of JSON.parse(await meta.text())) {
      const dir = await jobDir(this.spec.id, info.name);
      const state = JSON.parse(await (await existingFile(dir, 'state.json')).text());
      const segments = [];
      for (const sg of state.segments) if (await existingFile(dir, pad(sg.index))) segments.push(sg);
      if (!segments.length) throw new Error(`Nie pobrano żadnego segmentu (${info.name})`);
      if (segments.length < state.segments.length) this.addNote('Część segmentów nie została pobrana — w nagraniu są dziury.');
      tracks.push({ ...info, dir, init: state.init, segments });
    }
    return { tracks };
  }

  /**
   * Dopisuje do ścieżki segmenty nowsze niż ostatni znany. Zwraca liczbę dodanych.
   * @param {Track} t
   * @param {object[]} window segmenty z bieżącej playlisty
   * @param {object[]} queue
   */
  mergeSegments(t, window, queue) {
    if (!window.length) return 0;
    let added = 0;
    // Cała playlista „starsza" niż to, co mamy, a adresy nowe = serwer zaczął numerację od nowa.
    const restarted = t.lastSeq != null && window[window.length - 1].seq < t.lastSeq && window.every((s) => !t.seen.has(segId(s)));
    if (restarted) t.lastSeq = null;
    for (const sg of window) {
      const id = segId(sg);
      if (t.seen.has(id) || (t.lastSeq != null && sg.seq <= t.lastSeq)) continue;
      if (t.lastSeq != null && sg.seq > t.lastSeq + 1) this.addNote('Luka w numeracji segmentów — nie nadążamy za oknem playlisty.');
      const seg = { ...sg, map: null, index: t.segments.length, discontinuity: sg.discontinuity || (restarted && !added) };
      t.segments.push(seg);
      t.seen.add(id);
      t.lastSeq = sg.seq;
      queue.push({ track: t, seg, name: pad(seg.index), isInit: false });
      added++;
    }
    return added;
  }

  /* ------------------------------ składanie ------------------------------ */

  /** @returns {Promise<File[]>} pliki części ścieżki w kolejności (init + segmenty) */
  async partFiles(track) {
    const files = [];
    if (track.init) files.push(await (await track.dir.getFileHandle('init')).getFile());
    for (const sg of track.segments) files.push(await (await track.dir.getFileHandle(pad(sg.index))).getFile());
    return files;
  }

  /**
   * Skleja części ścieżki w jeden plik OPFS (strumieniowo).
   * @returns {Promise<{file:File, parts:{duration:number,length:number,discontinuity:boolean}[], initLength:number}>}
   */
  async concatTrack(track, fileName, transform) {
    const root = await jobDir(this.spec.id);
    const files = await this.partFiles(track);
    const { handle, writable } = await openWrite(root, fileName);
    const parts = [];
    let initLength = 0;
    try {
      for (let i = 0; i < files.length; i++) {
        this.throwIfAborted();
        const f = files[i];
        const isInit = track.init && i === 0;
        const data = transform ? await transform(f, i) : f;
        await writable.write(data);
        const len = data.size != null ? data.size : data.length;
        if (isInit) initLength = len;
        else {
          const sg = track.segments[track.init ? i - 1 : i];
          parts.push({ duration: sg.duration || 0, length: len, discontinuity: !!sg.discontinuity });
        }
      }
      await writable.close();
    } catch (e) {
      try { await writable.abort(); } catch (_) {}
      throw e;
    }
    return { file: await handle.getFile(), parts, initLength };
  }

  /** Skleja segmenty WebVTT w jeden plik (zostawia tylko pierwszy nagłówek). */
  async concatVtt(track, fileName) {
    let first = true;
    return this.concatTrack(track, fileName, async (f) => {
      let t = await f.text();
      t = t.replace(/^﻿/, '');
      if (!first) {
        // Usuń nagłówek WEBVTT (+ X-TIMESTAMP-MAP itd.) do pierwszej pustej linii.
        t = t.replace(/^WEBVTT[^\n]*\n(?:[^\n]+\n)*\n?/, '');
      }
      first = false;
      return new TextEncoder().encode(t.endsWith('\n') ? t + '\n' : t + '\n\n');
    });
  }

  /** Zapisuje wynik ffmpeg do OPFS. */
  async saveBytes(name, bytes) {
    const root = await jobDir(this.spec.id);
    return writeFile(root, name, bytes);
  }

  /**
   * Próbuje remuxu ffmpeg (z limitem rozmiaru). Zwraca plik MP4 albo null.
   * @param {{file:File,kind:'video'|'audio'}[]} inputs
   */
  async tryFfmpeg(inputs) {
    const size = inputs.reduce((s, i) => s + i.file.size, 0);
    if (!this.settings.remux) { this.notes.push('Remux wyłączony w ustawieniach — zapisano surowe strumienie.'); return null; }
    if (size > this.settings.remuxMaxMB * 1024 * 1024) {
      this.notes.push(`Remux pominięty: ${Math.round(size / 1048576)} MB > limit ${this.settings.remuxMaxMB} MB (ffmpeg.wasm trzyma wynik w pamięci).`);
      return null;
    }
    this.report('muxing', true);
    try {
      const data = await remuxToMp4(inputs, {
        onProgress: (r) => this.bridge.progress({ phase: 'muxing', muxRatio: r })
      });
      const file = await this.saveBytes('out.mp4', data);
      return file;
    } catch (e) {
      this.bridge.log('warn', 'Remux ffmpeg nie powiódł się — zapisuję surowe strumienie', { err: String(e.message || e) });
      this.notes.push('ffmpeg: ' + String(e.message || e).slice(0, 300));
      return null;
    }
  }

  /**
   * Tworzy pliki „do ręcznego złożenia”: surowe strumienie + lokalne .m3u8 + polecenie ffmpeg.
   * Dla zwykłych plików (bez listy części — `parts` niepodane) pomija playlisty .m3u8.
   * @param {{file:File,parts?:object[],initLength?:number}} video
   * @param {{file:File,parts?:object[],initLength?:number}|null} audio
   */
  async rawOutputs(video, audio, vExt, aExt) {
    const base = this.spec.filenameBase || 'video';
    const outs = [{ file: video.file, suffix: '', ext: vExt, kind: 'video' }];
    const vName = `${base}.${vExt}`;
    if (video.parts) {
      outs.push({
        file: new File([buildLocalPlaylist(vName, video.parts, { initLength: video.initLength })], 'video.m3u8'),
        suffix: '', ext: 'm3u8', kind: 'playlist'
      });
    }
    // Wyjście nie może nazywać się jak wejście (wideo bywa już .mp4) — ffmpeg nadpisałby źródło.
    const outName = vExt === 'mp4' ? `${base}.av.mp4` : `${base}.mp4`;
    let cmd = `ffmpeg -i "${vName}" -c copy "${outName}"`;
    if (audio) {
      const aName = `${base}.audio.${aExt}`;
      outs.push({ file: audio.file, suffix: '.audio', ext: aExt, kind: 'audio' });
      if (audio.parts) {
        outs.push({
          file: new File([buildLocalPlaylist(aName, audio.parts, { initLength: audio.initLength })], 'audio.m3u8'),
          suffix: '.audio', ext: 'm3u8', kind: 'playlist'
        });
      }
      cmd = `ffmpeg -i "${vName}" -i "${aName}" -map 0:v -map 1:a -c copy "${outName}"`;
    }
    const txt = [
      'GrabIt — strumienie zapisane bez remuksu.',
      'Złożenie do MP4 (bez utraty jakości) poleceniem:',
      '',
      cmd,
      '',
      ...(video.parts ? ['Pliki .m3u8 odtworzysz bezpośrednio w VLC/mpv/ffplay (odwołują się do pliku danych przez EXT-X-BYTERANGE).'] : []),
      'Jeśli Chrome dodał do nazw sufiks " (1)", popraw nazwy w poleceniu.',
      '',
      ...this.notes.map((n) => '• ' + n),
      ''
    ].join('\r\n');
    outs.push({ file: new File([txt], 'mux.txt'), suffix: '.mux', ext: 'txt', kind: 'script' });
    return outs;
  }

  /** Składa wynik końcowy. @returns {Promise<object[]>} lista wyjść */
  async assemble() {
    const tracks = this.plan.tracks;
    const video = tracks.find((t) => t.type === 'video') || tracks.find((t) => t.type === 'audio');
    const audio = tracks.find((t) => t.type === 'audio' && t !== video) || null;
    const subs = tracks.filter((t) => t.type === 'text');
    const outputs = [];

    if (video.container === 'file') {
      if (!audio) {
        outputs.push({ file: await this.wholeFile(video, `out.${video.ext}`), suffix: '', ext: video.ext || 'mp4', kind: 'video' });
      } else {
        outputs.push(...await this.assembleFiles(video, audio));
      }
    } else {
      const fmp4Like = (t) => t && (t.container === 'fmp4' || t.container === 'mp4single');
      const audioOnly = video.type === 'audio';
      if (fmp4Like(video) && (!audio || fmp4Like(audio))) {
        outputs.push(...await this.assembleFmp4(video, audio, audioOnly));
      } else {
        outputs.push(...await this.assembleTs(video, audio, audioOnly));
      }
    }

    for (const t of subs) {
      try {
        const suffix = '.' + (t.lang || t.label || t.name).replace(/[^\w.-]+/g, '_').slice(0, 24);
        if (t.container === 'vtt') {
          const r = await this.concatVtt(t, `${t.name}.vtt`);
          outputs.push({ file: r.file, suffix, ext: 'vtt', kind: 'subtitle' });
        } else {
          const r = await this.concatTrack(t, `${t.name}.sub`);
          const ext = t.container === 'ttml' ? 'ttml' : 'mp4';
          outputs.push({ file: r.file, suffix: suffix + (ext === 'mp4' ? '.subs' : ''), ext, kind: 'subtitle' });
        }
      } catch (e) {
        this.notes.push(`Napisy ${t.label || t.name}: ${e.message}`);
      }
    }
    return outputs;
  }

  /**
   * Zwraca cały plik ścieżki typu 'file' (jeden segment bez kopiowania albo sklejone kawałki Range).
   * @param {Track} track
   * @param {string} name nazwa pliku sklejonego w OPFS
   * @returns {Promise<File>}
   */
  async wholeFile(track, name) {
    if (track.segments.length === 1 && !track.init) return (await track.dir.getFileHandle(pad(track.segments[0].index))).getFile();
    return (await this.concatTrack(track, name)).file;
  }

  /**
   * Składa dwa zwykłe pliki (wideo + audio) w jeden MP4 bez reenkodowania.
   * Kolejność: muxer fMP4 (strumieniowo do OPFS, bez limitu) → ffmpeg -c copy (-map 0:v -map 1:a, limit remuxMaxMB)
   * → oba pliki + .mux.txt z poleceniem ffmpeg (jak rawOutputs).
   * @param {Track} video
   * @param {Track} audio
   */
  async assembleFiles(video, audio) {
    const vExt = video.ext || 'mp4';
    const aExt = audio.ext || 'm4a';
    // Osobne nazwy: pojedyncze segmenty obu ścieżek nazywają się "000000", a WORKERFS w ffmpeg wymaga unikalnych nazw.
    const vFile = new File([await this.wholeFile(video, `video.src.${vExt}`)], `video.${vExt}`);
    const aFile = new File([await this.wholeFile(audio, `audio.src.${aExt}`)], `audio.${aExt}`);
    const isMp4 = (ext) => ['mp4', 'm4v', 'm4a', 'mov'].includes(ext);
    if (isMp4(vExt) && isMp4(aExt) && (await isFragmentedMp4(vFile)) && (await isFragmentedMp4(aFile))) {
      const root = await jobDir(this.spec.id);
      this.report('muxing', true);
      const { handle, writable } = await openWrite(root, 'out.mp4');
      try {
        await muxFragmented([{ parts: [vFile] }, { parts: [aFile] }], writable, {
          signal: this.signal,
          onProgress: (d, t) => this.bridge.progress({ phase: 'muxing', muxRatio: t ? d / t : 0 })
        });
        await writable.close();
        return [{ file: await handle.getFile(), suffix: '', ext: 'mp4', kind: 'video' }];
      } catch (e) {
        try { await writable.abort(); } catch (_) {}
        if (e.name === 'AbortError') throw e;
        this.bridge.log('warn', 'Muxer fMP4 (pliki) nie dał rady — próbuję ffmpeg', { err: String(e.message || e) });
        this.notes.push('Muxer fMP4: ' + String(e.message || e));
      }
    }
    const viaFf = await this.tryFfmpeg([{ file: vFile, kind: 'video' }, { file: aFile, kind: 'audio' }]);
    if (viaFf) return [{ file: viaFf, suffix: '', ext: 'mp4', kind: 'video' }];
    return this.rawOutputs({ file: vFile }, { file: aFile }, vExt, aExt);
  }

  /**
   * Sprawdza, czy główny plik wynikowy ma trak audio (handler "soun" w moov).
   * Wynik z wideo, bez audio, mimo że źródło audio istniało → błąd zadania zamiast cichego zapisu.
   * @param {object[]} outputs
   */
  async verifyAudio(outputs) {
    const main = outputs.find((o) => o.kind === 'video');
    if (!main) return;
    const hadAudio = this.plan.tracks.some((t) => t.type === 'audio') && this.plan.tracks.some((t) => t.type === 'video');
    // Surowe wyjście: audio leży w osobnym pliku obok (z .mux.txt) — to świadomy wynik, nie błąd.
    if (outputs.some((o) => o.kind === 'audio')) {
      if (this.audioInfo) this.audioInfo.verified = null;
      return;
    }
    if (!['mp4', 'm4a', 'm4v', 'mov'].includes(main.ext)) return;
    let info = null;
    try { info = await mp4Tracks(main.file); } catch (e) {
      this.bridge.log('warn', 'Nie udało się sprawdzić traków wyniku', { err: String(e.message || e) });
    }
    if (!info) return;
    if (this.audioInfo) this.audioInfo.verified = info.audio;
    if (info.video && !info.audio) {
      if (hadAudio) {
        const src = this.audioInfo ? ` (źródło audio: ${this.audioInfo.source}${this.audioInfo.label ? ', ' + this.audioInfo.label : ''})` : '';
        throw new Error('wynik bez ścieżki audio' + src);
      }
      this.addNote('Uwaga: wynik nie zawiera ścieżki audio — źródło nie miało osobnej ani wbudowanej ścieżki dźwiękowej.');
    }
  }

  async assembleFmp4(video, audio, audioOnly) {
    const root = await jobDir(this.spec.id);
    // Ścieżki SegmentBase (jeden duży plik w kawałkach) najpierw sklejamy w całość.
    const inputFor = async (t) => {
      if (t.container === 'mp4single') {
        const c = await this.concatTrack(t, `${t.name}.mp4`);
        return { parts: [c.file], whole: c };
      }
      return { parts: await this.partFiles(t), whole: null };
    };
    const vIn = await inputFor(video);
    const aIn = audio ? await inputFor(audio) : null;
    if (!aIn && vIn.whole && !(await isFragmentedMp4(vIn.whole.file))) {
      // Zwykły (niefragmentowany) MP4 — gotowy plik.
      return [{ file: vIn.whole.file, suffix: '', ext: audioOnly ? 'm4a' : 'mp4', kind: 'video' }];
    }
    this.report('muxing', true);
    const { handle, writable } = await openWrite(root, 'out.mp4');
    try {
      await muxFragmented([vIn, aIn].filter(Boolean), writable, {
        signal: this.signal,
        onProgress: (d, t) => this.bridge.progress({ phase: 'muxing', muxRatio: t ? d / t : 0 })
      });
      await writable.close();
      return [{ file: await handle.getFile(), suffix: '', ext: audioOnly ? 'm4a' : 'mp4', kind: 'video' }];
    } catch (e) {
      try { await writable.abort(); } catch (_) {}
      if (e.name === 'AbortError') throw e;
      this.bridge.log('warn', 'Muxer fMP4 nie dał rady — próbuję ffmpeg', { err: String(e.message || e), notFragmented: e instanceof NotFragmentedError });
      this.notes.push('Muxer fMP4: ' + String(e.message || e));
    }
    const v = vIn.whole || await this.concatTrack(video, `${video.name}.mp4`);
    const a = audio ? (aIn.whole || await this.concatTrack(audio, `${audio.name}.m4a`)) : null;
    const viaFf = await this.tryFfmpeg([{ file: v.file, kind: audioOnly ? 'audio' : 'video' }, ...(a ? [{ file: a.file, kind: 'audio' }] : [])]);
    if (viaFf) return [{ file: viaFf, suffix: '', ext: 'mp4', kind: 'video' }];
    return this.rawOutputs(v, a, 'mp4', 'm4a');
  }

  async assembleTs(video, audio, audioOnly) {
    const extOf = (t) => (t.container === 'aac' ? 'aac' : t.container === 'fmp4' ? 'mp4' : 'ts');
    const vExt = extOf(video);
    const v = await this.concatTrack(video, `${video.name}.${vExt}`);
    const aExt = audio ? (extOf(audio) === 'mp4' ? 'm4a' : extOf(audio)) : null;
    const a = audio ? await this.concatTrack(audio, `${audio.name}.${aExt}`) : null;
    const viaFf = await this.tryFfmpeg([{ file: v.file, kind: audioOnly ? 'audio' : 'video' }, ...(a ? [{ file: a.file, kind: 'audio' }] : [])]);
    if (viaFf) return [{ file: viaFf, suffix: '', ext: audioOnly ? 'm4a' : 'mp4', kind: 'video' }];
    return this.rawOutputs(v, a, vExt, aExt);
  }

  /* ------------------------------ przebieg ------------------------------ */

  /**
   * Wykonuje całe zadanie.
   * @returns {Promise<{outputs:object[], notes:string[], audioInfo:object|null}>}
   */
  async run() {
    this.report('resolving', true);
    this.plan = this.spec.finishOnly ? await this.savedPlan() : null;
    if (!this.plan) {
      this.plan = await this.resolvePlan();
      await this.reportHosts(this.plan);
      await this.downloadAll();
    }
    const outputs = await this.assemble();
    await this.verifyAudio(outputs);
    this.report('ready', true);
    return { outputs, notes: this.notes, audioInfo: this.audioInfo };
  }
}

/**
 * Wybiera ścieżkę audio: żądaną (po id, potem po języku), a gdy jej brak — domyślną (isDefault) lub pierwszą.
 * @template {{id:string,lang?:string,isDefault?:boolean}} T
 * @param {T[]|null|undefined} pool dostępne ścieżki
 * @param {{id?:string,lang?:string}|null|undefined} want ścieżka z zadania (null = „domyślne")
 * @returns {{track:T,fallback:boolean}|null} fallback = true, gdy nie trafiono w żądaną ścieżkę
 */
export function chooseAudio(pool, want) {
  if (!pool || !pool.length) return null;
  if (want) {
    const hit = pool.find((x) => want.id != null && x.id === want.id) || pool.find((x) => want.lang && x.lang === want.lang);
    if (hit) return { track: hit, fallback: false };
  }
  return { track: pool.find((x) => x.isDefault) || pool[0], fallback: true };
}

/** Treść ostrzeżenia o awaryjnym wyborze audio. */
function fallbackNote(want, track) {
  const name = track.label || track.lang || track.id;
  return want
    ? `Audio: nie znaleziono ścieżki „${want.label || want.lang || want.id}" w manifeście — użyto „${name}".`
    : `Audio: nie wskazano ścieżki — użyto domyślnej „${name}".`;
}

/** Tożsamość segmentu niezależna od tokenu w query. */
function segId(s) {
  const br = s.byterange ? `@${s.byterange.offset}` : '';
  return `${s.url.split('?')[0]}${br}`;
}

/** Rozpoznaje kontener napisów DASH. */
function textContainer(rep) {
  const s = `${rep.mimeType || ''} ${rep.codecs || ''}`.toLowerCase();
  if (s.includes('vtt') && !s.includes('mp4')) return 'vtt';
  if (s.includes('ttml') && !s.includes('mp4')) return 'ttml';
  return 'unknown';
}
