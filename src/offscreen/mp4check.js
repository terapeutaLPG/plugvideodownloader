/**
 * GrabIt — kontrola gotowego pliku MP4: jakie traki są w moov (po handlerze z mdia/hdlr).
 *
 * Czyta tylko nagłówki boksów najwyższego poziomu i sam moov, więc działa też dla
 * wielogigabajtowych plików w OPFS (moov na początku po muxerze fMP4 albo na końcu po ffmpeg).
 * Służy do wykrycia wyniku „wideo bez audio", zanim plik zostanie zapisany na dysk.
 */
import { parseBoxes, scanBlobTop } from './fmp4mux.js';

/** Moov większy niż ten limit uznajemy za uszkodzony (nie wczytujemy go do pamięci). */
const MOOV_LIMIT = 64 * 1024 * 1024;

const sub = (u8, box) => parseBoxes(u8, box.start + box.hdr, box.end);

/**
 * Zwraca typy handlerów traków z bajtów boksu moov.
 * @param {Uint8Array} moovBytes cały boks moov (z nagłówkiem)
 * @returns {string[]} np. ['vide', 'soun']
 */
export function handlersFromMoov(moovBytes) {
  const moov = parseBoxes(moovBytes)[0];
  if (!moov || moov.type !== 'moov') return [];
  const out = [];
  for (const trak of sub(moovBytes, moov).filter((b) => b.type === 'trak')) {
    const mdia = sub(moovBytes, trak).find((b) => b.type === 'mdia');
    const hdlr = mdia && sub(moovBytes, mdia).find((b) => b.type === 'hdlr');
    // hdlr: version+flags (4) + pre_defined (4) + handler_type (4).
    if (!hdlr || hdlr.start + hdlr.hdr + 12 > hdlr.end) continue;
    const c = hdlr.start + hdlr.hdr + 8;
    out.push(String.fromCharCode(moovBytes[c], moovBytes[c + 1], moovBytes[c + 2], moovBytes[c + 3]));
  }
  return out;
}

/**
 * Sprawdza traki pliku MP4/M4A/MOV.
 * @param {Blob} blob
 * @returns {Promise<{video:boolean,audio:boolean,handlers:string[]}|null>} null, gdy plik nie ma moov (np. TS/WebM)
 */
export async function mp4Tracks(blob) {
  const top = await scanBlobTop(blob);
  const moov = top.find((b) => b.type === 'moov');
  if (!moov || moov.size > MOOV_LIMIT) return null;
  const bytes = new Uint8Array(await blob.slice(moov.start, moov.end).arrayBuffer());
  const handlers = handlersFromMoov(bytes);
  return { video: handlers.includes('vide'), audio: handlers.includes('soun'), handlers };
}
