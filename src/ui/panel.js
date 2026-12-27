/**
 * GrabIt — panel UI wstrzykiwany do strony (Shadow DOM, pełna izolacja CSS).
 * Skrypt klasyczny ładowany przed content.js; definiuje window.GrabItPanel.
 */
(() => {
  'use strict';
  if (window.GrabItPanel) return;

  const fmtBytes = (n) => {
    if (!n || n < 0) return '';
    const u = ['B', 'kB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
  };
  const fmtDur = (s) => {
    if (!s || !isFinite(s)) return '';
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = Math.floor(s % 60);
    const p = (v) => String(v).padStart(2, '0');
    return h ? `${h}:${p(m)}:${p(x)}` : `${m}:${p(x)}`;
  };
  const el = (tag, attrs = {}, ...children) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'text') e.textContent = v;
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c != null) e.append(c.nodeType ? c : document.createTextNode(String(c)));
    return e;
  };

  const STATUS_PL = {
    queued: 'w kolejce', running: 'pobieranie', refreshing: 'odświeżanie tokenu', muxing: 'składanie',
    saving: 'zapisywanie', done: 'gotowe', error: 'błąd', paused: 'wstrzymane', canceled: 'anulowane'
  };

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
    .fab { position: fixed; right: 18px; bottom: 18px; z-index: 2147483646; width: 48px; height: 48px; border-radius: 50%;
      background: #e8590c; color: #fff; border: none; cursor: pointer; box-shadow: 0 4px 14px rgba(0,0,0,.35);
      display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 13px; }
    .fab svg { width: 22px; height: 22px; }
    .fab .count { position: absolute; top: -4px; right: -4px; background: #111; color: #fff; border-radius: 10px;
      min-width: 20px; height: 20px; font-size: 11px; display: flex; align-items: center; justify-content: center; padding: 0 5px; }
    .panel { position: fixed; right: 18px; bottom: 76px; z-index: 2147483647; width: 440px; max-width: calc(100vw - 24px);
      max-height: min(72vh, 680px); display: none; flex-direction: column; background: #1b1d21; color: #e9ecef;
      border-radius: 12px; box-shadow: 0 10px 40px rgba(0,0,0,.5); overflow: hidden; font-size: 13px; }
    .panel.open { display: flex; }
    header { display: flex; align-items: center; gap: 8px; padding: 10px 12px; background: #25282e; }
    header b { flex: 1; font-size: 14px; }
    header button { background: none; border: none; color: #adb5bd; cursor: pointer; font-size: 16px; padding: 2px 6px; }
    header button:hover { color: #fff; }
    .list { overflow-y: auto; flex: 1; padding: 6px; }
    .empty, .note { color: #adb5bd; padding: 12px; line-height: 1.4; }
    .note { padding: 6px 10px; margin: 4px 6px; background: #2b2f36; border-left: 3px solid #f59f00; border-radius: 4px; font-size: 12px; }
    .item { display: grid; grid-template-columns: 18px 88px 1fr; gap: 8px; padding: 8px; border-radius: 8px; }
    .item:hover { background: #23262b; }
    .item input[type=checkbox] { margin-top: 4px; accent-color: #e8590c; }
    .thumb { width: 88px; height: 50px; border-radius: 4px; background: #000 center/cover no-repeat; position: relative; }
    .thumb span { position: absolute; right: 3px; bottom: 3px; background: rgba(0,0,0,.75); color: #fff; font-size: 10px; padding: 1px 4px; border-radius: 3px; }
    .title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .meta { color: #adb5bd; font-size: 11px; margin: 2px 0 6px; display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
    .tag { background: #343a40; color: #dee2e6; border-radius: 3px; padding: 0 5px; font-size: 10px; font-weight: 600; }
    .tag.drm { background: #c92a2a; color: #fff; }
    .tag.aes { background: #2b8a3e; color: #fff; }
    .row { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
    select { background: #2b2f36; color: #e9ecef; border: 1px solid #3d424a; border-radius: 4px; padding: 3px 4px; font-size: 12px; max-width: 100%; }
    .subs { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 4px; font-size: 11px; color: #ced4da; }
    .subs label { display: flex; gap: 3px; align-items: center; cursor: pointer; }
    button.dl { background: #e8590c; color: #fff; border: none; border-radius: 4px; padding: 4px 10px; cursor: pointer; font-size: 12px; font-weight: 600; }
    button.dl:disabled { background: #495057; cursor: not-allowed; }
    footer { display: flex; gap: 6px; padding: 10px 12px; background: #25282e; flex-wrap: wrap; }
    footer button { flex: 1; background: #343a40; color: #fff; border: none; border-radius: 6px; padding: 7px; cursor: pointer; font-size: 12px; font-weight: 600; }
    footer button.primary { background: #e8590c; }
    footer button:hover { filter: brightness(1.1); }
    .jobs { border-top: 1px solid #2b2f36; padding: 6px 10px; max-height: 140px; overflow-y: auto; }
    .job { font-size: 11px; color: #ced4da; padding: 3px 0; }
    .job .bar { height: 4px; background: #343a40; border-radius: 2px; overflow: hidden; margin-top: 3px; }
    .job .bar i { display: block; height: 100%; background: #e8590c; width: 0; transition: width .3s; }
    .job.error { color: #ff8787; }
    .job.done .bar i { background: #2f9e44; }
  `;

  const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>';

  class GrabItPanel {
    /**
     * @param {{onRefresh:Function,onDownload:(reqs:object[])=>Promise<any>,onRescan:Function}} handlers
     */
    constructor(handlers) {
      this.h = handlers;
      this.streams = [];
      this.notes = [];
      this.jobs = [];
      /** stan wyboru per strumień: { checked, variantId, audioId, subtitleIds:Set } */
      this.sel = new Map();
      this.host = null;
      this.root = null;
      this.isOpen = false;
    }

    mount() {
      if (this.host) return;
      this.host = document.createElement('grabit-panel');
      this.host.style.cssText = 'all: initial; position: fixed; z-index: 2147483647;';
      this.root = this.host.attachShadow({ mode: 'closed' });
      this.root.append(el('style', { text: CSS }));
      this.fab = el('button', { class: 'fab', title: 'GrabIt — wykryte wideo', onclick: () => this.toggle() });
      this.fab.innerHTML = ICON;
      this.countEl = el('span', { class: 'count', text: '0' });
      this.fab.append(this.countEl);
      this.listEl = el('div', { class: 'list' });
      this.jobsEl = el('div', { class: 'jobs' });
      this.panelEl = el('div', { class: 'panel' },
        el('header', {},
          el('b', { text: 'GrabIt' }),
          el('button', { title: 'Skanuj ponownie', text: '⟳', onclick: () => this.h.onRescan() }),
          el('button', { title: 'Zamknij', text: '✕', onclick: () => this.toggle(false) })
        ),
        this.listEl,
        this.jobsEl,
        el('footer', {},
          el('button', { class: 'primary', text: 'Pobierz zaznaczone', onclick: () => this.downloadSelected(false) }),
          el('button', { text: 'Pobierz wszystko', onclick: () => this.downloadSelected(true) })
        )
      );
      this.root.append(this.fab, this.panelEl);
      (document.body || document.documentElement).append(this.host);
      this.render();
    }

    destroy() {
      if (this.host) this.host.remove();
      this.host = null;
    }

    /** @param {boolean} [force] */
    toggle(force) {
      this.isOpen = force != null ? force : !this.isOpen;
      if (this.panelEl) this.panelEl.classList.toggle('open', this.isOpen);
      if (this.isOpen && this.h.onRefresh) this.h.onRefresh();
    }

    /**
     * @param {object[]} streams
     * @param {string[]} [notes]
     * @param {object[]} [jobs]
     */
    setStreams(streams, notes, jobs) {
      this.streams = streams || [];
      if (notes) this.notes = notes;
      if (jobs) this.jobs = jobs;
      for (const s of this.streams) {
        if (!this.sel.has(s.id)) {
          // audioId: null = „domyślne" — o konkretnej ścieżce decyduje service worker / downloader
          // (isDefault, a gdy go brak — pierwsza ścieżka; cda.pl ma w HLS DEFAULT=NO).
          this.sel.set(s.id, { checked: false, variantId: s.variants[0] && s.variants[0].id, audioId: null, subtitleIds: new Set() });
        }
      }
      this.render();
    }

    /** @param {object[]} jobs */
    setJobs(jobs) {
      this.jobs = jobs || [];
      this.renderJobs();
    }

    render() {
      if (!this.root) return;
      this.countEl.textContent = String(this.streams.length);
      this.countEl.style.display = this.streams.length ? 'flex' : 'none';
      this.listEl.textContent = '';
      for (const n of this.notes) this.listEl.append(el('div', { class: 'note', text: n }));
      if (!this.streams.length) {
        this.listEl.append(el('div', { class: 'empty', text: 'Brak wykrytych strumieni. Uruchom odtwarzanie wideo — GrabIt przechwyci manifest lub plik.' }));
      }
      for (const s of this.streams) this.listEl.append(this.renderItem(s));
      this.renderJobs();
    }

    renderItem(s) {
      const sel = this.sel.get(s.id);
      const variant = s.variants.find((v) => v.id === sel.variantId) || s.variants[0];
      const audioList = s.audio || [];
      const audio = audioList.find((a) => a.id === sel.audioId) || (sel.audioId == null ? audioList.find((a) => a.isDefault) || audioList[0] : null);
      const size = ((variant && variant.size) || 0) + ((audio && audio.size) || 0);
      const kindTag = s.kind === 'file' ? (s.ext || 'plik').toUpperCase() : s.kind.toUpperCase();
      const thumb = el('div', { class: 'thumb' }, s.duration ? el('span', { text: fmtDur(s.duration) }) : null);
      if (s.thumbnail) thumb.style.backgroundImage = `url("${String(s.thumbnail).replace(/"/g, '%22')}")`;

      const variantSel = el('select', { title: 'Jakość', onchange: (e) => { sel.variantId = e.target.value; this.render(); } },
        s.variants.map((v) => el('option', { value: v.id, selected: v.id === sel.variantId, text: v.label + (v.size ? ` (~${fmtBytes(v.size)})` : '') })));
      // Selektor dla każdego typu strumienia z osobnymi ścieżkami (HLS, DASH i 'file' z osobnym plikiem audio).
      // Opcja „domyślne" ma wartość '' w DOM, ale do stanu i żądania trafia jako null.
      const audioSel = audioList.length
        ? el('select', { title: 'Ścieżka audio', onchange: (e) => { sel.audioId = e.target.value || null; this.render(); } },
          el('option', { value: '', text: 'audio: domyślne', selected: sel.audioId == null }),
          audioList.map((a) => el('option', { value: a.id, selected: a.id === sel.audioId, text: '♪ ' + a.label })))
        : null;
      const subs = (s.subtitles || []).length
        ? el('div', { class: 'subs' }, 'Napisy:', s.subtitles.map((t) => el('label', {},
          el('input', { type: 'checkbox', checked: sel.subtitleIds.has(t.id), onchange: (e) => { e.target.checked ? sel.subtitleIds.add(t.id) : sel.subtitleIds.delete(t.id); } }),
          t.label)))
        : null;

      return el('div', { class: 'item' },
        el('input', { type: 'checkbox', checked: sel.checked, disabled: !!s.drm, onchange: (e) => { sel.checked = e.target.checked; } }),
        thumb,
        el('div', {},
          el('div', { class: 'title', title: s.title + '\n' + s.url, text: s.title || s.url }),
          el('div', { class: 'meta' },
            el('span', { class: 'tag', text: kindTag }),
            s.drm ? el('span', { class: 'tag drm', text: 'DRM ' + s.drm }) : null,
            s.encryption === 'aes-128' ? el('span', { class: 'tag aes', text: 'AES-128' }) : null,
            s.live ? el('span', { class: 'tag', text: 'LIVE' }) : null,
            size ? `~${fmtBytes(size)}` : null,
            s.source && s.source.startsWith('extractor') ? el('span', { text: s.source.replace('extractor:', '') }) : null
          ),
          el('div', { class: 'row' },
            variantSel,
            audioSel,
            el('button', { class: 'dl', disabled: !!s.drm, text: 'Pobierz', onclick: () => this.h.onDownload([this.requestFor(s)]).then(() => this.toggle(true)) })
          ),
          subs
        )
      );
    }

    renderJobs() {
      if (!this.jobsEl) return;
      this.jobsEl.textContent = '';
      const visible = this.jobs.slice(-6);
      this.jobsEl.style.display = visible.length ? 'block' : 'none';
      for (const j of visible) {
        const p = j.progress || {};
        let pct = 0;
        if (j.status === 'done') pct = 100;
        else if (p.phase === 'muxing' && p.muxRatio != null) pct = Math.round(p.muxRatio * 100);
        else if (p.total > 1) pct = Math.round((p.done / p.total) * 100);
        else if (p.totalBytes) pct = Math.round((p.bytes / p.totalBytes) * 100);
        if (p.phase === 'recording') pct = 0;
        const label = `${STATUS_PL[j.status] || j.status}${p.phase === 'recording' && j.status === 'running' ? ` na żywo ${fmtDur(p.liveSeconds || 0)} (przycisk „Zakończ” w popupie)` : ''}${p.speed && j.status === 'running' ? ` · ${fmtBytes(p.speed)}/s` : ''}${j.error ? ' — ' + j.error : ''}`;
        const bar = el('div', { class: 'bar' }, el('i'));
        bar.firstChild.style.width = pct + '%';
        this.jobsEl.append(el('div', { class: 'job ' + j.status }, el('div', { text: `${j.title || ''} — ${label} ${pct ? pct + '%' : ''}` }), bar));
      }
    }

    requestFor(s) {
      const sel = this.sel.get(s.id);
      return { streamId: s.id, variantId: sel.variantId, audioId: sel.audioId || null, subtitleIds: [...sel.subtitleIds] };
    }

    /** @param {boolean} all */
    downloadSelected(all) {
      const reqs = this.streams.filter((s) => !s.drm && (all || this.sel.get(s.id).checked)).map((s) => this.requestFor(s));
      if (reqs.length) this.h.onDownload(reqs);
    }
  }

  window.GrabItPanel = GrabItPanel;
})();
