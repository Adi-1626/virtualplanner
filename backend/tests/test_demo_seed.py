"""Tests for deterministic synthetic demo database generation (Standard Development/Demo Mode)."""

from pathlib import Path
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

import seed as seed_mod


def test_seed_demo_is_deterministic_and_idempotent(tmp_path):
    db_path = tmp_path / "demo_twincity.db"
    eng = create_engine(f"sqlite:///{db_path.as_posix()}", connect_args={"check_same_thread": False})
    sf = sessionmaker(autocommit=False, autoflush=False, bind=eng)

    first = seed_mod.seed_demo(session_factory=sf, target_engine=eng)
    assert first["objects_inserted"] > 0
    assert first["areas_inserted"] == 1
    assert db_path.exists()
    # Small synthetic demo DB (< 2 MB, never a 150 MB research DB copy)
    assert db_path.stat().st_size < 2 * 1024 * 1024

    second = seed_mod.seed_demo(session_factory=sf, target_engine=eng)
    assert second["objects_inserted"] == 0
    assert second["areas_inserted"] == 0

    from models.models import AreaEntity, CityObjectEntity, ScenarioEntity
    with sf() as s:
        scenarios = {row.id for row in s.query(ScenarioEntity).all()}
        assert {"base", "demo_bus_priority"} <= scenarios
        objs = s.query(CityObjectEntity).all()
        assert len(objs) == first["objects_inserted"]
        assert all(not o.id.startswith("osm_") for o in objs)
        assert s.query(AreaEntity).count() == 1
    eng.dispose()


def test_seed_demo_refuses_protected_twincity_db_without_force(monkeypatch):
    import argparse
    protected = (seed_mod.BACKEND_DIR / "twincity.db").resolve()
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{protected.as_posix()}")
    args = argparse.Namespace(demo=True, db=None, reset=False, force=False)
    try:
        seed_mod._configure_cli_env(args)
        assert False, "Expected SystemExit when targeting protected twincity.db without --force"
    except SystemExit as exc:
        assert "protected database" in str(exc)
