/**
 * GrabIt — reguły declarativeNetRequest dla żądań rozszerzenia.
 *
 * Wybór: reguły sesyjne ograniczone do tabIds:[TAB_ID_NONE] i konkretnych domen,
 * bo fetch() nie pozwala ustawić Referer/Origin, a reguły sesyjne nie dotykają
 * ruchu kart użytkownika i znikają same po restarcie przeglądarki.
 */

const TAB_ID_NONE = -1;
const RESOURCE_TYPES = ['xmlhttprequest', 'media', 'other'];
let nextId = null;

async function allocId() {
  if (nextId == null) {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    nextId = Math.max(1000, ...rules.map((r) => r.id)) + 1;
  }
  return nextId++;
}

/** @param {string[]} urlsOrHosts @returns {string[]} unikalne hosty */
function toHosts(urlsOrHosts) {
  const set = new Set();
  for (const u of urlsOrHosts) {
    if (!u) continue;
    try { set.add(new URL(u).hostname); } catch (_) { if (/^[a-z0-9.-]+$/i.test(u)) set.add(u.toLowerCase()); }
  }
  return [...set];
}

/**
 * Dodaje regułę ustawiającą Referer i Origin dla żądań rozszerzenia do podanych hostów
 * oraz usuwającą nagłówki odpowiedzi blokujące osadzanie zasobów między originami.
 * @param {string[]} urlsOrHosts URL-e lub hosty docelowe
 * @param {string} referer pełny URL strony źródłowej
 * @param {number} [priority=1] wyższy priorytet wygrywa przy kolizji
 * @returns {Promise<number|null>} id reguły
 */
export async function addRefererRule(urlsOrHosts, referer, priority = 1) {
  const hosts = toHosts(urlsOrHosts);
  if (!hosts.length || !referer) return null;
  let origin;
  try { origin = new URL(referer).origin; } catch (_) { return null; }
  const id = await allocId();
  await chrome.declarativeNetRequest.updateSessionRules({
    addRules: [{
      id,
      priority,
      condition: { requestDomains: hosts, tabIds: [TAB_ID_NONE], resourceTypes: RESOURCE_TYPES },
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'referer', operation: 'set', value: referer },
          { header: 'origin', operation: 'set', value: origin }
        ],
        responseHeaders: [
          { header: 'cross-origin-resource-policy', operation: 'remove' },
          { header: 'cross-origin-embedder-policy', operation: 'remove' }
        ]
      }
    }]
  });
  return id;
}

/**
 * Usuwa reguły o podanych id.
 * @param {(number|null|undefined)[]} ids
 */
export async function removeRules(ids) {
  const list = ids.filter((x) => Number.isInteger(x));
  if (list.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: list }).catch(() => {});
}

/**
 * Wykonuje funkcję z tymczasową regułą Referer.
 * @template T
 * @param {string[]} urls
 * @param {string} referer
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withReferer(urls, referer, fn) {
  const id = await addRefererRule(urls, referer, 2).catch(() => null);
  try { return await fn(); } finally { await removeRules([id]); }
}
