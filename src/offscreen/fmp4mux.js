/**
 * GrabIt — strumieniowy muxer fragmentowanego MP4 (CMAF/DASH/HLS-fMP4).
 *
 * Łączy ścieżki wideo i audio (osobne pliki fMP4) w jeden plik MP4 bez reenkodowania
 * i bez ładowania całości do pamięci: buduje wspólny moov (traki + trex z nowymi track_ID),
 * a potem przepisuje pary moof+mdat w kolejności czasu (tfdt), poprawiając tylko
 * track_ID w tfhd, numer sekwencji w mfhd i ewentualny base_data_offset.
 * Wybór: własny muxer zamiast ffmpeg.wasm dla fMP4, bo ffmpeg.wasm trzyma plik wyjściowy w pamięci,
 * a ten muxer pisze bezpośrednio do OPFS — dzięki temu długie filmy nie wywracają karty.
 */

const IN_MEMORY_LIMIT = 48 * 1024 * 1024;

export class NotFragmentedError extends Error {
  constructor() { super('Wejście nie jest fragmentowanym MP4 (brak mvex/moof)'); this.name = 'NotFragmentedError'; }
}

const typeAt = (u8, off) => String.fromCharCode(u8[off + 4], u8[off + 5], u8[off + 6], u8[off + 7]);
const dvOf = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

/**
 * Parsuje sąsiadujące boksy w zakresie bufora.
 * @param {Uint8Array} u8
 * @param {number} [start]
 * @param {number} [end]
 * @returns {{type:string,start:number,size:number,hdr:number,end:number}[]}
 */
export function parseBoxes(u8, start = 0, end = u8.length) {
  const out = [];
  const dv = dvOf(u8);
  let off = start;
  while (off + 8 <= end) {
    let size = dv.getUint32(off);
    const type = typeAt(u8, off);
    let hdr = 8;
    if (size === 1) { size = Number(dv.getBigUint64(off + 8)); hdr = 16; } else if (size === 0) size = end - off;
    if (size < hdr || off + size > end) break;
    out.push({ type, start: off, size, hdr, end: off + size });
    off += size;
  }
  return out;
}

const childrenOf = (u8, box) => parseBoxes(u8, box.start + box.hdr, box.end);
const childOf = (u8, box, type) => childrenOf(u8, box).find((b) => b.type === type);

/** Skanuje boksy najwyższego poziomu dużego Bloba czytając tylko nagłówki. */
export async function scanBlobTop(blob) {
  const out = [];
  let off = 0;
  while (off + 8 <= blob.size) {
    const h = new Uint8Array(await blob.slice(off, Math.min(blob.size, off + 16)).arrayBuffer());
    const dv = dvOf(h);
    let size = dv.getUint32(0);
    const type = typeAt(h, 0);
    let hdr = 8;
    if (size === 1) { size = Number(dv.getBigUint64(8)); hdr = 16; } else if (size === 0) size = blob.size - off;
    if (size < hdr || off + size > blob.size) break;
    out.push({ type, start: off, size, hdr, end: off + size });
    off += size;
  }
  return out;
}

/** Tworzy boks z typem i zawartością. */
function makeBox(type, parts) {
  const len = parts.reduce((s, p) => s + p.length, 0) + 8;
  const out = new Uint8Array(len);
  dvOf(out).setUint32(0, len);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let off = 8;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

/**
 * Iterator zdarzeń z jednego wejścia (lista Blobów: init + segmenty lub jeden plik).
 * @param {Blob[]} parts
 */
async function* readInput(parts) {
  for (let pIdx = 0; pIdx < parts.length; pIdx++) {
    const blob = parts[pIdx];
    let u8 = null;
    let boxes;
    if (blob.size <= IN_MEMORY_LIMIT) {
      u8 = new Uint8Array(await blob.arrayBuffer());
      boxes = parseBoxes(u8);
    } else {
      boxes = await scanBlobTop(blob);
    }
    const bytesOf = async (b) => (u8 ? u8.slice(b.start, b.end) : new Uint8Array(await blob.slice(b.start, b.end).arrayBuffer()));
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      if (b.type === 'ftyp' || b.type === 'moov') {
        yield { kind: b.type, bytes: await bytesOf(b) };
      } else if (b.type === 'moof') {
        let j = i + 1;
        while (j < boxes.length && boxes[j].type !== 'mdat' && boxes[j].type !== 'moof') j++;
        if (j >= boxes.length || boxes[j].type !== 'mdat') continue;
        const mdat = boxes[j];
        yield {
          kind: 'frag',
          moof: await bytesOf(b),
          moofOffset: b.start,
          tail: u8 ? u8.subarray(b.end, mdat.end) : blob.slice(b.end, mdat.end),
          part: pIdx
        };
        i = j;
      }
    }
  }
}

