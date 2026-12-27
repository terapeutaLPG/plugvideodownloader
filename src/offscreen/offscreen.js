/**
 * GrabIt — dokument offscreen: wykonawca zadań pobierania.
 * Dokument offscreen ma dostęp tylko do chrome.runtime, dlatego cała komunikacja
 * (postęp, hosty do reguł DNR, odświeżanie tokenu, gotowe pliki) idzie wiadomościami do SW.
 */
import { JobRunner } from './downloader.js';
import { removeJobDir, pruneJobDirs } from './opfs.js';

/** @type {Map<string, JobRunner>} */
const runners = new Map();
/** @type {Map<string, string[]>} blob URL-e plików wynikowych per zadanie */
const blobUrls = new Map();

/** @param {object} msg @returns {Promise<any>} */
function toWorker(msg) {
  return chrome.runtime.sendMessage({ source: 'offscreen', ...msg }).catch(() => undefined);
}

function log(level, msg, data) {
  toWorker({ type: 'log', level, msg, data });
}

/** Most między JobRunner a service workerem. */
function bridgeFor(jobId) {
  return {
    progress: (progress) => toWorker({ type: 'job:progress', jobId, progress }),
    request: (m) => toWorker(m),
    log: (level, msg, data) => log(level, msg, { jobId, ...(data || {}) })
  };
}

/**
 * Uruchamia zadanie i raportuje wynik.
 * @param {object} spec
 * @param {object} settings
 */
async function runJob(spec, settings) {
  if (runners.has(spec.id)) return;
  const runner = new JobRunner(spec, settings, bridgeFor(spec.id));
  runners.set(spec.id, runner);
  try {
    const { outputs, notes, audioInfo } = await runner.run();
    const urls = [];
    const list = outputs.map((o) => {
      const url = URL.createObjectURL(o.file);
      urls.push(url);
      return { blobUrl: url, suffix: o.suffix, ext: o.ext, kind: o.kind, size: o.file.size };
    });
    if (notes.length) list.forEach((o, i) => { if (i === 0) o.note = notes.join(' | '); });
    blobUrls.set(spec.id, urls);
    await toWorker({ type: 'job:outputs', jobId: spec.id, outputs: list, audioInfo: audioInfo || null });
  } catch (e) {
    if (runner.abortReason === 'pause') {
      await toWorker({ type: 'job:status', jobId: spec.id, status: 'paused' });
    } else if (runner.abortReason === 'cancel') {
      await removeJobDir(spec.id);
    } else {
      const msg = String((e && e.message) || e);
      log('error', 'Zadanie nieudane', { jobId: spec.id, err: msg, stack: e && e.stack });
      await toWorker({ type: 'job:status', jobId: spec.id, status: 'error', error: msg });
    }
  } finally {
    runners.delete(spec.id);
  }
}

/** Zwalnia blob URL-e i usuwa pliki zadania z OPFS. */
async function cleanup(jobId) {
  for (const u of blobUrls.get(jobId) || []) URL.revokeObjectURL(u);
  blobUrls.delete(jobId);
  await removeJobDir(jobId);
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;
  switch (msg.type) {
    case 'ping':
      sendResponse('pong');
      return false;
    case 'jobs:active':
      sendResponse([...runners.keys()]);
      return false;
    case 'job:run':
      runJob(msg.job, msg.settings);
      sendResponse({ ok: true });
      return false;
    case 'job:finish': {
      const r = runners.get(msg.jobId);
      if (r) r.finish();
      sendResponse({ ok: !!r });
      return false;
    }
    case 'job:pause': {
      const r = runners.get(msg.jobId);
      if (r) r.abort('pause');
      sendResponse({ ok: true });
      return false;
    }
    case 'job:cancel': {
      const r = runners.get(msg.jobId);
      if (r) r.abort('cancel');
      else cleanup(msg.jobId);
      sendResponse({ ok: true });
      return false;
    }
    case 'job:cleanup':
      if (!runners.has(msg.jobId)) cleanup(msg.jobId).then(() => sendResponse({ ok: true }));
      else sendResponse({ ok: false });
      return true;
    case 'opfs:prune':
      pruneJobDirs([...(msg.keep || []), ...runners.keys()]).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
      return true;
    default:
      return false;
  }
});

// Wiadomości co 20 s utrzymują service worker przy życiu, dopóki trwają pobrania.
setInterval(() => { if (runners.size) toWorker({ type: 'keepalive' }); }, 20000);
