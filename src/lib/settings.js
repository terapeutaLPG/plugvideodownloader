/**
 * GrabIt — ustawienia w chrome.storage.local (klucz "settings").
 */

/** Domyślne ustawienia. */
export const DEFAULT_SETTINGS = Object.freeze({
  /** Liczba równoległych pobrań segmentów w obrębie zadania. */
  concurrency: 4,
  /** Liczba zadań pobieranych jednocześnie. */
  parallelJobs: 1,
  /** Maksymalna liczba ponowień jednego segmentu. */
  maxRetries: 8,
  /** Szablon nazwy pliku. */
  filenameTemplate: '{title} [{quality}] {date}',
  /** Podfolder per domena: Pobrane/GrabIt/<domena>/... */
  subfolderPerDomain: true,
  /** Folder główny w katalogu Pobrane. */
  rootFolder: 'GrabIt',
  /** Zapis pliku .json z metadanymi obok wideo. */
  sidecarJson: true,
  /** Remux TS/AAC -> MP4 przez ffmpeg.wasm (-c copy). */
  remux: true,
  /** Powyżej tego rozmiaru (MB) nie uruchamiamy ffmpeg (wyjście trzymane w pamięci) — zapis surowy + .m3u8. */
  remuxMaxMB: 1800,
  /** Limit czasu nagrywania playlisty bez ENDLIST (godziny). */
  maxRecordHours: 6,
  /** Maksymalny szacowany rozmiar zadania w MB, 0 = bez limitu. */
  maxJobMB: 0,
  /** Minimalny rozmiar bezpośredniego pliku (kB) — mniejsze to zwykle podglądy/reklamy. */
  minSizeKB: 300,
  /** Domeny, na których rozszerzenie nic nie robi. */
  excludedDomains: [],
  /** Tryb cichy: bez panelu na stronach (tylko badge i popup). */
  silent: false,
  /** Globalna pauza kolejki. */
  queuePaused: false
});

/**
 * Zwraca ustawienia połączone z domyślnymi.
 * @returns {Promise<typeof DEFAULT_SETTINGS>}
 */
export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

/**
 * Zapisuje częściową zmianę ustawień.
 * @param {Partial<typeof DEFAULT_SETTINGS>} patch
 * @returns {Promise<typeof DEFAULT_SETTINGS>}
 */
export async function updateSettings(patch) {
  const cur = await getSettings();
  const next = { ...cur, ...patch };
  next.concurrency = Math.max(1, Math.min(16, Number(next.concurrency) || 4));
  next.parallelJobs = Math.max(1, Math.min(4, Number(next.parallelJobs) || 1));
  next.maxRetries = Math.max(0, Math.min(20, Number(next.maxRetries) || 0));
  next.remuxMaxMB = Math.max(50, Number(next.remuxMaxMB) || DEFAULT_SETTINGS.remuxMaxMB);
  next.maxRecordHours = Math.max(1, Math.min(24, Number(next.maxRecordHours) || 6));
  next.maxJobMB = Math.max(0, Number(next.maxJobMB) || 0);
  next.minSizeKB = Math.max(0, Number(next.minSizeKB) || 0);
  if (!Array.isArray(next.excludedDomains)) next.excludedDomains = [];
  await chrome.storage.local.set({ settings: next });
  return next;
}