/** Czyta track_ID z tkhd. */
function tkhdTrackId(u8, tkhd) {
  const dv = dvOf(u8);
  const c = tkhd.start + tkhd.hdr;
  const v = u8[c];
  return { pos: c + 4 + (v === 1 ? 16 : 8), id: dv.getUint32(c + 4 + (v === 1 ? 16 : 8)) };
}

/** Czyta timescale z trak/mdia/mdhd. */
function trakTimescale(u8, trak) {
  const mdia = childOf(u8, trak, 'mdia');
  const mdhd = mdia && childOf(u8, mdia, 'mdhd');
  if (!mdhd) return 90000;
  const c = mdhd.start + mdhd.hdr;
  return dvOf(u8).getUint32(c + (u8[c] === 1 ? 20 : 12)) || 90000;
}

/**
 * Buduje wspólny moov z moov-ów wejść.
 * @param {Uint8Array[]} moovs
 * @returns {{moov:Uint8Array, maps:Map<number,number>[], timescales:Map<number,number>}}
 */
function buildMoov(moovs) {
  let nextId = 1;
  const maps = [];
  const timescales = new Map();
  const traks = [];
  const trexs = [];
  let mvhd = null;
  let mehd = null;
  moovs.forEach((u8, k) => {
    const root = parseBoxes(u8)[0];
    const kids = childrenOf(u8, root);
    const mvex = kids.find((b) => b.type === 'mvex');
    if (!mvex) throw new NotFragmentedError();
    const map = new Map();
    const mvexKids = childrenOf(u8, mvex);
    if (k === 0) {
      const m = kids.find((b) => b.type === 'mvhd');
      mvhd = m ? u8.slice(m.start, m.end) : null;
      const me = mvexKids.find((b) => b.type === 'mehd');
      mehd = me ? u8.slice(me.start, me.end) : null;
    }
    for (const t of kids.filter((b) => b.type === 'trak')) {
      const bytes = u8.slice(t.start, t.end);
      const local = parseBoxes(bytes)[0];
      const tkhd = childOf(bytes, local, 'tkhd');
      const { pos, id } = tkhdTrackId(bytes, tkhd);
      const newId = nextId++;
      dvOf(bytes).setUint32(pos, newId);
      map.set(id, newId);
      timescales.set(newId, trakTimescale(bytes, local));
      traks.push(bytes);
      const trex = mvexKids.find((b) => b.type === 'trex' && dvOf(u8).getUint32(b.start + b.hdr + 4) === id);
      if (trex) {
        const tb = u8.slice(trex.start, trex.end);
        dvOf(tb).setUint32(8 + 4, newId);
        trexs.push(tb);
      } else {
        // Brak trex dla traku — tworzymy domyślny (sample_description_index = 1).
        const tb = new Uint8Array(32);
        const dv = dvOf(tb);
        dv.setUint32(0, 32); tb.set([0x74, 0x72, 0x65, 0x78], 4);
        dv.setUint32(12, newId); dv.setUint32(16, 1);
        trexs.push(tb);
      }
    }
    maps.push(map);
  });
  if (!mvhd) throw new Error('Brak mvhd w moov');
  // next_track_ID w mvhd.
  const c = 8;
  const v = mvhd[c];
  dvOf(mvhd).setUint32(c + (v === 1 ? 108 : 96), nextId);
  const mvexBox = makeBox('mvex', [...(mehd ? [mehd] : []), ...trexs]);
  return { moov: makeBox('moov', [mvhd, ...traks, mvexBox]), maps, timescales };
}

/**
 * Poprawia moof: numer sekwencji, track_ID, base_data_offset; zwraca czas fragmentu w sekundach.
 * @returns {number} czas startu fragmentu (s) lub NaN
 */
function patchMoof(bytes, idMap, seq, oldOffset, newOffset, timescales) {
  const dv = dvOf(bytes);
  const moof = parseBoxes(bytes)[0];
  let time = NaN;
  for (const c of childrenOf(bytes, moof)) {
    if (c.type === 'mfhd') dv.setUint32(c.start + c.hdr + 4, seq);
    if (c.type !== 'traf') continue;
    let trackId = null;
    for (const t of childrenOf(bytes, c)) {
      if (t.type === 'tfhd') {
        const flags = dv.getUint32(t.start + t.hdr) & 0xffffff;
        const idPos = t.start + t.hdr + 4;
        const old = dv.getUint32(idPos);
        trackId = idMap.get(old) ?? old;
        dv.setUint32(idPos, trackId);
        if (flags & 0x1) {
          const pos = idPos + 4;
          dv.setBigUint64(pos, dv.getBigUint64(pos) - BigInt(oldOffset) + BigInt(newOffset));
        }
      } else if (t.type === 'tfdt' && Number.isNaN(time)) {
        const v = bytes[t.start + t.hdr];
        const bmdt = v === 1 ? Number(dv.getBigUint64(t.start + t.hdr + 4)) : dv.getUint32(t.start + t.hdr + 4);
        const ts = timescales.get(trackId) || 90000;
        time = bmdt / ts;
      }
    }
  }
  return time;
}

