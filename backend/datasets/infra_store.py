"""
Read-only access to the infrastructure spatial index built by `python -m datasets.pipelines.infra_index`
(docs/urbanos/INFRASTRUCTURE_DATA.md). bbox queries through SQLite R*Tree; geometry is WGS84 WKB.

Index location: env URBANOS_INFRA_INDEX (file), else <data dir>/derived/infra_index/<latest version>/infra_index.sqlite where
the data dir is URBANOS_DATA_DIR (canonical), URBANOS_DATA_ROOT (alias used by the pipelines), else datasets.vocab.data_root().
Missing index → every call reports `available: false` (nothing is invented).
"""
from __future__ import annotations

import contextlib
import json
import os
import re
import sqlite3
import threading
import time
from typing import Iterable, Iterator, Optional

from .vocab import data_root

_LOCAL = threading.local()
_GATE = threading.Lock()
_OPEN_ENTRIES: dict[int, "_ConEntry"] = {}
LAYER_ID = re.compile(r"^[a-z0-9_]{1,40}$")
DEFAULT_CAP = 2000
MAX_CAP = 5000


class _ConEntry:
    __slots__ = ("raw_path", "path", "con", "mtime", "lock", "closed")

    def __init__(self, raw_path: str, path: str, con: sqlite3.Connection, mtime: float) -> None:
        self.raw_path = raw_path
        self.path = path
        self.con = con
        self.mtime = mtime
        self.lock = threading.Lock()
        self.closed = False


def _norm(p: str | os.PathLike[str]) -> str:
    return os.path.normcase(os.path.abspath(os.fspath(p)))


def index_path() -> Optional[str]:
    p = os.environ.get("URBANOS_INFRA_INDEX")
    if p:
        return p if os.path.exists(p) else None
    roots = [os.environ.get("URBANOS_DATA_DIR"), os.environ.get("URBANOS_DATA_ROOT"), data_root()]
    for r in roots:
        if not r:
            continue
        base = os.path.join(r, "derived", "infra_index")
        if os.path.isdir(base):
            from .paths import version_key
            for v in sorted(os.listdir(base), key=version_key, reverse=True):
                f = os.path.join(base, v, "infra_index.sqlite")
                if os.path.exists(f):
                    return f
    return None


def _close_entry(entry: _ConEntry) -> None:
    with entry.lock:
        if entry.closed:
            return
        entry.closed = True
        try:
            entry.con.close()
        except Exception:  # noqa: BLE001
            pass


def _acquire_entry() -> Optional[_ConEntry]:
    p = index_path()
    if p is None:
        _reset()
        return None
    norm_p = _norm(p)
    stale: Optional[_ConEntry] = None
    with _GATE:
        m = os.path.getmtime(p)
        cached: Optional[_ConEntry] = getattr(_LOCAL, "entry", None)
        if cached is not None and (cached.closed or cached.raw_path != p or cached.mtime != m):
            _OPEN_ENTRIES.pop(id(cached.con), None)
            _LOCAL.entry = None
            _LOCAL.con = None
            stale = cached
            cached = None
        if cached is None:
            dead = [cid for cid, e in _OPEN_ENTRIES.items() if e.closed]
            for cid in dead:
                _OPEN_ENTRIES.pop(cid, None)
            con = sqlite3.connect(f"file:{p}?mode=ro", uri=True, check_same_thread=False)
            cached = _ConEntry(p, norm_p, con, m)
            _OPEN_ENTRIES[id(con)] = cached
            _LOCAL.entry = cached
            _LOCAL.con = (p, con, m)
    if stale is not None:
        _close_entry(stale)
    return cached


