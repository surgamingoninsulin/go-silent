/*
 * app.js — UI: file picking, decoding, talking to the worker, zipping.
 */
(function () {
  'use strict';

  const SAMPLE_RATE = 44100;
  const $ = (id) => document.getElementById(id);

  const els = {
    drop: $('drop'),
    input: $('file-input'),
    list: $('file-list'),
    convert: $('convert'),
    progress: $('progress'),
    label: $('progress-label'),
    pct: $('progress-pct'),
    fill: $('progress-fill'),
    detail: $('progress-detail'),
    download: $('download'),
    error: $('error'),
    engine: $('engine'),
    urlForm: $('url-form'),
    urlInput: $('url-input'),
    opt: {
      instrumental: $('opt-instrumental'),
      vocals: $('opt-vocals'),
      original: $('opt-original'),
      loopOriginal: $('opt-loop-original'),
      loopInstrumental: $('opt-loop-instrumental'),
      keepBacking: $('opt-keep-backing'),
      minutes: $('opt-minutes'),
      bitrate: $('opt-bitrate'),
    },
  };

  /** @type {File[]} */
  let files = [];
  let busy = false;
  let lastZipUrl = null;
  /** YouTube links being downloaded by GitHub Actions: { url, status, link }. */
  const fetching = [];
  const YT_RE = /^https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com|youtube-nocookie\.com|youtu\.be)\//i;

  /* ---------------- file list ---------------- */

  const fmtSize = (b) => (b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

  function renderList() {
    els.list.textContent = '';
    files.forEach((f, i) => {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = f.name;
      const size = document.createElement('span');
      size.className = 'size';
      size.textContent = fmtSize(f.size);
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'remove';
      rm.setAttribute('aria-label', `Remove ${f.name}`);
      rm.textContent = '×';
      rm.disabled = busy;
      rm.addEventListener('click', () => { files.splice(i, 1); renderList(); });
      li.append(name, size, rm);
      els.list.append(li);
    });
    fetching.forEach((job) => {
      const li = document.createElement('li');
      li.className = 'fetching';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = `${job.status} ${job.url}`;
      name.title = job.url;
      li.append(name);
      els.list.append(li);
    });
    updateButton();
  }

  function anyOptionChecked() {
    const o = els.opt;
    return o.instrumental.checked || o.vocals.checked || o.original.checked || o.loopOriginal.checked || o.loopInstrumental.checked;
  }

  function updateButton() {
    els.convert.disabled = busy || fetching.length > 0 || files.length === 0 || !anyOptionChecked();
  }

  function addFiles(list) {
    for (const f of list) {
      const looksLikeMedia = (f.type && /^(audio|video)\//.test(f.type)) || /\.(mp3|wav|flac|ogg|oga|opus|m4a|aac|webm|mp4|aiff?|wma|caf)$/i.test(f.name);
      if (!looksLikeMedia) { showError(`"${f.name}" doesn't look like an audio file, skipped.`); continue; }
      if (!files.some((x) => x.name === f.name && x.size === f.size && x.lastModified === f.lastModified)) files.push(f);
    }
    renderList();
  }

  /* ---------------- YouTube links (Cloudflare Worker -> GitHub Actions) ---------------- */

  // Set by tools/setup_wizard.py in js/config.js. ?worker=<url> overrides it for testing.
  const WORKER = (new URLSearchParams(location.search).get('worker')
    || (window.GO_SILENT_CONFIG && window.GO_SILENT_CONFIG.workerUrl) || '').replace(/\/+$/, '');
  const POLL_MS = 4000;
  const MAX_WAIT_MS = 20 * 60 * 1000;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fmtClock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

  async function relay(path, init) {
    let res;
    try {
      res = await fetch(`${WORKER}${path}`, { cache: 'no-store', ...init });
    } catch (e) {
      throw new Error('Could not reach the YouTube service. Check your connection and try again.');
    }
    let data = {};
    try { data = await res.json(); } catch (e) { /* not JSON */ }
    if (!res.ok) throw new Error(data.error || `YouTube service error (HTTP ${res.status}).`);
    return data;
  }

  function toFile(status, blob) {
    const ext = (String(status.file).split('.').pop() || 'm4a').toLowerCase();
    const title = String(status.title || 'YouTube audio')
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim() || 'YouTube audio';
    return new File([blob], `${title}.${ext}`, { type: ext === 'webm' ? 'audio/webm' : 'audio/mp4', lastModified: Date.now() });
  }

  async function downloadYouTube(job) {
    const { id } = await relay('/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: job.url }),
    });
    const t0 = Date.now();
    for (;;) {
      await sleep(POLL_MS);
      const s = await relay(`/status/${id}`);
      if (s.status === 'done') {
        job.status = 'Loading the audio…';
        renderList();
        const audio = await fetch(s.fileUrl, { cache: 'no-store' });
        if (!audio.ok) throw new Error(`Could not load the audio from GitHub (HTTP ${audio.status}).`);
        return toFile(s, await audio.blob());
      }
      if (s.status === 'error') throw new Error(`YouTube download failed: ${s.message || 'unknown error'}`);
      const waited = Date.now() - t0;
      if (waited > MAX_WAIT_MS) throw new Error('Timed out waiting for the download. Try again later.');
      job.status = `${s.stage === 'in_progress' ? 'Downloading' : 'Waiting for GitHub'}… ${fmtClock(waited)}`;
      renderList();
    }
  }

  async function addUrl(raw) {
    const url = String(raw || '').trim();
    if (!url) return;
    els.error.hidden = true;
    if (!WORKER) { showError('YouTube links are not set up on this site yet.'); return; }
    if (!YT_RE.test(url)) { showError('Only YouTube links are supported.'); return; }
    if (fetching.some((j) => j.url === url)) return;
    const job = { url, status: 'Starting…' };
    fetching.push(job);
    renderList();
    try {
      files.push(await downloadYouTube(job));
    } catch (err) {
      console.error(err);
      showError(err.message || String(err));
    } finally {
      fetching.splice(fetching.indexOf(job), 1);
      renderList();
    }
  }

  if (!WORKER) els.urlForm.hidden = true;

  els.urlForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (busy) return;
    const url = els.urlInput.value;
    els.urlInput.value = '';
    addUrl(url);
  });
  // Pasting a YouTube link anywhere on the page (outside a text field) adds it too.
  document.addEventListener('paste', (e) => {
    if (busy || e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    const text = e.clipboardData && e.clipboardData.getData('text');
    if (text && YT_RE.test(text.trim())) { e.preventDefault(); addUrl(text); }
  });

  els.input.addEventListener('change', () => { addFiles(els.input.files); els.input.value = ''; });
  els.drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); els.input.click(); } });
  ['dragenter', 'dragover'].forEach((t) => els.drop.addEventListener(t, (e) => {
    e.preventDefault();
    if (!busy) els.drop.classList.add('over');
  }));
  ['dragleave', 'dragend'].forEach((t) => els.drop.addEventListener(t, () => els.drop.classList.remove('over')));
  els.drop.addEventListener('drop', (e) => {
    e.preventDefault();
    els.drop.classList.remove('over');
    if (busy || !e.dataTransfer) return;
    if (e.dataTransfer.files.length) { addFiles(e.dataTransfer.files); return; }
    // A link dragged from the browser's address bar or a YouTube page.
    const link = (e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain') || '').split(/\s+/)[0];
    if (link) addUrl(link);
  });
  // Dropping outside the box should not navigate away from the page.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
  Object.values(els.opt).forEach((el) => el.addEventListener('change', updateButton));

  /* ---------------- progress / errors ---------------- */

  function setProgress(label, value, detail) {
    els.progress.hidden = false;
    if (label != null) els.label.textContent = label;
    const v = Math.max(0, Math.min(1, value || 0));
    els.pct.textContent = `${Math.round(v * 100)}%`;
    els.fill.style.width = `${v * 100}%`;
    if (detail != null) els.detail.textContent = detail;
  }

  function showError(msg) {
    els.error.hidden = false;
    els.error.textContent = msg;
  }

  /* ---------------- decoding ---------------- */

  /**
   * Decode any format the browser supports and resample to 44.1 kHz stereo,
   * which is what the AI model was trained on.
   */
  async function decode(file) {
    const data = await file.arrayBuffer();
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const ctx = new Ctx(2, 1, SAMPLE_RATE);
    let buf;
    try {
      buf = await ctx.decodeAudioData(data);
    } catch (err) {
      throw new Error(`Your browser can't decode "${file.name}". Try MP3, WAV, FLAC or M4A, or a different browser.`);
    }
    if (!buf.length) throw new Error(`"${file.name}" contains no audio.`);
    const left = new Float32Array(buf.getChannelData(0));
    const right = buf.numberOfChannels > 1 ? new Float32Array(buf.getChannelData(1)) : new Float32Array(left);
    return { left, right, duration: buf.duration };
  }

  /* ---------------- worker ---------------- */

  let worker = null;
  const pending = new Map();

  function getWorker() {
    if (worker) return worker;
    worker = new Worker('js/worker.js');
    worker.onmessage = (e) => {
      const msg = e.data;
      const job = pending.get(msg.id);
      if (!job) return;
      switch (msg.type) {
        case 'status': job.onStatus(msg.text); break;
        case 'progress': job.onProgress(msg.stage, msg.value); break;
        case 'file': job.files.push({ filename: msg.filename, blob: msg.blob }); break;
        case 'done': pending.delete(msg.id); job.resolve({ files: job.files, backend: msg.backend }); break;
        case 'error': pending.delete(msg.id); job.reject(new Error(msg.message)); break;
        default: break;
      }
    };
    worker.onerror = (e) => {
      const err = new Error(`Worker crashed: ${e.message || 'unknown error'}. The file may be too long for this device's memory.`);
      for (const job of pending.values()) job.reject(err);
      pending.clear();
      worker.terminate();
      worker = null;
    };
    return worker;
  }

  let nextId = 1;
  function runJob(name, left, right, options, onStatus, onProgress) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject, onStatus, onProgress, files: [] });
      getWorker().postMessage({ type: 'process', id, name, left, right, options }, [left.buffer, right.buffer]);
    });
  }

  /* ---------------- zip + download ---------------- */

  function uniqueName(name, used) {
    if (!used.has(name)) { used.add(name); return name; }
    const dot = name.lastIndexOf('.');
    for (let i = 2; ; i++) {
      const candidate = `${name.slice(0, dot)} (${i})${name.slice(dot)}`;
      if (!used.has(candidate)) { used.add(candidate); return candidate; }
    }
  }

  function triggerDownload(blob, filename) {
    if (lastZipUrl) URL.revokeObjectURL(lastZipUrl);
    lastZipUrl = URL.createObjectURL(blob);
    els.download.href = lastZipUrl;
    els.download.download = filename;
    els.download.hidden = false;
    const a = document.createElement('a');
    a.href = lastZipUrl;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
  }

  /* ---------------- main flow ---------------- */

  function readOptions() {
    const o = els.opt;
    return {
      instrumental: o.instrumental.checked,
      vocals: o.vocals.checked,
      original: o.original.checked,
      loopOriginal: o.loopOriginal.checked,
      loopInstrumental: o.loopInstrumental.checked,
      keepBacking: o.keepBacking.checked,
      loopMinutes: Number(o.minutes.value) || 60,
      bitrate: Number(o.bitrate.value) || 320,
    };
  }

  async function convert() {
    if (busy || fetching.length || !files.length) return;
    busy = true;
    renderList();
    els.error.hidden = true;
    els.download.hidden = true;
    const options = readOptions();
    const zip = new JSZip();
    const used = new Set();
    const queue = files.slice();
    const failures = [];
    let backend = '';
    const started = performance.now();

    try {
      for (let i = 0; i < queue.length; i++) {
        const file = queue[i];
        const prefix = queue.length > 1 ? `[${i + 1}/${queue.length}] ` : '';
        try {
          setProgress(`${prefix}Decoding ${file.name}…`, 0, '');
          const { left, right, duration } = await decode(file);
          const mins = `${Math.floor(duration / 60)}:${String(Math.round(duration % 60)).padStart(2, '0')}`;
          const result = await runJob(file.name, left, right, options,
            (text) => setProgress(prefix + text, 0, `${file.name} · ${mins}`),
            (stage, value) => setProgress(`${prefix}${stage}…`, value));
          if (result.backend !== 'none') backend = result.backend;
          for (const f of result.files) zip.file(uniqueName(f.filename, used), f.blob, { binary: true });
        } catch (err) {
          console.error(err);
          failures.push(`${file.name}: ${err.message}`);
        }
      }

      if (!used.size) throw new Error(failures.join('\n') || 'Nothing was produced.');

      setProgress('Creating zip…', 0, '');
      // MP3 is already compressed: STORE keeps zipping instant and the audio untouched.
      const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE', streamFiles: true },
        (meta) => setProgress('Creating zip…', meta.percent / 100));
      const zipName = queue.length === 1
        ? `${queue[0].name.replace(/\.[^.]+$/, '')} - versions.zip`
        : `instrumental-maker-${new Date().toISOString().slice(0, 10)}.zip`;
      triggerDownload(blob, zipName);
      const secs = Math.round((performance.now() - started) / 1000);
      setProgress('Done! Your zip is downloading.', 1, `${used.size} file${used.size > 1 ? 's' : ''} · ${(blob.size / 1048576).toFixed(1)} MB · ${secs}s`);
      if (backend) els.engine.textContent = `AI engine: ${backend}`;
      if (failures.length) showError(`Some files failed:\n${failures.join('\n')}`);
    } catch (err) {
      console.error(err);
      showError(err.message || String(err));
      els.progress.hidden = true;
    } finally {
      busy = false;
      renderList();
    }
  }

  els.convert.addEventListener('click', convert);
  window.addEventListener('beforeunload', (e) => { if (busy) { e.preventDefault(); e.returnValue = ''; } });
  if (window.crossOriginIsolated) els.engine.textContent = 'Multi-threaded mode enabled.';
  updateButton();
})();
