/*
 * worker.js — runs the heavy work off the UI thread:
 *   1. downloads (and caches) the ONNX model, creates the inference session
 *   2. separates vocals / instrumental with dsp.js
 *   3. encodes the requested versions to MP3 with lamejs
 *
 * Messages in:
 *   { type: 'process', id, name, left, right, options }
 *     left/right: Float32Array (transferred), 44.1 kHz
 *     options: { instrumental, vocals, original, loopOriginal, loopInstrumental,
 *                keepBacking, loopMinutes, bitrate }
 *     keepBacking: use the karaoke model, which removes only the lead vocal
 * Messages out:
 *   { type: 'status', id, text }
 *   { type: 'progress', id, stage, value }      value 0..1
 *   { type: 'file', id, filename, blob }
 *   { type: 'done', id, backend }
 *   { type: 'error', id, message }
 */
'use strict';

importScripts('../vendor/ort.all.min.js', '../vendor/lame.min.js', 'dsp.js');

const MODEL_CACHE = 'instrumental-maker-model-v1';
const modelUrl = (cfg) => new URL(`../models/${cfg.file}`, self.location).href;
const SAMPLE_RATE = DSP.MODEL.sampleRate;
const LOOP_FADE_SECONDS = 6;

ort.env.wasm.wasmPaths = new URL('../vendor/', self.location).href;
// Multi-threaded WASM needs cross-origin isolation (provided by sw.js).
ort.env.wasm.numThreads = self.crossOriginIsolated
  ? Math.max(1, Math.min(8, (self.navigator.hardwareConcurrency || 4)))
  : 1;

/** One inference session per model, created on first use. */
const sessions = new Map();
let backend = 'wasm';

const post = (msg, transfer) => self.postMessage(msg, transfer || []);

/* ---------------- model loading ---------------- */

