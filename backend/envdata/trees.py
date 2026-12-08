"""Tree census 2019 bbox API over the R*Tree index (datasets.pipelines.tree_index).

Points are returned only when the box holds ≤ `limit` trees; otherwise pre-aggregated grid clusters (count + centroid per
cell, the finest grid level that keeps ≤ MAX_CELLS cells in view), with the total stated, so nothing is silently dropped.
"""
from __future__ import annotations

import contextlib
import os
import sqlite3
import threading
import time
from typing import Iterator, Sequence

from . import paths

DATASET, VERSION, FILE = "pmc_tree_census_2019_index", "v1", "trees_index.sqlite"
MAX_LIMIT = 5000
MAX_CELLS = 1500
MAX_POLYGON_CANDIDATES = 200_000  # count_in_polygon loads candidates into memory; a city-wide polygon was ~4M rows
_local = threading.local()
_GATE = threading.Lock()
_OPEN_ENTRIES: dict[int, "_ConnEntry"] = {}


class _ConnEntry:
    __slots__ = ("path", "conn", "mtime", "lock", "closed")

    def __init__(self, path: str, conn: sqlite3.Connection, mtime: float) -> None:
        self.path = path
        self.conn = conn
        self.mtime = mtime
        self.lock = threading.Lock()
        self.closed = False


def _norm(p: str | os.PathLike[str]) -> str:
    return os.path.normcase(os.path.abspath(os.fspath(p)))


def db_path():
    return paths.derived(DATASET, VERSION, FILE)


def _close_entry(entry: _ConnEntry) -> None:
    with entry.lock:
        if entry.closed:
            return
        entry.closed = True
        try:
            entry.conn.close()
        except Exception:  # noqa: BLE001
            pass


def _acquire_entry() -> _ConnEntry:
    """Return this thread's open connection entry, reopening if the file changed or was closed."""
    p = str(db_path())
    norm_p = _norm(p)
    stale: _ConnEntry | None = None
    with _GATE:
        m = os.path.getmtime(p)
        entry: _ConnEntry | None = getattr(_local, "entry", None)
        if entry is not None and (entry.closed or entry.path != norm_p or entry.mtime != m):
            _OPEN_ENTRIES.pop(id(entry.conn), None)
            _local.entry = None
            _local.conn = None
            stale = entry
            entry = None
        if entry is None:
            # Prune any dead entries flagged closed by a reader error path
            dead = [cid for cid, e in _OPEN_ENTRIES.items() if e.closed]
            for cid in dead:
                _OPEN_ENTRIES.pop(cid, None)
            c = sqlite3.connect(f"file:{p}?mode=ro", uri=True, check_same_thread=False)
            c.row_factory = sqlite3.Row
            entry = _ConnEntry(norm_p, c, m)
            _OPEN_ENTRIES[id(c)] = entry
            _local.entry = entry
            _local.conn = c
    if stale is not None:
        _close_entry(stale)
    return entry


@contextlib.contextmanager
def _lease() -> Iterator[sqlite3.Connection]:
    """Borrow a thread-local connection while holding its per-connection lock (safe against concurrent close)."""
    while True:
        entry = _acquire_entry()
        with entry.lock:
            if entry.closed:
                if getattr(_local, "entry", None) is entry:
                    _local.entry = None
                    _local.conn = None
                continue
            try:
                yield entry.conn
            except sqlite3.DatabaseError:
                entry.closed = True
                if getattr(_local, "entry", None) is entry:
                    _local.entry = None
                    _local.conn = None
                try:
                    entry.conn.close()
                except Exception:  # noqa: BLE001
                    pass
                raise
            return


def _close() -> None:
    entry: _ConnEntry | None = getattr(_local, "entry", None)
    _local.entry = None
    _local.conn = None
    if entry is not None:
        with _GATE:
            _OPEN_ENTRIES.pop(id(entry.conn), None)
        _close_entry(entry)


def close_for_path(path: str | os.PathLike[str]) -> None:
    """Close any cached read-only connections pointing at `path` (serialized per connection)."""
    target = _norm(path)
    with _GATE:
        hits = [e for e in _OPEN_ENTRIES.values() if e.path == target]
        for e in hits:
            _OPEN_ENTRIES.pop(id(e.conn), None)
    for e in hits:
        _close_entry(e)
    cur = getattr(_local, "entry", None)
    if cur is not None and cur.closed:
        _local.entry = None
        _local.conn = None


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
            _OPEN_ENTRIES.pop(id(e.conn), None)
        for e in hits:
            _close_entry(e)
        cur = getattr(_local, "entry", None)
        if cur is not None and cur.closed:
            _local.entry = None
            _local.conn = None
        for attempt in range(4):
            try:
                os.replace(src, dst)
                return
            except PermissionError:
                if attempt == 3:
                    raise
                time.sleep(0.01)