@contextlib.contextmanager
def _lease() -> Iterator[Optional[sqlite3.Connection]]:
    """Borrow this thread's connection while holding its per-connection lock."""
    while True:
        entry = _acquire_entry()
        if entry is None:
            yield None
            return
        with entry.lock:
            if entry.closed:
                if getattr(_LOCAL, "entry", None) is entry:
                    _LOCAL.entry = None
                    _LOCAL.con = None
                continue
            try:
                yield entry.con
            except sqlite3.DatabaseError:
                entry.closed = True
                if getattr(_LOCAL, "entry", None) is entry:
                    _LOCAL.entry = None
                    _LOCAL.con = None
                try:
                    entry.con.close()
                except Exception:  # noqa: BLE001
                    pass
                raise
            return


def _reset() -> None:
    cached: Optional[_ConEntry] = getattr(_LOCAL, "entry", None)
    _LOCAL.entry = None
    _LOCAL.con = None
    if cached is not None:
        with _GATE:
            _OPEN_ENTRIES.pop(id(cached.con), None)
        _close_entry(cached)


def close_for_path(path: str | os.PathLike[str]) -> None:
    """Close any cached read-only connections pointing at `path` (serialized per connection)."""
    target = _norm(path)
    with _GATE:
        hits = [e for e in _OPEN_ENTRIES.values() if e.path == target]
        for e in hits:
            _OPEN_ENTRIES.pop(id(e.con), None)
    for e in hits:
        _close_entry(e)
    cur = getattr(_LOCAL, "entry", None)
    if cur is not None and cur.closed:
        _LOCAL.entry = None
        _LOCAL.con = None


def replace_file(src: str | os.PathLike[str], dst: str | os.PathLike[str]) -> None:
    """Atomically replace `dst` with `src`, safely closing cached readers if Windows locks the target."""
    try:
        os.replace(src, dst)
        return
    except PermissionError:
        pass
    target = _norm(dst)
    with _GATE:
        hits = [e for e in _OPEN_ENTRIES.values() if e.path == target]
        for e in hits:
            _OPEN_ENTRIES.pop(id(e.con), None)
        for e in hits:
            _close_entry(e)
        cur = getattr(_LOCAL, "entry", None)
        if cur is not None and cur.closed:
            _LOCAL.entry = None
            _LOCAL.con = None
        for attempt in range(4):
            try:
                os.replace(src, dst)
                return
            except PermissionError:
                if attempt == 3:
                    raise
                time.sleep(0.01)


def _retry(fn):
    """One retry on a fresh connection when SQLite reports a read error (seen once on the network filesystem right after
    the index file was replaced: pages of the old and new file mixed in one connection)."""
    def wrapper(*a, **kw):
        try:
            return fn(*a, **kw)
        except sqlite3.DatabaseError:
            _reset()
            return fn(*a, **kw)
    wrapper.__name__ = fn.__name__
    wrapper.__wrapped__ = fn
    wrapper.__doc__ = fn.__doc__
    return wrapper


@_retry
def status() -> dict:
    p = index_path()
    if p is None:
        return {"available": False, "reason": "Municipal infrastructure layers are not installed on this computer."}
    with _lease() as con:
        if con is None:
            return {"available": False, "reason": "Municipal infrastructure layers are not installed on this computer."}
        meta = dict(con.execute("select key, value from meta").fetchall()) if _has(con, "meta") else {}
    return {"available": True, "path": p, "built_at": meta.get("built_at"), "git_commit": meta.get("git_commit"), "crs": meta.get("crs", "EPSG:4326"),
            "fingerprint": f"{os.path.basename(os.path.dirname(p))}|{meta.get('built_at')}|{os.path.getsize(p)}"}


def _has(con, table: str) -> bool:
    return con.execute("select 1 from sqlite_master where name=?", (table,)).fetchone() is not None


@_retry
def layers() -> list[dict]:
    with _lease() as con:
        if con is None:
            return []
        cols = [c[1] for c in con.execute("pragma table_info(layers)")]
        out = []
        for row in con.execute("select * from layers order by grp, subgroup, id"):
            d = dict(zip(cols, row))
            meta = json.loads(d.pop("meta") or "{}")
            d.pop("reserved", None)
            d["group"] = d.pop("grp")
            d.update({"active": meta.get("active", True), "notes": meta.get("notes", ""), "feature_count": meta.get("feature_count"),
                      "bbox": meta.get("bbox"), "geometry_types": meta.get("geometry_types")})
            d["available"] = _has(con, f"f_{d['id']}")
            out.append(d)
        return out


