"""Backend regression tests for Phase A5 save persistence, lookup, and batch atomicity."""


def _road(id_: str, scenario_id: str = "base", name: str = "Test Road") -> dict:
    return {
        "id": id_,
        "type": "road",
        "name": name,
        "layerId": "roads",
        "scenarioId": scenario_id,
        "coordinates": [[73.85, 18.52, 0], [73.851, 18.52, 0]],
        "properties": {
            "roadClass": "local",
            "width": 7,
            "laneCount": 2,
            "laneWidth": 3.5,
            "hasDivider": False,
            "dividerWidth": 0,
            "hasFootpath": False,
            "footpathWidth": 0,
            "speedLimit": 30,
            "isOneWay": False,
            "trafficCapacity": 2000,
            "connectedJunctions": [],
        },
    }


def test_get_single_and_filtered_objects_for_reconciliation(client):
    assert client.post("/api/objects/batch", json=[_road("r_a"), _road("r_b")]).status_code == 201

    one = client.get("/api/objects/r_a")
    assert one.status_code == 200
    assert one.json()["id"] == "r_a"

    missing = client.get("/api/objects/does_not_exist")
    assert missing.status_code == 404

    filtered = client.get("/api/objects?ids=r_a,missing_id")
    assert filtered.status_code == 200
    assert [row["id"] for row in filtered.json()] == ["r_a"]

    empty = client.get("/api/objects?ids=")
    assert empty.status_code == 200
    assert empty.json() == []


def test_objects_batch_is_atomic_when_later_item_fails(client):
    client.post("/api/scenarios", json={"id": "prop_1", "name": "Prop 1", "description": "", "year": 2026})
    assert client.post("/api/objects", json=_road("osm_1", "base")).status_code == 201

    # Item 0 would create a new road in prop_1, item 1 illegally attempts to move osm_1 from base -> prop_1 (409)
    res = client.post("/api/objects/batch", json=[_road("r_prop_1", "prop_1"), _road("osm_1", "prop_1")])
    assert res.status_code == 409

    # Neither item was persisted (atomic DB transaction rolled back)
    assert client.get("/api/objects/r_prop_1").status_code == 404
    assert client.get("/api/objects/osm_1").json()["scenarioId"] == "base"


def test_scenario_changes_batch_is_atomic_and_survives_fresh_reads(client):
    client.post("/api/scenarios", json={"id": "prop_2", "name": "Prop 2", "description": "", "year": 2026})
    assert client.post("/api/objects", json=_road("osm_2", "base")).status_code == 201

    valid_modify = {
        "objectId": "osm_2",
        "op": "modify",
        "object": _road("osm_2", "prop_2", "Widened"),
    }
    invalid_modify = {
        "objectId": "not_in_base",
        "op": "modify",
        "object": _road("not_in_base", "prop_2"),
    }
    res = client.post("/api/scenarios/prop_2/changes", json=[valid_modify, invalid_modify])
    assert res.status_code == 400
    assert client.get("/api/scenario-changes?scenario_id=prop_2").json() == []

    # Valid save persists cleanly and round-trips through GET
    assert client.post("/api/scenarios/prop_2/changes", json=[valid_modify]).status_code == 201 or 200
    listed = client.get("/api/scenario-changes?scenario_id=prop_2").json()
    assert len(listed) == 1
    assert listed[0]["objectId"] == "osm_2"
    assert listed[0]["object"]["name"] == "Widened"
