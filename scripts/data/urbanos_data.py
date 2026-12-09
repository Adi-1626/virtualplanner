#!/usr/bin/env python3
"""UrbanOS dataset provisioning: download, verify, install, update, roll back, and snapshot.

Standard library only (it runs before any pip install). Everything it knows about data comes from the
git-committed registry in ``data-registry/``:

  registry.json             current release, approved releases, download source (Google Drive folder), tool pins
  releases/<version>.json   immutable manifest of one dataset release: archives (size, SHA-256, MD5) and every
                            file inside them (path, size, SHA-256)
  inventory.json            classification of every dataset the app touches (runtime / feature / research /
                            archival / protected), including what is deliberately NOT distributed
  release-spec.json         maintainer-only: which source files go into which archive

Local layout (URBANOS_HOME, default %LOCALAPPDATA%\\UrbanOS on Windows):

  datasets/releases/<version>/   installed, verified, read-only dataset release (= URBANOS_DATA_DIR)
  datasets/active.json           which installed release is active (+ history, for rollback)
  downloads/<version>/           archive cache; *.part files resume after an interruption
  work/app.db                    YOUR working database (copied once from the seed; never overwritten)
  work/snapshots/                database snapshots (db-snapshot, automatic backups before any restore)
  cache/                         overpass cache, render cache (disposable)
  logs/                          backend log
  auth/rclone.conf               your Google Drive sign-in token (never inside the repository)
  tools/rclone/                  pinned rclone, downloaded and SHA-256 checked

Commands (run ``python scripts/data/urbanos_data.py <command> -h`` for options):
  provision   first-time install of the current release + working DB + .env      (Setup UrbanOS.bat)
  update      install the release named in registry.json and switch to it        (Update UrbanOS Data.bat)
  rollback    switch back to a previously installed release
  check       fast preflight used by Start UrbanOS.bat (presence, sizes, DB opens, no hashing)
  verify      full verification: SHA-256 of every file, database integrity, optional live API checks
  status      what is installed and active
  auth        sign in to Google Drive (rclone, read-only scope)
  set-token   store your Cesium ion token in frontend/.env (input hidden)
  db-snapshot / db-restore / adopt-seed   working-database snapshots and safe restores
  build-release / approve / upload / verify-remote   maintainer release tooling
"""
from __future__ import annotations

import argparse
import configparser
import contextlib
import datetime as _dt
import getpass
import hashlib
import json
import os
import platform
import re
import shutil
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from typing import Callable, Iterable, Optional

TOOL_VERSION = "1.0.0"
REPO = Path(__file__).resolve().parents[2]
REGISTRY_DIR = REPO / "data-registry"
CHUNK = 1024 * 1024
ENV_BEGIN = "# >>> UrbanOS data environment (managed by scripts/data/urbanos_data.py; edits inside this block are replaced)"
ENV_END = "# <<< UrbanOS data environment"
# Runtime files that come with the git clone; the backend cannot serve the app without them.
REPO_RUNTIME_FILES = [
    ("backend/data/validation_records/official_validation_record.json", "backend start (read at import time by observed/traffic_validation.py)"),
    ("backend/data/estimated_traffic/pune_estimated_traffic_v1.json", "estimated traffic layer, registry seeding"),
    ("backend/data/observed_counts/pune_west_2026.json", "observed counts"),
    ("backend/data/observed_screenlines/pune_cmp2008_river.json", "screen-line checks"),
    ("backend/data/network_corrections/pune_west_v1.json", "OSM network corrections overlay"),
    ("backend/data/diurnal/pune_hourly_profile_v1.json", "hour-of-day demand profile"),
]
# What each archive enables (for messages when something is missing).
ASSET_FEATURES = {
    "core-db-osm": "application database seed, roads/signals/buildings/metro (OSM index), feasibility layers",
    "infra-index": "Explore municipal layers, merged buildings, underground screening, census wards",
    "trees-index": "Environment tree census layer",
    "terrain-environment": "terrain (DEM), subsurface evidence, environment rasters, air quality and rainfall",
    "synthetic-demand": "synthetic travel demand",
}


class UrbanOSDataError(Exception):
    """An error with a message meant for a teammate, plus an optional remedy line."""

    def __init__(self, message: str, remedy: str = "", code: int = 2):
        super().__init__(message)
        self.remedy = remedy
        self.code = code


class SourceError(UrbanOSDataError):
    def __init__(self, kind: str, message: str, remedy: str = ""):
        super().__init__(message, remedy)
        self.kind = kind  # missing | permission | auth | config | transient


# ----------------------------------------------------------------------------------------------- helpers
def log(msg: str = "") -> None:
    print(msg, flush=True)


def warn(msg: str) -> None:
    print(f"WARNING: {msg}", flush=True)


def now_iso() -> str:
    return _dt.datetime.now(_dt.timezone.utc).astimezone().isoformat(timespec="seconds")


def human(n: float) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if abs(n) < 1000 or unit == "GB":
            return f"{n:,.0f} {unit}" if unit == "B" else f"{n:,.1f} {unit}"
        n /= 1000.0
    return f"{n:.1f} GB"


def sha256_file(path: Path, progress: Optional[Callable[[int], None]] = None) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            b = f.read(CHUNK)
            if not b:
                break
            h.update(b)
            if progress:
                progress(len(b))
    return h.hexdigest()


def hashes_file(path: Path) -> tuple[str, str]:
    s, m = hashlib.sha256(), hashlib.md5()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(CHUNK), b""):
            s.update(b)
            m.update(b)
    return s.hexdigest(), m.hexdigest()


