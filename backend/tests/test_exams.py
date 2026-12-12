"""Exam mode (exams.py): exam labs record only from the desktop app inside a live attempt;
the readiness report blocks a VM, a remote session, a second display and blocked apps;
heartbeats are signed and chained and tampering is recorded, never dropped; re-entry is
automatic and logged or needs the teacher; the board and timeline show what happened;
exam sessions get their own baseline context."""

import base64
import hashlib
import json

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi.testclient import TestClient

from studentide import exams
from studentide.app import create_app

TOKEN = "test-token"
ADMIN = {"X-Admin-Token": TOKEN}
APP = {"User-Agent": "Mozilla/5.0 Chrome/140 Electron/45 StudentIDE-Desktop/9.9.9"}
CLEAN = {"displays": 1, "vm": {"guest": False}, "remote": {"active": False}, "apps": [], "platform": "win32",
         "app_version": "9.9.9", "build": {"packaged": True, "hash": "ab" * 32}}


@pytest.fixture
def rig(tmp_path):
    app = create_app(tmp_path / "e.sqlite3", admin_token=TOKEN, serve_frontend=False)
    c = TestClient(app)
    lab = c.post("/api/teach/labs", json={"title": "Midsem"}, headers=ADMIN).json()
    lab = c.post(f"/api/teach/labs/{lab['id']}/questions", headers=ADMIN,
                 json={"title": "Q1", "prompt": "p", "starter_code": "# s\n", "sample_input": ""}).json()
    c.put(f"/api/teach/labs/{lab['id']}/roster", json={"student_ids": ["S1"]}, headers=ADMIN)
    c.patch(f"/api/teach/labs/{lab['id']}", json={"status": "open"}, headers=ADMIN)
    c.post("/api/consent", json={"student_id": "S1"})
    key = Ed25519PrivateKey.generate()
    pub = base64.b64encode(key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)).decode()
    did = c.post("/api/devices", params={"student_id": "S1"},
                 json={"public_key": pub, "app_version": "9.9.9", "platform": "win32"}).json()["device_id"]
    return c, app, lab, key, did


def enable(c, lab_id, **settings):
    r = c.put(f"/api/teach/exams/{lab_id}", json={"enabled": True, "settings": settings}, headers=ADMIN)
    assert r.status_code == 200, r.text
    return r.json()


def session(c, lab, headers=APP):
    return c.post("/api/sessions", headers=headers,
                  json={"student_id": "S1", "question_id": lab["questions"][0]["id"], "sitting_id": "a1b2c3d4e5f60718"})


def start(c, lab, report=CLEAN, code="", headers=APP):
    return c.post(f"/api/exams/{lab['id']}/start", params={"student_id": "S1"}, headers=headers,
                  json={"code": code, "report": report})


def beat(c, key, did, attempt, seq, prev, incidents=(), state=None, sig_key=None):
    payload = json.dumps({"attempt_id": attempt, "seq": seq, "prev_hash": prev, "wall_ms": 1.7e12,
                          "state": state or {"focused": True, "kiosk": True, "displays": 1}, "incidents": list(incidents)})
    sig = base64.b64encode((sig_key or key).sign(payload.encode())).decode()
    r = c.post(f"/api/exams/attempts/{attempt}/heartbeat", headers=APP,
               json={"signed": {"device_id": did, "payload": payload, "sig": sig}})
    return r, hashlib.sha256(payload.encode()).hexdigest()


def consent(c):
    assert c.post("/api/exams/consent", params={"student_id": "S1"}).status_code == 200


def kinds(c, attempt):
    return [i["kind"] for i in c.get(f"/api/teach/exams/attempts/{attempt}", headers=ADMIN).json()["incidents"]]


def test_a_lab_that_is_not_an_exam_is_unchanged(rig):
    c, _, lab, *_ = rig
    assert c.get(f"/api/exams/{lab['id']}", params={"student_id": "S1"}).json() == {"exam": False}
    assert session(c, lab, headers={}).status_code == 200


def test_exam_sessions_need_the_desktop_app_and_a_live_attempt(rig):
    c, app, lab, *_ = rig
    enable(c, lab["id"])
    r = session(c, lab, headers={})
    assert r.status_code == 403 and r.json()["detail"]["code"] == "exam_desktop_only"
    r = session(c, lab)
    assert r.status_code == 403 and r.json()["detail"]["code"] == "exam_not_started"
    # consent first, then start, then sessions work and are tied to the attempt
    assert start(c, lab).json()["detail"]["code"] == "exam_consent"
    consent(c)
    assert start(c, lab, headers={}).status_code == 403  # web can't start an exam either
    a = start(c, lab).json()
    assert a["policy"]["needs_code"] is False and a["heartbeat_s"] == exams.HEARTBEAT_S
    s = session(c, lab)
    assert s.status_code == 200
    with app.state.db.connect() as conn:
        assert conn.execute("SELECT exam_attempt_id FROM sessions WHERE id = ?", (s.json()["session_id"],)).fetchone()[0] == a["attempt_id"]
    # teacher view as student never needs the exam
    assert c.post("/api/sessions", headers=ADMIN, json={"student_id": "S1", "question_id": lab["questions"][0]["id"]}).status_code == 200


