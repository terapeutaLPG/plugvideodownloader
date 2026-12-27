/**
 * GrabIt — popup: stan kolejki, pauza/wznów, strumienie aktywnej karty, ustawienia, log.
 */
import { formatBytes, formatDuration } from '../lib/util.js';

const $ = (sel) => document.querySelector(sel);
const send = (msg) => chrome.runtime.sendMessage(msg).catch((e) => ({ error: String(e) }));

const STATUS_PL = {
  queued: 'w kolejce', running: 'pobieranie', refreshing: 'odświeżanie tokenu', muxing: 'składanie (mux)',
  saving: 'zapisywanie', done: 'gotowe', error: 'błąd', paused: 'wstrzymane', canceled: 'anulowane'
};
const PHASE_PL = { resolving: 'analiza playlist', recording: 'nagrywanie (na żywo, trwa tyle co materiał)', downloading: 'segmenty', assembling: 'sklejanie', muxing: 'mux', ready: 'gotowe', saving: 'zapis' };

function h(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
}

/* ------------------------------ zakładki ------------------------------ */
document.querySelectorAll('nav button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('nav button').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + b.dataset.tab));
  if (b.dataset.tab === 'streams') loadStreams();
}));

/* ------------------------------ kolejka ------------------------------ */
function pctOf(j) {
  const p = j.progress || {};
  if (j.status === 'done') return 100;
  if (p.phase === 'muxing' && p.muxRatio != null) return Math.round(p.muxRatio * 100);
  if (p.total > 1) return Math.round((p.done / p.total) * 100);
  if (p.totalBytes) return Math.round((p.bytes / p.totalBytes) * 100);
  return 0;
}

function renderJobs(jobs) {
  const box = $('#jobs');
  box.textContent = '';
  if (!jobs.length) { box.append(h('div', { class: 'empty', text: 'Kolejka jest pusta.' })); return; }
  for (const j of [...jobs].reverse()) {
    const p = j.progress || {};
    const pct = p.phase === 'recording' ? 0 : pctOf(j);
    const parts = [STATUS_PL[j.status] || j.status];
    if (['running', 'refreshing', 'muxing'].includes(j.status) && p.phase) parts.push(PHASE_PL[p.phase] || p.phase);
    if (p.total) parts.push(`${p.done}/${p.total}`);
    if (p.liveSeconds) parts.push('nagrane ' + formatDuration(p.liveSeconds));
    if (p.bytes) parts.push(formatBytes(p.bytes) + (p.totalBytes ? ' / ' + formatBytes(p.totalBytes) : ''));
    if (p.speed && j.status === 'running') parts.push(formatBytes(p.speed) + '/s');
    const bar = h('div', { class: 'bar' }, h('i'));
    bar.firstChild.style.width = pct + '%';
    const acts = h('div', { class: 'acts' });
    if (['running', 'queued', 'refreshing'].includes(j.status)) acts.append(h('button', { text: 'Pauza', onclick: () => act('job:pause', j.id) }));
    if (p.liveSeconds && !['done', 'canceled', 'saving'].includes(j.status)) acts.append(h('button', { text: 'Zakończ i zapisz', onclick: () => act('job:finish', j.id) }));
    if (j.status === 'paused') acts.append(h('button', { text: 'Wznów', onclick: () => act('job:resume', j.id) }));
    if (j.status === 'error') acts.append(h('button', { text: 'Ponów', onclick: () => act('job:retry', j.id) }));
    if (!['done', 'canceled', 'error'].includes(j.status)) acts.append(h('button', { text: 'Anuluj', onclick: () => act('job:cancel', j.id) }));
    acts.append(h('button', { text: 'Usuń', onclick: () => act('job:remove', j.id) }));
    box.append(h('div', { class: 'job ' + j.status },
      h('div', { class: 't', title: j.title, text: `${j.title || 'wideo'} ${j.quality ? '[' + j.quality + ']' : ''}` }),
      h('div', { class: 's', text: parts.join(' · ') + (pct ? ` · ${pct}%` : '') }),
      j.error ? h('div', { class: 's err', text: j.error }) : null,
      bar,
      acts));
  }
}