def read_json(path: Path) -> dict:
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def write_json(path: Path, doc: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(doc, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def fwd(p: Path | str) -> str:
    """Forward-slash absolute path: safe unquoted in .env files on Windows and POSIX."""
    return str(Path(p).resolve()).replace("\\", "/")


def make_readonly(path: Path) -> None:
    with contextlib.suppress(OSError):
        os.chmod(path, stat.S_IREAD | stat.S_IRGRP | stat.S_IROTH)


def make_writable(path: Path) -> None:
    with contextlib.suppress(OSError):
        os.chmod(path, stat.S_IREAD | stat.S_IWRITE)


class Progress:
    """Single-line progress indicator: bytes, percent, rate, ETA."""

    def __init__(self, label: str, total: int, done: int = 0, enabled: Optional[bool] = None):
        self.label, self.total, self.done = label, max(total, 1), done
        self.start_done, self.t0, self.last = done, time.monotonic(), 0.0
        self.enabled = sys.stdout.isatty() if enabled is None else enabled
        self.last_pct = -1

    def update(self, n: int) -> None:
        self.done += n
        t = time.monotonic()
        if t - self.last < 0.5 and self.done < self.total:
            return
        self.last = t
        pct = int(self.done * 100 / self.total)
        rate = (self.done - self.start_done) / max(t - self.t0, 1e-6)
        eta = (self.total - self.done) / rate if rate > 0 else 0
        line = f"  {self.label}: {human(self.done)} / {human(self.total)}  {pct:3d}%  {human(rate)}/s  ETA {int(eta // 60)}:{int(eta % 60):02d}"
        if self.enabled:
            print("\r" + line.ljust(100), end="", flush=True)
        elif pct // 10 != self.last_pct // 10:  # logs / redirected output: one line per 10 %
            print(line, flush=True)
        self.last_pct = pct

    def finish(self) -> None:
        if self.enabled:
            print("", flush=True)


# ----------------------------------------------------------------------------------------------- registry
def load_registry() -> dict:
    p = REGISTRY_DIR / "registry.json"
    if not p.is_file():
        raise UrbanOSDataError(f"{p} is missing.", "Pull the latest code (git pull); the data registry lives in git.")
    return read_json(p)


def manifest_path(version: str) -> Path:
    return REGISTRY_DIR / "releases" / f"{version}.json"


def load_manifest(version: str) -> dict:
    p = manifest_path(version)
    if not p.is_file():
        raise UrbanOSDataError(f"Release manifest {p.relative_to(REPO)} is missing.",
                               "Pull the latest code (git pull). If you are the maintainer, run build-release first.")
    doc = read_json(p)
    if doc.get("release") != version:
        raise UrbanOSDataError(f"{p.name} names release {doc.get('release')!r}, expected {version!r}.")
    return doc


def release_entry(reg: dict, version: str) -> dict:
    for r in reg.get("releases", []):
        if r.get("version") == version:
            return r
    raise UrbanOSDataError(f"Release {version!r} is not listed in data-registry/registry.json.",
                           "Use a version listed there (python scripts/data/urbanos_data.py status), or git pull.")


def current_release(reg: dict) -> str:
    v = reg.get("current_release")
    if not v:
        raise UrbanOSDataError("data-registry/registry.json does not name a current_release yet.",
                               "The maintainer has not published a dataset release. Pull the latest code, or ask the maintainer.")
    return v


def manifest_digest(version: str) -> str:
    return sha256_file(manifest_path(version))


# ----------------------------------------------------------------------------------------------- local home
def read_dotenv(path: Path) -> dict:
    out: dict[str, str] = {}
    if not path.is_file():
        return out
    for line in path.read_text(encoding="utf-8-sig", errors="replace").splitlines():
        s = line.strip()
        if not s or s.startswith("#") or "=" not in s:
            continue
        k, v = s.split("=", 1)
        v = v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
            v = v[1:-1]
        out[k.strip()] = v
    return out


def default_home() -> Path:
    if os.environ.get("URBANOS_HOME"):
        return Path(os.environ["URBANOS_HOME"])
    env_home = read_dotenv(REPO / ".env").get("URBANOS_HOME")
    if env_home:
        return Path(env_home)
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / "UrbanOS"
    return Path(os.environ.get("XDG_DATA_HOME", str(Path.home() / ".local" / "share"))) / "urbanos"


class Home:
    def __init__(self, root: Path):
        self.root = Path(root).resolve()
        self.releases = self.root / "datasets" / "releases"
        self.active_file = self.root / "datasets" / "active.json"
        self.downloads = self.root / "downloads"
        self.work = self.root / "work"
        self.working_db = self.work / "app.db"
        self.origin_file = self.work / "app.db.origin.json"
        self.snapshots = self.work / "snapshots"
        self.feas_files = self.work / "feasibility_files"
        self.cache = self.root / "cache"
        self.logs = self.root / "logs"
        self.auth = self.root / "auth"
        self.oauth_file = self.auth / "gdrive-oauth.json"
        self.tools = self.root / "tools"
        self.config_file = self.root / "config.json"

    def ensure_dirs(self) -> None:
        for d in (self.releases, self.downloads, self.work, self.snapshots, self.feas_files, self.cache,
                  self.cache / "render", self.logs, self.auth, self.tools):
            d.mkdir(parents=True, exist_ok=True)

    def release_dir(self, version: str) -> Path:
        return self.releases / version

    def active(self) -> dict:
        return read_json(self.active_file) if self.active_file.is_file() else {}

    def set_active(self, version: str) -> None:
        a = self.active()
        hist = [h for h in a.get("history", []) if h.get("release") != version]
        if a.get("release") and a.get("release") != version:
            hist.insert(0, {"release": a["release"], "until": now_iso()})
        write_json(self.active_file, {"release": version, "activated": now_iso(), "history": hist[:20]})

    def installed(self) -> list[str]:
        if not self.releases.is_dir():
            return []
        return sorted(p.name for p in self.releases.iterdir() if p.is_dir() and (p / ".installed.json").is_file())

    def config(self) -> dict:
        return read_json(self.config_file) if self.config_file.is_file() else {}

    def save_config(self, **kw) -> None:
        c = self.config()
        c.update({k: v for k, v in kw.items() if v is not None})
        write_json(self.config_file, c)


# ----------------------------------------------------------------------------------------------- sources
class FolderSource:
    """A local or mounted folder containing either:
    - <root>/<version>/<archive> (releases folder, Google Drive for desktop, or USB disk),
    - <root>/releases/<version>/<archive> (downloaded UrbanOS-Data root folder), or
    - <root>/<archive> (single extracted release folder such as 2026.12.0/)."""

    def __init__(self, root: Path):
        self.root = Path(root)
        self.label = f"folder {self.root}"

    def _path(self, rel: str) -> Path:
        rel_path = Path(rel)
        cands = [self.root / rel, self.root / "releases" / rel]
        if len(rel_path.parts) > 1:
            cands.append(self.root / rel_path.name)
        for p in cands:
            if p.is_file():
                return p
        return cands[0]

    def size(self, rel: str) -> int:
        p = self._path(rel)
        if not self.root.is_dir():
            raise SourceError("config", f"Data source folder {self.root} does not exist.",
                              "Check the path given with --source folder:<path>.")
        if not p.is_file():
            raise SourceError("missing", f"{rel} is not in {self.root}.",
                              "Check that you selected the downloaded release folder (e.g. containing 2026.12.0 or urbanos-data-*.zip), or switch to Google Drive (-Source gdrive).")
        return p.stat().st_size

    @contextlib.contextmanager
    def open_stream(self, rel: str, offset: int):
        f = open(self._path(rel), "rb")
        try:
            f.seek(offset)
            yield f
        finally:
            f.close()


def classify_rclone_error(stderr: str) -> tuple[str, str, str]:
    s = stderr.lower()
    if "didn't find section in config file" in s or "config file \"" in s and "not found" in s:
        return ("auth", "You are not signed in to Google Drive on this PC yet.",
                "Run Setup UrbanOS.bat again (or: python scripts/data/urbanos_data.py auth) and sign in with the Google account the folder was shared with.")
    if "rate_limit_exceeded" in s:
        return ("auth", "Google OAuth hit rate_limit_exceeded (shared rclone OAuth client limit).",
                "Configure a dedicated UrbanOS Google OAuth client (python scripts/data/urbanos_data.py set-oauth) OR choose an already downloaded local folder (--source folder:<path>).")
    if any(k in s for k in ("invalid_grant", "couldn't fetch token", "token expired", "oauth2: cannot fetch token", "unauthorized_client", "invalid_client", "deleted_client", "access_denied")):
        return ("auth", "Your Google Drive sign-in failed, expired, or was revoked.",
                "Sign in again (python scripts/data/urbanos_data.py auth --reset), configure a dedicated UrbanOS OAuth client (set-oauth), or use a downloaded local folder (--source folder:<path>).")
    if any(k in s for k in ("ratelimitexceeded", "userratelimitexceeded", "too many requests", "error 429", "backenderror", "error 500", "error 502", "error 503", "connection reset", "timeout", "i/o timeout", "no such host", "eof")):
        return ("transient", "Temporary Google Drive / network problem.", "Retrying.")
    if any(k in s for k in ("insufficientfilepermissions", "insufficient permissions", "error 403", "forbidden", "the user does not have sufficient permissions")):
        return ("permission", "Your Google account cannot read the UrbanOS data folder.",
                "Ask the maintainer to share the 'UrbanOS-Data' Drive folder with the Google account you signed in with (Viewer is enough), then re-run. Signed in with the wrong account? run: python scripts/data/urbanos_data.py auth --reset")
    if any(k in s for k in ("directory not found", "object not found", "file not found", "error 404", "notfound")):
        return ("missing", "The file is not in the shared Drive folder (or the folder is not shared with you).",
                "Check that the maintainer uploaded this release to Drive and shared the folder with your account; Drive reports 'not found' for folders you cannot see.")
    return ("transient", "rclone failed.", "Retrying.")


class RcloneSource:
    """Google Drive through rclone: the folder is addressed by ID (root_folder_id) so it works for folders that
    are 'Shared with me'. Downloads stream through `rclone cat --offset`, which makes them resumable."""

    def __init__(self, rclone: Path, config: Path, remote: str, base: str):
        self.rclone, self.config, self.remote, self.base = str(rclone), str(config), remote, base.strip("/")
        self.label = f"Google Drive ({remote})"

    def _target(self, rel: str) -> str:
        path = f"{self.base}/{rel}" if self.base else rel
        return f"{self.remote}:{path}"

    def _run(self, args: list[str], timeout: int = 120) -> subprocess.CompletedProcess:
        return subprocess.run([self.rclone, "--config", self.config, *args], capture_output=True, text=True, timeout=timeout)

    def size(self, rel: str) -> int:
        last = ""
        for attempt in range(5):
            try:
                r = self._run(["lsjson", "--stat", "--no-mimetype", self._target(rel), "--low-level-retries", "5"])
            except subprocess.TimeoutExpired:
                last = "timeout"
                time.sleep(2 ** attempt)
                continue
            if r.returncode == 0:
                try:
                    return int(json.loads(r.stdout)["Size"])
                except (ValueError, KeyError) as e:
                    raise SourceError("transient", f"Unexpected rclone output for {rel}: {e}")
            kind, msg, remedy = classify_rclone_error(r.stderr)
            last = r.stderr.strip().splitlines()[-1] if r.stderr.strip() else ""
            if kind != "transient":
                raise SourceError(kind, f"{msg} ({rel})", remedy)
            time.sleep(2 ** attempt)
        raise SourceError("transient", f"Could not reach Google Drive for {rel}: {last}", "Check the internet connection and run the script again; finished files are kept.")

    @contextlib.contextmanager
    def open_stream(self, rel: str, offset: int):
        args = [self.rclone, "--config", self.config, "cat", "--low-level-retries", "10", "--retries", "1"]
        if offset:
            args += ["--offset", str(offset)]
        args.append(self._target(rel))
        err = tempfile.TemporaryFile()
        proc = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=err)
        try:
            yield proc.stdout
        finally:
            with contextlib.suppress(Exception):
                proc.stdout.close()
            if proc.poll() is None:
                proc.terminate()
            rc = proc.wait()
            err.seek(0)
            stderr = err.read().decode("utf-8", "replace")
            err.close()
            if rc not in (0, None) and stderr.strip():
                kind, msg, remedy = classify_rclone_error(stderr)
                raise SourceError(kind, f"{msg} ({rel}): {stderr.strip().splitlines()[-1]}", remedy)


def find_rclone(home: Home, download: bool) -> Path:
    exe = "rclone.exe" if os.name == "nt" else "rclone"
    local = home.tools / "rclone" / exe
    if local.is_file():
        return local
    on_path = shutil.which("rclone")
    if on_path:
        return Path(on_path)
    if not download:
        raise UrbanOSDataError("rclone (used to download from Google Drive) is not installed.",
                               "Run Setup UrbanOS.bat, which installs a verified copy.")
    return install_rclone(home)


def http_download(url: str, dest: Path, expected_bytes: int, expected_sha: str, label: str) -> None:
    part = dest.with_name(dest.name + ".part")
    dest.parent.mkdir(parents=True, exist_ok=True)
    for attempt in range(6):
        have = part.stat().st_size if part.exists() else 0
        if have > expected_bytes:
            part.unlink()
            have = 0
        if have < expected_bytes:
            req = urllib.request.Request(url, headers={"User-Agent": f"urbanos-setup/{TOOL_VERSION}", **({"Range": f"bytes={have}-"} if have else {})})
            try:
                with urllib.request.urlopen(req, timeout=60) as r:
                    if have and r.status != 206:  # server ignored the range: start again
                        have = 0
                        part.unlink(missing_ok=True)
                    prog = Progress(label, expected_bytes, have)
                    with open(part, "ab") as f:
                        for b in iter(lambda: r.read(CHUNK), b""):
                            f.write(b)
                            prog.update(len(b))
                    prog.finish()
            except (urllib.error.URLError, OSError, TimeoutError) as e:
                warn(f"download interrupted ({e}); retrying in {2 ** attempt} s")
                time.sleep(2 ** attempt)
                continue
        if part.stat().st_size == expected_bytes:
            got = sha256_file(part)
            if got != expected_sha:
                part.unlink()
                raise UrbanOSDataError(f"{label}: SHA-256 mismatch (got {got}, expected {expected_sha}). The download was discarded.",
                                       "Run setup again. If it repeats, tell the maintainer (the pinned tool version may have changed upstream).")
            os.replace(part, dest)
            return
    raise UrbanOSDataError(f"Could not download {url}.", "Check the internet connection and run setup again.")


def install_rclone(home: Home) -> Path:
    reg = load_registry()
    pin = reg["tools"]["rclone"]
    arch = platform.machine().lower()
    key = "windows-amd64" if os.name == "nt" and arch in ("amd64", "x86_64") else None
    if not key or key not in pin:
        raise UrbanOSDataError(f"No pinned rclone build for {platform.system()} {arch}.",
                               "Install rclone yourself (https://rclone.org/install/) so that 'rclone' is on PATH, then re-run.")
    meta = pin[key]
    zpath = home.downloads / "tools" / Path(meta["url"]).name
    log(f"Installing rclone {pin['version']} (official build, SHA-256 checked) ...")
    if not (zpath.is_file() and zpath.stat().st_size == meta["bytes"] and sha256_file(zpath) == meta["sha256"]):
        http_download(meta["url"], zpath, meta["bytes"], meta["sha256"], "rclone")
    out = home.tools / "rclone"
    out.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zpath) as z:
        with z.open(meta["member"]) as src, open(out / "rclone.exe", "wb") as dst:
            shutil.copyfileobj(src, dst)
    return out / "rclone.exe"


def rclone_conf(home: Home) -> Path:
    return home.auth / "rclone.conf"


