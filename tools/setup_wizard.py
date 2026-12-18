#!/usr/bin/env python3
"""
go-silent setup wizard (Tkinter).

Sets up the YouTube feature: GitHub Pages site -> Cloudflare Worker (free) ->
GitHub Actions workflow (yt-dlp). Lists every requirement and permission,
checks them, logs in to Cloudflare, deploys the Worker with your GitHub token
as a secret, writes js/config.js and tests the whole chain.

    python tools/setup_wizard.py

Needs: Python 3.9+ with Tkinter, Node.js 18+ (for npx wrangler), git.
Optional: GitHub CLI (gh) to store the YT_COOKIES secret / WORKER_URL variable.
The GitHub token is only kept in memory and handed to Cloudflare as a secret;
it is never written to disk or shown in the log.
"""
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import tkinter as tk
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path
from tkinter import filedialog, messagebox, ttk
from urllib.parse import quote

ROOT = Path(__file__).resolve().parent.parent
WORKER_DIR = ROOT / "worker"
WRANGLER_TOML = WORKER_DIR / "wrangler.toml"
CONFIG_JS = ROOT / "js" / "config.js"
WORKFLOW = "youtube-audio.yml"
WRANGLER = "wrangler@4"
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")

REQUIREMENTS = """\
WHAT YOU NEED (everything is free)

On this PC
  • Python 3.9+ with Tkinter (you're running it), git
  • Node.js 18+  (https://nodejs.org) — provides npx, used to run Cloudflare's "wrangler"
  • Optional: GitHub CLI "gh" (https://cli.github.com) — to store YT_COOKIES / WORKER_URL for you

GitHub (repository: {repo})
  • The repository must be PUBLIC (free GitHub Pages + free Actions minutes).
  • GitHub Pages on: Settings → Pages → Deploy from a branch → main, / (root).
  • Actions on: Settings → Actions → General → "Allow all actions and reusable workflows".
    The workflow asks for "contents: write" itself (to write the youtube-audio branch).
  • .github/workflows/{workflow} must be pushed to the default branch.
  • A fine-grained personal access token for the Worker (tab 2 → "Create token"):
        Resource owner ........ you
        Expiration ............ up to 1 year (re-run this wizard → "Update token only" to renew)
        Repository access ..... Only select repositories → {repo_name}
        Repository permissions:
            Actions ........... Read and write   (start the workflow, see if a run failed)
            Contents .......... Read-only        (read the result files)
            Metadata .......... Read-only        (added automatically)
        Nothing else. Visitors never see this token: it lives only in Cloudflare.
  • Optional repository secret YT_COOKIES: cookies.txt (Netscape format) of a SPARE YouTube
    account, needed when YouTube answers GitHub's servers with "Sign in to confirm you're
    not a bot". Export with a "Get cookies.txt LOCALLY" browser extension; renew when it expires.
  • Optional repository variable WORKER_URL: the daily workflow run then checks the Worker
    and GitHub emails you if it stops answering.

Cloudflare
  • A free account (no credit card): https://dash.cloudflare.com/sign-up
  • A workers.dev subdomain (Workers & Pages → set it once; you already have one if you
    ever deployed a Worker, e.g. <name>.workers.dev).
  • Log in from tab 3 ("Log in to Cloudflare"). Wrangler opens your browser and asks you to
    allow its access (Workers scripts, account settings). No API token needed.
    (For CI instead: an API token from the "Edit Cloudflare Workers" template + account ID.)
  • Free plan limits: 100,000 requests/day. The Worker never carries audio, only small
    JSON messages, and allows 3 new downloads per visitor per minute.
"""


def git_repo():
    try:
        url = subprocess.run(["git", "-C", str(ROOT), "remote", "get-url", "origin"], capture_output=True,
                             text=True, creationflags=NO_WINDOW).stdout.strip()
    except OSError:
        return ""
    m = re.search(r"github\.com[:/]([^/]+)/([^/]+?)(?:\.git)?$", url)
    return f"{m.group(1)}/{m.group(2)}" if m else ""


def toml_get(key, default=""):
    try:
        m = re.search(rf'^\s*{key}\s*=\s*"([^"]*)"', WRANGLER_TOML.read_text(encoding="utf-8"), re.M)
        return m.group(1) if m else default
    except OSError:
        return default


