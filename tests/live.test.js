import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JobRunner } from '../src/offscreen/downloader.js';

/* OPFS w pamięci */
function memDir() {
  const files = new Map(); const dirs = new Map();
  return {
    async getDirectoryHandle(n) { if (!dirs.has(n)) dirs.set(n, memDir()); return dirs.get(n); },
    async getFileHandle(n, o) {
      if (!files.has(n)) { if (!o?.create) throw new Error('brak ' + n); files.set(n, new Blob([])); }
      return {
        async getFile() { return files.get(n); },
        async createWritable() {
          const chunks = [];
          return new WritableStreamLike(chunks, () => files.set(n, new Blob(chunks)));
        }
      };
    },
    async removeEntry(n) { files.delete(n); dirs.delete(n); }
  };
}
class WritableStreamLike extends WritableStream {
  constructor(chunks, done) { super({ write(c) { chunks.push(c); }, close: done }); this.chunks = chunks; this.done = done; }
  async write(c) { this.chunks.push(c); }
  async close() { if (!this.locked) this.done(); }
}
const root = memDir();
Object.defineProperty(globalThis, 'navigator', { value: { storage: { getDirectory: async () => root } }, configurable: true });

const BASE = 'https://cdn.test/v/';
/** Okno 3 segmentów przesuwające się o 1 przy każdym odczycie; po `total` segmentach ENDLIST. */
function server({ total, endList = true }) {
  let reads = 0;
  return async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('.m3u8')) {
      const first = Math.min(Math.max(0, reads++ - 1), total - 3); // dwa odczyty na starcie widzą to samo okno
      let text = `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:${first}\n`;
      for (let i = first; i < first + 3; i++) text += `#EXTINF:1,\ns${i}.ts?token=${reads}\n`;
      if (endList && first === total - 3) text += '#EXT-X-ENDLIST\n';
      return new Response(text);
    }
    return new Response(`[${u.pathname.match(/s(\d+)/)[1]}]`);
  };
}
const bridge = { progress() {}, log() {}, async request() { return {}; } };
const settings = { concurrency: 4, maxRetries: 1, maxRecordHours: 1 };
const spec = (id) => ({ id, kind: 'hls', url: BASE + 'index.m3u8', subtitles: [] });
const joined = async (runner) => (await Promise.all((await runner.partFiles(runner.plan.tracks[0])).map((f) => f.text()))).join('');
const range = (n) => Array.from({ length: n }, (_, i) => `[${i}]`).join('');

test('live: składa wszystkie segmenty z ruchomego okna, bez duplikatów mimo nowych tokenów', async () => {
  globalThis.fetch = server({ total: 6 });
  const r = new JobRunner(spec('a'), settings, bridge);
  r.plan = await r.resolvePlan();
  await r.downloadAll();
  assert.equal(await joined(r), range(6));
});

test('live: „Zakończ i zapisz" składa z dysku bez sieci', async () => {
  globalThis.fetch = server({ total: 100, endList: false });
  const r = new JobRunner(spec('b'), settings, bridge);
  r.plan = await r.resolvePlan();
  setTimeout(() => r.finish(), 2500);
  await r.downloadAll();
  const have = await joined(r);
  globalThis.fetch = async () => { throw new Error('sieć niedostępna'); };
  const again = new JobRunner({ ...spec('b'), finishOnly: true }, settings, bridge);
  again.plan = await again.savedPlan();
  assert.equal(await joined(again), have);
  assert.ok(have.startsWith(range(4)), have);
});
