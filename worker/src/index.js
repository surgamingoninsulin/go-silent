/**
 * go-silent YouTube relay (Cloudflare Worker, free plan).
 *
 * The GitHub Pages site can't keep a secret, so this Worker holds the GitHub
 * token and does two small things for it:
 *   POST /request  {url}  -> starts the "YouTube audio" workflow, returns {id}
 *   GET  /status/<id>     -> {status: pending|done|error, file, title, message}
 *   GET  /health[?deep=1] -> {ok} (deep also checks the GitHub token)
 *
 * The audio itself never passes through Cloudflare: the page downloads it
 * straight from the repository's `youtube-audio` branch on GitHub.
 *
 * Settings (wrangler.toml [vars] or `wrangler deploy --var`):
 *   GITHUB_REPO      owner/repo
 *   ALLOWED_ORIGINS  comma-separated page origins, e.g. https://you.github.io
 *   WORKFLOW         workflow file name (default youtube-audio.yml)
 *   AUDIO_BRANCH     branch with the results (default youtube-audio)
 * Secret (`wrangler secret put GITHUB_TOKEN`):
 *   GITHUB_TOKEN     fine-grained token: this repo only, Actions read & write, Contents read
 * Optional binding: LIMITER (Workers rate limiting), limits /request per visitor IP.
 */

const YT_RE = /^https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com|youtube-nocookie\.com|youtu\.be)\/\S+$/i;
const RID_RE = /^[A-Za-z0-9]{16,40}$/;

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
    const originOk = !origin || allowed.includes('*') || allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': originOk && origin ? origin : allowed[0] || '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '600',
      // The page runs cross-origin isolated (COEP require-corp).
      'Cross-Origin-Resource-Policy': 'cross-origin',
      Vary: 'Origin',
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status,
      headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!originOk) return json({ error: 'This site is not allowed to use this relay.' }, 403);

    const url = new URL(request.url);
    const repo = env.GITHUB_REPO;
    const workflow = env.WORKFLOW || 'youtube-audio.yml';
    const branch = env.AUDIO_BRANCH || 'youtube-audio';
    if (!repo || !env.GITHUB_TOKEN) return json({ error: 'Relay is not configured (GITHUB_REPO / GITHUB_TOKEN).' }, 500);

    const gh = (path, init = {}) => fetch(`https://api.github.com${path}`, {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'go-silent-relay',
        ...(init.headers || {}),
      },
    });

    try {
      if (url.pathname === '/health') {
        if (!url.searchParams.has('deep')) return json({ ok: true, repo });
        const r = await gh(`/repos/${repo}/actions/workflows/${workflow}`);
        if (r.ok) return json({ ok: true, repo, workflow: 'found' });
        return json({ ok: false, repo, error: `GitHub answered ${r.status} for the workflow (token, permissions or workflow missing).` }, 502);
      }

      if (url.pathname === '/request' && request.method === 'POST') {
        if (env.LIMITER) {
          const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
          const { success } = await env.LIMITER.limit({ key: ip });
          if (!success) return json({ error: 'Too many requests, wait a minute and try again.' }, 429);
        }
        let body = {};
        try { body = await request.json(); } catch (e) { /* empty */ }
        const link = String(body.url || '').trim();
        if (!YT_RE.test(link) || link.length > 300) return json({ error: 'Only YouTube links are supported.' }, 400);

        const info = await gh(`/repos/${repo}`);
        if (!info.ok) return json({ error: `GitHub answered ${info.status} (check the relay's token).` }, 502);
        const { default_branch: ref } = await info.json();

        const id = crypto.randomUUID().replace(/-/g, '');
        const r = await gh(`/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ref, inputs: { url: link, request_id: id } }),
        });
        if (!r.ok) return json({ error: `Could not start the GitHub workflow (HTTP ${r.status}).` }, 502);
        return json({ id });
      }

      const m = url.pathname.match(/^\/status\/([^/]+)$/);
      if (m && request.method === 'GET') {
        const id = m[1];
        if (!RID_RE.test(id)) return json({ error: 'Bad id' }, 400);
        const r = await gh(`/repos/${repo}/contents/${id}.json?ref=${branch}`, { headers: { Accept: 'application/vnd.github.raw+json' } });
        if (r.ok) {
          const s = await r.json();
          return json({
            status: s.status === 'done' ? 'done' : 'error',
            title: s.title || '',
            message: s.message || '',
            file: s.file || '',
            fileUrl: s.file ? `https://raw.githubusercontent.com/${repo}/${branch}/${encodeURIComponent(s.file)}` : '',
          });
        }
        if (r.status !== 404) return json({ error: `GitHub answered ${r.status}.` }, 502);

        // No result yet: did the run fail before it could write one?
        const runs = await gh(`/repos/${repo}/actions/workflows/${workflow}/runs?event=workflow_dispatch&per_page=30`);
        if (runs.ok) {
          const run = ((await runs.json()).workflow_runs || []).find((x) => (x.display_title || '').includes(id));
          if (run && run.status === 'completed' && run.conclusion !== 'success') {
            return json({ status: 'error', message: `The GitHub Actions run ended with "${run.conclusion}".` });
          }
          return json({ status: 'pending', stage: run ? run.status : 'queued' });
        }
        return json({ status: 'pending' });
      }

      return json({ error: 'Not found' }, 404);
    } catch (err) {
      return json({ error: `Relay error: ${err && err.message ? err.message : err}` }, 500);
    }
  },
};