def parse_oauth_client_json(doc: dict) -> Optional[tuple[str, str]]:
    """Extract (client_id, client_secret) from either flat JSON or Google Cloud Console client_secret_*.json."""
    if not isinstance(doc, dict):
        return None
    node = doc.get("installed") or doc.get("web") or doc
    if not isinstance(node, dict):
        return None
    cid = str(node.get("client_id") or "").strip()
    csec = str(node.get("client_secret") or "").strip()
    if cid and csec:
        return (cid, csec)
    return None


def load_gdrive_oauth(home: Home) -> Optional[tuple[str, str]]:
    """Resolve dedicated Google OAuth client credentials from env, gitignored .env, or %LOCALAPPDATA%/UrbanOS/auth/gdrive-oauth.json."""
    dotenv = read_dotenv(REPO / ".env")
    for id_key, sec_key in (
        ("URBANOS_GDRIVE_CLIENT_ID", "URBANOS_GDRIVE_CLIENT_SECRET"),
        ("RCLONE_DRIVE_CLIENT_ID", "RCLONE_DRIVE_CLIENT_SECRET"),
    ):
        cid = (os.environ.get(id_key) or dotenv.get(id_key) or "").strip()
        csec = (os.environ.get(sec_key) or dotenv.get(sec_key) or "").strip()
        if cid and csec:
            return (cid, csec)
    if home.oauth_file.is_file():
        try:
            return parse_oauth_client_json(read_json(home.oauth_file))
        except (OSError, json.JSONDecodeError):
            return None
    return None


def save_gdrive_oauth(home: Home, client_id: str, client_secret: str) -> Path:
    cid, csec = client_id.strip(), client_secret.strip()
    if not cid or not csec:
        raise UrbanOSDataError("Both Google OAuth Client ID and Client Secret are required.")
    home.ensure_dirs()
    write_json(home.oauth_file, {"client_id": cid, "client_secret": csec, "updated": now_iso()})
    with contextlib.suppress(OSError):
        os.chmod(home.oauth_file, stat.S_IREAD | stat.S_IWRITE)
    return home.oauth_file


def rclone_remote_client_id(conf: Path, name: str) -> str:
    if not conf.is_file():
        return ""
    cp = configparser.RawConfigParser()
    try:
        cp.read(conf, encoding="utf-8")
        return (cp.get(name, "client_id", fallback="") or "").strip()
    except configparser.Error:
        return ""


def drive_source_cfg(reg: dict) -> dict:
    cfg = dict(reg.get("sources", {}).get("gdrive", {}))
    if os.environ.get("URBANOS_DRIVE_FOLDER_ID"):
        cfg["folder_id"] = os.environ["URBANOS_DRIVE_FOLDER_ID"]
    return cfg


def rclone_remote_configured(rclone: Path, conf: Path, name: str) -> bool:
    if not conf.is_file():
        return False
    r = subprocess.run([str(rclone), "--config", str(conf), "listremotes"], capture_output=True, text=True)
    return f"{name}:" in r.stdout.split()


def make_source(home: Home, spec: Optional[str], *, interactive_auth: bool = False):
    """spec: None (config / registry default) | 'gdrive' | 'folder:<path>' | 'rclone:<remote>:<path>'."""
    spec = spec or os.environ.get("URBANOS_DATA_SOURCE") or home.config().get("source") or "gdrive"
    if spec.startswith("folder:"):
        return FolderSource(Path(spec[len("folder:"):]))
    if spec.startswith("rclone:"):
        remote, _, base = spec[len("rclone:"):].partition(":")
        return RcloneSource(find_rclone(home, download=True), rclone_conf(home), remote, base)
    if spec != "gdrive":
        raise UrbanOSDataError(f"Unknown data source {spec!r}.", "Use gdrive, folder:<path> or rclone:<remote>:<path>.")
    reg = load_registry()
    cfg = drive_source_cfg(reg)
    if not cfg.get("folder_id"):
        raise UrbanOSDataError("The Google Drive folder ID is not set in data-registry/registry.json (sources.gdrive.folder_id).",
                               "Maintainer step (see TEAM_SETUP_GUIDE.md, 'Maintainer: publishing a dataset release'). Until then a teammate can use --source folder:<path> with a copy of the release folder.")
    rclone = find_rclone(home, download=True)
    conf = rclone_conf(home)
    if not rclone_remote_configured(rclone, conf, cfg["remote_name"]):
        if not interactive_auth:
            raise SourceError("auth", "You are not signed in to Google Drive on this PC yet.",
                              "Run: python scripts/data/urbanos_data.py auth   (Setup UrbanOS.bat does this for you)")
        drive_auth(home, reset=False)
    return RcloneSource(rclone, conf, cfg["remote_name"], cfg.get("releases_path", "releases"))