def _retry(fn):
    """One retry on a fresh connection after an SQLite read error ("database disk image is malformed" was seen on the
    network filesystem right after an index file was replaced)."""
    def wrapper(*a, **kw):
        try:
            return fn(*a, **kw)
        except sqlite3.DatabaseError:
            _close()
            return fn(*a, **kw)
    wrapper.__name__, wrapper.__doc__, wrapper.__wrapped__ = fn.__name__, fn.__doc__, fn
    return wrapper


_WHERE = ("r.maxx>=? AND r.minx<=? AND r.maxy>=? AND r.miny<=? "
          "AND t.lon>=? AND t.lon<=? AND t.lat>=? AND t.lat<=?")


def _args(b):
    return (b[0], b[2], b[1], b[3], b[0], b[2], b[1], b[3])


def _levels(c) -> list[float]:
    r = c.execute("SELECT value FROM meta WHERE key='grid_levels_deg'").fetchone()
    return [float(x) for x in r[0].split(",")]


def pick_level(bbox: Sequence[float], levels: Sequence[float], max_cells: int = MAX_CELLS) -> int:
    """Finest level whose cell count over the box stays ≤ max_cells (pure)."""
    best = 0
    for i, s in enumerate(levels):
        n = ((bbox[2] - bbox[0]) / s + 1) * ((bbox[3] - bbox[1]) / s + 1)
        if n <= max_cells:
            best = i
    return best


