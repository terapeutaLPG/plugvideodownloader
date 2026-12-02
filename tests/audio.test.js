/**
 * Testy wyboru i weryfikacji ścieżki audio (node --test). Uruchom: npm test
 * Manifesty odwzorowują to, co realnie serwuje cda.pl (shaka-packager, audio DEFAULT=NO, osobny plik audio).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JobRunner, chooseAudio } from '../src/offscreen/downloader.js';
import { handlersFromMoov, mp4Tracks } from '../src/offscreen/mp4check.js';
import { buildFromDetection } from '../src/extractors/universal.js';
import { cdaManifestKind } from '../src/extractors/cda.js';

const BASE = 'https://vwaw.example.cda.pl/tok/1/24095647raw/';

/** Master HLS jak na cda.pl: jedna grupa audio, DEFAULT=NO. */
const MASTER_CDA = `#EXTM3U
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:TYPE=AUDIO,URI="stream_1.m3u8",GROUP-ID="default-audio-group",NAME="stream_1",DEFAULT=NO,AUTOSELECT=YES,CHANNELS="2"
#EXT-X-STREAM-INF:BANDWIDTH=5028557,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080,AUDIO="default-audio-group"
stream_0.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1592886,CODECS="avc1.42c01e,mp4a.40.2",RESOLUTION=854x480,AUDIO="default-audio-group"
stream_2.m3u8
`;

