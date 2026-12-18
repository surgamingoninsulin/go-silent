# Instrumental Maker

A static website (made for GitHub Pages) that removes the vocals from any song
with AI, right in the browser, and downloads the results as MP3s in one zip.
Nothing is uploaded to a server: the AI model runs on the visitor's own computer.

**What you can put in the zip (checkboxes on the page):**

| Option | File name |
|---|---|
| Instrumental (vocals removed) | `Song (Instrumental).mp3` |
| Vocals only (acapella) | `Song (Vocals).mp3` |
| Original as MP3 | `Song.mp3` |
| Long version of the original (30 min / 1 h / 2 h) | `Song (1 hour).mp3` |
| Long version of the instrumental | `Song (Instrumental, 1 hour).mp3` |
| **Keep backing vocals** (switch) | removes only the lead singer: `Song (Instrumental + backing vocals).mp3`, and *Vocals only* becomes `Song (Lead vocals).mp3` |

You can drop several songs at once; everything ends up in one zip.

**YouTube links:** paste a YouTube link into the box under the drop zone (or paste or drag it
anywhere on the page). Everything is free and nothing runs on your PC:

```
page (GitHub Pages) ──POST /request──▶ Cloudflare Worker (holds the GitHub token)
                                          │ starts
                                          ▼
                     GitHub Actions: yt-dlp ──▶ audio on the `youtube-audio` branch
page ◀──────────── loads the audio straight from GitHub (never through Cloudflare)
```

**Setup:** run `python tools/setup_wizard.py`. It lists every requirement and permission, checks
your token, logs in to Cloudflare, deploys the Worker (`worker/`), stores the token as a Worker
secret, writes the Worker address to `js/config.js`, tests a real download and pushes.
Until `js/config.js` has a Worker address, the YouTube box is hidden.

The `youtube-audio` branch is rewritten on every run (no history) and files are deleted after
24 hours. Optional repository settings (*Settings → Secrets and variables → Actions*):

| Name | Kind | What it does |
|---|---|---|
| `YT_COOKIES` | Secret | `cookies.txt` (Netscape format) of a spare YouTube account, for when YouTube answers GitHub's servers with "Sign in to confirm you're not a bot" |
| `WORKER_URL` | Variable | the daily workflow run checks the Worker still answers; if not, the run fails and GitHub emails you |

---

## How the instrumental is made

This is the exact method used for the *Kichta – Dreams* instrumental, ported to JavaScript.

1. **Decode** – the browser decodes the file (MP3, WAV, FLAC, OGG, M4A/AAC, Opus, …)
   and resamples it to 44.1 kHz stereo, the format the AI was trained on.
2. **Spectrogram** – the song is cut into overlapping chunks of ~5.9 s. Each chunk
   is turned into a spectrogram with a Short-Time Fourier Transform
   (window 6144 samples, hop 1024, Hann window).
3. **AI model** – the spectrogram goes through **UVR-MDX-NET-Inst_HQ_3**, an
   open-source neural network from the Ultimate Vocal Remover project that was
   trained to output only the *instrumental* part of a mix. It runs with
   ONNX Runtime Web (WebGPU when available, otherwise multi-threaded WebAssembly).
4. **Back to audio** – an inverse STFT turns the predicted spectrogram back into
   sound, and the chunks are blended with a 25 % cross-fade so there are no seams.