/** Odczytuje czas fragmentu bez modyfikacji (do porządkowania). */
function peekTime(bytes, idMap, timescales) {
  const copy = bytes.slice();
  return patchMoof(copy, idMap, 0, 0, 0, timescales);
}

/**
 * Muxuje wejścia fMP4 do jednego pliku.
 * @param {{parts:Blob[]}[]} inputs pierwsze = wideo (jego ftyp/mvhd trafiają do wyjścia)
 * @param {FileSystemWritableFileStream} writable
 * @param {{onProgress?:(done:number,total:number)=>void, signal?:AbortSignal}} [opts]
 * @returns {Promise<{fragments:number,bytes:number}>}
 */
export async function muxFragmented(inputs, writable, opts = {}) {
  const iters = inputs.map((inp) => readInput(inp.parts));
  const heads = [];
  let ftyp = null;
  const moovs = [];
  // Faza 1: ftyp + moov z każdego wejścia.
  for (let k = 0; k < iters.length; k++) {
    let ev;
    while (true) {
      ev = await iters[k].next();
      if (ev.done) throw new NotFragmentedError();
      if (ev.value.kind === 'ftyp' && k === 0 && !ftyp) ftyp = ev.value.bytes;
      if (ev.value.kind === 'moov') { moovs.push(ev.value.bytes); break; }
      if (ev.value.kind === 'frag') throw new Error('Fragment przed moov — brak segmentu inicjującego');
    }
  }
  const { moov, maps, timescales } = buildMoov(moovs);
  if (!ftyp) {
    ftyp = makeBox('ftyp', [new TextEncoder().encode('isom'), new Uint8Array([0, 0, 2, 0]), new TextEncoder().encode('isomiso6mp41')]);
  }
  let outPos = 0;
  await writable.write(ftyp); outPos += ftyp.length;
  await writable.write(moov); outPos += moov.length;

  // Faza 2: przeplot fragmentów po czasie.
  const nextFrag = async (k) => {
    while (true) {
      const ev = await iters[k].next();
      if (ev.done) return null;
      if (ev.value.kind === 'frag') {
        ev.value.time = peekTime(ev.value.moof, maps[k], timescales);
        return ev.value;
      }
    }
  };
  for (let k = 0; k < iters.length; k++) heads[k] = await nextFrag(k);
  const lastTime = heads.map(() => 0);
  const totalParts = inputs.reduce((s, i) => s + i.parts.length, 0);
  const partsDone = inputs.map(() => 0);
  let seq = 0;
  let fragments = 0;
  while (heads.some(Boolean)) {
    if (opts.signal && opts.signal.aborted) throw new DOMException('Przerwano', 'AbortError');
    let pick = -1;
    for (let k = 0; k < heads.length; k++) {
      if (!heads[k]) continue;
      const t = Number.isNaN(heads[k].time) ? lastTime[k] : heads[k].time;
      const bt = pick < 0 ? Infinity : (Number.isNaN(heads[pick].time) ? lastTime[pick] : heads[pick].time);
      if (t < bt) pick = k;
    }
    const f = heads[pick];
    const moofBytes = f.moof;
    patchMoof(moofBytes, maps[pick], ++seq, f.moofOffset, outPos, timescales);
    await writable.write(moofBytes);
    outPos += moofBytes.length;
    await writable.write(f.tail);
    outPos += f.tail.size != null ? f.tail.size : f.tail.length;
    if (!Number.isNaN(f.time)) lastTime[pick] = f.time;
    partsDone[pick] = f.part + 1;
    fragments++;
    if (opts.onProgress && fragments % 25 === 0) opts.onProgress(partsDone.reduce((a, b) => a + b, 0), totalParts);
    heads[pick] = await nextFrag(pick);
  }
  if (!fragments) throw new NotFragmentedError();
  return { fragments, bytes: outPos };
}

/**
 * Sprawdza, czy Blob to fragmentowany MP4 (ma mvex w moov).
 * @param {Blob} blob
 * @returns {Promise<boolean>}
 */
export async function isFragmentedMp4(blob) {
  const boxes = blob.size <= IN_MEMORY_LIMIT ? parseBoxes(new Uint8Array(await blob.arrayBuffer())) : await scanBlobTop(blob);
  const moov = boxes.find((b) => b.type === 'moov');
  if (!moov) return boxes.some((b) => b.type === 'moof');
  const bytes = new Uint8Array(await blob.slice(moov.start, moov.end).arrayBuffer());
  return !!childOf(bytes, parseBoxes(bytes)[0], 'mvex');
}