def drive_auth(home: Home, reset: bool) -> None:
    reg = load_registry()
    cfg = drive_source_cfg(reg)
    if not cfg.get("folder_id"):
        raise UrbanOSDataError("The Google Drive folder ID is not set in data-registry/registry.json (sources.gdrive.folder_id).",
                               "Maintainer step: put the shared folder's ID there and merge it; teammates then git pull.")
    home.ensure_dirs()
    rclone = find_rclone(home, download=True)
    conf = rclone_conf(home)
    name = cfg["remote_name"]
    oauth = load_gdrive_oauth(home)
    existing_cid = rclone_remote_client_id(conf, name)
    if oauth and rclone_remote_configured(rclone, conf, name) and existing_cid != oauth[0]:
        log("Dedicated UrbanOS Google OAuth client is configured; refreshing Google Drive sign-in to use it.")
        reset = True
    if reset and conf.is_file():
        bak = conf.with_name(f"rclone.conf.old-{time.strftime('%Y%m%d-%H%M%S')}")
        os.replace(conf, bak)
        log(f"Previous sign-in moved aside to {bak.name}.")
    if not rclone_remote_configured(rclone, conf, name):
        log("")
        if oauth:
            log(f"Using dedicated UrbanOS Google OAuth client ({oauth[0][:24]}...).")
        else:
            log("Using rclone default Google OAuth client.")
            log("If Google shows 'Error 403: rate_limit_exceeded', close the tab and choose either:")
            log("  - dedicated UrbanOS OAuth client (set-oauth), or")
            log("  - an already downloaded data folder on this PC.")
        log("A browser window will open. Sign in with YOUR Google account (the one the UrbanOS-Data folder")
        log("was shared with) and press Allow. UrbanOS asks for READ-ONLY access to your Drive.")
        log("The sign-in token is stored only on this PC, in " + str(conf))
        log("")
        args = [str(rclone), "--config", str(conf), "config", "create", name, "drive",
                f"scope={cfg.get('scope', 'drive.readonly')}", f"root_folder_id={cfg['folder_id']}"]
        if oauth:
            args += [f"client_id={oauth[0]}", f"client_secret={oauth[1]}"]
        r = subprocess.run(args)
        if r.returncode != 0 or not rclone_remote_configured(rclone, conf, name):
            raise SourceError("auth", "Google Drive sign-in did not complete.",
                              "Retry sign-in, configure a dedicated UrbanOS OAuth client (set-oauth), or choose an already downloaded data folder.")
    with contextlib.suppress(OSError):
        os.chmod(conf, stat.S_IREAD | stat.S_IWRITE)
    # access test: list the releases folder
    r = subprocess.run([str(rclone), "--config", str(conf), "lsjson", "--dirs-only", f"{name}:{cfg.get('releases_path', 'releases')}"],
                       capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        kind, msg, remedy = classify_rclone_error(r.stderr)
        raise SourceError(kind if kind != "transient" else "permission", msg, remedy)
    found = [d["Name"] for d in json.loads(r.stdout or "[]")]
    log(f"Google Drive access OK. Releases visible in the shared folder: {', '.join(found) or '(none yet)'}")


# ----------------------------------------------------------------------------------------------- download
def fetch(source, rel: str, dest: Path, expected_bytes: int, expected_sha: str, label: str, attempts: int = 8) -> None:
    """Resumable download with retries, size check and SHA-256 check. Leaves `dest` only if fully verified."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.is_file() and dest.stat().st_size == expected_bytes:
        log(f"  {label}: already downloaded, verifying ...")
        if sha256_file(dest) == expected_sha:
            return
        warn(f"{label}: cached archive failed SHA-256; downloading again")
        bad = dest.with_name(dest.name + f".bad-{int(time.time())}")
        os.replace(dest, bad)
    remote_size = source.size(rel)
    if remote_size != expected_bytes:
        raise SourceError("missing", f"{rel} on {source.label} has {remote_size:,} bytes but the manifest expects {expected_bytes:,}.",
                          "The file in the shared folder does not match the approved release (it may still be uploading, or was replaced). Tell the maintainer; approved files must never be replaced.")
    part = dest.with_name(dest.name + ".part")
    full_redownloads = 0
    attempt = 0
    while True:
        have = part.stat().st_size if part.exists() else 0
        if have > expected_bytes:
            part.unlink()
            have = 0
        if have < expected_bytes:
            if have:
                log(f"  {label}: resuming at {human(have)}")
            prog = Progress(label, expected_bytes, have)
            try:
                with source.open_stream(rel, have) as stream, open(part, "ab") as out:
                    for b in iter(lambda: stream.read(CHUNK), b""):
                        out.write(b)
                        prog.update(len(b))
                        if out.tell() > expected_bytes:
                            break
                prog.finish()
            except SourceError as e:
                prog.finish()
                if e.kind != "transient":
                    raise
                attempt += 1
                if attempt >= attempts:
                    raise SourceError("transient", f"{label}: giving up after {attempts} attempts: {e}",
                                      "Run the same script again later: the partial download is kept and will resume.")
                wait = min(60, 2 ** attempt)
                warn(f"{label}: {e} - retrying in {wait} s ({attempt}/{attempts})")
                time.sleep(wait)
                continue
            except OSError as e:
                prog.finish()
                attempt += 1
                if attempt >= attempts:
                    raise UrbanOSDataError(f"{label}: {e}", "Check free disk space and run the script again; the partial download is kept.")
                time.sleep(min(60, 2 ** attempt))
                continue
        size = part.stat().st_size
        if size != expected_bytes:
            attempt += 1
            if attempt >= attempts:
                raise SourceError("transient", f"{label}: stream ended at {size:,} of {expected_bytes:,} bytes.",
                                  "Run the script again; the download resumes.")
            continue
        log(f"  {label}: verifying SHA-256 ...")
        got = sha256_file(part)
        if got == expected_sha:
            os.replace(part, dest)
            return
        full_redownloads += 1
        bad = part.with_name(part.name + f".bad-{int(time.time())}")
        os.replace(part, bad)
        if full_redownloads >= 2:
            raise UrbanOSDataError(f"{label}: SHA-256 mismatch twice (got {got}, expected {expected_sha}).",
                                   f"The file on {source.label} differs from the approved release manifest. Do not use it; tell the maintainer. Kept for inspection: {bad}")
        warn(f"{label}: SHA-256 mismatch; discarding and downloading again")


# ----------------------------------------------------------------------------------------------- install
def assets_for(manifest: dict, profile: str) -> list[dict]:
    out = [a for a in manifest["assets"] if profile == "research" or a.get("profile", "complete") == "complete"]
    if not out:
        raise UrbanOSDataError(f"Release {manifest['release']} has no assets for profile {profile!r}.")
    return out


def safe_member_target(root: Path, name: str) -> Path:
    if name.startswith(("/", "\\")) or ":" in name or ".." in Path(name).parts:
        raise UrbanOSDataError(f"Refusing unsafe path in archive: {name!r}")
    target = (root / name).resolve()
    if root.resolve() not in target.parents:
        raise UrbanOSDataError(f"Refusing path outside the data folder: {name!r}")
    return target


def extract_asset(archive: Path, asset: dict, staging: Path) -> None:
    wanted = {f["path"]: f for f in asset["files"]}
    with zipfile.ZipFile(archive) as z:
        names = [i.filename for i in z.infolist() if not i.is_dir()]
        extra = sorted(set(names) - set(wanted))
        missing = sorted(set(wanted) - set(names))
        if extra or missing:
            raise UrbanOSDataError(f"{archive.name} does not match the manifest (unexpected: {extra[:5]}, missing: {missing[:5]}).",
                                   "The archive in the shared folder is not the approved one. Tell the maintainer.")
        total = sum(f["bytes"] for f in asset["files"])
        prog = Progress(f"extract {asset['name']}", total)
        for name in names:
            target = safe_member_target(staging, name)
            target.parent.mkdir(parents=True, exist_ok=True)
            h = hashlib.sha256()
            with z.open(name) as src, open(target, "wb") as dst:
                for b in iter(lambda: src.read(CHUNK), b""):
                    dst.write(b)
                    h.update(b)
                    prog.update(len(b))
            f = wanted[name]
            if target.stat().st_size != f["bytes"] or h.hexdigest() != f["sha256"]:
                raise UrbanOSDataError(f"{name}: extracted file does not match the manifest (size/SHA-256).",
                                       "Delete the downloads folder for this release and run the script again.")
        prog.finish()


def link_or_copy(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)
        make_writable(dst)


def installed_meta(home: Home, version: str) -> dict:
    p = home.release_dir(version) / ".installed.json"
    return read_json(p) if p.is_file() else {}


def find_reusable(home: Home, asset: dict, exclude: str) -> Optional[Path]:
    """An installed release that already holds this exact archive content (same archive SHA-256)."""
    for v in home.installed():
        if v == exclude:
            continue
        if installed_meta(home, v).get("assets", {}).get(asset["name"]) == asset["sha256"]:
            return home.release_dir(v)
    return None


def check_release_files(root: Path, files: Iterable[dict], deep: bool, label: str = "verify") -> list[str]:
    problems = []
    files = list(files)
    prog = Progress(label, sum(f["bytes"] for f in files)) if deep else None
    for f in files:
        p = root / f["path"]
        if not p.is_file():
            problems.append(f"MISSING  {f['path']}")
            continue
        if p.stat().st_size != f["bytes"]:
            problems.append(f"SIZE     {f['path']} ({p.stat().st_size:,} != {f['bytes']:,})")
            continue
        if deep:
            got = sha256_file(p, prog.update)
            if got != f["sha256"]:
                problems.append(f"SHA-256  {f['path']}")
    if prog:
        prog.finish()
    return problems


def install_release(home: Home, version: str, source_spec: Optional[str], profile: str = "complete",
                    keep_archives: bool = False, repair: bool = False, interactive_auth: bool = False) -> bool:
    """Install `version` into datasets/releases/<version>. Returns True if something was installed.
    Installed releases are immutable: an existing directory is verified, never overwritten."""
    manifest = load_manifest(version)
    mdigest = manifest_digest(version)
    assets = assets_for(manifest, profile)
    target = home.release_dir(version)
    if target.exists():
        meta = installed_meta(home, version)
        if meta and meta.get("manifest_sha256") != mdigest:
            raise UrbanOSDataError(
                f"Release {version} is installed, but data-registry/releases/{version}.json has changed since then.",
                "Approved releases are immutable: a changed dataset must be published as a NEW version. Ask the maintainer; nothing was overwritten.")
        files = [f for a in assets for f in a["files"]]
        missing_assets = [a["name"] for a in assets if a["name"] not in meta.get("assets", {})]
        problems = check_release_files(target, files, deep=False) if meta else ["not marked as installed"]
        if meta and not problems and not missing_assets:
            log(f"Release {version} is already installed ({target}).")
            return False
        if not repair and not missing_assets:
            raise UrbanOSDataError(f"Installed release {version} is damaged: " + "; ".join(problems[:5]),
                                   "Run Update UrbanOS Data.bat -Repair (the damaged copy is moved aside, not deleted).")
        q = home.releases / ".quarantine" / f"{version}-{time.strftime('%Y%m%d-%H%M%S')}"
        q.parent.mkdir(parents=True, exist_ok=True)
        os.replace(target, q)
        log(f"Moved the previous copy of {version} aside to {q}.")

    total = sum(a["bytes"] for a in assets)
    unpacked = sum(f["bytes"] for a in assets for f in a["files"])
    log(f"Installing dataset release {version} ({len(assets)} archives, {human(total)} download, {human(unpacked)} on disk) ...")
    free = shutil.disk_usage(home.root).free
    if free < unpacked + total + 200_000_000:
        raise UrbanOSDataError(f"Not enough free disk space in {home.root}: {human(free)} free, about {human(unpacked + total)} needed.",
                               "Free some space, or choose another location with -DataHome <folder>.")
    staging = home.releases / f".staging-{version}"
    if staging.exists():
        shutil.rmtree(staging, onerror=lambda f, p, e: (make_writable(Path(p)), f(p)))
    staging.mkdir(parents=True)
    source = None
    done_assets: dict[str, str] = {}
    for a in assets:
        reuse = find_reusable(home, a, exclude=version)
        if reuse:
            log(f"  {a['name']}: unchanged since release {reuse.name}; reusing the installed files")
            for f in a["files"]:
                link_or_copy(reuse / f["path"], staging / f["path"])
            probs = check_release_files(staging, a["files"], deep=True, label=f"verify {a['name']}")
            if not probs:
                done_assets[a["name"]] = a["sha256"]
                continue
            warn(f"{a['name']}: reused files failed verification ({probs[0]}); downloading instead")
            for f in a["files"]:
                with contextlib.suppress(OSError):
                    (staging / f["path"]).unlink()
        if source is None:
            source = make_source(home, source_spec, interactive_auth=interactive_auth)
            log(f"  source: {source.label}")
        archive = home.downloads / version / a["file"]
        fetch(source, f"{version}/{a['file']}", archive, a["bytes"], a["sha256"], a["file"])
        extract_asset(archive, a, staging)
        done_assets[a["name"]] = a["sha256"]
    for a in assets:
        for f in a["files"]:
            make_readonly(staging / f["path"])
    write_json(staging / ".installed.json", {
        "release": version, "profile": profile, "manifest_sha256": mdigest, "installed_at": now_iso(),
        "tool_version": TOOL_VERSION, "assets": done_assets})
    os.replace(staging, target)
    if not keep_archives:
        for a in assets:
            with contextlib.suppress(OSError):
                (home.downloads / version / a["file"]).unlink()
        with contextlib.suppress(OSError):
            (home.downloads / version).rmdir()
    log(f"Release {version} installed and verified: {target}")
    return True


# ----------------------------------------------------------------------------------------------- env files
def managed_env(home: Home, version: str) -> dict[str, str]:
    rd = home.release_dir(version)
    return {
        "URBANOS_MODE": "research",
        "URBANOS_HOME": fwd(home.root),
        "URBANOS_DATA_RELEASE": version,
        "URBANOS_DATA_DIR": fwd(rd),
        "DATABASE_URL": "sqlite:///" + fwd(home.working_db),
        "TWINCITY_OSM_INDEX": fwd(rd / "osm" / "osm_index.db"),
        "TWINCITY_FEAS_LAYERS": fwd(rd / "osm" / "feasibility_layers.db"),
        "TWINCITY_OVERPASS_CACHE": fwd(home.cache / "overpass_cache.db"),
        "TWINCITY_FEAS_FILES": fwd(home.feas_files),
        "URBANOS_RENDER_CACHE": fwd(home.cache / "render"),
        "URBANOS_LOG_FILE": fwd(home.logs / "urbanos.log"),
        "URBANOS_DEM_VERSION": "v3",
        "PYTHONUTF8": "1",
    }


REQUIRED_ENV = ["URBANOS_MODE", "URBANOS_HOME", "URBANOS_DATA_RELEASE", "URBANOS_DATA_DIR", "DATABASE_URL", "TWINCITY_OSM_INDEX",
                "TWINCITY_FEAS_LAYERS", "TWINCITY_OVERPASS_CACHE", "TWINCITY_FEAS_FILES", "URBANOS_RENDER_CACHE", "URBANOS_DEM_VERSION"]


def write_managed_block(path: Path, values: dict[str, str], header: str = "") -> None:
    """Replace (or append) the managed block; every line outside it is preserved. Keys set by the managed
    block are commented out elsewhere so the file has exactly one value for them."""
    lines = path.read_text(encoding="utf-8-sig").splitlines() if path.is_file() else ([header] if header else [])
    out, inside = [], False
    for line in lines:
        if line.strip() == ENV_BEGIN:
            inside = True
            continue
        if line.strip() == ENV_END:
            inside = False
            continue
        if inside:
            continue
        key = line.split("=", 1)[0].strip() if "=" in line and not line.lstrip().startswith("#") else None
        if key in values:
            out.append(f"# (superseded by the managed block below) {line}")
        else:
            out.append(line)
    while out and not out[-1].strip():
        out.pop()
    out += ["", ENV_BEGIN, f"# written {now_iso()} for dataset release {values.get('URBANOS_DATA_RELEASE', '')}"]
    out += [f"{k}={v}" for k, v in values.items()]
    out += [ENV_END, ""]
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text("\n".join(out), encoding="utf-8", newline="\n")
    os.replace(tmp, path)


def write_env_files(home: Home, version: str) -> None:
    write_managed_block(REPO / ".env", managed_env(home, version),
                        header="# UrbanOS local environment (generated by Setup UrbanOS.bat; never commit this file)")
    fe = REPO / "frontend" / ".env"
    if not fe.is_file():
        ex = REPO / "frontend" / ".env.example"
        fe.write_text(ex.read_text(encoding="utf-8") if ex.is_file() else "VITE_API_BASE=http://localhost:8000\nVITE_CESIUM_ION_TOKEN=\n",
                      encoding="utf-8", newline="\n")
    vals = read_dotenv(fe)
    if not vals.get("VITE_API_BASE"):
        set_env_key(fe, "VITE_API_BASE", "http://localhost:8000")
    log(f"Wrote {REPO / '.env'} (no secrets) for release {version}.")


def set_env_key(path: Path, key: str, value: str) -> None:
    lines = path.read_text(encoding="utf-8-sig").splitlines() if path.is_file() else []
    done = False
    for i, line in enumerate(lines):
        if not line.lstrip().startswith("#") and line.split("=", 1)[0].strip() == key:
            lines[i] = f"{key}={value}"
            done = True
    if not done:
        lines.append(f"{key}={value}")
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    os.replace(tmp, path)


def cesium_token_state() -> str:
    tok = read_dotenv(REPO / "frontend" / ".env").get("VITE_CESIUM_ION_TOKEN", "")
    if not tok:
        return "missing"
    return "ok" if re.fullmatch(r"eyJ[\w-]+\.[\w-]+\.[\w-]+", tok) else "suspicious"


# ----------------------------------------------------------------------------------------------- databases
def ro_connect(path: Path) -> sqlite3.Connection:
    return sqlite3.connect(f"file:{path.resolve().as_posix()}?mode=ro", uri=True)


def sqlite_backup(src: Path, dst: Path) -> None:
    """Consistent copy of a (possibly live) SQLite DB; the source is opened read-only."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_name(dst.name + ".tmp")
    tmp.unlink(missing_ok=True)
    s = ro_connect(src)
    d = sqlite3.connect(tmp)
    try:
        s.backup(d)
    finally:
        d.close()
        s.close()
    os.replace(tmp, dst)


def db_summary(path: Path) -> dict:
    con = ro_connect(path)
    try:
        tables = {r[0] for r in con.execute("select name from sqlite_master where type='table'")}
        out = {"tables": len(tables)}
        for t in ("city_objects", "areas", "scenarios", "scenario_object_changes", "scenario_runs", "subsurface_records"):
            if t in tables:
                out[t] = con.execute(f'select count(*) from "{t}"').fetchone()[0]
        if "city_objects" in tables:
            out["objects_by_type"] = dict(con.execute("select type, count(*) from city_objects group by type").fetchall())
        return out
    finally:
        con.close()


def ensure_working_db(home: Home, version: str) -> None:
    seed = home.release_dir(version) / "seed" / "app-seed.db"
    if home.working_db.exists():
        log(f"Working database kept as it is: {home.working_db}")
        return
    if not seed.is_file():
        raise UrbanOSDataError(f"Seed database missing in release {version}: {seed}")
    home.work.mkdir(parents=True, exist_ok=True)
    tmp = home.working_db.with_name("app.db.tmp")
    shutil.copyfile(seed, tmp)
    make_writable(tmp)
    os.replace(tmp, home.working_db)
    seed_sha = file_entry(load_manifest(version), "seed/app-seed.db")["sha256"]
    write_json(home.origin_file, {"created": now_iso(), "from": f"seed of release {version}", "seed_release": version, "seed_sha256": seed_sha})
    log(f"Created your working database from the approved seed: {home.working_db}")


def file_entry(manifest: dict, path: str) -> dict:
    for a in manifest["assets"]:
        for f in a["files"]:
            if f["path"] == path:
                return f
    raise UrbanOSDataError(f"{path} is not in release {manifest['release']}.")


def backend_running(port: int = 8000) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", port)) == 0


def snapshot_working_db(home: Home, label: str, out_dir: Optional[Path] = None) -> Path:
    if not home.working_db.is_file():
        raise UrbanOSDataError(f"No working database at {home.working_db}.")
    out_dir = out_dir or home.snapshots
    safe = re.sub(r"[^A-Za-z0-9._-]+", "-", label).strip("-") or "snapshot"
    dst = out_dir / f"{time.strftime('%Y%m%d-%H%M%S')}-{safe}.db"
    sqlite_backup(home.working_db, dst)
    con = sqlite3.connect(dst)
    try:
        ok = con.execute("pragma integrity_check").fetchone()[0]
    finally:
        con.close()
    if ok != "ok":
        raise UrbanOSDataError(f"Snapshot {dst} failed integrity_check: {ok}")
    sha = sha256_file(dst)
    origin = read_json(home.origin_file) if home.origin_file.is_file() else {}
    write_json(dst.with_suffix(".json"), {
        "snapshot": dst.name, "created": now_iso(), "label": label, "sha256": sha, "bytes": dst.stat().st_size,
        "source_db": str(home.working_db), "working_db_origin": origin, "git_commit": git_commit(), "summary": db_summary(dst)})
    log(f"Snapshot written: {dst}  (SHA-256 {sha[:16]}...)")
    return dst


def replace_working_db(home: Home, new_db: Path, reason: str) -> None:
    if backend_running():
        raise UrbanOSDataError("The UrbanOS backend is running (port 8000).", "Run Stop UrbanOS.bat first, then repeat this command.")
    if home.working_db.is_file():
        snapshot_working_db(home, f"before-{reason}")
    tmp = home.working_db.with_name("app.db.tmp")
    shutil.copyfile(new_db, tmp)
    make_writable(tmp)
    for side in ("-wal", "-shm", "-journal"):
        p = home.working_db.with_name(home.working_db.name + side)
        if p.exists():
            os.replace(p, home.snapshots / f"{time.strftime('%Y%m%d-%H%M%S')}-stale{side}")
    os.replace(tmp, home.working_db)


# ----------------------------------------------------------------------------------------------- checks
def index_checks(rd: Path, deep: bool) -> list[str]:
    problems: list[str] = []

    def q(path: Path, label: str, fn):
        if not path.is_file():
            problems.append(f"{label}: missing ({path})")
            return
        try:
            con = ro_connect(path)
            try:
                if deep:
                    r = con.execute("pragma quick_check").fetchone()[0]
                    if r != "ok":
                        problems.append(f"{label}: quick_check failed: {r}")
                fn(con)
            finally:
                con.close()
        except sqlite3.Error as e:
            problems.append(f"{label}: cannot open ({e})")

    def osm(con):
        meta = dict(con.execute("select key, value from meta").fetchall())
        caps = set(json.loads(meta.get("capabilities", "[]")))
        miss = {"roads", "signals", "buildings", "metro"} - caps
        if miss:
            problems.append(f"OSM index: capabilities missing {sorted(miss)}")
        cats = dict(con.execute("select category, count(*) from infrastructure group by category").fetchall())
        ways = con.execute("select count(*) from ways").fetchone()[0]
        sig = con.execute("select count(*) from signals").fetchone()[0]
        if ways == 0 or sig == 0 or not cats.get("buildings") or not cats.get("metro"):
            problems.append(f"OSM index: empty layer (ways {ways}, signals {sig}, buildings {cats.get('buildings', 0)}, metro {cats.get('metro', 0)})")

    def feas(con):
        if con.execute("select count(*) from features").fetchone()[0] == 0:
            problems.append("feasibility layers: no features")

    def infra(con):
        n = con.execute("select count(*) from layers").fetchone()[0]
        if n == 0:
            problems.append("infrastructure index: no layers")

    def trees(con):
        if con.execute("select count(*) from species").fetchone()[0] == 0:
            problems.append("tree index: no species rows")

    q(rd / "osm" / "osm_index.db", "OSM index", osm)
    q(rd / "osm" / "feasibility_layers.db", "feasibility layers", feas)
    q(rd / "derived" / "infra_index" / "v1" / "infra_index.sqlite", "infrastructure index", infra)
    q(rd / "derived" / "pmc_tree_census_2019_index" / "v1" / "trees_index.sqlite", "tree index", trees)
    return problems


def working_db_checks(home: Home, deep: bool) -> list[str]:
    p = home.working_db
    if not p.is_file():
        return [f"working database missing ({p})"]
    try:
        con = ro_connect(p)
        try:
            r = con.execute("pragma integrity_check" if deep else "pragma quick_check").fetchone()[0]
            if r != "ok":
                return [f"working database failed {'integrity' if deep else 'quick'}_check: {r}"]
            n = con.execute("select count(*) from city_objects").fetchone()[0]
            if n == 0:
                return ["working database has 0 city objects"]
        finally:
            con.close()
    except sqlite3.Error as e:
        return [f"working database cannot be opened: {e}"]
    return []


def env_checks(home: Home, version: str) -> list[str]:
    env = read_dotenv(REPO / ".env")
    problems = [f".env: {k} not set" for k in REQUIRED_ENV if not env.get(k)]
    if problems:
        return problems
    want = managed_env(home, version)
    for k in REQUIRED_ENV:
        if env.get(k) != want[k]:
            problems.append(f".env: {k} is {env.get(k)!r}, expected {want[k]!r}")
    for k, v in os.environ.items():  # a shell variable silently wins over .env in the launcher and the backend
        if k in want and k in REQUIRED_ENV and v != want[k] and k not in ("URBANOS_HOME",):
            problems.append(f"shell environment overrides {k}={v!r} (the app would ignore .env); open a new terminal or unset it")
    return problems


def repo_checks() -> list[str]:
    return [f"repository file missing: {p}  (needed for {why}; pull the latest code)" for p, why in REPO_RUNTIME_FILES if not (REPO / p).is_file()]


def run_checks(home: Home, deep: bool, live: bool = False) -> int:
    active = home.active().get("release")
    if not active:
        log("PROBLEM  No dataset release is installed/active on this PC.")
        log("         Run Setup UrbanOS.bat (first time) or Update UrbanOS Data.bat.")
        return 2
    rd = home.release_dir(active)
    problems: list[str] = []
    meta = installed_meta(home, active)
    try:
        manifest = load_manifest(active)
        if meta.get("manifest_sha256") != manifest_digest(active):
            problems.append(f"release {active}: manifest in git differs from the installed one (approved releases are immutable)")
        for a in assets_for(manifest, meta.get("profile", "complete")):
            p = check_release_files(rd, a["files"], deep=deep, label=f"verify {a['name']}")
            problems += [f"{x}   -> affects: {ASSET_FEATURES.get(a['name'], a['name'])}" for x in p]
    except UrbanOSDataError as e:
        problems.append(str(e))
    try:
        reg = load_registry()
        cur = reg.get("current_release")
        if cur and cur != active:
            problems.append(f"release {active} is active but data-registry names {cur}: run Update UrbanOS Data.bat"
                            + (" (or keep the rollback on purpose)" if cur in home.installed() else ""))
    except UrbanOSDataError as e:
        problems.append(str(e))
    problems += index_checks(rd, deep)
    problems += working_db_checks(home, deep)
    problems += env_checks(home, active)
    problems += repo_checks()
    tok = cesium_token_state()
    if live:
        problems += live_checks()
    if problems:
        log(f"{len(problems)} problem(s) with the UrbanOS data setup (release {active}, {home.root}):")
        for p in problems:
            log(f"  - {p}")
        return 2
    log(f"OK  UrbanOS data release {active} ({'SHA-256 verified' if deep else 'quick check'}), working DB {home.working_db}")
    if tok == "missing":
        warn("no Cesium ion token in frontend/.env: the map uses OpenStreetMap tiles and plain terrain. Add yours with Setup or set-token.")
    elif tok == "suspicious":
        warn("the Cesium ion token in frontend/.env does not look like an ion token (expected eyJ...).")
    return 0


def http_json(url: str, timeout: int = 60):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"X-Actor": "urbanos-verify"}), timeout=timeout) as r:
        body = r.read()
    return json.loads(body), len(body)


