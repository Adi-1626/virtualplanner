"""Tests for scripts/data/urbanos_data.py (stdlib + pytest; no network, no real datasets).

Run:  backend\\.venv\\Scripts\\python -m pytest -q scripts/data/tests
"""
from __future__ import annotations

import contextlib
import importlib.util
import json
import sqlite3
import sys
import zipfile
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("urbanos_data", HERE.parent / "urbanos_data.py")
ud = importlib.util.module_from_spec(spec)
sys.modules["urbanos_data"] = ud
spec.loader.exec_module(ud)


# ----------------------------------------------------------------------------------------------- fixtures
def _db(path: Path, ddl: list[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(path)
    for s in ddl:
        con.execute(s)
    con.commit()
    con.close()


def make_source(root: Path, osm_rows: int = 3) -> None:
    for old in root.rglob("*") if root.exists() else []:
        if old.is_file():
            old.unlink()
    extra = [] if osm_rows == 3 else ["insert into city_objects values ('seed2','road')"]
    _db(root / "db" / "app.db", ["create table city_objects(id text, type text)", "insert into city_objects values ('r1','road'),('b1','building')", *extra,
                                  "create table areas(id text)", "create table scenarios(id text)"])
    meta = json.dumps(["roads", "signals", "buildings", "metro"])
    _db(root / "osm" / "osm_index.db", ["create table meta(key text, value text)", f"insert into meta values ('capabilities', '{meta}')",
                                        "create table ways(id)", *["insert into ways values (1)"] * osm_rows, "create table signals(id)", "insert into signals values (1)",
                                        "create table infrastructure(category text)", "insert into infrastructure values ('buildings'),('metro')"])
    _db(root / "osm" / "feasibility_layers.db", ["create table meta(key, value)", "create table features(key, category, element)", "insert into features values (1,'water','{}')"])
    _db(root / "d" / "infra_index.sqlite", ["create table layers(id)", "insert into layers values ('sewer')"])
    _db(root / "d" / "trees_index.sqlite", ["create table species(id)", "insert into species values (1)"])
    (root / "d" / "demand.json").write_text('{"zones": []}', encoding="utf-8")


def make_spec(path: Path) -> Path:
    spec_doc = {"profile": "complete", "assets": [
        {"name": "core-db-osm", "files": [
            {"src": "db/app.db", "dest": "seed/app-seed.db", "dataset": "app_seed_db", "sqlite_snapshot": True},
            {"src": "osm/osm_index.db", "dest": "osm/osm_index.db", "dataset": "osm_index"},
            {"src": "osm/feasibility_layers.db", "dest": "osm/feasibility_layers.db", "dataset": "feasibility_layers"}]},
        {"name": "infra-index", "files": [{"src": "d/infra_index.sqlite", "dest": "derived/infra_index/v1/infra_index.sqlite", "dataset": "infra_index"}]},
        {"name": "trees-index", "files": [{"src": "d/trees_index.sqlite", "dest": "derived/pmc_tree_census_2019_index/v1/trees_index.sqlite", "dataset": "trees"}]},
        {"name": "synthetic-demand", "files": [{"src": "d/demand.json", "dest": "synthetic/demand-v1/out/pune_synthetic_demand_v2.json", "dataset": "demand"}]},
    ]}
    path.write_text(json.dumps(spec_doc), encoding="utf-8")
    return path


@pytest.fixture()
def env(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    reg = repo / "data-registry"
    (reg / "releases").mkdir(parents=True)
    for p in ud.REPO_RUNTIME_FILES:
        f = repo / p[0]
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text("{}", encoding="utf-8")
    (repo / "frontend").mkdir()
    (repo / "frontend" / ".env").write_text("VITE_API_BASE=http://localhost:8000\nVITE_CESIUM_ION_TOKEN=eyJhbGciOi.eyJqdGkiOi.sig_-x\n", encoding="utf-8")
    (reg / "registry.json").write_text(json.dumps({"current_release": None, "releases": [], "sources": {"gdrive": {"remote_name": "x", "folder_id": None}},
                                                   "tools": {}}), encoding="utf-8")
    monkeypatch.setattr(ud, "REPO", repo)
    monkeypatch.setattr(ud, "REGISTRY_DIR", reg)
    for k in list(ud.managed_env(ud.Home(tmp_path), "x")) + ["URBANOS_DATA_SOURCE"]:
        monkeypatch.delenv(k, raising=False)
    src = tmp_path / "src"
    make_source(src)
    spec_path = make_spec(tmp_path / "spec.json")
    out = tmp_path / "out"
    home = tmp_path / "home"

    def build(version, **kw):
        args = ["build-release", "--version", version, "--source-root", str(src), "--out", str(out), "--spec", str(spec_path), "--set-current"]
        for k, v in kw.items():
            args += [f"--{k}", v]
        assert ud.main(args) == 0
        assert ud.main(["approve", version]) == 0
        return out / version

    class E:
        pass

    e = E()
    e.repo, e.src, e.out, e.home, e.build, e.tmp = repo, src, out, home, build, tmp_path
    return e


def run(e, *args) -> int:
    return ud.main(["--home", str(e.home), *args])


# ----------------------------------------------------------------------------------------------- tests
def test_provision_installs_verifies_and_writes_env(env):
    rel = env.build("2026.12.0")
    assert run(env, "provision", "--source", f"folder:{env.out}") == 0
    home = ud.Home(env.home)
    rd = home.release_dir("2026.12.0")
    assert (rd / "osm" / "osm_index.db").is_file()
    assert not (rd / "osm" / "osm_index.db").stat().st_mode & 0o200, "installed dataset files are read-only"
    assert home.working_db.is_file()
    dotenv = ud.read_dotenv(env.repo / ".env")
    assert dotenv["URBANOS_MODE"] == "research"
    assert dotenv["URBANOS_DATA_RELEASE"] == "2026.12.0"
    assert dotenv["DATABASE_URL"].endswith("/work/app.db")
    assert dotenv["TWINCITY_OSM_INDEX"].endswith("/datasets/releases/2026.12.0/osm/osm_index.db")
    # token untouched, no secrets in .env
    assert "eyJ" in (env.repo / "frontend" / ".env").read_text()
    assert "eyJ" not in (env.repo / ".env").read_text()
    assert run(env, "verify") == 0
    assert not list((home.downloads).rglob("*.zip")), "archives are removed after a verified install"
    assert rel.is_dir()


def test_check_reports_missing_file_and_feature(env, capsys):
    env.build("2026.12.0")
    assert run(env, "provision", "--source", f"folder:{env.out}") == 0
    f = ud.Home(env.home).release_dir("2026.12.0") / "derived/infra_index/v1/infra_index.sqlite"
    ud.make_writable(f)
    f.unlink()
    capsys.readouterr()
    assert run(env, "check") == 2
    out = capsys.readouterr().out
    assert "MISSING" in out and "Explore municipal layers" in out


class FlakySource(ud.FolderSource):
    """Breaks the stream after `cut` bytes on the first open, like a dropped connection."""

    def __init__(self, root, cut):
        super().__init__(root)
        self.cut, self.opens = cut, []

    @contextlib.contextmanager
    def open_stream(self, rel, offset):
        self.opens.append(offset)
        with super().open_stream(rel, offset) as f:
            if len(self.opens) == 1:
                class Cut:
                    def __init__(s):
                        s.left = self.cut

                    def read(s, n):
                        if s.left <= 0:
                            raise ud.SourceError("transient", "connection reset")
                        b = f.read(min(n, s.left))
                        s.left -= len(b)
                        return b
                yield Cut()
            else:
                yield f


def test_fetch_resumes_after_interruption(env, monkeypatch):
    rel = env.build("2026.12.0")
    m = ud.load_manifest("2026.12.0")
    a = next(x for x in m["assets"] if x["name"] == "core-db-osm")
    src = FlakySource(env.out, cut=1000)
    monkeypatch.setattr(ud.time, "sleep", lambda s: None)
    dest = env.tmp / "dl" / a["file"]
    ud.fetch(src, f"2026.12.0/{a['file']}", dest, a["bytes"], a["sha256"], a["file"])
    assert src.opens == [0, 1000], "second attempt resumes at the byte where the first stopped"
    assert ud.sha256_file(dest) == a["sha256"]
    assert rel.is_dir()


def test_sha_mismatch_is_rejected_and_nothing_installed(env, monkeypatch):
    rel = env.build("2026.12.0")
    m = ud.load_manifest("2026.12.0")
    a = next(x for x in m["assets"] if x["name"] == "trees-index")
    p = rel / a["file"]
    data = bytearray(p.read_bytes())
    data[-30] ^= 0xFF  # same size, different content
    p.write_bytes(bytes(data))
    monkeypatch.setattr(ud.time, "sleep", lambda s: None)
    assert run(env, "provision", "--source", f"folder:{env.out}") != 0
    assert "2026.12.0" not in ud.Home(env.home).installed()


def test_unsafe_archive_member_is_refused(tmp_path):
    with pytest.raises(ud.UrbanOSDataError):
        ud.safe_member_target(tmp_path, "../evil.txt")
    with pytest.raises(ud.UrbanOSDataError):
        ud.safe_member_target(tmp_path, "C:/Windows/evil.txt")
    assert ud.safe_member_target(tmp_path, "derived/x/v1/a.json").is_relative_to(tmp_path)


def test_archive_with_unexpected_member_is_refused(env, tmp_path):
    env.build("2026.12.0")
    m = ud.load_manifest("2026.12.0")
    a = next(x for x in m["assets"] if x["name"] == "synthetic-demand")
    bad = tmp_path / "bad.zip"
    with zipfile.ZipFile(bad, "w") as z:
        z.writestr(a["files"][0]["path"], "x")
        z.writestr("extra/unlisted.txt", "x")
    with pytest.raises(ud.UrbanOSDataError, match="does not match the manifest"):
        ud.extract_asset(bad, a, tmp_path / "stage")


def test_installed_release_is_immutable(env):
    env.build("2026.12.0")
    assert run(env, "provision", "--source", f"folder:{env.out}") == 0
    mp = ud.manifest_path("2026.12.0")
    doc = json.loads(mp.read_text())
    doc["notes"] = "edited after approval"
    mp.write_text(json.dumps(doc))
    assert run(env, "update", "--source", f"folder:{env.out}") == 2
    assert run(env, "check") == 2


def test_build_refuses_existing_version(env):
    env.build("2026.12.0")
    assert ud.main(["build-release", "--version", "2026.12.0", "--source-root", str(env.src), "--out", str(env.tmp / "o2")]) == 2


def test_update_keeps_working_db_reuses_unchanged_assets_and_rolls_back(env, capsys):
    env.build("2026.12.0")
    assert run(env, "provision", "--source", f"folder:{env.out}") == 0
    home = ud.Home(env.home)
    con = sqlite3.connect(home.working_db)
    con.execute("insert into city_objects values ('mine','road')")  # user-created object
    con.commit()
    con.close()
    # new release: OSM index changed, and a new seed
    make_source(env.src, osm_rows=7)
    env.build("2026.12.1")
    capsys.readouterr()
    assert run(env, "update", "--source", f"folder:{env.out}") == 0
    out = capsys.readouterr().out
    assert "unchanged since release 2026.12.0" in out  # infra/trees/demand reused, not downloaded
    assert "NEW approved database seed" in out
    ids = [r[0] for r in sqlite3.connect(home.working_db).execute("select id from city_objects")]
    assert "mine" in ids, "the working DB is never replaced by an update"
    assert home.active()["release"] == "2026.12.1"
    assert ud.read_dotenv(env.repo / ".env")["URBANOS_DATA_RELEASE"] == "2026.12.1"
    # rollback (registry still names 2026.12.1, so check reports the deliberate rollback)
    assert run(env, "rollback") == 0
    assert home.active()["release"] == "2026.12.0"
    assert ud.read_dotenv(env.repo / ".env")["URBANOS_DATA_RELEASE"] == "2026.12.0"
    assert "mine" in [r[0] for r in sqlite3.connect(home.working_db).execute("select id from city_objects")]
    assert run(env, "update", "--source", f"folder:{env.out}") == 0
    assert home.active()["release"] == "2026.12.1"


def test_snapshot_and_restore_back_up_first(env, monkeypatch):
    env.build("2026.12.0")
    assert run(env, "provision", "--source", f"folder:{env.out}") == 0
    home = ud.Home(env.home)
    monkeypatch.setattr(ud, "backend_running", lambda port=8000: False)
    assert run(env, "db-snapshot", "--label", "before edit") == 0
    snap = sorted(home.snapshots.glob("*-before-edit.db"))[0]
    meta = json.loads(snap.with_suffix(".json").read_text())
    assert meta["summary"]["city_objects"] == 2
    con = sqlite3.connect(home.working_db)
    con.execute("delete from city_objects")
    con.commit()
    con.close()
    assert run(env, "db-restore", str(snap)) == 2  # needs --yes
    assert run(env, "db-restore", str(snap), "--yes") == 0
    assert sqlite3.connect(home.working_db).execute("select count(*) from city_objects").fetchone()[0] == 2
    assert list(home.snapshots.glob("*-before-restore.db")), "the replaced DB was snapshotted first"


def test_restore_refused_while_backend_runs(env, monkeypatch):
    env.build("2026.12.0")
    assert run(env, "provision", "--source", f"folder:{env.out}") == 0
    monkeypatch.setattr(ud, "backend_running", lambda port=8000: True)
    assert run(env, "adopt-seed", "--yes") == 2


def test_managed_block_preserves_user_lines(tmp_path):
    p = tmp_path / ".env"
    p.write_text("# mine\nSUMO_HOME=C:/sumo\nDATABASE_URL=sqlite:///old.db\n", encoding="utf-8")
    ud.write_managed_block(p, {"DATABASE_URL": "sqlite:///new.db", "URBANOS_MODE": "research"})
    ud.write_managed_block(p, {"DATABASE_URL": "sqlite:///newer.db", "URBANOS_MODE": "research"})
    text = p.read_text()
    assert "SUMO_HOME=C:/sumo" in text and "# mine" in text
    assert text.count(ud.ENV_BEGIN) == 1
    assert ud.read_dotenv(p)["DATABASE_URL"] == "sqlite:///newer.db"


@pytest.mark.parametrize("stderr,kind", [
    ("Failed to create file system: didn't find section in config file", "auth"),
    ("couldn't fetch token: invalid_grant: Token has been expired or revoked", "auth"),
    ("Error 403: rate_limit_exceeded", "auth"),
    ("googleapi: Error 403: The user does not have sufficient permissions for this file., insufficientFilePermissions", "permission"),
    ("error reading source root directory: directory not found", "missing"),
    ("googleapi: Error 429: Too Many Requests, rateLimitExceeded", "transient"),
])
def test_rclone_errors_are_classified(stderr, kind):
    assert ud.classify_rclone_error(stderr)[0] == kind


def test_folder_source_direct_and_releases_root_layouts(env, tmp_path):
    rel = env.build("2026.12.0")  # files directly inside rel: out/2026.12.0/urbanos-data-*.zip
    # Layout A: direct version folder selected in folder picker
    assert run(env, "inspect-folder", "--path", str(rel)) == 0
    assert run(env, "provision", "--source", f"folder:{rel}") == 0
    assert run(env, "verify") == 0

    # Layout B: UrbanOS-Data root containing releases/<version>/*.zip
    root_home = tmp_path / "home2"
    drive_root = tmp_path / "UrbanOS-Data"
    (drive_root / "releases" / "2026.12.0").mkdir(parents=True)
    for zf in rel.glob("*.zip"):
        (drive_root / "releases" / "2026.12.0" / zf.name).write_bytes(zf.read_bytes())
    assert ud.main(["inspect-folder", "--path", str(drive_root)]) == 0
    assert ud.main(["--home", str(root_home), "provision", "--source", f"folder:{drive_root}"]) == 0
    assert ud.main(["--home", str(root_home), "verify"]) == 0


def test_custom_oauth_client_config_and_rclone_args(env, tmp_path, monkeypatch):
    # Test importing Google Cloud Console installed client JSON
    raw_json = tmp_path / "client_secret_123.apps.googleusercontent.com.json"
    raw_json.write_text(json.dumps({
        "installed": {
            "client_id": "123-abc.apps.googleusercontent.com",
            "client_secret": "GOCSPX-secret-value",
            "auth_uri": "https://accounts.google.com/o/oauth2/auth",
            "token_uri": "https://oauth2.googleapis.com/token",
        }
    }), encoding="utf-8")
    assert run(env, "set-oauth", "--json", str(raw_json)) == 0
    home = ud.Home(env.home)
    assert home.oauth_file.is_file()
    assert not list(env.repo.rglob("*oauth*"))
    assert ud.load_gdrive_oauth(home) == ("123-abc.apps.googleusercontent.com", "GOCSPX-secret-value")

    # Configure folder_id + fake rclone and verify drive_auth passes client_id/client_secret
    reg_p = env.repo / "data-registry" / "registry.json"
    reg = json.loads(reg_p.read_text(encoding="utf-8"))
    reg["sources"]["gdrive"]["folder_id"] = "folder123"
    reg_p.write_text(json.dumps(reg), encoding="utf-8")

    fake_rclone = tmp_path / "rclone.exe"
    fake_rclone.write_text("stub", encoding="utf-8")
    monkeypatch.setattr(ud, "find_rclone", lambda h, download: fake_rclone)
    calls = []

    def fake_run(cmd, **kw):
        calls.append(cmd)
        class R:
            returncode = 0
            stdout = "x:\n" if "listremotes" in cmd else "[]"
            stderr = ""
        if "create" in cmd:
            ud.rclone_conf(home).parent.mkdir(parents=True, exist_ok=True)
            ud.rclone_conf(home).write_text("[x]\ntype = drive\nclient_id = 123-abc.apps.googleusercontent.com\n", encoding="utf-8")
        return R()

    monkeypatch.setattr(ud.subprocess, "run", fake_run)
    assert run(env, "auth") == 0
    create_calls = [c for c in calls if "create" in c]
    assert create_calls, "rclone config create should have been invoked"
    assert "client_id=123-abc.apps.googleusercontent.com" in create_calls[0]
    assert "client_secret=GOCSPX-secret-value" in create_calls[0]


def test_gdrive_without_folder_id_gives_maintainer_instruction(env, capsys):
    env.build("2026.12.0")
    assert run(env, "provision") == 2
    assert "folder ID is not set" in capsys.readouterr().out
