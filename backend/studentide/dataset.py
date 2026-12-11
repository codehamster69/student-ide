"""The whole recorded dataset, live, for admins: one row per session plus whole-database counts.

`GET /api/admin/dataset` backs the Dataset page (`#/review/dataset`), which an admin can
open at any time to show what Scribelab has recorded (for example to a thesis panel).
Unlike `pilot.py`, which writes pseudonymous aggregates to take off the server, this
stays on the server behind the admin sign-in, so it names students (roll number, name).
It still holds no key codes, code, clipboard text or run output: only per-session counts.

Everything comes from a few grouped SQL queries (no detector scoring, which takes about
a second a session), cached for CACHE_S so a page left open does not rescan the events.
Raw key presses are deleted after 28 days (retention.py); for those sessions active windows
come from the stored 30 s windows (exact) and key presses from the same windows, which
leave out deletions and the last part-window, so those counts are slightly low.
Docs: docs/dataset.md.
"""

from __future__ import annotations

import collections as C
import json
import threading
import time

from .db import Database
from .harness.split import PILOT_TEST_FROM, pilot_split
from .pilot import device_class, device_fingerprint, ua_info

CACHE_S = 600.0  # the scan takes seconds on the pilot VM; a class must not feel it
WINDOW_MS = 30_000
ACTIVE_KEYS = 20  # code key presses that make a 30 s window "active" (detector.features.MIN_KEYS)

# code key presses of the editor (not modifiers, not auto-repeat), binned into 30 s windows
_KEY_BINS = """
SELECT session_id, CAST(t / ? AS INTEGER) AS b, COUNT(*) AS n,
  SUM(json_extract(data, '$.cls') NOT IN ('backspace', 'delete')) AS n_typed FROM events
WHERE type = 'key' AND json_extract(data, '$.action') = 'down'
  AND COALESCE(json_extract(data, '$.repeat'), 0) = 0
  AND COALESCE(json_extract(data, '$.cls'), '') != 'modifier'
  AND COALESCE(json_extract(data, '$.surface'), 'editor') = 'editor'
GROUP BY session_id, b
"""

_PER_SESSION = """
SELECT session_id, COUNT(*) AS n_events, MAX(t) AS t_max,
  SUM(type = 'edit') AS edits,
  SUM(type = 'edit' AND json_extract(data, '$.origin') LIKE 'input.paste%'
      AND json_extract(data, '$.origin') NOT LIKE '%.internal') AS pastes_outside,
  SUM(type = 'edit' AND json_extract(data, '$.origin') LIKE '%.internal') AS pastes_inside,
  SUM(type = 'clipboard' AND json_extract(data, '$.blocked') = 1) AS pastes_blocked,
  SUM(type = 'run') AS runs,
  SUM(type = 'run' AND (json_extract(data, '$.error_type') IS NOT NULL
      OR COALESCE(json_extract(data, '$.exit_code'), 0) != 0)) AS run_errors,
  SUM(type = 'focus' AND json_extract(data, '$.state') = 'out'
      AND json_extract(data, '$.target') IN ('window', 'page')) AS left_window
FROM events GROUP BY session_id
"""


def _context(s, kind: dict[str, str]) -> str:
    if s["context"]:
        return s["context"]
    if s["lab_id"] in kind:
        return "competition" if kind[s["lab_id"]] == "competition" else "lab"
    return "sandbox" if s["lab_id"] else "practice"