def live_checks(base: str = "http://127.0.0.1:8000") -> list[str]:
    problems: list[str] = []
    if not backend_running():
        return ["live checks: backend is not running (start it with Start UrbanOS.bat)"]

    def chk(path, pred, what):
        try:
            doc, n = http_json(base + path)
            if not pred(doc):
                problems.append(f"live {path}: {what} (got {json.dumps(doc)[:200]})")
        except Exception as e:  # noqa: BLE001
            problems.append(f"live {path}: {e}")

    chk("/api/osm/status", lambda d: d.get("available") is True and "metro" in (d.get("capabilities") or []), "OSM index not available with metro capability")
    chk("/api/infra/status", lambda d: d.get("available") is True, "infrastructure index unavailable")
    chk("/api/feasibility/status", lambda d: bool((d.get("layers") or {}).get("available")), "feasibility layers unavailable")
    chk("/api/terrain/overlays", lambda d: bool(d), "terrain overlays unavailable")
    chk("/api/synthetic-demand", lambda d: bool(d.get("files") if isinstance(d, dict) else d), "no synthetic demand datasets")
    chk("/api/osm/metro?bbox=73.80,18.48,73.90,18.56", lambda d: len(d.get("elements", [])) > 0, "no metro elements in central Pune")
    return problems


