/**
 * Kopiuje ffmpeg.wasm (ESM) z node_modules do vendor/ffmpeg, żeby rozszerzenie
 * ładowało go lokalnie (MV3 zabrania zdalnego kodu, CDN nie wchodzi w grę).
 *
 * Wynik:
 *   vendor/ffmpeg/ffmpeg/*.js        — klasa FFmpeg + worker (ESM)
 *   vendor/ffmpeg/core/ffmpeg-core.js / ffmpeg-core.wasm — rdzeń jednowątkowy
 */
import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = {
  ffmpeg: join(root, 'node_modules/@ffmpeg/ffmpeg/dist/esm'),
  core: join(root, 'node_modules/@ffmpeg/core/dist/esm')
};
const dst = {
  ffmpeg: join(root, 'vendor/ffmpeg/ffmpeg'),
  core: join(root, 'vendor/ffmpeg/core')
};

for (const [k, dir] of Object.entries(src)) {
  if (!existsSync(dir)) {
    console.error(`[vendor-ffmpeg] Brak ${dir}. Uruchom najpierw: npm install`);
    process.exit(1);
  }
  mkdirSync(dst[k], { recursive: true });
}

for (const f of readdirSync(src.ffmpeg)) {
  if (f.endsWith('.js')) cpSync(join(src.ffmpeg, f), join(dst.ffmpeg, f));
}
for (const f of ['ffmpeg-core.js', 'ffmpeg-core.wasm']) cpSync(join(src.core, f), join(dst.core, f));

const size = statSync(join(dst.core, 'ffmpeg-core.wasm')).size;
console.log(`[vendor-ffmpeg] OK — vendor/ffmpeg gotowy (wasm: ${(size / 1048576).toFixed(1)} MB)`);
