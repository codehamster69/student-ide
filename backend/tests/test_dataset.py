"""Dataset page API: one row per session, counts that agree with pilot.py, purged
sessions keep their key counts, and only admins (or the research token) can read it."""

from fastapi.testclient import TestClient

from studentide import dataset, pilot, retention
from studentide.app import create_app
from studentide.db import Database
from studentide.review import Reviewer, load_settings
from studentide.seed import seed


def _seeded(tmp_path):
    path = tmp_path / "d.sqlite3"
    db = Database(path)
    seed(db, n_students=3, minutes=4, log=lambda *_: None)
    return path, db


def test_rows_match_pilot_counts(tmp_path):
    path, db = _seeded(tmp_path)
    rep = dataset.build(db)
    rows = {r["id"]: r for r in rep["sessions"]}
    ref = pilot.session_rows(str(path))
    assert set(rows) == set(ref)
    for sid, r in rows.items():
        p = ref[sid]
        assert r["n_events"] == p["n_events"]
        assert r["key_presses"] == p["key_downs"] > 0
        assert r["runs"] == p["runs"]
        assert r["left_window"] == p["blur"]
        assert r["pastes_outside"] == p["pastes"]
        assert r["split"] in ("dev", "test") and r["student_id"].startswith("DEMO")
    assert any(r["active_windows"] > 0 for r in rows.values())
    assert sum(rep["events_by_type"].values()) == sum(r["n_events"] for r in rows.values())


def test_every_behaviour_column(tmp_path):
    _, db = _seeded(tmp_path)
    rv = Reviewer(db)
    cold = dataset.build(db, rv)
    assert cold["habits_ready"] == 0 and all(r["h_key_gap_ms"] is None for r in cold["sessions"])
    rv.warm()
    rep = dataset.build(db, rv)
    keys = [c["key"] for c in rep["columns"]]
    assert rep["habits_ready"] == len(rep["sessions"])
    for r in rep["sessions"]:
        assert set(keys) <= set(r)
        assert r["ev_key"] + r["ev_edit"] <= r["n_events"]
        assert sum(r[f"key_{k}"] for k in dataset.KEY_CLASSES if k != "modifier") == r["key_presses"]
        assert sum(r[c] for c, _, _ in dataset.EDIT_ORIGINS) == r["ev_edit"]
        assert r["runs_ok"] + r["run_errors"] == r["runs"]
    typed = [r for r in rep["sessions"] if r["active_windows"]]
    assert typed and all(30 < r["h_key_gap_ms"] < 2000 and r["h_hold_ms"] > 0 for r in typed)


def test_purged_sessions_keep_key_counts(tmp_path):
    _, db = _seeded(tmp_path)
    before = {r["id"]: r for r in dataset.build(db)["sessions"]}
    sid = next(iter(before))
    retention.purge_session(db, sid, list(load_settings().window_s.values()))
    after = {r["id"]: r for r in dataset.build(db)["sessions"]}[sid]
    assert after["keys_purged"]
    # stored windows leave out deletions and the last part-window: a little under
    assert 0.6 * before[sid]["key_presses"] <= after["key_presses"] <= before[sid]["key_presses"]
    assert after["active_windows"] == before[sid]["active_windows"]


def test_admin_only(tmp_path):
    path, _ = _seeded(tmp_path)
    c = TestClient(create_app(path, admin_token="tok", serve_frontend=False))
    assert c.get("/api/admin/dataset").status_code == 403
    r = c.get("/api/admin/dataset?fresh=1", headers={"x-admin-token": "tok"})
    assert r.status_code == 200 and len(r.json()["sessions"]) == 3 * 6
    sid = r.json()["sessions"][-1]["id"]
    assert c.get(f"/api/admin/dataset/sessions/{sid}/windows").status_code == 403
    w = c.get(f"/api/admin/dataset/sessions/{sid}/windows", headers={"x-admin-token": "tok"}).json()
    act = [x for x in w["windows"] if x["active"]]
    assert act and all(x["h_key_gap_ms"] > 0 for x in act) and len(w["columns"]) == len(dataset.HABITS)