def layer(lid: str) -> Optional[dict]:
    return next((l for l in layers() if l["id"] == lid), None)


@_retry
def query(lid: str, bbox: Iterable[float], limit: int = DEFAULT_CAP, where: Optional[dict] = None) -> dict:
    """Features of one layer intersecting bbox (by R*Tree bbox, then exact geometry). Capped: `total_in_bbox` counts R*Tree
    candidates (an upper bound on intersecting features), `returned` is what is sent, `not_shown` the difference."""
    import shapely
    from shapely.geometry import box, mapping
    if not LAYER_ID.match(lid):
        raise KeyError(lid)
    x0, y0, x1, y1 = (float(v) for v in bbox)
    limit = max(1, min(int(limit), MAX_CAP))
    b = box(x0, y0, x1, y1)
    with _lease() as con:
        if con is None or not _has(con, f"f_{lid}"):
            raise KeyError(lid)
        (total,) = con.execute(f"select count(*) from r_{lid} where max_lon>=? and min_lon<=? and max_lat>=? and min_lat<=?", (x0, x1, y0, y1)).fetchone()
        feats = []
        cur = con.execute(f"select f.fid, f.ext_id, f.props, f.wkb from r_{lid} r join f_{lid} f on f.fid=r.fid "
                          "where r.max_lon>=? and r.min_lon<=? and r.max_lat>=? and r.min_lat<=?", (x0, x1, y0, y1))
        try:
            for fid, ext, props, wkb in cur:
                p = json.loads(props)
                if where and any(p.get(k) not in v for k, v in where.items()):
                    continue
                g = shapely.from_wkb(wkb)
                if not g.intersects(b):
                    continue
                feats.append({"type": "Feature", "id": fid, "properties": {"_fid": fid, "_ext_id": ext, **p}, "geometry": mapping(g)})
                if len(feats) >= limit:
                    break
        finally:
            cur.close()
    truncated = len(feats) >= limit and total > len(feats)
    return {"type": "FeatureCollection", "layer": lid, "bbox": [x0, y0, x1, y1], "total_in_bbox": total, "returned": len(feats),
            "not_shown": max(0, total - len(feats)) if truncated else 0, "truncated": truncated, "cap": limit,
            "features": feats}


@_retry
def features_near(lid: str, bbox: Iterable[float], where: Optional[dict] = None, max_features: int = 50000):
    """(fid, ext_id, props, shapely geometry) for coordination; raises KeyError when the layer is missing."""
    import shapely
    if not LAYER_ID.match(lid):
        raise KeyError(lid)
    x0, y0, x1, y1 = (float(v) for v in bbox)
    out = []
    with _lease() as con:
        if con is None or not _has(con, f"f_{lid}"):
            raise KeyError(lid)
        cur = con.execute(
                f"select f.fid, f.ext_id, f.props, f.wkb from r_{lid} r join f_{lid} f on f.fid=r.fid "
                "where r.max_lon>=? and r.min_lon<=? and r.max_lat>=? and r.min_lat<=?", (x0, x1, y0, y1))
        try:
            for fid, ext, props, wkb in cur:
                p = json.loads(props)
                if where and any(p.get(k) not in v for k, v in where.items()):
                    continue
                out.append((fid, ext, p, shapely.from_wkb(wkb)))
                if len(out) >= max_features:
                    break
        finally:
            cur.close()
    return out


def iter_layer(lid: str):
    """Every (fid, ext_id, props, wkb) of a layer (importers)."""
    if not LAYER_ID.match(lid):
        raise KeyError(lid)
    with _lease() as con:
        if con is None or not _has(con, f"f_{lid}"):
            raise KeyError(lid)
        cur = con.execute(f"select fid, ext_id, props, wkb from f_{lid} order by fid")
        try:
            yield from cur
        finally:
            cur.close()