/** Master z dwiema ścieżkami, jedna DEFAULT=YES. */
const MASTER_TWO = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",URI="a_en.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Polski",LANGUAGE="pl",DEFAULT=YES,URI="a_pl.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=5000000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080,AUDIO="aud"
v.m3u8
`;

const media = (file) => `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:11
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MAP:URI="${file}",BYTERANGE="894@0"
#EXTINF:10.010,
#EXT-X-BYTERANGE:3611651@12458
${file}
#EXTINF:2.502,
#EXT-X-BYTERANGE:800694
${file}
#EXT-X-ENDLIST
`;

/** JobRunner z podmienioną siecią (słownik URL → tekst). */
function runnerFor(spec, texts, probes = {}) {
  const logs = [];
  const r = new JobRunner({ id: 'test', ...spec }, { maxRetries: 0, concurrency: 1, remux: false, remuxMaxMB: 1 }, {
    progress: () => {},
    request: async () => ({}),
    log: (level, msg) => logs.push([level, msg])
  });
  r.fetchText = async (url) => {
    if (!(url in texts)) throw new Error('nieoczekiwany URL ' + url);
    return texts[url];
  };
  r.chunkedSegments = async (url) => {
    const info = probes[url] || { size: 1000, ranges: false, contentType: 'video/mp4' };
    return { segments: [{ index: 0, url, byterange: null, key: null, duration: 0, whole: true }], info };
  };
  r.logs = logs;
  return r;
}

const cdaTexts = {
  [BASE + 'stream_0.m3u8']: media('hd.mp4'),
  [BASE + 'stream_2.m3u8']: media('lq.mp4'),
  [BASE + 'stream_1.m3u8']: media('a_lq.mp4')
};

test('chooseAudio: trafienie po id, po języku, fallback na isDefault i na pierwszą', () => {
  const pool = [{ id: 'a', lang: 'en' }, { id: 'b', lang: 'pl', isDefault: true }];
  assert.deepEqual(chooseAudio(pool, { id: 'a' }), { track: pool[0], fallback: false });
  assert.deepEqual(chooseAudio(pool, { id: 'zz', lang: 'en' }), { track: pool[0], fallback: false });
  assert.deepEqual(chooseAudio(pool, { id: 'zz' }), { track: pool[1], fallback: true });
  assert.deepEqual(chooseAudio(pool, null), { track: pool[1], fallback: true });
  assert.deepEqual(chooseAudio([{ id: 'x' }, { id: 'y' }], null), { track: { id: 'x' }, fallback: true });
  assert.equal(chooseAudio([], null), null);
  assert.equal(chooseAudio(null, { id: 'a' }), null);
});

test('resolveHls: s.audio === null → awaryjnie pierwsza ścieżka z grupy (cda.pl, DEFAULT=NO) + ostrzeżenie', async () => {
  const r = runnerFor({ kind: 'hls', url: BASE + 'master.m3u8', manifestText: MASTER_CDA, video: { id: 'v0' }, audio: null }, cdaTexts);
  const { tracks } = await r.resolveHls();
  assert.deepEqual(tracks.map((t) => t.type), ['video', 'audio']);
  assert.equal(tracks[1].segments[0].url, BASE + 'a_lq.mp4');
  assert.equal(tracks[1].container, 'fmp4');
  assert.equal(r.audioInfo.source, 'hls-master');
  assert.equal(r.audioInfo.fallback, true);
  assert.ok(r.notes.some((n) => n.startsWith('Audio: nie wskazano ścieżki')), r.notes.join('|'));
});

test('resolveHls: nieistniejące id audio → fallback na DEFAULT=YES, nie na pierwszą', async () => {
  const texts = { [BASE + 'v.m3u8']: media('v.mp4'), [BASE + 'a_pl.m3u8']: media('a_pl.mp4'), [BASE + 'a_en.m3u8']: media('a_en.mp4') };
  const r = runnerFor({
    kind: 'hls', url: BASE + 'master.m3u8', manifestText: MASTER_TWO,
    video: { id: 'v0' }, audio: { id: 'nie-ma-takiej', label: 'Stara', url: null }
  }, texts);
  const { tracks } = await r.resolveHls();
  const audio = tracks.find((t) => t.type === 'audio');
  assert.ok(audio, 'brak ścieżki audio');
  assert.equal(audio.segments[0].url, BASE + 'a_pl.mp4');
  assert.equal(audio.lang, 'pl');
  assert.equal(r.audioInfo.fallback, true);
  assert.ok(r.notes.some((n) => n.includes('nie znaleziono ścieżki „Stara"')), r.notes.join('|'));
});

test('resolveHls: trafione id → bez fallbacku i bez ostrzeżenia', async () => {
  const texts = { [BASE + 'v.m3u8']: media('v.mp4'), [BASE + 'a_en.m3u8']: media('a_en.mp4') };
  const probe = runnerFor({ kind: 'hls', url: BASE + 'master.m3u8', manifestText: MASTER_TWO, video: { id: 'v0' }, audio: null }, texts);
  // id ścieżek nadaje parser — bierzemy je z tego samego mastera.
  const { parseMaster } = await import('../src/lib/hls.js');
  const en = parseMaster(MASTER_TWO, BASE + 'master.m3u8').audio.find((a) => a.lang === 'en');
  probe.spec.audio = { id: en.id, lang: 'en' };
  const { tracks } = await probe.resolveHls();
  assert.equal(tracks.find((t) => t.type === 'audio').segments[0].url, BASE + 'a_en.mp4');
  assert.equal(probe.audioInfo.fallback, false);
  assert.equal(probe.notes.length, 0);
});

test('resolveHls: wariant z audio wbudowanym (bez grupy AUDIO) nie dostaje drugiej ścieżki', async () => {
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="inne",NAME="Komentarz",URI="kom.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=900000,CODECS="avc1.4d401e,mp4a.40.2",RESOLUTION=640x360
v.m3u8
`;
  const r = runnerFor({ kind: 'hls', url: BASE + 'master.m3u8', manifestText: master, video: { id: 'v0' }, audio: null }, { [BASE + 'v.m3u8']: media('v.mp4') });
  const { tracks } = await r.resolveHls();
  assert.deepEqual(tracks.map((t) => t.type), ['video']);
  assert.equal(r.audioInfo, null);
});