5. **Vocals** = original − instrumental × 1.033 (the model's compensation factor).
   - **Keep backing vocals:** the same pipeline runs with a different model,
     **UVR_MDXNET_KARA_2** (a "karaoke" model, window 5120, 2048 bins). It was trained to
     remove only the lead vocal, so its output still contains the backing singers.
     Lead vocals = original − output × 1.065.
6. **MP3** – each version is encoded at 320 kbps (selectable) with lamejs.
   Tracks that peak above 0 dBFS are turned down slightly instead of clipped.
7. **Long versions** – the silent intro/outro is trimmed, the full song is repeated
   back-to-back without gaps up to the chosen length, and the last 6 seconds fade out.
   The song itself is never changed or cut.
8. **Zip** – the MP3s are stored (not re-compressed) in one zip with JSZip.

The JavaScript port was checked against the Python reference implementation
(python-audio-separator): the output matches at 129 dB SNR (instrumental model) and
133 dB SNR (karaoke model), i.e. identical.

---

## Files

```
instrumental-maker/
├── index.html                 page markup + service-worker registration
├── css/style.css              styling (dark/light automatic)
├── js/app.js                  UI: drag & drop, decoding, progress, zip download
├── js/worker.js               background thread: model loading, AI, MP3 encoding
├── js/dsp.js                  FFT / STFT / iSTFT and the separation algorithm
├── sw.js                      adds the headers needed for multi-threaded WASM
├── js/config.js               Worker address (written by the setup wizard)
├── .github/workflows/youtube-audio.yml   downloads YouTube links on GitHub Actions
├── worker/                    Cloudflare Worker: lets the page start that workflow
├── tools/setup_wizard.py      Tkinter setup: requirements, logins, deploy, test
├── models/
│   ├── UVR-MDX-NET-Inst_HQ_3.onnx   AI model: remove all vocals (≈67 MB)
│   └── UVR_MDXNET_KARA_2.onnx       AI model: remove lead vocal only (≈53 MB)
├── vendor/
│   ├── ort.all.min.js                       ONNX Runtime Web 1.30.0
│   ├── ort-wasm-simd-threaded.jsep.mjs/.wasm
│   ├── lame.min.js                          lamejs 1.2.1 (MP3 encoder)
│   └── jszip.min.js                         JSZip 3.10.2
└── .nojekyll                  tells GitHub Pages to serve files as-is
```

Every library is self-hosted, so the site has no external dependencies.

---

## Plan: putting it online with GitHub Pages

1. **Create a repository** on GitHub, e.g. `instrumental-maker` (public, or private with a paid plan).
2. **Upload the files.** Easiest is the command line, because the model file is 67 MB
   (the web uploader only accepts files up to 25 MB, the models are 53 and 67 MB):
   ```bash
   cd instrumental-maker
   git init
   git add .
   git commit -m "Instrumental Maker"
   git branch -M main
   git remote add origin https://github.com/<your-name>/instrumental-maker.git
   git push -u origin main
   ```
   GitHub warns that the `.onnx` files are larger than 50 MB; that is only a warning,
   the hard limit is 100 MB. Do **not** use Git LFS for it: GitHub Pages does not serve LFS files.
   GitHub Desktop works too if you prefer not to use the command line.
3. **Turn on Pages:** repository → *Settings* → *Pages* → *Build and deployment* →
   Source: *Deploy from a branch* → Branch: `main`, folder `/ (root)` → *Save*.
4. After a minute the site is live at `https://<your-name>.github.io/instrumental-maker/`.
5. **Test it:** open the site, drop a song, click *Convert & download zip*.
   The first time, the page reloads itself once (to enable multi-threading) and the
   AI model is downloaded once; after that it is cached by the browser.

### Running it locally

Opening `index.html` by double-clicking does not work (browsers block workers on `file://`).
Start a tiny local server instead:

```bash
cd instrumental-maker
python3 -m http.server 8000
# open http://localhost:8000
```

---

## Performance and limits

- **Speed** (measured, 4-core CPU, no GPU): vocal removal takes roughly 2–3× the song length;
  encoding a 1-hour MP3 at 320 kbps ≈ 5 minutes per long version. With WebGPU (recent
  Chrome/Edge with a GPU) the AI part is much faster.
- **Formats:** anything the browser can decode. Chrome/Edge/Firefox handle MP3, WAV, FLAC,
  OGG, Opus, M4A/AAC; Safari handles MP3, WAV, M4A/AAC, FLAC. Rare formats (WMA, APE)
  need converting first.
- **Memory:** a normal 3–6 minute song is no problem. Very long inputs (e.g. a 1-hour DJ mix)
  need a lot of RAM for the separation step and may fail on phones.
- **Quality:** AI separation is very good but never perfect; with some songs you may still
  hear a faint trace of the voice, especially in reverb tails.

## Credits

- Models: UVR-MDX-NET-Inst_HQ_3 and UVR_MDXNET_KARA_2 by the [Ultimate Vocal Remover](https://github.com/Anjok07/ultimatevocalremovergui) team (MIT).
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) (MIT), [lamejs](https://github.com/zhuker/lamejs) (LGPL-3.0), [JSZip](https://github.com/Stuk/jszip) (MIT/GPLv3).

Only use it on music you have the rights to remix or share.
