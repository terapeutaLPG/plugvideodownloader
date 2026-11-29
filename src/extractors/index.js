/**
 * GrabIt — centralny rejestr ekstraktorów: hostname -> moduł.
 *
 * Każdy ekstraktor to obiekt:
 *   { id, hosts: string[], matches(url): boolean, extract(ctx): Promise<{streams, notes}>, refresh?(job, ctx) }
 * Dopasowanie po hoście z sufiksem (np. "cda.pl" pasuje do "ebd.cda.pl").
 * Domeny bez ekstraktora obsługuje uniwersalny fallback (przechwycone manifesty i pliki).
 */
import cda from './cda.js';
import generic from './generic.js';
import universal from './universal.js';

/** @type {Array<{id:string,hosts:string[],matches:(url:string)=>boolean,extract:Function,refresh?:Function}>} */
const MODULES = [cda, ...generic];

/** @type {Map<string, object>} */
const byHost = new Map();
for (const mod of MODULES) for (const h of mod.hosts) byHost.set(h.toLowerCase(), mod);

/**
 * Zwraca ekstraktor dla URL-a lub null (wtedy działa tylko fallback uniwersalny).
 * @param {string} url
 * @returns {object|null}
 */
export function findExtractor(url) {
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch (_) { return null; }
  const parts = host.split('.');
  for (let i = 0; i < parts.length - 1; i++) {
    const mod = byHost.get(parts.slice(i).join('.'));
    if (mod && mod.matches(url)) return mod;
  }
  return null;
}

/**
 * Zwraca ekstraktor po id (do odświeżania tokenów w zadaniach).
 * @param {string} id
 * @returns {object|null}
 */
export function getExtractorById(id) {
  if (id === 'universal') return universal;
  return MODULES.find((m) => m.id === id) || null;
}

/** @returns {string[]} lista zarejestrowanych hostów (do debugowania/popupu) */
export const registeredHosts = () => [...byHost.keys()];
