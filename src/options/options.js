/**
 * GrabIt — strona opcji: wykluczone domeny, tryb cichy.
 */
import { getSettings, updateSettings } from '../lib/settings.js';

const excluded = document.getElementById('excluded');
const silent = document.getElementById('silent');
const status = document.getElementById('status');

/** Normalizuje wpis domeny (usuwa schemat, ścieżkę, "www.", "*."). */
function normalizeDomain(line) {
  let d = line.trim().toLowerCase();
  if (!d || d.startsWith('#')) return null;
  d = d.replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '').replace(/^\*\./, '').replace(/^www\./, '').replace(/:\d+$/, '');
  return /^[a-z0-9.-]+\.[a-z0-9-]+$/.test(d) ? d : null;
}

async function load() {
  const s = await getSettings();
  excluded.value = (s.excludedDomains || []).join('\n');
  silent.checked = !!s.silent;
}

document.getElementById('save').addEventListener('click', async () => {
  const domains = [...new Set(excluded.value.split(/\r?\n/).map(normalizeDomain).filter(Boolean))];
  await updateSettings({ excludedDomains: domains, silent: silent.checked });
  excluded.value = domains.join('\n');
  status.textContent = 'Zapisano. Przeładuj otwarte karty, aby zmiana objęła już wczytane strony.';
  setTimeout(() => { status.textContent = ''; }, 4000);
});

load();
