/**
 * GrabIt — pomocnicze funkcje OPFS (Origin Private File System).
 * Segmenty trafiają na dysk zamiast do RAM, więc 2-godzinny film nie zapycha pamięci.
 * Struktura: /grabit/jobs/<jobId>/<ścieżka>/<plik>
 */

let rootPromise = null;

/** @returns {Promise<FileSystemDirectoryHandle>} katalog /grabit/jobs */
export async function jobsRoot() {
  if (!rootPromise) {
    rootPromise = (async () => {
      const root = await navigator.storage.getDirectory();
      const g = await root.getDirectoryHandle('grabit', { create: true });
      return g.getDirectoryHandle('jobs', { create: true });
    })();
  }
  return rootPromise;
}

/**
 * Zwraca (tworząc) katalog w ścieżce względnej do katalogu zadania.
 * @param {string} jobId
 * @param {string} [sub] np. "video"
 * @returns {Promise<FileSystemDirectoryHandle>}
 */
export async function jobDir(jobId, sub) {
  let d = await (await jobsRoot()).getDirectoryHandle(jobId, { create: true });
  if (sub) for (const part of sub.split('/').filter(Boolean)) d = await d.getDirectoryHandle(part, { create: true });
  return d;
}

/**
 * Zwraca plik, jeśli istnieje i ma niezerowy rozmiar (zatwierdzony zapis).
 * @param {FileSystemDirectoryHandle} dir
 * @param {string} name
 * @returns {Promise<File|null>}
 */
export async function existingFile(dir, name) {
  try {
    const fh = await dir.getFileHandle(name);
    const f = await fh.getFile();
    return f.size > 0 ? f : null;
  } catch (_) {
    return null;
  }
}

/**
 * Otwiera strumień zapisu do pliku (nadpisuje). Zapis jest atomowy: dane widać dopiero po close().
 * @param {FileSystemDirectoryHandle} dir
 * @param {string} name
 * @returns {Promise<{handle:FileSystemFileHandle,writable:FileSystemWritableFileStream}>}
 */
export async function openWrite(dir, name) {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable({ keepExistingData: false });
  return { handle, writable };
}

/**
 * Zapisuje dane (bufor/Blob) do pliku jednorazowo.
 * @param {FileSystemDirectoryHandle} dir
 * @param {string} name
 * @param {BufferSource|Blob|string} data
 * @returns {Promise<File>}
 */
export async function writeFile(dir, name, data) {
  const { handle, writable } = await openWrite(dir, name);
  try {
    await writable.write(data);
    await writable.close();
  } catch (e) {
    try { await writable.abort(); } catch (_) {}
    throw e;
  }
  return handle.getFile();
}

/**
 * Usuwa katalog zadania razem z zawartością.
 * @param {string} jobId
 */
export async function removeJobDir(jobId) {
  try { await (await jobsRoot()).removeEntry(jobId, { recursive: true }); } catch (_) { /* nie istnieje */ }
}

/**
 * Usuwa katalogi zadań, których nie ma na liście (sprzątanie po awariach).
 * @param {string[]} keepIds
 */
export async function pruneJobDirs(keepIds) {
  const root = await jobsRoot();
  const keep = new Set(keepIds);
  for await (const [name] of root.entries()) {
    if (!keep.has(name)) await root.removeEntry(name, { recursive: true }).catch(() => {});
  }
}