def _grid_sum(c, level: int, s: float, bbox) -> list[sqlite3.Row]:
    gx0, gx1 = int(bbox[0] // s), int(bbox[2] // s)
    gy0, gy1 = int(bbox[1] // s), int(bbox[3] // s)
    return c.execute("SELECT gx, gy, n, sum_lon, sum_lat FROM grid WHERE level=? AND gx BETWEEN ? AND ? AND gy BETWEEN ? AND ?",
                     (level, gx0, gx1, gy0, gy1)).fetchall()


@_retry
def query(bbox: Sequence[float], limit: int = 2000) -> dict:
    limit = max(1, min(MAX_LIMIT, int(limit)))
    with _lease() as c:
        levels = _levels(c)
        finest = len(levels) - 1
        # exact count via the R*Tree when the box is small enough that the finest grid estimate is modest
        est = sum(r["n"] for r in _grid_sum(c, finest, levels[finest], bbox))
        total = None
        # R*Tree bounds are float32 (rounded outward): select by overlap, then filter on the exact float64 coordinates
        if est <= 60000:
            total = c.execute("SELECT count(*) FROM trees_rt r JOIN trees t ON t.id=r.id WHERE " + _WHERE, _args(bbox)).fetchone()[0]
        if total is not None and total <= limit:
            rows = c.execute(
                """SELECT t.id, t.lon, t.lat, t.girth_cm, t.height_m, t.canopy_dia_m, t.condition, t.ownership, t.ward, t.is_rare,
                          s.botanical_name, s.common_name, s.local_name
                   FROM trees_rt r JOIN trees t ON t.id=r.id LEFT JOIN species s ON s.id=t.species_id
                   WHERE """ + _WHERE, _args(bbox)).fetchall()
            return {"mode": "points", "total": total, "returned": len(rows), "limit": limit, "points": [dict(r) for r in rows]}
        level = pick_level(bbox, levels)
        s = levels[level]
        cells = [{"lon": r["sum_lon"] / r["n"], "lat": r["sum_lat"] / r["n"], "n": r["n"], "cell_deg": s}
                 for r in _grid_sum(c, level, s, bbox)]
    cells = [x for x in cells if bbox[0] <= x["lon"] <= bbox[2] and bbox[1] <= x["lat"] <= bbox[3]]
    in_cells = sum(x["n"] for x in cells)
    return {"mode": "clusters", "total": total if total is not None else in_cells, "total_exact": total is not None,
            "returned": 0, "limit": limit, "cell_deg": s, "clusters": cells,
            "message": f"{(total if total is not None else in_cells):,} trees in view — more than the {limit:,}-point cap; "
                       f"shown as {len(cells):,} grid clusters ({s}° cells). Zoom in to see individual trees."}


TILE_CELLS = 4          # a tile is TILE_CELLS × TILE_CELLS grid cells of its level
TILE_MAX_LIMIT = MAX_LIMIT


@_retry
def tile(level: int, tx: int, ty: int, limit: int = 500) -> dict:
    """Trees of one map tile, for the browser's tiled, cached tree layer.

    A tile at `level` is the 4 × 4 block of that level's grid cells with gx // 4 == tx and gy // 4 == ty. Membership is
    the index pipeline's own cell assignment (int(lon // size)), so the tiles of a level partition the census exactly:
    every tree is in one tile, and the total is the sum of the pipeline's cell counts (exact, no estimate).
    Points are returned when the tile holds ≤ `limit` trees (checked against that total), else the tile's cells as
    clusters (count + centroid).
    """
    limit = max(1, min(TILE_MAX_LIMIT, int(limit)))
    with _lease() as c:
        levels = _levels(c)
        if not 0 <= level < len(levels):
            raise ValueError(f"level must be 0..{len(levels) - 1}")
        s = levels[level]
        k = TILE_CELLS
        rows = c.execute("SELECT gx, gy, n, sum_lon, sum_lat FROM grid WHERE level=? AND gx BETWEEN ? AND ? AND gy BETWEEN ? AND ?",
                         (level, tx * k, tx * k + k - 1, ty * k, ty * k + k - 1)).fetchall()
        total = sum(r["n"] for r in rows)
        bbox = [tx * k * s, ty * k * s, (tx + 1) * k * s, (ty + 1) * k * s]
        base = {"level": level, "cell_deg": s, "tile": [tx, ty], "bbox": bbox, "total": total, "total_exact": True, "limit": limit}
        if total <= limit:
            if total == 0:
                return {**base, "mode": "points", "returned": 0, "points": []}
            pad = s * 1e-6   # candidates a hair outside the box; the cell rule below decides membership exactly
            b = [bbox[0] - pad, bbox[1] - pad, bbox[2] + pad, bbox[3] + pad]
            cand = c.execute(
                """SELECT t.id, t.lon, t.lat, t.girth_cm, t.height_m, t.canopy_dia_m, t.condition, t.ownership, t.ward, t.is_rare,
                          s.botanical_name, s.common_name, s.local_name
                   FROM trees_rt r JOIN trees t ON t.id=r.id LEFT JOIN species s ON s.id=t.species_id
                   WHERE """ + _WHERE, _args(b)).fetchall()
            pts = [dict(r) for r in cand if int(r["lon"] // s) // k == tx and int(r["lat"] // s) // k == ty]
            return {**base, "mode": "points", "returned": len(pts), "points": pts}
        cells = [{"lon": r["sum_lon"] / r["n"], "lat": r["sum_lat"] / r["n"], "n": r["n"]} for r in rows]
        return {**base, "mode": "clusters", "returned": 0, "clusters": cells}


@_retry
def count_in_polygon(geom_4326: dict) -> dict:
    """Trees whose point lies inside a WGS84 polygon (used by feasibility screening's treesInFootprint slot)."""
    from shapely.geometry import Point

    from .render import polygon_4326
    g = polygon_4326(geom_4326)
    b = g.bounds
    with _lease() as c:
        (cand,) = c.execute("SELECT count(*) FROM trees_rt r JOIN trees t ON t.id=r.id WHERE " + _WHERE, _args(b)).fetchone()
        if cand > MAX_POLYGON_CANDIDATES:
            raise ValueError(f"polygon too large: {cand:,} trees in its bounding box (limit {MAX_POLYGON_CANDIDATES:,}); draw a smaller area")
        rows = c.execute("""SELECT t.lon, t.lat, t.condition, t.is_rare FROM trees_rt r JOIN trees t ON t.id=r.id
                            WHERE """ + _WHERE, _args(b)).fetchall()
    from shapely.prepared import prep
    pg = prep(g)
    inside = [r for r in rows if pg.contains(Point(r["lon"], r["lat"]))]
    return {"count": len(inside), "rare": sum(1 for r in inside if r["is_rare"] == 1),
            "data_class": "observed", "vintage": "2019", "suitability": "screening",
            "note": "PMC tree census 2019 points inside the footprint. Trees felled/planted since 2019 are not reflected; a Trees Act survey is still required."}