def toml_set(values):
    text = WRANGLER_TOML.read_text(encoding="utf-8")
    for key, val in values.items():
        text, n = re.subn(rf'^(\s*{key}\s*=\s*)"[^"]*"', lambda m: f'{m.group(1)}"{val}"', text, count=1, flags=re.M)
        if not n:
            raise ValueError(f"{key} not found in wrangler.toml")
    WRANGLER_TOML.write_text(text, encoding="utf-8", newline="\n")


def config_worker_url():
    try:
        m = re.search(r"workerUrl:\s*'([^']*)'", CONFIG_JS.read_text(encoding="utf-8"))
        return m.group(1) if m else ""
    except OSError:
        return ""


class Wizard(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("go-silent setup — YouTube via Cloudflare + GitHub Actions")
        self.geometry("900x720")
        self.minsize(760, 600)
        self.q = queue.Queue()
        self.busy = False
        self.buttons = []
        self.cookies_path = None

        repo = git_repo() or toml_get("GITHUB_REPO")
        owner, _, name = repo.partition("/")
        pages = f"https://{owner.lower()}.github.io/{name}/" if owner and name and name.lower() != f"{owner.lower()}.github.io" else (f"https://{owner.lower()}.github.io/" if owner else "")
        self.v_repo = tk.StringVar(value=repo)
        self.v_pages = tk.StringVar(value=pages)
        self.v_token = tk.StringVar()
        self.v_show = tk.BooleanVar(value=False)
        self.v_worker_name = tk.StringVar(value=toml_get("name", "go-silent-yt"))
        self.v_origins = tk.StringVar(value=toml_get("ALLOWED_ORIGINS"))
        self.v_account = tk.StringVar()
        self.accounts = {}
        self.v_worker_url = tk.StringVar(value=config_worker_url())
        self.v_test_link = tk.StringVar(value="https://www.youtube.com/watch?v=jNQXAC9IVRw")
        self.v_pages.trace_add("write", lambda *_: self._sync_origins())
        if not self.v_origins.get():
            self._sync_origins()

        nb = ttk.Notebook(self)
        nb.pack(fill="both", expand=True, padx=8, pady=(8, 4))
        nb.add(self._tab_requirements(nb), text="1. Requirements")
        nb.add(self._tab_github(nb), text="2. GitHub")
        nb.add(self._tab_cloudflare(nb), text="3. Cloudflare")
        nb.add(self._tab_finish(nb), text="4. Finish & test")

        logf = ttk.LabelFrame(self, text="Log")
        logf.pack(fill="both", expand=False, padx=8, pady=(0, 8))
        self.log_box = tk.Text(logf, height=12, wrap="word", state="disabled", font=("Consolas", 9))
        sb = ttk.Scrollbar(logf, command=self.log_box.yview)
        self.log_box.configure(yscrollcommand=sb.set)
        self.log_box.pack(side="left", fill="both", expand=True)
        sb.pack(side="right", fill="y")
        self.after(100, self._drain)

    # ---------------- UI helpers ----------------
    def _sync_origins(self):
        pages = self.v_pages.get().strip()
        m = re.match(r"(https?://[^/]+)", pages)
        if m:
            self.v_origins.set(f"{m.group(1)},http://localhost:8000")

    def _btn(self, parent, text, cmd, **grid):
        b = ttk.Button(parent, text=text, command=cmd)
        b.grid(**grid)
        self.buttons.append(b)
        return b

    def _row(self, parent, r, label, var, width=60, show=None):
        ttk.Label(parent, text=label).grid(row=r, column=0, sticky="w", padx=6, pady=4)
        e = ttk.Entry(parent, textvariable=var, width=width, show=show)
        e.grid(row=r, column=1, sticky="we", padx=6, pady=4)
        return e

    def log(self, msg):
        self.q.put(msg)

    def _drain(self):
        try:
            while True:
                msg = self.q.get_nowait()
                if callable(msg):
                    msg()
                    continue
                self.log_box.configure(state="normal")
                self.log_box.insert("end", msg.rstrip("\n") + "\n")
                self.log_box.see("end")
                self.log_box.configure(state="disabled")
        except queue.Empty:
            pass
        self.after(100, self._drain)

    def run_task(self, fn):
        if self.busy:
            messagebox.showinfo("Busy", "Wait for the current step to finish.")
            return
        self.busy = True
        for b in self.buttons:
            b.state(["disabled"])

        def worker():
            try:
                fn()
            except Exception as e:  # noqa: BLE001
                self.log(f"✗ {e}")
            finally:
                def done():
                    self.busy = False
                    for b in self.buttons:
                        b.state(["!disabled"])
                self.q.put(done)

        threading.Thread(target=worker, daemon=True).start()

    # ---------------- process / http helpers ----------------
    def sh(self, args, cwd=None, stdin_text=None, env_extra=None, quiet=False):
        """Run a command, stream output to the log, return (code, output)."""
        exe = shutil.which(args[0])
        if not exe:
            raise RuntimeError(f"'{args[0]}' not found. Install it first (see tab 1).")
        env = dict(os.environ, NO_COLOR="1", FORCE_COLOR="0", WRANGLER_SEND_METRICS="false")
        if env_extra:
            env.update(env_extra)
        if not quiet:
            self.log("$ " + " ".join(args))
        p = subprocess.Popen([exe] + args[1:], cwd=cwd or ROOT, env=env, stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, creationflags=NO_WINDOW)
        if stdin_text is not None:
            try:
                p.stdin.write(stdin_text.encode("utf-8"))
            except OSError:
                pass
        try:
            p.stdin.close()
        except OSError:
            pass
        out = []
        for raw in iter(p.stdout.readline, b""):
            line = ANSI.sub("", raw.decode("utf-8", "replace")).rstrip()
            out.append(line)
            if line.strip() and not quiet:
                self.log("  " + line)
        p.wait()
        return p.returncode, "\n".join(out)

    def wrangler(self, *args, stdin_text=None, quiet=False):
        env = {"CLOUDFLARE_ACCOUNT_ID": self.accounts[self.v_account.get()]} if self.v_account.get() in self.accounts else None
        return self.sh(["npx", "--yes", WRANGLER, *args], cwd=WORKER_DIR, stdin_text=stdin_text, env_extra=env, quiet=quiet)

    def gh_api(self, path, token=None, method="GET", body=None):
        req = urllib.request.Request(f"https://api.github.com{path}", method=method,
                                     data=json.dumps(body).encode() if body is not None else None)
        req.add_header("Accept", "application/vnd.github+json")
        req.add_header("X-GitHub-Api-Version", "2022-11-28")
        req.add_header("User-Agent", "go-silent-setup")
        if token:
            req.add_header("Authorization", f"Bearer {token}")
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                return r.status, json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            try:
                return e.code, json.loads(e.read() or b"{}")
            except ValueError:
                return e.code, {}

    @staticmethod
    def http(url, method="GET", body=None):
        req = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body is not None else None)
        req.add_header("User-Agent", "go-silent-setup")
        if body is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()

    def need(self, var, what):
        val = var.get().strip()
        if not val:
            raise RuntimeError(f"Fill in: {what}")
        return val

    # ---------------- tab 1 ----------------
    def _tab_requirements(self, nb):
        f = ttk.Frame(nb)
        repo = self.v_repo.get() or "owner/repo"
        t = tk.Text(f, wrap="word", font=("Consolas", 9), height=24)
        t.insert("1.0", REQUIREMENTS.format(repo=repo, repo_name=repo.split("/")[-1], workflow=WORKFLOW))
        t.configure(state="disabled")
        t.pack(fill="both", expand=True, padx=6, pady=6)
        bar = ttk.Frame(f)
        bar.pack(fill="x", padx=6, pady=(0, 6))
        self._btn(bar, "Check tools on this PC", lambda: self.run_task(self.check_tools), row=0, column=0, padx=4)
        ttk.Button(bar, text="Get Node.js", command=lambda: webbrowser.open("https://nodejs.org")).grid(row=0, column=1, padx=4)
        ttk.Button(bar, text="Get GitHub CLI", command=lambda: webbrowser.open("https://cli.github.com")).grid(row=0, column=2, padx=4)
        ttk.Button(bar, text="Cloudflare sign-up", command=lambda: webbrowser.open("https://dash.cloudflare.com/sign-up")).grid(row=0, column=3, padx=4)
        return f

    def check_tools(self):
        self.log(f"✓ Python {sys.version.split()[0]} with Tkinter {tk.TkVersion}")
        for name, args, required in (("git", ["git", "--version"], True), ("Node.js", ["node", "--version"], True),
                                     ("npx", ["npx", "--version"], True), ("GitHub CLI", ["gh", "--version"], False)):
            if not shutil.which(args[0]):
                self.log(f"{'✗' if required else '–'} {name} not found{'' if required else ' (optional)'}")
                continue
            code, out = self.sh(args, quiet=True)
            self.log(f"✓ {name} {out.splitlines()[0] if out else ''}" if code == 0 else f"✗ {name} failed")
        if shutil.which("gh"):
            code, _ = self.sh(["gh", "auth", "status"], quiet=True)
            self.log("✓ gh is logged in" if code == 0 else "– gh is not logged in (tab 2 → Log in to GitHub CLI)")

    # ---------------- tab 2 ----------------
    def _tab_github(self, nb):
        f = ttk.Frame(nb)
        f.columnconfigure(1, weight=1)
        self._row(f, 0, "Repository (owner/name)", self.v_repo)
        self._row(f, 1, "GitHub Pages address", self.v_pages)
        self.e_token = self._row(f, 2, "Fine-grained token", self.v_token, show="•")
        ttk.Checkbutton(f, text="show", variable=self.v_show,
                        command=lambda: self.e_token.configure(show="" if self.v_show.get() else "•")).grid(row=2, column=2, sticky="w")
        ttk.Label(f, foreground="#888", wraplength=640, justify="left",
                  text="Token: only this repository; Actions = Read and write, Contents = Read-only. "
                       "It stays in memory and is sent only to Cloudflare as the Worker's secret.").grid(row=3, column=1, sticky="w", padx=6)
        bar = ttk.Frame(f)
        bar.grid(row=4, column=1, sticky="w", padx=6, pady=8)
        ttk.Button(bar, text="Create token on GitHub…", command=self.open_token_page).grid(row=0, column=0, padx=(0, 6))
        self._btn(bar, "Check token & repository", lambda: self.run_task(self.check_github), row=0, column=1, padx=6)
        ttk.Button(bar, text="Pages settings", command=lambda: webbrowser.open(f"https://github.com/{self.v_repo.get()}/settings/pages")).grid(row=0, column=2, padx=6)
        ttk.Button(bar, text="Actions settings", command=lambda: webbrowser.open(f"https://github.com/{self.v_repo.get()}/settings/actions")).grid(row=0, column=3, padx=6)

        ttk.Separator(f).grid(row=5, column=0, columnspan=3, sticky="we", pady=10)
        ttk.Label(f, text="Optional: YouTube cookies (only if downloads fail with \"confirm you're not a bot\")",
                  font=("Segoe UI", 9, "bold")).grid(row=6, column=0, columnspan=3, sticky="w", padx=6)
        bar2 = ttk.Frame(f)
        bar2.grid(row=7, column=0, columnspan=3, sticky="w", padx=6, pady=6)
        self._btn(bar2, "Log in to GitHub CLI", lambda: self.run_task(self.gh_login), row=0, column=0, padx=(0, 6))
        ttk.Button(bar2, text="Choose cookies.txt…", command=self.choose_cookies).grid(row=0, column=1, padx=6)
        self._btn(bar2, "Save as secret YT_COOKIES", lambda: self.run_task(self.save_cookies), row=0, column=2, padx=6)
        ttk.Button(bar2, text="Secrets page", command=lambda: webbrowser.open(f"https://github.com/{self.v_repo.get()}/settings/secrets/actions")).grid(row=0, column=3, padx=6)
        self.l_cookies = ttk.Label(f, text="No file chosen.", foreground="#888")
        self.l_cookies.grid(row=8, column=0, columnspan=3, sticky="w", padx=6)
        return f

    def open_token_page(self):
        owner = self.v_repo.get().split("/")[0]
        # GitHub pre-fills what it supports from these parameters; pick the repository yourself.
        url = ("https://github.com/settings/personal-access-tokens/new?"
               f"name={quote('go-silent YouTube relay')}&description={quote('Used only by the go-silent Cloudflare Worker')}"
               f"&target_name={quote(owner)}&expires_in=365&actions=write&contents=read")
        webbrowser.open(url)
        self.log("Opened GitHub. Choose: Only select repositories → "
                 f"{self.v_repo.get().split('/')[-1]}; Actions: Read and write; Contents: Read-only. Then paste the token here.")

    def check_github(self):
        repo = self.need(self.v_repo, "Repository")
        token = self.need(self.v_token, "Fine-grained token")
        code, data = self.gh_api(f"/repos/{repo}", token)
        if code != 200:
            raise RuntimeError(f"Repository {repo}: HTTP {code}. Wrong name, or the token can't see it "
                               "(Repository access → Only select repositories → this repo).")
        self.log(f"✓ Token can see {repo} (default branch: {data.get('default_branch')}, "
                 f"{'private' if data.get('private') else 'public'})")
        if data.get("private"):
            self.log("! The repository is private: free GitHub Pages and raw audio links need it public.")
        code, _ = self.gh_api(f"/repos/{repo}/contents/README.md", token)
        self.log("✓ Contents: read" if code == 200 else f"✗ Contents permission missing (HTTP {code}) → Contents: Read-only")
        code, _ = self.gh_api(f"/repos/{repo}/actions/workflows", token)
        self.log("✓ Actions: read" if code == 200 else f"✗ Actions permission missing (HTTP {code}) → Actions: Read and write")
        code, _ = self.gh_api(f"/repos/{repo}/actions/workflows/{WORKFLOW}", token)
        self.log(f"✓ Workflow {WORKFLOW} is on GitHub" if code == 200 else
                 f"✗ Workflow {WORKFLOW} not found on the default branch: commit and push it (tab 4).")
        self.log("  (Actions write can only be proven by starting a run: tab 4 → Test a YouTube link.)")
        pages = self.v_pages.get().strip()
        if pages:
            code, _ = self.http(pages)
            self.log(f"✓ Pages site answers: {pages}" if code == 200 else f"! Pages site answered HTTP {code}: {pages} (enable Pages / push first)")

    def gh_login(self):
        self.log("A browser opens; enter the one-time code shown below on GitHub.")
        self.sh(["gh", "auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"], stdin_text="\n")
        self.sh(["gh", "auth", "status"])

    def choose_cookies(self):
        p = filedialog.askopenfilename(title="cookies.txt (Netscape format)", filetypes=[("Text", "*.txt"), ("All", "*.*")])
        if p:
            self.cookies_path = p
            self.l_cookies.configure(text=p)

    def save_cookies(self):
        repo = self.need(self.v_repo, "Repository")
        if not self.cookies_path:
            raise RuntimeError("Choose the cookies.txt file first.")
        text = Path(self.cookies_path).read_text(encoding="utf-8", errors="replace")
        if "youtube.com" not in text:
            raise RuntimeError("That file has no youtube.com cookies.")
        code, _ = self.sh(["gh", "secret", "set", "YT_COOKIES", "--repo", repo], stdin_text=text)
        self.log("✓ Secret YT_COOKIES saved" if code == 0 else "✗ Could not save (is gh logged in?). Use 'Secrets page' instead.")

    # ---------------- tab 3 ----------------
    def _tab_cloudflare(self, nb):
        f = ttk.Frame(nb)
        f.columnconfigure(1, weight=1)
        bar = ttk.Frame(f)
        bar.grid(row=0, column=0, columnspan=3, sticky="w", padx=6, pady=8)
        self._btn(bar, "Log in to Cloudflare", lambda: self.run_task(self.cf_login), row=0, column=0, padx=(0, 6))
        self._btn(bar, "Who am I / accounts", lambda: self.run_task(self.cf_whoami), row=0, column=1, padx=6)
        ttk.Button(bar, text="Cloudflare dashboard", command=lambda: webbrowser.open("https://dash.cloudflare.com/?to=/:account/workers-and-pages")).grid(row=0, column=2, padx=6)

        ttk.Label(f, text="Account").grid(row=1, column=0, sticky="w", padx=6, pady=4)
        self.cb_account = ttk.Combobox(f, textvariable=self.v_account, state="readonly", values=[])
        self.cb_account.grid(row=1, column=1, sticky="we", padx=6, pady=4)
        self._row(f, 2, "Worker name", self.v_worker_name)
        self._row(f, 3, "Allowed page origins", self.v_origins)
        ttk.Label(f, foreground="#888", wraplength=640, justify="left",
                  text="Comma-separated. Only these sites may use the Worker. localhost:8000 is for testing "
                       "with  python -m http.server 8000.").grid(row=4, column=1, sticky="w", padx=6)
        bar2 = ttk.Frame(f)
        bar2.grid(row=5, column=1, sticky="w", padx=6, pady=10)
        self._btn(bar2, "Deploy Worker + save token", lambda: self.run_task(self.deploy), row=0, column=0, padx=(0, 6))
        self._btn(bar2, "Update token only", lambda: self.run_task(self.put_secret), row=0, column=1, padx=6)
        self._row(f, 6, "Worker address", self.v_worker_url)
        return f

    def cf_login(self):
        self.log("A browser opens: log in to Cloudflare and click Allow.")
        self.wrangler("login")
        self.cf_whoami()

    def cf_whoami(self):
        code, out = self.wrangler("whoami")
        accounts = {}
        for line in out.splitlines():
            m = re.search(r"([0-9a-f]{32})", line)
            if m and "│" in line:
                name = [c.strip() for c in line.split("│") if c.strip()][0]
                accounts[f"{name} ({m.group(1)[:6]}…)"] = m.group(1)
        if code != 0 or "not authenticated" in out.lower():
            raise RuntimeError("Not logged in to Cloudflare. Click 'Log in to Cloudflare'.")

        def ui():
            self.accounts = accounts
            self.cb_account.configure(values=list(accounts))
            if accounts and self.v_account.get() not in accounts:
                self.v_account.set(next(iter(accounts)))
        self.q.put(ui)
        self.log(f"✓ Logged in, {len(accounts)} account(s) found." if accounts else "✓ Logged in.")

    def put_secret(self):
        token = self.need(self.v_token, "Fine-grained token (tab 2)")
        name = self.need(self.v_worker_name, "Worker name")
        self.log(f"$ wrangler secret put GITHUB_TOKEN --name {name}   (token sent via stdin, not shown)")
        code, out = self.wrangler("secret", "put", "GITHUB_TOKEN", "--name", name, stdin_text=token + "\n", quiet=True)
        if code != 0:
            raise RuntimeError("Saving the secret failed:\n" + out[-800:])
        self.log("✓ GITHUB_TOKEN stored as a Worker secret")

    def deploy(self):
        repo = self.need(self.v_repo, "Repository (tab 2)")
        self.need(self.v_token, "Fine-grained token (tab 2)")
        name = self.need(self.v_worker_name, "Worker name")
        origins = ",".join(o.strip().rstrip("/") for o in self.need(self.v_origins, "Allowed origins").split(",") if o.strip())
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", name):
            raise RuntimeError("Worker name: lowercase letters, digits and dashes only.")
        toml_set({"name": name, "GITHUB_REPO": repo, "ALLOWED_ORIGINS": origins})
        self.log("✓ worker/wrangler.toml updated")
        code, out = self.wrangler("deploy")
        if code != 0:
            raise RuntimeError("Deploy failed (see log). Logged in? workers.dev subdomain set in the dashboard?")
        m = re.search(r"https://[A-Za-z0-9.-]+\.workers\.dev", out)
        self.put_secret()
        if m:
            url = m.group(0)
            self.q.put(lambda: self.v_worker_url.set(url))
            self.write_config(url)
        else:
            self.log("! Could not read the Worker address from the output: paste it into 'Worker address' and use tab 4 → Save address.")

    def write_config(self, url):
        CONFIG_JS.write_text(
            "// Written by tools/setup_wizard.py. workerUrl = the go-silent Cloudflare Worker\n"
            "// that starts the YouTube download on GitHub Actions. Empty = no YouTube box.\n"
            "window.GO_SILENT_CONFIG = {\n"
            f"  workerUrl: '{url}'\n"
            "};\n", encoding="utf-8", newline="\n")
        self.log(f"✓ js/config.js → {url}")

    # ---------------- tab 4 ----------------
    def _tab_finish(self, nb):
        f = ttk.Frame(nb)
        f.columnconfigure(1, weight=1)
        self._row(f, 0, "Worker address", self.v_worker_url)
        bar = ttk.Frame(f)
        bar.grid(row=1, column=1, sticky="w", padx=6, pady=6)
        self._btn(bar, "Save address to js/config.js", lambda: self.run_task(lambda: self.write_config(self.need(self.v_worker_url, "Worker address").rstrip("/"))), row=0, column=0, padx=(0, 6))
        self._btn(bar, "Test Worker", lambda: self.run_task(self.test_worker), row=0, column=1, padx=6)
        self._btn(bar, "Set WORKER_URL variable (gh)", lambda: self.run_task(self.set_worker_var), row=0, column=2, padx=6)
        self._row(f, 2, "Test YouTube link", self.v_test_link)
        self._btn(f, "Test a YouTube link (end to end)", lambda: self.run_task(self.test_link), row=3, column=1, sticky="w", padx=6, pady=6)
        ttk.Separator(f).grid(row=4, column=0, columnspan=3, sticky="we", pady=10)
        ttk.Label(f, wraplength=760, justify="left", text=(
            "Last step: commit and push, so GitHub Pages serves the new js/config.js (and the workflow is on GitHub).\n"
            "The button below commits js/config.js, worker/ and .github/workflows/ and pushes the current branch.")
        ).grid(row=5, column=0, columnspan=3, sticky="w", padx=6)
        self._btn(f, "Commit & push setup", self.commit_push, row=6, column=1, sticky="w", padx=6, pady=6)
        return f

    def test_worker(self):
        url = self.need(self.v_worker_url, "Worker address").rstrip("/")
        code, body = self.http(f"{url}/health?deep=1")
        self.log(f"{'✓' if code == 200 else '✗'} {url}/health?deep=1 → HTTP {code} {body.decode('utf-8', 'replace')[:300]}")

    def set_worker_var(self):
        repo = self.need(self.v_repo, "Repository")
        url = self.need(self.v_worker_url, "Worker address").rstrip("/")
        code, _ = self.sh(["gh", "variable", "set", "WORKER_URL", "--repo", repo, "--body", url])
        self.log("✓ WORKER_URL set: the daily run now checks the Worker" if code == 0 else "✗ Failed (is gh logged in?)")

    def test_link(self):
        url = self.need(self.v_worker_url, "Worker address").rstrip("/")
        link = self.need(self.v_test_link, "Test YouTube link")
        code, body = self.http(f"{url}/request", "POST", {"url": link})
        data = json.loads(body or b"{}")
        if code != 200:
            raise RuntimeError(f"/request → HTTP {code}: {data.get('error')}")
        rid = data["id"]
        self.log(f"✓ Workflow started (request {rid}). Waiting for GitHub Actions…")
        t0 = time.time()
        while time.time() - t0 < 20 * 60:
            time.sleep(5)
            code, body = self.http(f"{url}/status/{rid}")
            s = json.loads(body or b"{}")
            if s.get("status") == "done":
                c2, audio = self.http(s["fileUrl"])
                self.log(f"✓ Done in {int(time.time() - t0)} s: \"{s.get('title')}\" → {len(audio) // 1024} KB (HTTP {c2})")
                self.log("Everything works. Commit & push, then try it on the website.")
                return
            if s.get("status") == "error" or code != 200:
                raise RuntimeError(f"Download failed: {s.get('message') or s.get('error')}  "
                                   f"(see https://github.com/{self.v_repo.get()}/actions)")
            self.log(f"  … {s.get('stage', 'pending')} ({int(time.time() - t0)} s)")
        raise RuntimeError("Timed out after 20 minutes.")

    def commit_push(self):
        if not messagebox.askyesno("Commit & push", "Commit js/config.js, worker/ and .github/workflows/ and push to GitHub?"):
            return

        def task():
            self.sh(["git", "add", "js/config.js", "worker", ".github/workflows"])
            code, _ = self.sh(["git", "commit", "-m", "Configure YouTube relay (setup wizard)"])
            if code != 0:
                self.log("(nothing new to commit)")
            code, _ = self.sh(["git", "push"])
            self.log("✓ Pushed. GitHub Pages updates in about a minute." if code == 0 else "✗ Push failed (see log).")
        self.run_task(task)


if __name__ == "__main__":
    Wizard().mainloop()
