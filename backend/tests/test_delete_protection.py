"""Regression tests for B8 object, scenario, and project delete protections (P5)."""

from __future__ import annotations

import uuid


def _road_payload(oid: str, scenario_id: str, *, osm: bool = False) -> dict:
    props = {"roadClass": "local", "laneCount": 2}
    if osm:
        props["osmProvenance"] = {"osmId": 123, "originalTags": {"highway": "residential"}}
    return {
        "id": oid,
        "type": "road",
        "name": f"Road {oid}",
        "layerId": "roads",
        "scenarioId": scenario_id,
        "coordinates": [[73.85, 18.52, 0.0], [73.851, 18.521, 0.0]],
        "properties": props,
    }


def _roundabout_payload(oid: str, scenario_id: str = "base", icd: float = 32.0) -> dict:
    return {
        "id": oid,
        "type": "street_element",
        "name": "Roundabout at test junction",
        "layerId": "street_elements",
        "scenarioId": scenario_id,
        "coordinates": [[73.8602435, 18.5337763, 0.0]],
        "properties": {"kind": "roundabout", "roundabout": {"category": "urban_single", "icdM": icd,
                                                             "armRoadIds": ["osm_1", "osm_2"], "armCount": 3}},
    }


def _ids_in_scenario(client, scenario_id: str) -> set[str]:
    r = client.get("/api/objects", params={"scenario_id": scenario_id})
    assert r.status_code == 200
    return {item["id"] for item in r.json()}


def test_original_infrastructure_delete_needs_confirmation(client):
    osm_id = f"osm_{uuid.uuid4().int % 10**9}"
    prov_id = f"imported_{uuid.uuid4().hex[:8]}"  # not osm_-prefixed but carries osmProvenance
    scn_id = f"scn_guard_{uuid.uuid4().hex[:8]}"
    prop_id = f"prop_guard_{uuid.uuid4().hex[:8]}"

    assert client.post("/api/scenarios", json={"id": scn_id, "name": "Prop Guard", "description": "", "year": 2030}).status_code in (200, 201)
    assert client.post("/api/objects/batch", json=[_road_payload(osm_id, "base", osm=True), _road_payload(prov_id, "base", osm=True),
                                                   _road_payload(prop_id, scn_id)]).status_code == 201

    # Unconfirmed single DELETE of imported infrastructure -> 409 and the row stays
    for oid in (osm_id, prov_id):
        r_del = client.delete(f"/api/objects/{oid}")
        assert r_del.status_code == 409
        assert oid in _ids_in_scenario(client, "base")

    # Batch delete mixing protected base + proposal -> 409 and NEITHER object is removed (all or nothing)
    r_batch = client.post("/api/objects/batch/delete", json={"ids": [prop_id, osm_id]})
    assert r_batch.status_code == 409
    assert osm_id in _ids_in_scenario(client, "base")
    assert prop_id in _ids_in_scenario(client, scn_id)

    # Proposal object delete succeeds without any flag
    assert client.delete(f"/api/objects/{prop_id}").status_code == 200
    assert prop_id not in _ids_in_scenario(client, scn_id)

    # Confirmed deletes work (single and batch)
    assert client.delete(f"/api/objects/{osm_id}?allow_base=true").status_code == 200
    assert client.post("/api/objects/batch/delete?allow_base=true", json={"ids": [prov_id]}).status_code == 200
    assert {osm_id, prov_id}.isdisjoint(_ids_in_scenario(client, "base"))

    # Base scenario delete remains blocked (400); proposal scenario deletes cleanly
    assert client.delete("/api/scenarios/base").status_code == 400
    assert client.delete(f"/api/scenarios/{scn_id}").status_code == 200


def test_user_built_base_roundabout_create_edit_delete_persists(client):
    """The reported bug: a roundabout built in the base city came back after delete + refresh (DELETE answered 409)."""
    rid = f"se_{uuid.uuid4().hex[:9]}"
    assert client.post("/api/objects", json=_roundabout_payload(rid)).status_code == 201
    # Edit (upsert) persists
    assert client.post("/api/objects", json=_roundabout_payload(rid, icd=37.0)).status_code == 201
    rows = {o["id"]: o for o in client.get("/api/objects", params={"scenario_id": "base"}).json()}
    assert rows[rid]["properties"]["roundabout"]["icdM"] == 37.0
    # Delete without any flag succeeds and the row is gone for the next load ("refresh")
    assert client.delete(f"/api/objects/{rid}").status_code == 200
    assert rid not in _ids_in_scenario(client, "base")
    # Deleting again is a clean 404 (the app treats it as already deleted)
    assert client.delete(f"/api/objects/{rid}").status_code == 404
    # Batch delete of user-built base objects needs no flag either (undo of a multi-object creation)
    a, b = f"se_{uuid.uuid4().hex[:9]}", f"user_{uuid.uuid4().hex[:8]}"
    assert client.post("/api/objects/batch", json=[_roundabout_payload(a), _road_payload(b, "base")]).status_code == 201
    assert client.post("/api/objects/batch/delete", json={"ids": [a, b]}).status_code == 200
    assert {a, b}.isdisjoint(_ids_in_scenario(client, "base"))


def test_project_delete_preserves_decision_and_confirm_name_guards(client):
    p_res = client.post("/api/planning/projects", json={"name": "Protect Me", "description": "", "created_by": "planner"})
    assert p_res.status_code in (200, 201)
    pid = p_res.json()["id"]

    # Wrong confirm_name -> 422 VALIDATION_ERROR
    r_bad = client.delete(f"/api/planning/projects/{pid}?removed_by=planner&confirm_name=Wrong")
    assert r_bad.status_code == 422

    # Record a decision (append-only) -> 409 on delete even with exact name
    d_res = client.post(
        f"/api/planning/projects/{pid}/decisions",
        json={"decision_text": "Keep corridor study", "decided_by": "planner", "role": "engineer", "organisation": "PMC"},
    )
    assert d_res.status_code in (200, 201)
    r_dec = client.delete(f"/api/planning/projects/{pid}?removed_by=planner&confirm_name=Protect%20Me")
    assert r_dec.status_code == 409