test('resolveDash: s.audio === null przy istniejącym wideo → audio wybrane jawnie (wcześniej pomijane)', async () => {
  const mpd = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT20S">
  <Period id="0">
    <AdaptationSet id="0" contentType="video">
      <Representation id="0" bandwidth="4888462" codecs="avc1.640028" mimeType="video/mp4" width="1920" height="1080">
        <BaseURL>hd.mp4</BaseURL><SegmentBase indexRange="894-12457"><Initialization range="0-893"/></SegmentBase>
      </Representation>
    </AdaptationSet>
    <AdaptationSet id="2" contentType="audio">
      <Representation id="3" bandwidth="140095" codecs="mp4a.40.2" mimeType="audio/mp4" audioSamplingRate="44100">
        <BaseURL>a_lq.mp4</BaseURL><SegmentBase indexRange="833-12408"><Initialization range="0-832"/></SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
  const r = runnerFor({ kind: 'dash', url: BASE + 'x.mpd', manifestText: mpd, video: { id: '0' }, audio: null }, {});
  const { tracks } = await r.resolveDash();
  assert.deepEqual(tracks.map((t) => t.type), ['video', 'audio']);
  assert.equal(tracks[1].container, 'mp4single');
  assert.equal(tracks[1].segments[0].url, BASE + 'a_lq.mp4');
  assert.equal(r.audioInfo.source, 'dash-manifest');
  assert.equal(r.audioInfo.fallback, true);

  const r2 = runnerFor({ kind: 'dash', url: BASE + 'x.mpd', manifestText: mpd, video: { id: '0' }, audio: { id: '3' } }, {});
  await r2.resolveDash();
  assert.equal(r2.audioInfo.fallback, false);
  assert.equal(r2.notes.length, 0);
});

test('resolvePlan kind:file: s.audioUrl dokłada ścieżkę audio typu file', async () => {
  const r = runnerFor(
    { kind: 'file', url: BASE + 'hd.mp4', video: { id: 'hd', url: BASE + 'hd.mp4' }, audio: { id: 'a', label: 'AAC', lang: 'pl', url: BASE + 'a.m4a' }, audioUrl: BASE + 'a.m4a', ext: 'mp4' },
    {},
    { [BASE + 'a.m4a']: { size: 500, ranges: true, contentType: 'audio/mp4' } }
  );
  const { tracks } = await r.resolvePlan();
  assert.deepEqual(tracks.map((t) => [t.name, t.type, t.container]), [['video', 'video', 'file'], ['audio', 'audio', 'file']]);
  assert.equal(tracks[1].segments[0].url, BASE + 'a.m4a');
  assert.equal(tracks[1].ext, 'm4a');
  assert.equal(tracks[1].lang, 'pl');
  assert.deepEqual({ source: r.audioInfo.source, fallback: r.audioInfo.fallback }, { source: 'file', fallback: false });
});

test('resolvePlan kind:file: bez audioUrl tylko wideo', async () => {
  const r = runnerFor({ kind: 'file', url: BASE + 'film.mp4', video: { id: 'file', url: BASE + 'film.mp4' }, audio: null }, {});
  const { tracks } = await r.resolvePlan();
  assert.deepEqual(tracks.map((t) => t.type), ['video']);
  assert.equal(r.audioInfo, null);
});

/* ---------------------- weryfikacja wyniku (moov/hdlr) ---------------------- */