def build(db: Database) -> dict:
    t0 = time.time()
    with db.connect() as c:
        labs = {r["id"]: dict(r) for r in c.execute("SELECT id, title, kind FROM labs")}
        kind = {k: v["kind"] for k, v in labs.items()}
        people: dict[str, dict] = {}
        try:
            for u in c.execute("SELECT email, name, student_id, role FROM users"):
                if u["student_id"] and (u["student_id"] not in people or u["role"] == "student"):
                    people[u["student_id"]] = {"name": u["name"] or "", "email": u["email"], "role": u["role"]}
        except Exception:  # dev mode databases have no users table
            pass
        consent = {r["id"]: r["consented_at"] for r in c.execute("SELECT id, consented_at FROM students")}
        agg = {r["session_id"]: dict(r) for r in c.execute(_PER_SESSION)}
        keys: C.Counter = C.Counter()
        active: C.Counter = C.Counter()
        for r in c.execute(_KEY_BINS, (WINDOW_MS,)):
            keys[r["session_id"]] += r["n"]
            # as the detector counts: deletions left out, whole windows only
            full = (r["b"] + 1) * WINDOW_MS <= (agg.get(r["session_id"], {}).get("t_max") or 0) + 1e-3
            active[r["session_id"]] += full and r["n_typed"] >= ACTIVE_KEYS
        stored: dict[str, list] = {}
        try:  # purged sessions: their 30 s windows (smallest stored length)
            for r in c.execute("SELECT session_id, window_s, windows_json FROM session_windows ORDER BY window_s DESC"):
                stored[r["session_id"]] = json.loads(r["windows_json"])
        except Exception:
            pass
        by_type = {r["type"]: r["n"] for r in c.execute("SELECT type, COUNT(*) AS n FROM events GROUP BY type")}
        runs_total = c.execute("SELECT COUNT(*) FROM runs").fetchone()[0]
        sessions = list(c.execute("SELECT * FROM sessions ORDER BY started_at"))

    rows, fps = [], C.defaultdict(set)
    for s in sessions:
        meta = json.loads(s["client_meta"] or "{}")
        q = json.loads(s["question_json"]) if s["question_json"] else {}
        os_, browser, _ = ua_info(meta.get("user_agent"))
        client = "desktop" if (meta.get("client") or {}).get("kind") == "desktop" else "web"
        a = agg.get(s["id"], {})
        purged = s["keys_purged_at"] is not None
        n_keys, n_active = keys[s["id"]], active[s["id"]]
        if purged and s["id"] in stored:
            n_keys = sum(int(w.get("n_keys") or 0) for w in stored[s["id"]])
            n_active = sum(1 for w in stored[s["id"]] if w.get("active"))
        fp = device_fingerprint(meta)
        fps[fp].add(s["student_id"])
        who = people.get(s["student_id"], {})
        rows.append({
            "id": s["id"], "student_id": s["student_id"], "name": who.get("name", ""), "role": who.get("role", "student"),
            "consented": consent.get(s["student_id"]) is not None,
            "started_at": s["started_at"], "ended": s["ended_at"] is not None, "end_reason": s["end_reason"],
            "context": _context(s, kind), "lab": (labs.get(s["lab_id"]) or {}).get("title", ""),
            "question": q.get("title") or "", "language": q.get("language") or "",
            "client": client, "os": os_, "browser": browser, "_fp": fp,
            "length_s": round((a.get("t_max") or 0) / 1000, 1), "n_events": a.get("n_events") or 0,
            "key_presses": n_keys, "active_windows": n_active, "edits": a.get("edits") or 0,
            "pastes_outside": a.get("pastes_outside") or 0, "pastes_inside": a.get("pastes_inside") or 0,
            "pastes_blocked": a.get("pastes_blocked") or 0, "runs": a.get("runs") or 0, "run_errors": a.get("run_errors") or 0,
            "left_window": a.get("left_window") or 0, "keys_purged": purged, "schema": s["schema_version"],
            "split": pilot_split(s["student_id"], s["started_at"]),
        })
    for r in rows:
        r["device"] = device_class(r["client"], r["os"], len(fps[r.pop("_fp")]))
    return {
        "generated_at": time.time(), "took_s": round(time.time() - t0, 2),
        "window_s": WINDOW_MS / 1000, "active_keys": ACTIVE_KEYS, "test_from": PILOT_TEST_FROM,
        "events_by_type": by_type, "runs_stored": runs_total,
        "students_registered": len(consent), "students_consented": sum(v is not None for v in consent.values()),
        "sessions": rows,
    }


class Cache:
    """build() at most once per CACHE_S; `fresh=True` (the page's Refresh button) rebuilds now."""

    def __init__(self, db: Database) -> None:
        self.db, self.lock, self.value = db, threading.Lock(), None

    def get(self, fresh: bool = False) -> dict:
        with self.lock:
            if fresh or self.value is None or time.time() - self.value["generated_at"] > CACHE_S:
                self.value = build(self.db)
            return self.value