@pytest.mark.parametrize("change,code", [
    ({"vm": {"guest": True, "hint": "VMware"}}, "vm"),
    ({"remote": {"active": True, "hint": "RDP"}}, "remote"),
    ({"displays": 2}, "displays"),
    ({"apps": [{"category": "remote", "name": "AnyDesk"}]}, "apps"),
    ({}, None),
])
def test_readiness_report_blocks_the_start(rig, change, code):
    c, _, lab, *_ = rig
    enable(c, lab["id"])
    consent(c)
    r = start(c, lab, CLEAN | change)
    if code is None:
        assert r.status_code == 200
    else:
        assert r.status_code == 409 and [b["code"] for b in r.json()["detail"]["blockers"]] == [code]


def test_teacher_can_relax_checks_and_unknown_apps_are_never_stored(rig):
    c, app, lab, *_ = rig
    enable(c, lab["id"], single_display=False, block_apps=["remote"])
    consent(c)
    rep = CLEAN | {"displays": 3, "apps": [{"category": "share", "name": "Zoom"}, {"category": "x", "name": "mysecret.exe"}]}
    a = start(c, lab, rep).json()["attempt_id"]
    with app.state.db.connect() as conn:
        stored = conn.execute("SELECT report_json FROM exam_attempts WHERE id = ?", (a,)).fetchone()[0]
    assert "mysecret" not in stored and "Zoom" in stored


def test_start_code(rig):
    c, _, lab, *_ = rig
    enable(c, lab["id"], start_code="Q7X2")
    consent(c)
    st = c.get(f"/api/exams/{lab['id']}", params={"student_id": "S1"}).json()
    assert st["policy"]["needs_code"] and "start_code" not in json.dumps(st)
    assert start(c, lab, code="nope").json()["detail"]["code"] == "exam_code"
    assert start(c, lab, code="q7x2").status_code == 200


def test_signed_heartbeats_chain_and_tampering_is_recorded(rig):
    c, _, lab, key, did = rig
    enable(c, lab["id"])
    consent(c)
    a = start(c, lab).json()["attempt_id"]
    r, h0 = beat(c, key, did, a, 0, "", [{"kind": "focus_lost", "t": 1.7e12}])
    assert r.json()["state"] == "in"
    assert beat(c, key, did, a, 0, "", [{"kind": "focus_lost", "t": 1.7e12}])[0].status_code == 200  # same again: retry
    r, h1 = beat(c, key, did, a, 1, h0, [{"kind": "app_opened", "detail": {"apps": [{"category": "share", "name": "Zoom"},
                                                                                   {"category": "x", "name": "diary"}]}}])
    beat(c, key, did, a, 2, "wrong")                                     # chain break
    beat(c, key, did, a, 3, h1, sig_key=Ed25519PrivateKey.generate())  # bad signature
    tl = c.get(f"/api/teach/exams/attempts/{a}", headers=ADMIN).json()["incidents"]
    ks = [i["kind"] for i in tl]
    assert ks.count("focus_lost") == 1  # the retry did not duplicate it
    opened = next(i for i in tl if i["kind"] == "app_opened")
    assert opened["detail"] == {"apps": ["Zoom"]}
    whys = [i["detail"]["why"] for i in tl if i["kind"] == "tamper"]
    assert "chain_break" in whys and "bad_signature" in whys


def test_reentry_auto_is_logged_and_teacher_mode_needs_let_back_in(rig):
    c, _, lab, key, did = rig
    enable(c, lab["id"])
    consent(c)
    a = start(c, lab).json()["attempt_id"]
    c.post(f"/api/exams/attempts/{a}/leave", json={"reason": "left"})
    assert start(c, lab).status_code == 200
    assert kinds(c, a)[-1] == "reentered"
    # teacher re-entry: out means out until let back in
    enable(c, lab["id"], reentry="teacher")
    c.post(f"/api/exams/attempts/{a}/leave", json={"reason": "crashed"})
    r = start(c, lab)
    assert r.status_code == 423 and r.json()["detail"]["code"] == "exam_locked"
    assert c.get(f"/api/exams/{lab['id']}", params={"student_id": "S1"}).json()["attempt"]["may_enter"] is False
    c.post(f"/api/teach/exams/attempts/{a}/action", json={"action": "readmit"}, headers=ADMIN)
    assert start(c, lab).status_code == 200
    assert start(c, lab).status_code == 200  # still "in" (a crash restart): allowed, logged