async function act(type, id) {
  await send({ type, id });
  refresh();
}

function renderLog(items) {
  const pre = $('#log');
  pre.textContent = '';
  for (const e of [...items].reverse()) {
    const line = h('div', { class: e.level });
    const time = new Date(e.t).toLocaleTimeString();
    line.textContent = `${time} ${e.level.toUpperCase()} ${e.msg}${e.data ? ' ' + JSON.stringify(e.data) : ''}`;
    pre.append(line);
  }
}

let settingsLoaded = false;
async function refresh() {
  const r = await send({ type: 'queue:get' });
  if (!r || r.error) return;
  renderJobs(r.jobs || []);
  renderLog(r.log || []);
  if (!settingsLoaded && r.settings) { fillSettings(r.settings); settingsLoaded = true; }
}

$('#pauseAll').addEventListener('click', async () => { await send({ type: 'queue:pauseAll' }); refresh(); });
$('#resumeAll').addEventListener('click', async () => { await send({ type: 'queue:resumeAll' }); refresh(); });
$('#clearDone').addEventListener('click', async () => { await send({ type: 'queue:clearFinished' }); refresh(); });
$('#openPanel').addEventListener('click', async () => {
  const r = await send({ type: 'panel:open' });
  if (r && r.ok) window.close();
  else $('#openPanel').textContent = 'Brak dostępu do strony';
});
$('#openOptions').addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });

/* ------------------------------ strumienie karty ------------------------------ */
async function loadStreams() {
  const box = $('#streams');
  box.textContent = '';
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  const r = await send({ type: 'tab:getStreams', tabId: tab.id });
  for (const n of (r && r.notes) || []) box.append(h('div', { class: 'note', text: n }));
  const streams = (r && r.streams) || [];
  if (!streams.length) {
    box.append(h('div', { class: 'empty', text: r && r.mse ? 'Strona odtwarza przez MediaSource, ale manifest nie został jeszcze przechwycony — odtwórz kilka sekund wideo.' : 'Brak wykrytych strumieni na tej karcie.' }));
    return;
  }
  for (const s of streams) {
    const sel = h('select', {}, s.variants.map((v) => h('option', { value: v.id, text: v.label + (v.size ? ` (~${formatBytes(v.size)})` : '') })));
    const meta = [s.kind.toUpperCase(), s.duration ? formatDuration(s.duration) : null, s.drm ? 'DRM: ' + s.drm : null, s.encryption ? s.encryption.toUpperCase() : null, s.source].filter(Boolean).join(' · ');
    const btn = h('button', {
      class: 'primary', text: 'Pobierz', disabled: !!s.drm,
      onclick: async () => {
        btn.disabled = true;
        await send({ type: 'download:start', tabId: tab.id, requests: [{ streamId: s.id, variantId: sel.value, audioId: null, subtitleIds: [] }] });
        btn.textContent = 'W kolejce';
        refresh();
      }
    });
    box.append(h('div', { class: 'stream' },
      h('div', { class: 't', title: s.url, text: s.title || s.url }),
      h('div', { class: 'm', text: meta }),
      h('div', { class: 'row' }, sel, btn)));
  }
}

/* ------------------------------ ustawienia ------------------------------ */
function fillSettings(s) {
  const f = $('#settingsForm');
  for (const el of f.elements) {
    if (!el.name || !(el.name in s)) continue;
    if (el.type === 'checkbox') el.checked = !!s[el.name];
    else el.value = s[el.name];
  }
}

$('#settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const patch = {};
  for (const el of f.elements) {
    if (!el.name) continue;
    patch[el.name] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value;
  }
  const r = await send({ type: 'settings:update', patch });
  if (r && r.settings) fillSettings(r.settings);
  $('#saved').textContent = r && r.ok ? 'Zapisano.' : 'Błąd zapisu: ' + (r && r.error);
  setTimeout(() => { $('#saved').textContent = ''; }, 2000);
});

refresh();
setInterval(refresh, 1000);
