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
    updateButton();
  }

  function anyOptionChecked() {
    const o = els.opt;
    return o.instrumental.checked || o.vocals.checked || o.original.checked || o.loopOriginal.checked || o.loopInstrumental.checked;
  }

  function updateButton() {
    els.convert.disabled = busy || files.length === 0 || !anyOptionChecked();
  }

  function addFiles(list) {
    for (const f of list) {
      const looksLikeMedia = (f.type && /^(audio|video)\//.test(f.type)) || /\.(mp3|wav|flac|ogg|oga|opus|m4a|aac|webm|mp4|aiff?|wma|caf)$/i.test(f.name);
      if (!looksLikeMedia) { showError(`"${f.name}" doesn't look like an audio file, skipped.`); continue; }
      if (!files.some((x) => x.name === f.name && x.size === f.size && x.lastModified === f.lastModified)) files.push(f);
    }
    renderList();
  }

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
    if (!busy && e.dataTransfer) addFiles(e.dataTransfer.files);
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
    if (busy || !files.length) return;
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