def test_teacher_end_stops_the_app_and_board_shows_status(rig):
    c, _, lab, key, did = rig
    enable(c, lab["id"])
    consent(c)
    a = start(c, lab).json()["attempt_id"]
    _, h0 = beat(c, key, did, a, 0, "", state={"focused": False, "kiosk": True, "displays": 1})
    b = c.get(f"/api/teach/exams/{lab['id']}/board", headers=ADMIN).json()
    assert b["attempts"][0]["status"] == "warning" and b["summary"]["warning"] == 1
    c.post(f"/api/teach/exams/attempts/{a}/action", json={"action": "end"}, headers=ADMIN)
    r, _ = beat(c, key, did, a, 1, h0)
    assert r.json() == {"state": "out", "out_reason": "ended", "heartbeat_s": exams.HEARTBEAT_S}
    assert start(c, lab).status_code == 423
    assert session(c, lab).status_code == 403


def test_settings_are_validated_and_teachers_only(rig):
    c, *_ = rig
    lab = rig[2]
    assert c.put(f"/api/teach/exams/{lab['id']}", json={"enabled": True, "settings": {"block_apps": ["games"]}},
                 headers=ADMIN).status_code == 400
    assert c.get(f"/api/teach/exams/{lab['id']}").status_code in (401, 403)
    got = c.get(f"/api/teach/exams/{lab['id']}", headers=ADMIN).json()
    assert got["enabled"] is False and set(got["categories"]) == set(exams.CATEGORIES)


def test_build_hash_verdicts():
    class R:
        def text(self, name):
            assert name == "build-hashes.json"
            return json.dumps({"1.0.0": {"win32-x64": "AA" * 32}})
    b = exams.BuildHashes(R(), extra="")
    assert b.verdict({"packaged": True, "hash": "aa" * 32}) == "ok"
    assert b.verdict({"packaged": True, "hash": "bb" * 32}) == "unknown"
    assert b.verdict({"packaged": False}) == "dev"
    assert exams.BuildHashes(None, extra="").verdict({"packaged": True, "hash": "x"}) == "off"


def test_unknown_build_is_a_tamper_incident(rig, monkeypatch):
    c, app, lab, *_ = rig
    enable(c, lab["id"])
    consent(c)
    monkeypatch.setattr(exams.BuildHashes, "known", lambda self: {"cd" * 32})
    a = start(c, lab).json()
    assert a["build"] == "unknown" and "tamper" in kinds(c, a["attempt_id"])


def test_exam_sessions_have_their_own_baseline_context(rig):
    c, app, lab, *_ = rig
    enable(c, lab["id"])
    consent(c)
    start(c, lab)
    session(c, lab)
    ctx = {s["context"] for s in app.state.reviewer._load_sessions()}
    assert ctx == {"exam"}
    rv = app.state.reviewer
    mine = [{"id": "e1", "lab_id": "L1", "context": "exam", "n_events": 5, "started_at": 1},
            {"id": "e2", "lab_id": "L2", "context": "exam", "n_events": 5, "started_at": 2},
            {"id": "l1", "lab_id": "L3", "context": "lab", "n_events": 5, "started_at": 0}]
    assert rv.baseline_ids(mine, "exam", "L1") == ["e2"]
    assert rv.baseline_ids(mine, "lab") == ["l1"]


def test_sandbox_exams_never_have_open_internet(tmp_path):
    app = create_app(tmp_path / "x.sqlite3", admin_token=TOKEN, serve_frontend=False)
    db = app.state.db
    c = TestClient(app)
    with db.connect() as conn:
        cols = {r[1] for r in conn.execute("PRAGMA table_info(sbx_labs)")}
    assert "network" in cols
    # a lab the network check can read: insert the minimum row by hand
    with db.connect() as conn:
        conn.execute("PRAGMA foreign_keys=OFF")
        need = [r for r in conn.execute("PRAGMA table_info(sbx_labs)") if r[3] and r[4] is None and r[1] != "id"]
        cols = ["id", "network"] + [r[1] for r in need if r[1] != "network"]
        vals = ["SL1", "open"] + [0 if "INT" in (r[2] or "").upper() or "REAL" in (r[2] or "").upper() else "x" for r in need if r[1] != "network"]
        conn.execute(f"INSERT INTO sbx_labs({','.join(cols)}) VALUES ({','.join('?' * len(cols))})", vals)
    r = c.put("/api/teach/exams/SL1", json={"enabled": True, "settings": {}}, headers=ADMIN)
    assert r.status_code == 400 and "open" in r.json()["detail"]
    with db.connect() as conn:
        conn.execute("UPDATE sbx_labs SET network = 'off' WHERE id = 'SL1'")
    assert c.put("/api/teach/exams/SL1", json={"enabled": True, "settings": {}}, headers=ADMIN).status_code == 200
