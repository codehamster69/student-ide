"""Dataset page API: one row per session, counts that agree with pilot.py, purged
sessions keep their key counts, and only admins (or the research token) can read it."""

from fastapi.testclient import TestClient

from studentide import dataset, pilot, retention
from studentide.app import create_app
from studentide.db import Database
from studentide.review import load_settings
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