async function fetchModel(id, cfg) {
  const url = modelUrl(cfg);
  let cache = null;
  try {
    cache = await caches.open(MODEL_CACHE);
    const hit = await cache.match(url);
    if (hit) {
      post({ type: 'status', id, text: 'Loading AI model from cache…' });
      return new Uint8Array(await hit.arrayBuffer());
    }
  } catch (_) {
    cache = null; // Cache API unavailable (private mode etc.): just download.
  }

  post({ type: 'status', id, text: `Downloading AI model ${cfg.file} (one time only)…` });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Model download failed (${res.status}). Is models/${cfg.file} uploaded?`);
  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();
  const parts = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    received += value.length;
    if (total) post({ type: 'progress', id, stage: 'Downloading model', value: received / total });
  }
  const bytes = new Uint8Array(received);
  let off = 0;
  for (const p of parts) { bytes.set(p, off); off += p.length; }

  if (cache) {
    try {
      await cache.put(url, new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } }));
    } catch (_) { /* quota exceeded: fine, the browser will download it again next time */ }
  }
  return bytes;
}

async function createSession(id, cfg) {
  const bytes = await fetchModel(id, cfg);
  post({ type: 'status', id, text: 'Starting AI engine…' });
  const base = { graphOptimizationLevel: 'all' };

  // WebGPU is much faster where available; fall back to WASM (CPU) otherwise.
  if (self.navigator.gpu) {
    try {
      const s = await ort.InferenceSession.create(bytes, { ...base, executionProviders: ['webgpu'] });
      backend = 'webgpu';
      return s;
    } catch (err) {
      console.warn('WebGPU unavailable, using WASM:', err);
    }
  }
  const s = await ort.InferenceSession.create(bytes, { ...base, executionProviders: ['wasm'] });
  backend = `wasm (${ort.env.wasm.numThreads} thread${ort.env.wasm.numThreads > 1 ? 's' : ''})`;
  return s;
}

function getSession(id, cfg) {
  if (!sessions.has(cfg.file)) {
    sessions.set(cfg.file, createSession(id, cfg).catch((err) => {
      sessions.delete(cfg.file); // allow a retry on the next file
      throw err;
    }));
  }
  return sessions.get(cfg.file);
}

/* ---------------- MP3 encoding ---------------- */

const BLOCK = 1152 * 32;

function peakOf(channels, start = 0, end = channels[0].length) {
  let p = 0;
  for (const ch of channels) for (let i = start; i < end; i++) { const a = Math.abs(ch[i]); if (a > p) p = a; }
  return p;
}

/**
 * Encode `totalSamples` stereo samples to MP3. Audio is pulled block by block
 * through `fill(channel, from, count, outInt16)`, so a 1-hour version never
 * has to exist as one giant buffer in memory.
 */
function encodeMp3({ totalSamples, fill, bitrate, id, stage }) {
  const enc = new lamejs.Mp3Encoder(2, SAMPLE_RATE, bitrate);
  const l16 = new Int16Array(BLOCK);
  const r16 = new Int16Array(BLOCK);
  const out = [];
  let lastReport = 0;
  for (let pos = 0; pos < totalSamples; pos += BLOCK) {
    const count = Math.min(BLOCK, totalSamples - pos);
    fill(0, pos, count, l16);
    fill(1, pos, count, r16);
    const buf = enc.encodeBuffer(l16.subarray(0, count), r16.subarray(0, count));
    if (buf.length) out.push(new Uint8Array(buf));
    if (pos - lastReport > SAMPLE_RATE * 5) {
      lastReport = pos;
      post({ type: 'progress', id, stage, value: pos / totalSamples });
    }
  }
  const tail = enc.flush();
  if (tail.length) out.push(new Uint8Array(tail));
  post({ type: 'progress', id, stage, value: 1 });
  return new Blob(out, { type: 'audio/mpeg' });
}

const toInt16 = (v) => {
  const s = v < -1 ? -1 : v > 1 ? 1 : v;
  return s < 0 ? s * 0x8000 : s * 0x7fff;
};

/** The track exactly as it is. Peaks above 0 dBFS are scaled down instead of clipped. */
function encodeStraight(channels, bitrate, id, stage) {
  const peak = peakOf(channels);
  const gain = peak > 0.999 ? 0.999 / peak : 1;
  return encodeMp3({
    totalSamples: channels[0].length,
    bitrate, id, stage,
    fill(c, from, count, out) {
      const src = channels[c];
      for (let i = 0; i < count; i++) out[i] = toInt16(src[from + i] * gain);
    },
  });
}

/**
 * The full song repeated back-to-back (silent intro/outro removed so the
 * joins are seamless) up to `minutes`, with a fade-out at the very end.
 */
function encodeLoop(channels, minutes, bitrate, id, stage) {
  const [s, e] = DSP.audibleRange(channels);
  const segLen = e - s;
  const peak = peakOf(channels, s, e);
  const gain = peak > 0.999 ? 0.999 / peak : 1;
  const totalSamples = Math.round(minutes * 60 * SAMPLE_RATE);
  const fadeLen = Math.min(totalSamples, LOOP_FADE_SECONDS * SAMPLE_RATE);
  const fadeStart = totalSamples - fadeLen;
  return encodeMp3({
    totalSamples, bitrate, id, stage,
    fill(c, from, count, out) {
      const src = channels[c];
      let k = (from % segLen);
      for (let i = 0; i < count; i++) {
        const pos = from + i;
        let g = gain;
        if (pos >= fadeStart) g *= 1 - (pos - fadeStart) / fadeLen;
        out[i] = toInt16(src[s + k] * g);
        if (++k === segLen) k = 0;
      }
    },
  });
}

/* ---------------- main job ---------------- */

function safeBase(name) {
  const base = name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim();
  return base || 'track';
}

function minutesLabel(m) {
  if (m === 60) return '1 hour';
  if (m % 60 === 0) return `${m / 60} hours`;
  return `${m} min`;
}

async function processJob({ id, name, left, right, options }) {
  const base = safeBase(name);
  const opt = options;
  const needsSeparation = opt.instrumental || opt.vocals || opt.loopInstrumental;
  const mix = [left, right];
  const files = [];

  const cfg = opt.keepBacking ? DSP.MODELS.karaoke : DSP.MODELS.instrumental;
  const what = opt.keepBacking ? 'lead vocal' : 'vocals';
  let sep = null;
  if (needsSeparation) {
    const session = await getSession(id, cfg);
    post({ type: 'status', id, text: `Removing ${what} with AI (${backend})…` });
    const inputName = session.inputNames[0];
    const outputName = session.outputNames[0];
    const dims = [1, 4, cfg.dimF, cfg.dimT];
    sep = await DSP.separate(left, right, async (input) => {
      const result = await session.run({ [inputName]: new ort.Tensor('float32', input, dims) });
      const t = result[outputName];
      const data = t.location === 'gpu-buffer' ? await t.getData(true) : t.data;
      return data;
    }, (done, total) => post({ type: 'progress', id, stage: `Removing ${what}`, value: done / total }), cfg);
  }

  const label = minutesLabel(opt.loopMinutes);
  const inst = opt.keepBacking ? 'Instrumental + backing vocals' : 'Instrumental';
  const voc = opt.keepBacking ? 'Lead vocals' : 'Vocals';
  const jobs = [];
  if (opt.instrumental) jobs.push([`${base} (${inst}).mp3`, () => encodeStraight(sep.instrumental, opt.bitrate, id, 'Encoding instrumental')]);
  if (opt.vocals) jobs.push([`${base} (${voc}).mp3`, () => encodeStraight(sep.vocals, opt.bitrate, id, 'Encoding vocals')]);
  if (opt.original) jobs.push([`${base}.mp3`, () => encodeStraight(mix, opt.bitrate, id, 'Encoding original')]);
  if (opt.loopOriginal) jobs.push([`${base} (${label}).mp3`, () => encodeLoop(mix, opt.loopMinutes, opt.bitrate, id, `Encoding ${label} version`)]);
  if (opt.loopInstrumental) jobs.push([`${base} (${inst}, ${label}).mp3`, () => encodeLoop(sep.instrumental, opt.loopMinutes, opt.bitrate, id, `Encoding ${label} instrumental`)]);

  for (const [filename, make] of jobs) {
    post({ type: 'status', id, text: `Encoding ${filename}…` });
    // Let the status message flush before a long synchronous encode.
    await new Promise((r) => setTimeout(r, 0));
    const blob = make();
    files.push(filename);
    post({ type: 'file', id, filename, blob });
  }
  post({ type: 'done', id, backend: needsSeparation ? backend : 'none', files });
}

// Jobs are processed one at a time, in arrival order.
let queue = Promise.resolve();
self.onmessage = (e) => {
  const msg = e.data;
  if (!msg || msg.type !== 'process') return;
  queue = queue.then(() => processJob(msg)).catch((err) => {
    post({ type: 'error', id: msg.id, message: (err && err.message) || String(err) });
  });
};
