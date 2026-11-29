/**
 * GrabIt — remux przez ffmpeg.wasm (lokalna kopia w /vendor/ffmpeg, bez CDN).
 *
 * Zawsze "-c copy": tylko zmiana kontenera (TS/ADTS -> MP4), zero reenkodowania.
 * Wejścia montujemy przez WORKERFS (czytanie leniwe prosto z plików OPFS, bez kopiowania do RAM);
 * wyjście ffmpeg.wasm trafia do MEMFS, dlatego powyżej limitu z ustawień remux jest pomijany.
 */

const FFMPEG_ESM = '../../vendor/ffmpeg/ffmpeg/index.js';
let ffmpeg = null;
let loading = null;
let unavailableReason = null;

/**
 * Ładuje ffmpeg.wasm (raz na życie dokumentu offscreen).
 * @returns {Promise<object|null>} instancja FFmpeg albo null, gdy niedostępny
 */
export async function loadFFmpeg() {
  if (ffmpeg) return ffmpeg;
  if (unavailableReason) return null;
  if (!loading) {
    loading = (async () => {
      try {
        const { FFmpeg } = await import(FFMPEG_ESM);
        const inst = new FFmpeg();
        await inst.load({
          coreURL: chrome.runtime.getURL('vendor/ffmpeg/core/ffmpeg-core.js'),
          wasmURL: chrome.runtime.getURL('vendor/ffmpeg/core/ffmpeg-core.wasm')
        });
        ffmpeg = inst;
        return inst;
      } catch (e) {
        unavailableReason = String(e && e.message || e);
        return null;
      } finally {
        loading = null;
      }
    })();
  }
  return loading;
}

/** @returns {string|null} powód niedostępności ffmpeg (po nieudanym load) */
export const ffmpegUnavailableReason = () => unavailableReason;

let mountSeq = 0;

/**
 * Remuxuje pliki wejściowe do MP4 (stream copy).
 * @param {{file:File, kind:'video'|'audio'}[]} inputs pliki z OPFS
 * @param {{onProgress?:(ratio:number)=>void,onLog?:(line:string)=>void}} [opts]
 * @returns {Promise<Uint8Array>} zawartość pliku MP4
 */
export async function remuxToMp4(inputs, opts = {}) {
  const ff = await loadFFmpeg();
  if (!ff) throw new Error('ffmpeg.wasm niedostępny: ' + unavailableReason);
  const mountPoint = `/in${++mountSeq}`;
  const out = `/out${mountSeq}.mp4`;
  const logTail = [];
  const onLog = ({ message }) => {
    logTail.push(message);
    if (logTail.length > 40) logTail.shift();
    if (opts.onLog) opts.onLog(message);
  };
  const onProgress = ({ progress }) => { if (opts.onProgress && progress >= 0 && progress <= 1) opts.onProgress(progress); };
  ff.on('log', onLog);
  ff.on('progress', onProgress);
  try {
    await ff.createDir(mountPoint);
    await ff.mount('WORKERFS', { files: inputs.map((i) => i.file) }, mountPoint);
    const args = ['-hide_banner', '-y', '-fflags', '+genpts+igndts'];
    inputs.forEach((i) => args.push('-i', `${mountPoint}/${i.file.name}`));
    if (inputs.length === 1) {
      args.push('-map', '0:v?', '-map', '0:a?');
    } else {
      inputs.forEach((i, idx) => args.push('-map', `${idx}:${i.kind === 'audio' ? 'a' : 'v'}?`));
      // Wideo bez osobnej ścieżki audio może mieć audio wbudowane — dołączamy je, jeśli brak pliku audio.
      if (!inputs.some((i) => i.kind === 'audio')) args.push('-map', '0:a?');
    }
    // Bez +faststart: przeniesienie moov wymagałoby drugiej kopii pliku w pamięci.
    args.push('-c', 'copy', '-dn', '-sn', '-ignore_unknown', '-f', 'mp4', out);
    const code = await ff.exec(args);
    if (code !== 0) throw new Error(`ffmpeg zakończył się kodem ${code}: ${logTail.slice(-6).join(' | ')}`);
    const data = await ff.readFile(out);
    if (!data || !data.length) throw new Error('ffmpeg nie wygenerował pliku');
    return data;
  } finally {
    ff.off('log', onLog);
    ff.off('progress', onProgress);
    await ff.deleteFile(out).catch(() => {});
    await ff.unmount(mountPoint).catch(() => {});
    await ff.deleteDir(mountPoint).catch(() => {});
  }
}
