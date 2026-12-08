"""
backend/seed.py
═══════════════
Idempotent database seed script for UrbanOS (TwinCity).

Modes:
  1. Schema + base scenario only (default, used by CI and Research Mode setup):
       python seed.py

  2. Standard Development / Demo Mode (small synthetic demo database, no 10 GB
     external dataset or protected research database required):
       python seed.py --demo
       python seed.py --demo --reset          # recreate demo_twincity.db cleanly
       python seed.py --demo --db path/to.db  # write synthetic demo to custom path

Never copies or modifies protected research databases (`backend/twincity.db` is
refused in `--demo` mode unless `--force` is explicitly supplied).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(BACKEND_DIR))

DEMO_TIMESTAMP = "2026-01-01T00:00:00Z"

# ──────────────────────────────────────────────────────────────────────────────
# Default scenarios
# ──────────────────────────────────────────────────────────────────────────────

# Only the base scenario is seeded in minimal mode. Its id must be "base" —
# every object and the frontend use that id.
DEFAULT_SCENARIOS: list[dict] = [
    {
        "id": "base",
        "name": "Current City (Base)",
        "description": "Existing layout of the city infrastructure.",
        "year": 2026,
        "kind": "baseline",
    },
]

DEMO_SCENARIOS: list[dict] = [
    *DEFAULT_SCENARIOS,
    {
        "id": "demo_bus_priority",
        "name": "Demo Proposal: Bus Priority Corridor",
        "description": "Synthetic demonstration proposal adding a dedicated transit link.",
        "year": 2028,
        "kind": "proposal",
        "baseline_id": "base",
    },
]


def _configure_cli_env(args: argparse.Namespace) -> Path | None:
    """Configure DATABASE_URL and creation flags before importing database.connection."""
    os.environ.setdefault("URBANOS_ALLOW_CREATE_DB", "1")
    target_db: Path | None = None
    if args.db:
        target_db = Path(args.db).expanduser().resolve()
        os.environ["DATABASE_URL"] = f"sqlite:///{target_db.as_posix()}"
    elif args.demo and not os.environ.get("DATABASE_URL"):
        target_db = (BACKEND_DIR / "demo_twincity.db").resolve()
        os.environ["DATABASE_URL"] = f"sqlite:///{target_db.as_posix()}"

    if args.demo:
        db_url = os.environ.get("DATABASE_URL", "")
        protected = (BACKEND_DIR / "twincity.db").resolve()
        if db_url.startswith("sqlite:///"):
            resolved_str = db_url[len("sqlite:///"):]
            if Path(resolved_str).resolve() == protected and not args.force:
                raise SystemExit(
                    f"Refusing to run --demo against protected database {protected}. "
                    "Use default demo_twincity.db, pass --db <path>, or pass --force if intentional."
                )
        if args.reset and db_url.startswith("sqlite:///"):
            reset_path = Path(db_url[len("sqlite:///"):])
            for suffix in ("", "-wal", "-shm"):
                p = Path(str(reset_path) + suffix)
                if p.exists():
                    p.unlink()
    return target_db


def _build_demo_objects() -> list[dict]:
    """Deterministic synthetic Pune-centred demonstration network, buildings, zones, gateways, and utility."""
    lng0, lat0 = 73.8567, 18.5204
    dx = 0.0020  # ~210 m E-W
    dy = 0.0018  # ~200 m N-S
    provenance = {"source": "synthetic_demo", "confidence": 1.0, "updatedAt": DEMO_TIMESTAMP}

    def road(oid: str, name: str, coords: list[list[float]], *, scenario_id: str = "base",
             road_class: str = "arterial", lanes: int = 4, speed: int = 50,
             capacity: int = 2000, junctions: list[str] | None = None,
             bus_lane: bool = False) -> dict:
        width = lanes * 3.5 + 3.0
        return {
            "id": oid,
            "type": "road",
            "name": name,
            "layer_id": "roads",
            "scenario_id": scenario_id,
            "coordinates": coords,
            "properties": {
                "roadClass": road_class,
                "width": width,
                "laneCount": lanes,
                "laneWidth": 3.5,
                "hasDivider": lanes >= 4,
                "dividerWidth": 1.2 if lanes >= 4 else 0.0,
                "hasFootpath": True,
                "footpathWidth": 1.8,
                "speedLimit": speed,
                "isOneWay": False,
                "trafficCapacity": capacity,
                "hasBusLane": bus_lane,
                "connectedJunctions": junctions or [],
                "provenance": provenance,
                "createdAt": DEMO_TIMESTAMP,
                "updatedAt": DEMO_TIMESTAMP,
            },
        }

    def junction(oid: str, name: str, coord: list[float], roads: list[str], signaled: bool = True) -> dict:
        return {
            "id": oid,
            "type": "junction",
            "name": name,
            "layer_id": "junctions",
            "scenario_id": "base",
            "coordinates": coord,
            "properties": {
                "connectedRoads": roads,
                "hasSignals": signaled,
                "signalTiming": 90 if signaled else 0,
                "controlType": "signal" if signaled else "priority",
                "provenance": provenance,
                "createdAt": DEMO_TIMESTAMP,
                "updatedAt": DEMO_TIMESTAMP,
            },
        }

    def building(oid: str, name: str, x: float, y: float, w: float, h: float, *,
                 usage: str, height_m: float, floors: int, pop: int) -> dict:
        return {
            "id": oid,
            "type": "building",
            "name": name,
            "layer_id": "buildings",
            "scenario_id": "base",
            "coordinates": [
                [x, y, 0],
                [x + w, y, 0],
                [x + w, y + h, 0],
                [x, y + h, 0],
                [x, y, 0],
            ],
            "properties": {
                "usageType": usage,
                "height": height_m,
                "floors": floors,
                "population": pop,
                "parkingSpaces": max(10, pop // 4),
                "waterDemand": pop * 135,
                "electricityDemand": pop * 6,
                "constructionYear": 2022,
                "provenance": provenance,
                "createdAt": DEMO_TIMESTAMP,
                "updatedAt": DEMO_TIMESTAMP,
            },
        }

    nw = [lng0 - dx, lat0 + dy, 0]
    ne = [lng0 + dx, lat0 + dy, 0]
    sw = [lng0 - dx, lat0 - dy, 0]
    se = [lng0 + dx, lat0 - dy, 0]

    return [
        road("demo_road_north", "Demo North Avenue (Synthetic)", [nw, ne],
             junctions=["demo_junc_nw", "demo_junc_ne"], lanes=4, speed=50, capacity=2200),
        road("demo_road_south", "Demo South Corridor (Synthetic)", [sw, se],
             junctions=["demo_junc_sw", "demo_junc_se"], lanes=4, speed=50, capacity=2200),
        road("demo_road_west", "Demo West Link (Synthetic)", [sw, nw],
             road_class="collector", junctions=["demo_junc_sw", "demo_junc_nw"], lanes=2, speed=40, capacity=1200),
        road("demo_road_east", "Demo East Link (Synthetic)", [se, ne],
             road_class="collector", junctions=["demo_junc_se", "demo_junc_ne"], lanes=2, speed=40, capacity=1200),
        junction("demo_junc_nw", "Demo North-West Signal", nw, ["demo_road_north", "demo_road_west"], True),
        junction("demo_junc_ne", "Demo North-East Signal", ne, ["demo_road_north", "demo_road_east"], True),
        junction("demo_junc_sw", "Demo South-West Junction", sw, ["demo_road_south", "demo_road_west"], False),
        junction("demo_junc_se", "Demo South-East Junction", se, ["demo_road_south", "demo_road_east"], False),
        building("demo_bldg_res_1", "Demo Residential Block A", lng0 - 0.0014, lat0 + 0.0004, 0.0008, 0.0007,
                 usage="residential", height_m=24, floors=8, pop=180),
        building("demo_bldg_com_1", "Demo Civic Commercial Hub", lng0 + 0.0004, lat0 + 0.0004, 0.0009, 0.0007,
                 usage="commercial", height_m=30, floors=9, pop=420),
        building("demo_bldg_edu_1", "Demo Public Institute", lng0 - 0.0014, lat0 - 0.0012, 0.0008, 0.0007,
                 usage="institutional", height_m=18, floors=5, pop=260),
        building("demo_bldg_mix_1", "Demo Mixed-Use Plaza", lng0 + 0.0004, lat0 - 0.0012, 0.0009, 0.0007,
                 usage="mixed", height_m=21, floors=6, pop=210),
        {
            "id": "demo_zone_west",
            "type": "zone",
            "name": "Demo West Zone (Synthetic)",
            "layer_id": "zones",
            "scenario_id": "base",
            "coordinates": [
                [lng0 - dx - 0.001, lat0 - dy, 0],
                [lng0, lat0 - dy, 0],
                [lng0, lat0 + dy, 0],
                [lng0 - dx - 0.001, lat0 + dy, 0],
                [lng0 - dx - 0.001, lat0 - dy, 0],
            ],
            "properties": {
                "totalPopulation": 1200,
                "totalEmployment": 450,
                "landUseMix": {"residential": 0.65, "commercial": 0.25, "institutional": 0.10},
                "gateways": ["demo_gw_west"],
                "provenance": provenance,
                "createdAt": DEMO_TIMESTAMP,
                "updatedAt": DEMO_TIMESTAMP,
            },
        },
        {
            "id": "demo_zone_east",
            "type": "zone",
            "name": "Demo East Zone (Synthetic)",
            "layer_id": "zones",
            "scenario_id": "base",
            "coordinates": [
                [lng0, lat0 - dy, 0],
                [lng0 + dx + 0.001, lat0 - dy, 0],
                [lng0 + dx + 0.001, lat0 + dy, 0],
                [lng0, lat0 + dy, 0],
                [lng0, lat0 - dy, 0],
            ],
            "properties": {
                "totalPopulation": 600,
                "totalEmployment": 1100,
                "landUseMix": {"residential": 0.30, "commercial": 0.55, "institutional": 0.15},
                "gateways": ["demo_gw_east"],
                "provenance": provenance,
                "createdAt": DEMO_TIMESTAMP,
                "updatedAt": DEMO_TIMESTAMP,
            },
        },
        {
            "id": "demo_gw_west",
            "type": "gateway",
            "name": "Demo West Gateway",
            "layer_id": "gateways",
            "scenario_id": "base",
            "coordinates": [nw],
            "properties": {
                "connectedNodeId": "demo_junc_nw",
                "inboundFlows": {"AM_Peak": 320, "PM_Peak": 210, "Midday": 150, "Night": 40},
                "outboundFlows": {"AM_Peak": 180, "PM_Peak": 310, "Midday": 140, "Night": 35},
                "provenance": provenance,
                "createdAt": DEMO_TIMESTAMP,
                "updatedAt": DEMO_TIMESTAMP,
            },
        },
        {
            "id": "demo_gw_east",
            "type": "gateway",
            "name": "Demo East Gateway",
            "layer_id": "gateways",
            "scenario_id": "base",
            "coordinates": [ne],
            "properties": {
                "connectedNodeId": "demo_junc_ne",
                "inboundFlows": {"AM_Peak": 240, "PM_Peak": 290, "Midday": 160, "Night": 45},
                "outboundFlows": {"AM_Peak": 290, "PM_Peak": 220, "Midday": 155, "Night": 30},
                "provenance": provenance,
                "createdAt": DEMO_TIMESTAMP,
                "updatedAt": DEMO_TIMESTAMP,
            },
        },
        {
            "id": "demo_util_water_1",
            "type": "utility",
            "name": "Demo Water Main (Synthetic)",
            "layer_id": "utilities",
            "scenario_id": "base",
            "coordinates": [[lng0 - dx, lat0, -2.5], [lng0 + dx, lat0, -2.5]],
            "properties": {
                "utilityKind": "water_main",
                "diameterM": 0.6,
                "depthM": 2.5,
                "provenance": provenance,
                "createdAt": DEMO_TIMESTAMP,
                "updatedAt": DEMO_TIMESTAMP,
            },
        },
        road("demo_prop_bus_link_1", "Demo Bus Connector (Proposal)", [sw, ne],
             scenario_id="demo_bus_priority", road_class="collector",
             junctions=["demo_junc_sw", "demo_junc_ne"], lanes=2, speed=45, capacity=1400, bus_lane=True),
    ]


def _build_demo_areas() -> list[dict]:
    lng0, lat0 = 73.8567, 18.5204
    pad_x, pad_y = 0.0030, 0.0025
    min_lon, max_lon = lng0 - pad_x, lng0 + pad_x
    min_lat, max_lat = lat0 - pad_y, lat0 + pad_y
    return [
        {
            "id": "demo_area_central",
            "name": "Demo Central Corridor (Synthetic)",
            "polygon_geojson": json.dumps([
                [min_lon, min_lat],
                [max_lon, min_lat],
                [max_lon, max_lat],
                [min_lon, max_lat],
                [min_lon, min_lat],
            ]),
            "min_lat": min_lat,
            "max_lat": max_lat,
            "min_lon": min_lon,
            "max_lon": max_lon,
        }
    ]


def _register_all_models() -> None:
    """Import all SQLAlchemy model modules so Base.metadata.create_all creates the complete schema."""
    import models.models  # noqa: F401
    import traffic_data.models  # noqa: F401
    import planning.models  # noqa: F401
    import coordination.models  # noqa: F401
    import datasets.models  # noqa: F401
    import feasibility.models  # noqa: F401
    import updater.models  # noqa: F401


# ──────────────────────────────────────────────────────────────────────────────
# Schema & Seeding Helpers
# ──────────────────────────────────────────────────────────────────────────────

def create_schema(target_engine=None) -> None:
    """Create all tables declared in the SQLAlchemy metadata (no-op if already exist)."""
    from database.connection import engine as default_engine
    from database.migrations import migrate
    from planning.audit import install_triggers

    _register_all_models()
    eng = target_engine or default_engine
    Base_cls = _get_base()
    Base_cls.metadata.create_all(bind=eng)
    migrate(eng)
    install_triggers(eng)
    print("[seed] Schema ready.")


def _get_base():
    from database.connection import Base
    return Base


def ensure_base_scenario() -> None:
    """Create the base scenario if missing. Safe to call on every startup."""
    from database.connection import SessionLocal
    with SessionLocal() as session:
        seed_scenarios(session)


def seed_scenarios(session, scenarios: list[dict] | None = None) -> None:
    """Insert scenarios, skipping rows that already exist."""
    from models.models import ScenarioEntity

    items = scenarios or DEFAULT_SCENARIOS
    inserted = 0
    for data in items:
        exists = session.get(ScenarioEntity, data["id"])
        if exists is None:
            session.add(ScenarioEntity(**data))
            inserted += 1

    session.commit()
    print(f"[seed] Scenarios: {inserted} inserted, {len(items) - inserted} already present.")


def seed_demo(session_factory=None, target_engine=None) -> dict[str, int]:
    """Deterministically populate a small synthetic demo database (idempotent)."""
    from database.connection import SessionLocal as default_session_factory, engine as default_engine
    from models.models import AreaEntity, CityObjectEntity
    from coordination.seed import seed_coordination
    from datasets.seed import seed_registry
    from traffic_data.seed import seed_traffic_data

    eng = target_engine or default_engine
    sf = session_factory or default_session_factory

    create_schema(eng)
    objects_inserted = 0
    areas_inserted = 0
    with sf() as session:
        seed_scenarios(session, DEMO_SCENARIOS)
        for obj in _build_demo_objects():
            if session.get(CityObjectEntity, obj["id"]) is None:
                session.add(
                    CityObjectEntity(
                        id=obj["id"],
                        type=obj["type"],
                        name=obj["name"],
                        layer_id=obj["layer_id"],
                        scenario_id=obj["scenario_id"],
                        geometry_geojson=json.dumps(obj["coordinates"]),
                        properties_json=json.dumps(obj["properties"]),
                    )
                )
                objects_inserted += 1
        for area in _build_demo_areas():
            if session.get(AreaEntity, area["id"]) is None:
                session.add(AreaEntity(**area))
                areas_inserted += 1
        session.commit()
        seed_traffic_data(session)

    seed_coordination(sf)
    seed_registry(sf)
    print(f"[seed] Demo objects: {objects_inserted} inserted; areas: {areas_inserted} inserted.")
    return {"objects_inserted": objects_inserted, "areas_inserted": areas_inserted}


# ──────────────────────────────────────────────────────────────────────────────
# Entry point
# ──────────────────────────────────────────────────────────────────────────────

def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="UrbanOS database seed utility")
    parser.add_argument("--demo", action="store_true", help="Seed a small synthetic demo database (default: backend/demo_twincity.db)")
    parser.add_argument("--db", type=str, default=None, help="Explicit SQLite database file path")
    parser.add_argument("--reset", action="store_true", help="Delete existing target SQLite DB before seeding (demo mode only)")
    parser.add_argument("--force", action="store_true", help="Allow targeting backend/twincity.db in --demo mode")
    args = parser.parse_args(argv)

    _configure_cli_env(args)
    from database.connection import DATABASE_URL, SessionLocal

    if args.demo:
        seed_demo()
    else:
        create_schema()
        with SessionLocal() as session:
            seed_scenarios(session)
    print(f"[seed] Done. Database ready ({DATABASE_URL}).")


if __name__ == "__main__":
    main()