function box(type, ...parts) {
  const len = 8 + parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(len);
  new DataView(out.buffer).setUint32(0, len);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let off = 8;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
const hdlr = (h) => box('hdlr', new Uint8Array(8), new TextEncoder().encode(h), new Uint8Array(13));
const trak = (h) => box('trak', box('tkhd', new Uint8Array(84)), box('mdia', box('mdhd', new Uint8Array(24)), hdlr(h)));
const mp4 = (...handlers) => new Blob([box('ftyp', new TextEncoder().encode('isom'), new Uint8Array(4)), box('moov', box('mvhd', new Uint8Array(100)), ...handlers.map(trak)), box('mdat', new Uint8Array(16))]);

test('mp4check: handlery traków z moov', async () => {
  assert.deepEqual(handlersFromMoov(box('moov', trak('vide'), trak('soun'))), ['vide', 'soun']);
  assert.deepEqual(await mp4Tracks(mp4('vide')), { video: true, audio: false, handlers: ['vide'] });
  assert.deepEqual(await mp4Tracks(mp4('vide', 'soun')), { video: true, audio: true, handlers: ['vide', 'soun'] });
  assert.equal(await mp4Tracks(new Blob([new Uint8Array([0x47, 0x40, 0, 0x10])])), null);
});

test('verifyAudio: wideo bez audio przy istniejącym źródle audio → błąd „wynik bez ścieżki audio"', async () => {
  const r = runnerFor({ kind: 'dash' }, {});
  r.plan = { tracks: [{ type: 'video' }, { type: 'audio' }] };
  r.audioInfo = { source: 'dash-manifest', label: 'AAC', fallback: false };
  await assert.rejects(r.verifyAudio([{ file: mp4('vide'), ext: 'mp4', kind: 'video' }]), /^Error: wynik bez ścieżki audio/);
  await r.verifyAudio([{ file: mp4('vide', 'soun'), ext: 'mp4', kind: 'video' }]);
  assert.equal(r.audioInfo.verified, true);
  // Surowe wyjście z osobnym plikiem audio to świadomy wynik, nie błąd.
  await r.verifyAudio([{ file: mp4('vide'), ext: 'mp4', kind: 'video' }, { file: mp4('soun'), ext: 'm4a', kind: 'audio' }]);
});

test('verifyAudio: źródło bez audio → tylko ostrzeżenie', async () => {
  const r = runnerFor({ kind: 'file' }, {});
  r.plan = { tracks: [{ type: 'video' }] };
  await r.verifyAudio([{ file: mp4('vide'), ext: 'mp4', kind: 'video' }]);
  assert.ok(r.notes.some((n) => n.includes('nie zawiera ścieżki audio')));
});

/* ---------------------- ekstraktory: audio null, manifesty cda ---------------------- */

const ctxWith = (texts) => ({
  pageUrl: 'https://www.cda.pl/video/1', settings: { minSizeKB: 0 },
  log: { warn: () => {}, info: () => {} },
  fetchText: async (url) => texts[url],
  probe: async () => ({ size: 5_000_000, contentType: 'video/mp4' })
});

test('universal: brak osobnych ścieżek audio → audio === null (nie [])', async () => {
  const f = await buildFromDetection({ kind: 'file', url: 'https://x/film.mp4' }, ctxWith({}));
  assert.equal(f.audio, null);
  const h = await buildFromDetection({ kind: 'hls', url: 'https://x/m.m3u8', body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.4d401e,mp4a.40.2"\nv.m3u8\n' },
    ctxWith({ 'https://x/v.m3u8': media('v.mp4') }));
  assert.equal(h.audio, null);
  const d = await buildFromDetection({ kind: 'dash', url: 'https://x/m.mpd', body: '<MPD type="static" mediaPresentationDuration="PT4S"><Period><AdaptationSet mimeType="video/mp4"><Representation id="v" bandwidth="1"><BaseURL>v.mp4</BaseURL></Representation></AdaptationSet></Period></MPD>' }, ctxWith({}));
  assert.equal(d.audio, null);
  // Pliki SegmentBase są podrzędne wobec manifestu (przechwycony wideo-only plik nie jest osobną pozycją).
  assert.deepEqual(d.childUrls, ['https://x/v.mp4']);
});

test('universal: master cda (DEFAULT=NO) → audio z jedną ścieżką', async () => {
  const h = await buildFromDetection({ kind: 'hls', url: BASE + 'master.m3u8', body: MASTER_CDA }, ctxWith(cdaTexts));
  assert.equal(h.audio.length, 1);
  assert.equal(h.audio[0].isDefault, false);
});

test('cda: rozpoznanie manifestu zwracanego przez videoGetLink', () => {
  assert.equal(cdaManifestKind('https://vwaw166.cda.pl/x/1796240042/16na/a/33/24095647raw/24095647.mpd'), 'dash');
  assert.equal(cdaManifestKind('https://vwaw166.cda.pl/x/24095647.m3u8?t=1'), 'hls');
  assert.equal(cdaManifestKind('https://vwaw1.cda.pl/abc/token.mp4'), null);
});
