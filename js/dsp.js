/*
 * dsp.js — signal processing for the in-browser vocal remover.
 *
 * This is a JavaScript port of the MDX-Net inference pipeline used by
 * Ultimate Vocal Remover / python-audio-separator:
 *
 *   mix (44.1 kHz stereo)
 *     -> split into overlapping chunks of 261,120 samples
 *     -> STFT per chunk (n_fft 6144, hop 1024, periodic Hann, centre/reflect padding)
 *     -> keep the lowest 3072 bins, zero bins 0..2, pack as [1, 4, 3072, 256]
 *        (channels: L.real, L.imag, R.real, R.imag)
 *     -> ONNX model predicts the instrumental spectrogram
 *     -> inverse STFT, Hann-weighted overlap-add of the chunks
 *   instrumental = model output
 *   vocals       = mix - instrumental * compensate
 *
 * Two models share this pipeline (see MODELS): the full instrumental model
 * and a karaoke model that removes only the lead vocal and keeps backing vocals.
 *
 * The file has no dependencies and works both in a Web Worker
 * (importScripts) and in Node.js (require), which is how it is tested.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DSP = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const COMMON = { sampleRate: 44100, hop: 1024, dimT: 256, overlap: 0.25, normalizePeak: 0.9 };

  /**
   * Model settings, from UVR's mdx_model_data.json. Both models output the
   * "Instrumental" stem; the karaoke model's instrumental still contains the
   * backing vocals, its "vocals" stem is the lead vocal only.
   */
  const MODELS = Object.freeze({
    instrumental: Object.freeze({ ...COMMON, file: 'UVR-MDX-NET-Inst_HQ_3.onnx', nFft: 6144, dimF: 3072, compensate: 1.033 }),
    karaoke: Object.freeze({ ...COMMON, file: 'UVR_MDXNET_KARA_2.onnx', nFft: 5120, dimF: 2048, compensate: 1.065 }),
  });
  const MODEL = MODELS.instrumental;

  /* ------------------------------------------------------------------ */
  /* FFT for sizes N = 2^k or 3 * 2^k (6144 = 3 * 2048)                 */
  /* ------------------------------------------------------------------ */

  class Radix2FFT {
    constructor(n) {
      if (n & (n - 1)) throw new Error(`Radix2FFT size must be a power of two, got ${n}`);
      this.n = n;
      this.cos = new Float64Array(n / 2);
      this.sin = new Float64Array(n / 2);
      for (let i = 0; i < n / 2; i++) {
        this.cos[i] = Math.cos((2 * Math.PI * i) / n);
        this.sin[i] = -Math.sin((2 * Math.PI * i) / n);
      }
      this.rev = new Uint32Array(n);
      const bits = Math.log2(n);
      for (let i = 0; i < n; i++) {
        let r = 0;
        for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
        this.rev[i] = r;
      }
    }

    /** In-place forward transform of (re, im). */
    transform(re, im) {
      const n = this.n;
      const rev = this.rev;
      for (let i = 0; i < n; i++) {
        const j = rev[i];
        if (j > i) {
          let t = re[i]; re[i] = re[j]; re[j] = t;
          t = im[i]; im[i] = im[j]; im[j] = t;
        }
      }
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1;
        const step = n / size;
        for (let start = 0; start < n; start += size) {
          for (let k = 0, t = 0; k < half; k++, t += step) {
            const a = start + k;
            const b = a + half;
            const wr = this.cos[t];
            const wi = this.sin[t];
            const xr = re[b] * wr - im[b] * wi;
            const xi = re[b] * wi + im[b] * wr;
            re[b] = re[a] - xr; im[b] = im[a] - xi;
            re[a] += xr; im[a] += xi;
          }
        }
      }
    }
  }

  class FFT {
    constructor(n) {
      this.n = n;
      // One mixed-radix step (p = 3 or 5) on top of a power-of-two FFT:
      // 6144 = 3 * 2048, 5120 = 5 * 1024.
      this.p = [1, 3, 5].find((p) => n % p === 0 && ((n / p) & (n / p - 1)) === 0);
      if (!this.p) throw new Error(`Unsupported FFT size ${n}`);
      this.m = n / this.p;
      this.inner = new Radix2FFT(this.m);
      if (this.p > 1) {
        this.subRe = Array.from({ length: this.p }, () => new Float64Array(this.m));
        this.subIm = Array.from({ length: this.p }, () => new Float64Array(this.m));
        this.tw = new Float64Array(n * 2);
        for (let k = 0; k < n; k++) {
          this.tw[2 * k] = Math.cos((2 * Math.PI * k) / n);
          this.tw[2 * k + 1] = -Math.sin((2 * Math.PI * k) / n);
        }
      }
    }

    /** In-place forward DFT: X[k] = sum x[n] e^(-2*pi*i*k*n/N). */
    forward(re, im) {
      const { p, m, n, subRe, subIm, tw } = this;
      if (p === 1) { this.inner.transform(re, im); return; }
      // Decimate in time into p sub-sequences x[p*j + r] and transform each.
      for (let r = 0; r < p; r++) {
        const sr = subRe[r], si = subIm[r];
        for (let j = 0; j < m; j++) { sr[j] = re[p * j + r]; si[j] = im[p * j + r]; }
        this.inner.transform(sr, si);
      }
      // X[k] = sum_r W^(r*k) * A_r[k mod m]
      for (let k = 0; k < n; k++) {
        const j = k % m;
        let xr = subRe[0][j], xi = subIm[0][j];
        for (let r = 1; r < p; r++) {
          const t = ((r * k) % n) * 2;
          const wr = tw[t], wi = tw[t + 1];
          const ar = subRe[r][j], ai = subIm[r][j];
          xr += ar * wr - ai * wi;
          xi += ar * wi + ai * wr;
        }
        re[k] = xr; im[k] = xi;
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* STFT / iSTFT with torch.stft / torch.istft semantics               */
  /* ------------------------------------------------------------------ */

  class SpectralProcessor {
    constructor(cfg = MODEL) {
      this.cfg = cfg;
      this.chunkSize = cfg.hop * (cfg.dimT - 1);
      this.fft = new FFT(cfg.nFft);
      this.window = new Float64Array(cfg.nFft);
      for (let i = 0; i < cfg.nFft; i++) this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / cfg.nFft);
      this.re = new Float64Array(cfg.nFft);
      this.im = new Float64Array(cfg.nFft);
      // Overlap-add envelope (sum of squared windows) is identical for every chunk.
      const half = cfg.nFft / 2;
      const olaLen = cfg.nFft + cfg.hop * (cfg.dimT - 1);
      this.envelope = new Float64Array(olaLen);
      for (let t = 0; t < cfg.dimT; t++) {
        for (let i = 0; i < cfg.nFft; i++) this.envelope[t * cfg.hop + i] += this.window[i] * this.window[i];
      }
      this.ola = new Float64Array(olaLen);
      this.half = half;
    }

    /**
     * Spectrogram of one stereo chunk (length chunkSize) packed as the model
     * input tensor [1, 4, dimF, dimT] in row-major order.
     */
    stft(left, right) {
      const { nFft, hop, dimF, dimT } = this.cfg;
      const L = this.chunkSize;
      const half = this.half;
      const out = new Float32Array(4 * dimF * dimT);
      const chans = [left, right];
      for (let c = 0; c < 2; c++) {
        const x = chans[c];
        const reBase = (2 * c) * dimF * dimT;
        const imBase = (2 * c + 1) * dimF * dimT;
        for (let t = 0; t < dimT; t++) {
          const start = t * hop - half;
          for (let i = 0; i < nFft; i++) {
            // Reflect padding (torch pad_mode='reflect', no edge repeat).
            let idx = start + i;
            if (idx < 0) idx = -idx;
            else if (idx >= L) idx = 2 * (L - 1) - idx;
            this.re[i] = x[idx] * this.window[i];
            this.im[i] = 0;
          }
          this.fft.forward(this.re, this.im);
          // Bins 0..2 are zeroed by the reference implementation before inference.
          for (let f = 3; f < dimF; f++) {
            out[reBase + f * dimT + t] = this.re[f];
            out[imBase + f * dimT + t] = this.im[f];
          }
        }
      }
      return out;
    }

    /** Inverse of stft(): model output tensor -> two Float32Array(chunkSize). */
    istft(spec) {
      const { nFft, hop, dimF, dimT } = this.cfg;
      const L = this.chunkSize;
      const half = this.half;
      const result = [new Float32Array(L), new Float32Array(L)];
      const re = this.re, im = this.im;
      for (let c = 0; c < 2; c++) {
        const reBase = (2 * c) * dimF * dimT;
        const imBase = (2 * c + 1) * dimF * dimT;
        this.ola.fill(0);
        for (let t = 0; t < dimT; t++) {
          // Hermitian spectrum; bin nFft/2 (Nyquist) is zero-padded like the reference.
          re.fill(0); im.fill(0);
          for (let f = 0; f < dimF; f++) {
            re[f] = spec[reBase + f * dimT + t];
            im[f] = spec[imBase + f * dimT + t];
          }
          for (let f = 1; f < dimF; f++) {
            re[nFft - f] = re[f];
            im[nFft - f] = -im[f];
          }
          // Inverse DFT via conj(FFT(conj(X))) / N; only the real part is needed.
          for (let i = 0; i < nFft; i++) im[i] = -im[i];
          this.fft.forward(re, im);
          const off = t * hop;
          for (let i = 0; i < nFft; i++) this.ola[off + i] += (re[i] / nFft) * this.window[i];
        }
        const out = result[c];
        for (let i = 0; i < L; i++) {
          const env = this.envelope[i + half];
          out[i] = env > 1e-11 ? this.ola[i + half] / env : 0;
        }
      }
      return result;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Separation                                                         */
  /* ------------------------------------------------------------------ */

  function symmetricHann(n) {
    const w = new Float32Array(n);
    if (n === 1) { w[0] = 1; return w; }
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    return w;
  }

  /**
   * Separate a stereo 44.1 kHz signal into instrumental and vocals.
   *
   * @param {Float32Array} left
   * @param {Float32Array} right
   * @param {(input: Float32Array) => Promise<Float32Array>} runModel
   *        runs the ONNX model on a [1, 4, 3072, 256] tensor
   * @param {(done: number, total: number) => void} [onProgress]
   * @param {object} [cfg] one of MODELS (default: the instrumental model)
   * @returns {Promise<{instrumental: Float32Array[], vocals: Float32Array[]}>}
   */
  async function separate(left, right, runModel, onProgress, cfg = MODEL) {
    const proc = new SpectralProcessor(cfg);
    const n = left.length;
    if (n === 0 || right.length !== n) throw new Error('Input channels are empty or differ in length');

    // Scale loud input down to the peak the model expects; undone afterwards.
    let peak = 0;
    for (let i = 0; i < n; i++) {
      const a = Math.abs(left[i]), b = Math.abs(right[i]);
      if (a > peak) peak = a;
      if (b > peak) peak = b;
    }
    if (!Number.isFinite(peak)) throw new Error('Audio contains invalid samples');
    const scale = peak > cfg.normalizePeak ? cfg.normalizePeak / peak : 1;

    const chunk = proc.chunkSize;
    const trim = cfg.nFft / 2;
    const gen = chunk - 2 * trim;
    const pad = gen + trim - (n % gen);
    const total = trim + n + pad;
    const step = Math.floor((1 - cfg.overlap) * chunk);

    const mixture = [new Float32Array(total), new Float32Array(total)];
    for (let i = 0; i < n; i++) {
      mixture[0][trim + i] = left[i] * scale;
      mixture[1][trim + i] = right[i] * scale;
    }

    const acc = [new Float32Array(total), new Float32Array(total)];
    const divider = new Float32Array(total);
    const chunkL = new Float32Array(chunk);
    const chunkR = new Float32Array(chunk);
    const chunks = Math.ceil(total / step);
    let done = 0;

    for (let start = 0; start < total; start += step) {
      const end = Math.min(start + chunk, total);
      const actual = end - start;
      const win = symmetricHann(actual);
      chunkL.fill(0); chunkR.fill(0);
      chunkL.set(mixture[0].subarray(start, end));
      chunkR.set(mixture[1].subarray(start, end));

      const spec = await runModel(proc.stft(chunkL, chunkR));
      const [wl, wr] = proc.istft(spec);
      for (let i = 0; i < actual; i++) {
        const w = win[i];
        acc[0][start + i] += wl[i] * w;
        acc[1][start + i] += wr[i] * w;
        divider[start + i] += w;
      }
      done++;
      if (onProgress) onProgress(done, chunks);
    }

    const inst = [new Float32Array(n), new Float32Array(n)];
    const voc = [new Float32Array(n), new Float32Array(n)];
    const src = [left, right];
    for (let c = 0; c < 2; c++) {
      for (let i = 0; i < n; i++) {
        const d = divider[trim + i];
        const v = d > 1e-8 ? acc[c][trim + i] / d / scale : 0;
        inst[c][i] = v;
        voc[c][i] = src[c][i] - v * cfg.compensate;
      }
    }
    return { instrumental: inst, vocals: voc };
  }

  /* ------------------------------------------------------------------ */
  /* Helpers for the long (loop) version                                */
  /* ------------------------------------------------------------------ */

  /**
   * Find the audible part of a track so loops join without the silent
   * intro/outro. Returns [start, end) sample indices.
   */
  function audibleRange(channels, thresholdDb = -50) {
    const thr = Math.pow(10, thresholdDb / 20);
    const n = channels[0].length;
    const loud = (i) => channels.some((ch) => Math.abs(ch[i]) > thr);
    let s = 0;
    while (s < n && !loud(s)) s++;
    let e = n;
    while (e > s && !loud(e - 1)) e--;
    if (e <= s) return [0, n];
    return [s, e];
  }

  return { MODEL, MODELS, FFT, SpectralProcessor, separate, audibleRange };
});
