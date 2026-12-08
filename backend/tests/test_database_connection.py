"""Regression tests for B2: backend-anchored default DB path and fail-loudly missing-DB guard."""

from pathlib import Path

import pytest

from database import connection as conn


def test_default_db_resolves_relative_to_backend_dir_across_cwds(tmp_path, monkeypatch):
    backend_dir = tmp_path / "backend"
    backend_dir.mkdir()
    db_file = backend_dir / "twincity.db"
    db_file.write_bytes(b"")

    cwd1 = tmp_path / "cwd_one"
    cwd2 = tmp_path / "nested" / "cwd_two"
    cwd1.mkdir(parents=True)
    cwd2.mkdir(parents=True)

    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("URBANOS_ALLOW_CREATE_DB", raising=False)

    monkeypatch.chdir(cwd1)
    url1 = conn.resolve_database_url(backend_dir=backend_dir)
    monkeypatch.chdir(cwd2)
    url2 = conn.resolve_database_url(backend_dir=backend_dir)

    expected = f"sqlite:///{db_file.as_posix()}"
    assert url1 == expected
    assert url2 == expected
    assert not (cwd1 / "twincity.db").exists()
    assert not (cwd2 / "twincity.db").exists()


def test_missing_default_db_fails_without_creating_empty_file(tmp_path, monkeypatch):
    backend_dir = tmp_path / "backend_missing"
    backend_dir.mkdir()
    expected_db = backend_dir / "twincity.db"

    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("URBANOS_ALLOW_CREATE_DB", raising=False)
    monkeypatch.chdir(tmp_path)

    with pytest.raises(FileNotFoundError) as exc:
        conn.resolve_database_url(backend_dir=backend_dir)

    msg = str(exc.value)
    assert str(expected_db) in msg
    assert "DATABASE_URL" in msg
    assert not expected_db.exists()
    assert not (tmp_path / "twincity.db").exists()


def test_explicit_database_url_override_preserved(tmp_path, monkeypatch):
    backend_dir = tmp_path / "backend_no_default"
    backend_dir.mkdir()
    override = f"sqlite:///{(tmp_path / 'custom_copy.db').as_posix()}"

    monkeypatch.setenv("DATABASE_URL", override)
    monkeypatch.chdir(tmp_path)

    assert conn.resolve_database_url(backend_dir=backend_dir) == override


def test_allow_missing_default_for_intentional_initialization(tmp_path, monkeypatch):
    backend_dir = tmp_path / "backend_init"
    backend_dir.mkdir()
    expected_db = backend_dir / "twincity.db"

    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.setenv("URBANOS_ALLOW_CREATE_DB", "1")
    assert conn.resolve_database_url(backend_dir=backend_dir) == f"sqlite:///{expected_db.as_posix()}"