# ----------------------------------------------------------------------------------------------- git
def git_commit() -> str:
    try:
        sha = subprocess.run(["git", "-C", str(REPO), "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
        dirty = subprocess.run(["git", "-C", str(REPO), "status", "--porcelain"], capture_output=True, text=True).stdout.strip()
        return sha + ("+uncommitted" if dirty else "")
    except OSError:
        return "unknown"


# ----------------------------------------------------------------------------------------------- commands
def cmd_provision(a) -> int:
    home = Home(a.home or default_home())
    home.ensure_dirs()
    reg = load_registry()
    version = a.release or current_release(reg)
    entry = release_entry(reg, version)
    if entry.get("status") != "approved":
        warn(f"release {version} has status {entry.get('status')!r} in data-registry/registry.json (maintainer approval pending).")
    if a.source:
        home.save_config(source=a.source)
    log(f"UrbanOS data home: {home.root}")
    install_release(home, version, a.source, profile=a.profile, keep_archives=a.keep_archives, repair=a.repair,
                    interactive_auth=not a.no_auth)
    ensure_working_db(home, version)
    home.set_active(version)
    write_env_files(home, version)
    log("")
    return run_checks(home, deep=False)


def cmd_update(a) -> int:
    home = Home(a.home or default_home())
    home.ensure_dirs()
    reg = load_registry()
    version = a.release or current_release(reg)
    entry = release_entry(reg, version)
    active = home.active().get("release")
    log(f"Registry release: {version} ({entry.get('status')}); active on this PC: {active or 'none'}")
    if entry.get("status") != "approved":
        warn(f"release {version} is not marked approved yet.")
    install_release(home, version, a.source, profile=a.profile, keep_archives=a.keep_archives, repair=a.repair,
                    interactive_auth=not a.no_auth)
    if a.source:
        home.save_config(source=a.source)
    ensure_working_db(home, version)  # creates one only if there is none; never replaces
    home.set_active(version)
    write_env_files(home, version)
    origin = read_json(home.origin_file) if home.origin_file.is_file() else {}
    new_seed = file_entry(load_manifest(version), "seed/app-seed.db")["sha256"]
    if origin.get("seed_sha256") and origin["seed_sha256"] != new_seed:
        log("")
        log(f"NOTE: release {version} contains a NEW approved database seed. Your working database was NOT changed")
        log(f"      (it came from {origin.get('from')}). To start over from the new seed (your current DB is")
        log("      snapshotted first):  Update UrbanOS Data.bat -AdoptNewSeed")
    log("")
    rc = run_checks(home, deep=True)
    if rc == 0 and active and active != version:
        log(f"Switched from {active} to {version}. Roll back any time with: Update UrbanOS Data.bat -Rollback")
    return rc


def cmd_rollback(a) -> int:
    home = Home(a.home or default_home())
    act = home.active()
    cur = act.get("release")
    target = a.to
    if not target:
        hist = [h["release"] for h in act.get("history", []) if h.get("release") in home.installed() and h.get("release") != cur]
        if not hist:
            raise UrbanOSDataError("No earlier installed release to roll back to.", f"Installed: {', '.join(home.installed()) or 'none'}")
        target = hist[0]
    if target not in home.installed():
        raise UrbanOSDataError(f"Release {target} is not installed on this PC.",
                               f"Installed: {', '.join(home.installed())}. Install it first: Update UrbanOS Data.bat -Release {target}")
    manifest = load_manifest(target)
    meta = installed_meta(home, target)
    probs = check_release_files(home.release_dir(target), [f for x in assets_for(manifest, meta.get("profile", "complete")) for f in x["files"]], deep=True)
    if probs:
        raise UrbanOSDataError(f"Release {target} failed verification: {probs[0]}", "Run Update UrbanOS Data.bat -Release <v> -Repair")
    home.set_active(target)
    write_env_files(home, target)
    log(f"Rolled back data from {cur} to {target}. Your working database was not touched.")
    log("Restart the app (Stop UrbanOS.bat, then Start UrbanOS.bat). Return to the registry release with Update UrbanOS Data.bat.")
    return 0


def cmd_check(a) -> int:
    return run_checks(Home(a.home or default_home()), deep=False, live=a.live)


def cmd_verify(a) -> int:
    return run_checks(Home(a.home or default_home()), deep=True, live=a.live)


def cmd_status(a) -> int:
    home = Home(a.home or default_home())
    reg = load_registry()
    log(f"Repository:       {REPO}  (git {git_commit()[:20]})")
    log(f"Data home:        {home.root}")
    log(f"Registry release: {reg.get('current_release')}")
    log(f"Active release:   {home.active().get('release')}")
    log(f"Installed:        {', '.join(home.installed()) or 'none'}")
    log(f"Data source:      {home.config().get('source', reg.get('default_source'))}")
    oauth = load_gdrive_oauth(home)
    log(f"Drive OAuth:      {f'dedicated UrbanOS client ({oauth[0][:24]}...)' if oauth else 'rclone default client'}")
    log("Approved/known releases:")
    for r in reg.get("releases", []):
        log(f"  {r['version']:12s} {r.get('status', ''):10s} {r.get('date', '')}  {r.get('notes', '')}")
    if home.working_db.is_file():
        log(f"Working DB:       {home.working_db}  ({human(home.working_db.stat().st_size)})")
        origin = read_json(home.origin_file) if home.origin_file.is_file() else {}
        log(f"  created from:   {origin.get('from', 'unknown')}")
        with contextlib.suppress(sqlite3.Error):
            s = db_summary(home.working_db)
            log(f"  objects {s.get('city_objects')}, areas {s.get('areas')}, scenarios {s.get('scenarios')}")
    snaps = sorted(home.snapshots.glob("*.db")) if home.snapshots.is_dir() else []
    log(f"Snapshots:        {len(snaps)} in {home.snapshots}")
    log(f"Cesium token:     {cesium_token_state()}")
    return 0


def cmd_auth(a) -> int:
    drive_auth(Home(a.home or default_home()), reset=a.reset)
    return 0


def cmd_set_oauth(a) -> int:
    home = Home(a.home or default_home())
    if a.clear:
        if home.oauth_file.is_file():
            home.oauth_file.unlink()
            log(f"Removed dedicated Google OAuth client config: {home.oauth_file}")
        else:
            log("No dedicated Google OAuth client config was saved.")
        return 0
    if a.json:
        p = Path(a.json).expanduser().resolve()
        if not p.is_file():
            raise UrbanOSDataError(f"OAuth JSON file not found: {p}")
        try:
            parsed = parse_oauth_client_json(json.loads(p.read_text(encoding="utf-8")))
        except (OSError, json.JSONDecodeError) as e:
            raise UrbanOSDataError(f"Could not read {p}: {e}")
        if not parsed:
            raise UrbanOSDataError(f"{p} does not contain client_id and client_secret (expected Google Cloud Desktop OAuth JSON).")
        cid, csec = parsed
    elif a.client_id:
        cid = a.client_id.strip()
        if a.client_secret_stdin:
            csec = sys.stdin.readline().replace(chr(0xFEFF), "").strip()
        elif a.client_secret:
            csec = a.client_secret.strip()
        elif not sys.stdin.isatty():
            csec = sys.stdin.readline().replace(chr(0xFEFF), "").strip()
        else:
            csec = getpass.getpass("Paste Google OAuth Client Secret (input hidden): ").strip()
    else:
        log("Configure dedicated UrbanOS Google OAuth client (stored outside git in %LOCALAPPDATA%\\UrbanOS\\auth):")
        log("  Option A: paste the path to a downloaded Google Cloud client_secret_*.json file")
        log("  Option B: press Enter and paste Client ID + Client Secret manually")
        raw_path = input("Path to client_secret JSON (or Enter to paste ID/Secret): ").strip().strip('"')
        if raw_path:
            return cmd_set_oauth(argparse.Namespace(home=a.home, json=raw_path, client_id=None, client_secret=None,
                                                    client_secret_stdin=False, clear=False))
        cid = input("Google OAuth Client ID: ").strip()
        csec = sys.stdin.readline().replace(chr(0xFEFF), "").strip() if not sys.stdin.isatty() else getpass.getpass("Google OAuth Client Secret (input hidden): ").strip()
    dest = save_gdrive_oauth(home, cid, csec)
    log(f"Dedicated UrbanOS Google OAuth client saved to {dest} (gitignored/outside repo).")
    return 0


def cmd_inspect_folder(a) -> int:
    """Verify whether a local folder contains the archives expected for `release` (supports all 3 layouts)."""
    reg = load_registry()
    version = a.release or current_release(reg)
    manifest = load_manifest(version)
    assets = assets_for(manifest, a.profile)
    folder = Path(a.path).expanduser()
    if not folder.is_dir():
        raise UrbanOSDataError(f"Selected folder does not exist: {folder}")
    src = FolderSource(folder)
    missing = []
    found_bytes = 0
    for asset in assets:
        p = src._path(f"{version}/{asset['file']}")
        if not p.is_file():
            missing.append(asset["file"])
        elif p.stat().st_size != asset["bytes"]:
            missing.append(f"{asset['file']} (incomplete: {p.stat().st_size:,} / {asset['bytes']:,} bytes)")
        else:
            found_bytes += asset["bytes"]
    if missing:
        raise UrbanOSDataError(
            f"Folder {folder} does not have all archives for release {version} ({len(missing)} missing/incomplete: {', '.join(missing[:3])}).",
            f"Select the folder containing 'urbanos-data-{version}-*.zip' (or containing '{version}' / 'releases\\{version}')."
        )
    log(f"OK  Found all {len(assets)} archives for release {version} ({human(found_bytes)}) in {folder}.")
    return 0


def cmd_set_token(a) -> int:
    fe = REPO / "frontend" / ".env"
    if not fe.is_file():
        ex = REPO / "frontend" / ".env.example"
        fe.write_text(ex.read_text(encoding="utf-8") if ex.is_file() else "VITE_API_BASE=http://localhost:8000\n", encoding="utf-8", newline="\n")
    if a.if_missing and cesium_token_state() != "missing":
        log("Cesium ion token already set in frontend/.env (kept).")
        return 0
    if a.stdin or not sys.stdin.isatty():
        tok = sys.stdin.readline().replace(chr(0xFEFF), "").strip()  # PowerShell 5.1 pipes a byte-order mark
    else:
        log("Create a free token at https://ion.cesium.com/tokens (Default token or a new one with default scopes).")
        tok = getpass.getpass("Paste your Cesium ion token (input hidden; press Enter to skip): ").strip()
    if not tok:
        log("Skipped: the app will use OpenStreetMap tiles until you add a token (run Setup again or set-token).")
        return 0
    if not re.fullmatch(r"eyJ[\w-]+\.[\w-]+\.[\w-]+", tok):
        warn("that does not look like a Cesium ion token (they start with 'eyJ'); saved anyway.")
    set_env_key(fe, "VITE_CESIUM_ION_TOKEN", tok)
    log("Cesium ion token saved to frontend/.env (gitignored, stays on this PC).")
    return 0


def cmd_db_snapshot(a) -> int:
    home = Home(a.home or default_home())
    snapshot_working_db(home, a.label, Path(a.out) if a.out else None)
    return 0


def cmd_db_restore(a) -> int:
    home = Home(a.home or default_home())
    src = Path(a.snapshot).resolve()
    if not src.is_file():
        raise UrbanOSDataError(f"{src} does not exist.")
    con = ro_connect(src)
    try:
        if con.execute("pragma integrity_check").fetchone()[0] != "ok":
            raise UrbanOSDataError(f"{src} failed integrity_check; not restored.")
        con.execute("select count(*) from city_objects").fetchone()
    finally:
        con.close()
    if not a.yes:
        raise UrbanOSDataError("db-restore replaces your working database (after snapshotting it).", "Re-run with --yes to confirm.")
    replace_working_db(home, src, "restore")
    write_json(home.origin_file, {"created": now_iso(), "from": f"restored snapshot {src}", "seed_sha256": None, "restored_sha256": sha256_file(src)})
    log(f"Working database restored from {src}. The previous one is in {home.snapshots}.")
    return 0


def cmd_adopt_seed(a) -> int:
    home = Home(a.home or default_home())
    version = a.release or home.active().get("release")
    if not version:
        raise UrbanOSDataError("No active release.")
    seed = home.release_dir(version) / "seed" / "app-seed.db"
    if not seed.is_file():
        raise UrbanOSDataError(f"Release {version} is not installed (no seed at {seed}).")
    if not a.yes:
        raise UrbanOSDataError(f"adopt-seed starts a fresh working database from the seed of {version} (your current DB is snapshotted first).",
                               "Re-run with --yes to confirm.")
    replace_working_db(home, seed, f"adopt-seed-{version}")
    write_json(home.origin_file, {"created": now_iso(), "from": f"seed of release {version}", "seed_release": version,
                                  "seed_sha256": file_entry(load_manifest(version), "seed/app-seed.db")["sha256"]})
    log(f"Working database replaced by the seed of {version}. Your previous DB is in {home.snapshots}.")
    return 0


# ----------------------------------------------------------------------------------------------- maintainer
FIXED_ZIP_TIME = (2026, 1, 1, 0, 0, 0)
STORED_SUFFIXES = {".gz", ".png", ".jpg", ".jpeg", ".zip"}


def cmd_build_release(a) -> int:
    version = a.version
    if not re.fullmatch(r"\d{4}\.\d{1,2}\.\d+", version):
        raise UrbanOSDataError("Version must look like YYYY.MM.N, e.g. 2026.12.0")
    if manifest_path(version).exists():
        raise UrbanOSDataError(f"data-registry/releases/{version}.json already exists: approved releases are immutable.",
                               "Choose a new version number.")
    spec = read_json(Path(a.spec) if a.spec else REGISTRY_DIR / "release-spec.json")
    src_root = Path(a.source_root).resolve()
    out = Path(a.out).resolve() / version
    if out.exists() and any(out.iterdir()):
        raise UrbanOSDataError(f"{out} already exists and is not empty.", "Use a fresh --out folder.")
    out.mkdir(parents=True, exist_ok=True)
    work = out / "_build"
    work.mkdir()
    mismatches = []
    assets_doc = []
    seed_info = {}
    for asset in spec["assets"]:
        files_doc = []
        zpath = out / f"urbanos-data-{version}-{asset['name']}.zip"
        log(f"Building {zpath.name} ...")
        with zipfile.ZipFile(zpath, "w", allowZip64=True) as z:
            for f in asset["files"]:
                src = src_root / f["src"]
                if not src.is_file():
                    raise UrbanOSDataError(f"Source file missing: {src}")
                if f.get("sqlite_snapshot"):
                    if a.seed:
                        src = Path(a.seed).resolve()
                        log(f"  seed from {src}")
                    snap = work / Path(f["dest"]).name
                    sqlite_backup(src, snap)
                    con = sqlite3.connect(snap)
                    try:
                        ic = con.execute("pragma integrity_check").fetchone()[0]
                    finally:
                        con.close()
                    if ic != "ok":
                        raise UrbanOSDataError(f"Seed snapshot failed integrity_check: {ic}")
                    seed_info = {"source": f["src"] if not a.seed else str(src), "summary": db_summary(snap), "integrity_check": ic}
                    use = snap
                else:
                    use = src
                sha = sha256_file(use)
                size = use.stat().st_size
                if not f.get("sqlite_snapshot") and f.get("audit_sha256") and (sha != f["audit_sha256"] or size != f.get("audit_bytes")):
                    mismatches.append(f"{f['src']}: sha {sha[:16]} != audit {f['audit_sha256'][:16]}")
                info = zipfile.ZipInfo(f["dest"], date_time=FIXED_ZIP_TIME)
                info.compress_type = zipfile.ZIP_STORED if use.suffix.lower() in STORED_SUFFIXES else zipfile.ZIP_DEFLATED
                info.external_attr = 0o444 << 16
                with open(use, "rb") as fin, z.open(info, "w", force_zip64=True) as fout:
                    shutil.copyfileobj(fin, fout, CHUNK)
                files_doc.append({"path": f["dest"], "bytes": size, "sha256": sha, "dataset": f["dataset"], "tier": f.get("tier")})
                log(f"  + {f['dest']}  {human(size)}")
        with zipfile.ZipFile(zpath) as z:
            bad = z.testzip()
            if bad:
                raise UrbanOSDataError(f"{zpath.name}: CRC check failed for {bad}")
        zsha, zmd5 = hashes_file(zpath)
        assets_doc.append({"name": asset["name"], "description": asset.get("description", ""), "profile": spec.get("profile", "complete"),
                           "file": zpath.name, "bytes": zpath.stat().st_size, "sha256": zsha, "md5": zmd5, "files": files_doc})
        log(f"  = {human(zpath.stat().st_size)}  sha256 {zsha[:16]}...")
    if mismatches and not a.accept_changed:
        raise UrbanOSDataError("Source files differ from the audited checksums (RUNTIME_DATA_MANIFEST.md §4.1):\n  " + "\n  ".join(mismatches),
                               "Investigate first. If the change is intended, re-run with --accept-changed and record why in the release notes.")
    shutil.rmtree(work)
    manifest = {
        "manifest_version": 1, "release": version, "created": now_iso(), "created_by": f"urbanos_data.py {TOOL_VERSION}",
        "code_commit": git_commit(), "profile": spec.get("profile", "complete"), "notes": a.notes or "",
        "source_root_layout": "UbranOS maintainer folder (see release-spec.json)", "audit_mismatches_accepted": mismatches,
        "seed": seed_info,
        "totals": {"archives": len(assets_doc), "download_bytes": sum(x["bytes"] for x in assets_doc),
                   "files": sum(len(x["files"]) for x in assets_doc), "installed_bytes": sum(f["bytes"] for x in assets_doc for f in x["files"])},
        "assets": assets_doc,
    }
    write_json(manifest_path(version), manifest)
    write_json(out / "MANIFEST.json", manifest)
    with open(out / "SHA256SUMS", "w", encoding="utf-8", newline="\n") as fh:
        for x in assets_doc:
            fh.write(f"{x['sha256']}  {x['file']}\n")
    reg = load_registry()
    reg["releases"] = [r for r in reg.get("releases", []) if r.get("version") != version] + [{
        "version": version, "manifest": f"releases/{version}.json", "status": "proposed", "date": _dt.date.today().isoformat(),
        "notes": a.notes or ""}]
    if a.set_current:
        reg["current_release"] = version
    write_json(REGISTRY_DIR / "registry.json", reg)
    t = manifest["totals"]
    log("")
    log(f"Release {version}: {t['archives']} archives, {human(t['download_bytes'])} to download, {t['files']} files, {human(t['installed_bytes'])} installed.")
    log(f"Upload the folder {out} to the shared Drive folder as  UrbanOS-Data/releases/{version}/  (see TEAM_SETUP_GUIDE.md).")
    log(f"Then mark it approved: python scripts/data/urbanos_data.py approve {version}")
    return 0


def cmd_approve(a) -> int:
    reg = load_registry()
    e = release_entry(reg, a.version)
    load_manifest(a.version)
    e["status"] = "approved"
    e["approved"] = _dt.date.today().isoformat()
    if not a.no_current:
        reg["current_release"] = a.version
    write_json(REGISTRY_DIR / "registry.json", reg)
    log(f"Release {a.version} marked approved{' and current' if not a.no_current else ''} in data-registry/registry.json. Commit and merge that change.")
    return 0


def remote_listing(rclone: Path, conf: Path, target: str) -> dict:
    r = subprocess.run([str(rclone), "--config", str(conf), "lsjson", "--files-only", "--hash", target], capture_output=True, text=True, timeout=300)
    if r.returncode != 0:
        if "directory not found" in r.stderr.lower():
            return {}
        kind, msg, remedy = classify_rclone_error(r.stderr)
        raise SourceError(kind, msg + " " + r.stderr.strip()[-300:], remedy)
    entries = json.loads(r.stdout or "[]")
    names = [e["Name"] for e in entries]
    dups = sorted({n for n in names if names.count(n) > 1})
    if dups:  # Google Drive allows two files with the same name; downloads would be ambiguous
        raise UrbanOSDataError(f"Duplicate file names in the Drive release folder: {', '.join(dups)}.",
                               "Maintainer: remove the extra copy in drive.google.com (keep the one whose size/MD5 matches the manifest), then run verify-remote.")
    return {e["Name"]: e for e in entries}


def cmd_upload(a) -> int:
    """Maintainer upload via rclone with a WRITE-scope remote; refuses to overwrite anything."""
    home = Home(a.home or default_home())
    home.ensure_dirs()
    manifest = load_manifest(a.version)
    folder = Path(a.dir).resolve()
    rclone = find_rclone(home, download=True)
    conf = home.auth / "rclone-maintainer.conf"
    reg = load_registry()
    cfg = drive_source_cfg(reg)
    if not cfg.get("folder_id"):
        raise UrbanOSDataError("Set sources.gdrive.folder_id in data-registry/registry.json first.")
    name = "urbanos-gdrive-maintainer"
    oauth = load_gdrive_oauth(home)
    if not rclone_remote_configured(rclone, conf, name):
        log("Sign in with the MAINTAINER Google account (owner/editor of UrbanOS-Data); this grants upload access.")
        args = [str(rclone), "--config", str(conf), "config", "create", name, "drive", "scope=drive", f"root_folder_id={cfg['folder_id']}"]
        if oauth:
            args += [f"client_id={oauth[0]}", f"client_secret={oauth[1]}"]
        r = subprocess.run(args)
        if r.returncode != 0:
            raise UrbanOSDataError("Maintainer sign-in failed.")
    target = f"{name}:{cfg.get('releases_path', 'releases')}/{a.version}"
    existing = remote_listing(rclone, conf, target)
    for x in manifest["assets"] + [{"file": "MANIFEST.json"}, {"file": "SHA256SUMS"}]:
        local = folder / x["file"]
        if not local.is_file():
            raise UrbanOSDataError(f"{local} missing.")
        if x.get("sha256") and sha256_file(local) != x["sha256"]:
            raise UrbanOSDataError(f"{local} does not match the manifest.")
        if x["file"] in existing and existing[x["file"]].get("Size") != local.stat().st_size:
            raise UrbanOSDataError(f"{x['file']} already exists on Drive with a different size: approved files are never overwritten.",
                                   "Publish a new release version instead.")
    files = [x["file"] for x in manifest["assets"]] + ["MANIFEST.json", "SHA256SUMS"]
    r = subprocess.run([str(rclone), "--config", str(conf), "copy", str(folder), target, "--immutable", "-P",
                        "--retries", "5", "--low-level-retries", "20", *sum((["--include", f] for f in files), [])])
    if r.returncode != 0:
        raise UrbanOSDataError("Upload failed (re-running is safe: completed files are skipped, nothing is overwritten).")
    return cmd_verify_remote(argparse.Namespace(version=a.version, home=a.home, conf=str(conf), remote=name))


def cmd_verify_remote(a) -> int:
    home = Home(a.home or default_home())
    manifest = load_manifest(a.version)
    reg = load_registry()
    cfg = drive_source_cfg(reg)
    rclone = find_rclone(home, download=True)
    conf = Path(getattr(a, "conf", None) or rclone_conf(home))
    name = getattr(a, "remote", None) or cfg["remote_name"]
    listing = remote_listing(rclone, conf, f"{name}:{cfg.get('releases_path', 'releases')}/{a.version}")
    bad = 0
    for x in manifest["assets"]:
        e = listing.get(x["file"])
        md5 = ((e or {}).get("Hashes") or {}).get("md5")
        if not e:
            log(f"MISSING  {x['file']}")
            bad += 1
        elif e.get("Size") != x["bytes"] or (md5 and md5 != x["md5"]):
            log(f"MISMATCH {x['file']} (size {e.get('Size')}, md5 {md5})")
            bad += 1
        else:
            log(f"OK       {x['file']}  {human(x['bytes'])}  md5 {md5}")
    log("Drive copy matches the manifest." if not bad else f"{bad} problem(s) on Drive.")
    return 0 if not bad else 2


# ----------------------------------------------------------------------------------------------- CLI
def main(argv: Optional[list[str]] = None) -> int:
    p = argparse.ArgumentParser(prog="urbanos_data.py", description="UrbanOS dataset provisioning (see module docstring).")
    p.add_argument("--home", help="data home (default: URBANOS_HOME, .env, or %%LOCALAPPDATA%%\\UrbanOS)")
    sub = p.add_subparsers(dest="cmd", required=True)

    def common_install(sp):
        sp.add_argument("--release", help="release version (default: current_release in data-registry/registry.json)")
        sp.add_argument("--source", help="gdrive (default) | folder:<path> | rclone:<remote>:<path>")
        sp.add_argument("--profile", default="complete", choices=["complete", "research"])
        sp.add_argument("--keep-archives", action="store_true", help="keep downloaded archives after installing")
        sp.add_argument("--repair", action="store_true", help="move a damaged installed copy aside and reinstall it")
        sp.add_argument("--no-auth", action="store_true", help="never open the Google sign-in (fail instead)")

    sp = sub.add_parser("provision", help="first-time install (Setup UrbanOS.bat)")
    common_install(sp)
    sp.set_defaults(fn=cmd_provision)
    sp = sub.add_parser("update", help="install the registry release and switch to it (Update UrbanOS Data.bat)")
    common_install(sp)
    sp.set_defaults(fn=cmd_update)
    sp = sub.add_parser("rollback", help="switch to a previously installed release")
    sp.add_argument("--to")
    sp.set_defaults(fn=cmd_rollback)
    for name, fn, h in (("check", cmd_check, "fast preflight"), ("verify", cmd_verify, "full SHA-256 + DB verification")):
        sp = sub.add_parser(name, help=h)
        sp.add_argument("--live", action="store_true", help="also query the running backend")
        sp.set_defaults(fn=fn)
    sub.add_parser("status").set_defaults(fn=cmd_status)
    sp = sub.add_parser("auth", help="sign in to Google Drive (read-only)")
    sp.add_argument("--reset", action="store_true")
    sp.set_defaults(fn=cmd_auth)
    sp = sub.add_parser("set-oauth", help="save dedicated UrbanOS Google OAuth client credentials outside the repository")
    sp.add_argument("--json", help="path to downloaded Google Cloud client_secret_*.json")
    sp.add_argument("--client-id")
    sp.add_argument("--client-secret")
    sp.add_argument("--client-secret-stdin", action="store_true")
    sp.add_argument("--clear", action="store_true", help="remove saved OAuth client credentials")
    sp.set_defaults(fn=cmd_set_oauth)
    sp = sub.add_parser("inspect-folder", help="check whether a local folder contains all release archives")
    sp.add_argument("--path", required=True)
    sp.add_argument("--release")
    sp.add_argument("--profile", default="complete", choices=["complete", "research"])
    sp.set_defaults(fn=cmd_inspect_folder)
    sp = sub.add_parser("set-token", help="save your Cesium ion token to frontend/.env")
    sp.add_argument("--if-missing", action="store_true")
    sp.add_argument("--stdin", action="store_true", help="read the token from standard input")
    sp.set_defaults(fn=cmd_set_token)
    sp = sub.add_parser("db-snapshot", help="consistent copy of your working DB (+ .json metadata)")
    sp.add_argument("--label", default="snapshot")
    sp.add_argument("--out")
    sp.set_defaults(fn=cmd_db_snapshot)
    sp = sub.add_parser("db-restore", help="replace your working DB with a snapshot (current DB snapshotted first)")
    sp.add_argument("snapshot")
    sp.add_argument("--yes", action="store_true")
    sp.set_defaults(fn=cmd_db_restore)
    sp = sub.add_parser("adopt-seed", help="start a fresh working DB from a release seed (current DB snapshotted first)")
    sp.add_argument("--release")
    sp.add_argument("--yes", action="store_true")
    sp.set_defaults(fn=cmd_adopt_seed)
    sp = sub.add_parser("build-release", help="MAINTAINER: build archives + manifest for a new release")
    sp.add_argument("--version", required=True)
    sp.add_argument("--source-root", required=True, help="the UbranOS folder holding the maintainer data store")
    sp.add_argument("--out", required=True, help="staging folder; the release is written to <out>/<version>/")
    sp.add_argument("--spec")
    sp.add_argument("--seed", help="use this SQLite DB (e.g. an approved db-snapshot) as the seed instead of the spec's")
    sp.add_argument("--notes")
    sp.add_argument("--set-current", action="store_true")
    sp.add_argument("--accept-changed", action="store_true")
    sp.set_defaults(fn=cmd_build_release)
    sp = sub.add_parser("approve", help="MAINTAINER: mark a release approved (and current)")
    sp.add_argument("version")
    sp.add_argument("--no-current", action="store_true")
    sp.set_defaults(fn=cmd_approve)
    sp = sub.add_parser("upload", help="MAINTAINER: upload a built release to Drive (never overwrites)")
    sp.add_argument("--version", required=True)
    sp.add_argument("--dir", required=True, help="the built release folder <out>/<version>")
    sp.set_defaults(fn=cmd_upload)
    sp = sub.add_parser("verify-remote", help="compare the Drive copy with the manifest (size + MD5)")
    sp.add_argument("--version", required=True)
    sp.set_defaults(fn=cmd_verify_remote)

    a = p.parse_args(argv)
    try:
        return a.fn(a)
    except UrbanOSDataError as e:
        log("")
        log(f"ERROR: {e}")
        if e.remedy:
            log(f"WHAT TO DO: {e.remedy}")
        return e.code
    except KeyboardInterrupt:
        log("\nInterrupted. Run the same command again: finished downloads are kept and partial ones resume.")
        return 130


if __name__ == "__main__":
    sys.exit(main())
