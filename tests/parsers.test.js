/**
 * Testy parserów (node --test). Uruchom: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMaster, parseMedia, ivFor, buildLocalPlaylist } from '../src/lib/hls.js';
import { parseMpd, fillTemplate, parseIsoDuration } from '../src/lib/dash.js';
import { resolveUrl, renderTemplate, sanitizeFilename } from '../src/lib/util.js';
import { cdaDecryptFile, cdaVideoId } from '../src/extractors/cda.js';
import { classifyUrl, isAdUrl } from '../src/lib/classify.js';

test('resolveUrl: ścieżki względne i dziedziczenie tokenu', () => {
  assert.equal(resolveUrl('seg1.ts', 'https://cdn.x/a/b/index.m3u8?token=abc'), 'https://cdn.x/a/b/seg1.ts?token=abc');
  assert.equal(resolveUrl('seg1.ts?x=1', 'https://cdn.x/a/index.m3u8?token=abc'), 'https://cdn.x/a/seg1.ts?x=1');
  assert.equal(resolveUrl('/root/s.ts', 'https://cdn.x/a/index.m3u8'), 'https://cdn.x/root/s.ts');
  assert.equal(resolveUrl('https://other.y/s.ts', 'https://cdn.x/a/i.m3u8?t=1'), 'https://other.y/s.ts');
  assert.equal(resolveUrl('../v/s.ts', 'https://cdn.x/a/b/i.m3u8'), 'https://cdn.x/a/v/s.ts');
});

test('HLS master: warianty posortowane, audio, napisy', () => {
  const m = parseMaster(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Polski",LANGUAGE="pl",DEFAULT=YES,URI="audio/pl.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",URI="audio/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="PL",LANGUAGE="pl",URI="subs/pl.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud",SUBTITLES="subs"
360/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud",SUBTITLES="subs"
1080/index.m3u8
`, 'https://cdn.x/vod/master.m3u8?tok=1');
  assert.equal(m.variants.length, 2);
  assert.equal(m.variants[0].height, 1080);
  assert.equal(m.variants[0].url, 'https://cdn.x/vod/1080/index.m3u8?tok=1');
  assert.equal(m.audio.length, 2);
  assert.equal(m.audio[0].isDefault, true);
  assert.equal(m.subtitles[0].url, 'https://cdn.x/vod/subs/pl.m3u8?tok=1');
});

test('HLS media: AES-128, BYTERANGE, MAP, DISCONTINUITY', () => {
  const m = parseMedia(`#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-KEY:METHOD=AES-128,URI="key.bin"
#EXT-X-MAP:URI="init.mp4",BYTERANGE="700@0"
#EXTINF:6.0,
#EXT-X-BYTERANGE:1000@700
media.mp4
#EXTINF:6.0,
#EXT-X-BYTERANGE:1200
media.mp4
#EXT-X-DISCONTINUITY
#EXTINF:3.5,
#EXT-X-BYTERANGE:500
media.mp4
#EXT-X-ENDLIST
`, 'https://cdn.x/v/index.m3u8');
  assert.equal(m.segments.length, 3);
  assert.equal(m.encryption, 'aes-128');
  assert.equal(m.container, 'fmp4');
  assert.deepEqual(m.segments[1].byterange, { offset: 1700, length: 1200 });
  assert.deepEqual(m.segments[2].byterange, { offset: 2900, length: 500 });
  assert.equal(m.segments[2].discontinuity, true);
  assert.equal(m.segments[0].seq, 10);
  assert.equal(m.segments[0].map.url, 'https://cdn.x/v/init.mp4');
  assert.equal(m.segments[0].key.uri, 'https://cdn.x/v/key.bin');
  assert.equal(m.totalDuration, 15.5);
  assert.equal(m.endList, true);
});

test('HLS media: Widevine/FairPlay wykrywane jako DRM', () => {
  const m = parseMedia(`#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://abc",KEYFORMAT="com.apple.streamingkeydelivery"
#EXTINF:6,
a.ts
`, 'https://x/i.m3u8');
  assert.equal(m.drm, 'fairplay');
});

test('ivFor: IV z sekwencji i z atrybutu', () => {
  assert.deepEqual([...ivFor({ iv: null }, 258)].slice(-2), [1, 2]);
  assert.equal(ivFor({ iv: '000102030405060708090a0b0c0d0e0f' }, 0)[15], 15);
});

test('lokalna playlista z BYTERANGE', () => {
  const p = buildLocalPlaylist('film.ts', [{ duration: 6, length: 100 }, { duration: 4, length: 50, discontinuity: true }]);
  assert.match(p, /#EXT-X-BYTERANGE:50@100/);
  assert.match(p, /#EXT-X-DISCONTINUITY/);
});

test('DASH: SegmentTemplate z SegmentTimeline i $Number%05d$', () => {
  const mpd = parseMpd(`<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT12S">
  <BaseURL>https://cdn.x/dash/</BaseURL>
  <Period>
    <AdaptationSet mimeType="video/mp4" contentType="video">
      <SegmentTemplate timescale="1000" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg-$Time$.m4s">
        <SegmentTimeline><S t="0" d="4000" r="2"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v1080" bandwidth="5000000" width="1920" height="1080" codecs="avc1.640028"/>
      <Representation id="v480" bandwidth="1000000" width="854" height="480" codecs="avc1.4d401e"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="pl">
      <SegmentTemplate timescale="48000" duration="192000" startNumber="1" initialization="a/init.mp4" media="a/$Number%05d$.m4s"/>
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
    <AdaptationSet mimeType="text/vtt" lang="pl"><Representation id="sub-pl" bandwidth="1"><BaseURL>subs/pl.vtt</BaseURL></Representation></AdaptationSet>
  </Period>
</MPD>`, 'https://cdn.x/manifest.mpd');
  assert.equal(mpd.duration, 12);
  assert.equal(mpd.video[0].id, 'v1080');
  assert.equal(mpd.video[0].segments.length, 3);
  assert.equal(mpd.video[0].segments[2].url, 'https://cdn.x/dash/v1080/seg-8000.m4s');
  assert.equal(mpd.video[0].init.url, 'https://cdn.x/dash/v1080/init.mp4');
  assert.equal(mpd.audio[0].segments.length, 3);
  assert.equal(mpd.audio[0].segments[0].url, 'https://cdn.x/dash/a/00001.m4s');
  assert.equal(mpd.text[0].segments[0].url, 'https://cdn.x/dash/subs/pl.vtt');
  assert.equal(mpd.drm, null);
});

test('DASH: ContentProtection Widevine', () => {
  const mpd = parseMpd(`<MPD type="static" mediaPresentationDuration="PT4S"><Period><AdaptationSet mimeType="video/mp4">
<ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
<Representation id="v" bandwidth="1"><BaseURL>v.mp4</BaseURL></Representation></AdaptationSet></Period></MPD>`, 'https://x/m.mpd');
  assert.equal(mpd.drm, 'widevine');
});

test('fillTemplate i ISO 8601', () => {
  assert.equal(fillTemplate('s_$Number%04d$_$Bandwidth$.m4s', { Number: 7, Bandwidth: 300 }), 's_0007_300.m4s');
  assert.equal(parseIsoDuration('PT1H2M3.5S'), 3723.5);
});

test('cda: ID i dekodowanie zaciemnionego URL-a', () => {
  assert.equal(cdaVideoId('https://www.cda.pl/video/12345abc'), '12345abc');
  assert.equal(cdaVideoId('https://ebd.cda.pl/620x368/9876xyz'), '9876xyz');
  // Kodowanie odwrotne do algorytmu playera: przesunięcie o 47 w zakresie 33–126.
  const plain = 'vwaw123.cda.pl/abcDEF123/token';
  const enc = [...plain].map((c) => { const f = c.charCodeAt(0); return f >= 33 && f <= 126 ? String.fromCharCode(33 + ((f - 33 + 47) % 94)) : c; }).join('');
  assert.equal(cdaDecryptFile(encodeURIComponent(enc) + '_XDDD'), 'https://' + plain + '.mp4');
});

test('nazwy plików', () => {
  assert.equal(renderTemplate('{title} [{quality}] {date}', { title: 'Film: część 1/2?', quality: '1080p', date: '2026-11-29' }), 'Film część 1 2 [1080p] 2026-11-29');
  assert.equal(renderTemplate('{title} [{quality}]', { title: 'A', quality: '' }), 'A');
  assert.equal(sanitizeFilename('CON'), '_CON');
});

test('klasyfikacja i filtr reklam', () => {
  assert.equal(classifyUrl('https://x/a/master.m3u8?t=1'), 'hls');
  assert.equal(classifyUrl('https://x/a/stream', 'application/dash+xml'), 'dash');
  assert.equal(classifyUrl('https://x/a/film.mp4'), 'file');
  assert.equal(classifyUrl('https://x/a/seg_001.ts'), 'segment');
  assert.equal(isAdUrl('https://pubads.g.doubleclick.net/vast.xml'), true);
});
