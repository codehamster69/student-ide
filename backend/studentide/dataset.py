"""The whole recorded dataset, live, for admins: one row per session with every behaviour as a column.

`GET /api/admin/dataset` backs the Dataset page (`#/review/dataset`), which an admin can
open at any time to show what Scribelab has recorded (for example to a thesis panel).
Unlike `pilot.py`, which writes pseudonymous aggregates to take off the server, this
stays on the server behind the admin sign-in, so it names students (roll number, name).
It holds no key codes, code, clipboard text or run output: only per-session counts and medians.

Columns (`COLUMNS`, sent with the rows so the page and the CSV describe themselves):
session facts; events by type; key presses by key class; edits by origin (typed, pasted from
outside, pasted inside Scribelab, autocomplete, deletions, undo…); clipboard actions; focus
changes; runs; and the detector's typing-habit features as medians over the session's active
30 s windows (key-to-key time, hold time, pauses, deletions, build order, paste share…).

Counts come from two grouped SQL scans of `events` (no detector scoring, which takes about a
second a session). Habit medians are read from the review screen's window cache only, never
computed here, so the page cannot slow a class down; right after a restart that cache is still
filling (`habits_ready` says how far). Everything is cached for CACHE_S.
Raw key presses are deleted after 28 days (retention.py); for those sessions active windows and
habits come from the stored 30 s windows, and key presses from the same windows, which leave out
deletions and the last part-window, so those counts are slightly low and key classes are blank.
Docs: docs/dataset.md.
"""

from __future__ import annotations

import collections as C
import json
import math
import threading
import time

import numpy as np

from .db import Database
from .harness.split import PILOT_TEST_FROM, pilot_split
from .pilot import device_class, device_fingerprint, ua_info

CACHE_S = 600.0  # the scan takes seconds on the pilot VM; a class must not feel it
WINDOW_MS = 30_000
ACTIVE_KEYS = 20  # code key presses that make a 30 s window "active" (detector.features.MIN_KEYS)

KEY_CLASSES = ("letter", "digit", "space", "enter", "tab", "punct", "backspace", "delete", "nav", "modifier", "other")
EDIT_ORIGINS = [  # (column, label, how an origin is matched)
    ("edit_typed", "typed", lambda o: o.startswith("input.type")),
    ("edit_paste_outside", "pasted from outside", lambda o: o.startswith(("input.paste", "input.drop")) and not o.endswith(".internal")),
    ("edit_paste_inside", "pasted inside Scribelab", lambda o: o.endswith(".internal")),
    ("edit_complete", "autocomplete", lambda o: o.startswith("input.complete")),
    ("edit_indent", "auto-indent", lambda o: o.startswith("input.indent")),
    ("edit_del_back", "backspace delete", lambda o: o == "delete.backward"),
    ("edit_del_fwd", "forward delete", lambda o: o == "delete.forward"),
    ("edit_del_sel", "selection delete", lambda o: o.startswith("delete.selection") or o == "delete.cut"),
    ("edit_undo", "undo", lambda o: o == "undo"),
    ("edit_redo", "redo", lambda o: o == "redo"),
    ("edit_reset", "reset to starter", lambda o: o == "reset"),
    ("edit_other", "other edits", lambda o: True),
]
# detector window features: (key, column, label, unit, converter)
_ms = lambda v: math.exp(v)  # noqa: E731  (features hold log milliseconds)
_id = lambda v: v  # noqa: E731
HABITS = [
    ("dg_median", "h_key_gap_ms", "key-to-key time", "ms", _ms),
    ("dg_lscale", "h_key_gap_spread", "key-to-key spread (L-scale of log time)", "", _id),
    ("hold_median", "h_hold_ms", "key hold time", "ms", _ms),
    ("dg_alt_hand", "h_alt_hand_ms", "key gap, hand to other hand", "ms", _ms),
    ("dg_same_hand", "h_same_hand_ms", "key gap, same hand", "ms", _ms),
    ("dg_to_space", "h_to_space_ms", "key gap into space", "ms", _ms),
    ("dg_from_space", "h_from_space_ms", "key gap after space", "ms", _ms),
    ("dg_shifted", "h_shifted_ms", "key gap into a shifted key", "ms", _ms),
    ("pause_per_100", "h_pauses_per_100", "pauses (2 s+) per 100 keys", "", _id),
    ("pause_median", "h_pause_ms", "typical pause length", "ms", _ms),
    ("del_per_100", "h_dels_per_100", "deletions per 100 keys", "", _id),
    ("del_burst", "h_del_burst", "deletions in a row", "", _id),
    ("nonappend_frac", "h_edits_inside", "share of edits inside existing code", "", _id),
    ("fill_in_frac", "h_fill_in", "build order: lines filled in later", "", _id),
    ("open_blocks", "h_open_blocks", "open brackets while typing", "", _id),
    ("jump_rate", "h_jumps_per_min", "jumps across the code per minute", "/min", _id),
    ("paste_frac", "h_paste_share", "share of inserted text pasted", "", _id),
    ("run_rate", "h_runs_per_min", "runs per minute", "/min", _id),
    ("focus_out_rate", "h_focus_out_per_min", "window switches per minute", "/min", _id),
    ("c_dg_median", "h_comment_gap_ms", "key gap in comments", "ms", _ms),
    ("c_key_frac", "h_comment_keys", "share of keys in comments", "", _id),
]

# key presses in the editor binned into 30 s windows (code keys: not modifiers, not auto-repeat)
_KEY_BINS = """
SELECT session_id, CAST(t / ? AS INTEGER) AS b, COUNT(*) AS n,
  SUM(json_extract(data, '$.cls') NOT IN ('backspace', 'delete')) AS n_typed FROM events
WHERE type = 'key' AND json_extract(data, '$.action') = 'down'
  AND COALESCE(json_extract(data, '$.repeat'), 0) = 0
  AND COALESCE(json_extract(data, '$.cls'), '') != 'modifier'
  AND COALESCE(json_extract(data, '$.surface'), 'editor') = 'editor'
GROUP BY session_id, b
"""

# one pass: every event's type plus the detail that tells its kinds apart
_DETAIL = """
SELECT session_id, type,
  CASE type
    WHEN 'key' THEN json_extract(data, '$.action') || ':' || COALESCE(json_extract(data, '$.cls'), '') || ':' ||
                    COALESCE(json_extract(data, '$.repeat'), 0) || ':' || COALESCE(json_extract(data, '$.surface'), 'editor')
    WHEN 'edit' THEN json_extract(data, '$.origin')
    WHEN 'clipboard' THEN COALESCE(json_extract(data, '$.action'), '') || ':' || COALESCE(json_extract(data, '$.blocked'), 0)
    WHEN 'focus' THEN COALESCE(json_extract(data, '$.target'), '') || ':' || COALESCE(json_extract(data, '$.state'), '')
    WHEN 'run' THEN CASE WHEN json_extract(data, '$.error_type') = 'Timeout' THEN 'timeout'
                         WHEN json_extract(data, '$.error_type') IS NOT NULL
                              OR COALESCE(json_extract(data, '$.exit_code'), 0) != 0 THEN 'error' ELSE 'ok' END
    ELSE '' END AS detail,
  COUNT(*) AS n, MAX(t) AS t_max,
  SUM(CASE WHEN type = 'clipboard' THEN COALESCE(json_extract(data, '$.length'), 0) ELSE 0 END) AS chars
FROM events GROUP BY session_id, type, detail
"""


def _col(key, label, group, kind="int", about=""):
    return {"key": key, "label": label, "group": group, "kind": kind, "about": about}


def columns(event_types: list[str]) -> list[dict]:
    """What each row holds, in display order, so the page and the CSV describe themselves."""
    S, Z, E, K, D, B, F, R, H = ("Session", "Size", "Events by type", "Key presses by class", "Edits by origin",
                                 "Clipboard", "Focus", "Runs", "Typing habits (median of active 30 s windows)")
    return [
        _col("started_at", "started", S, "time"), _col("student_id", "roll number", S, "text"), _col("name", "name", S, "text"),
        _col("context", "kind", S, "text"), _col("lab", "lab", S, "text"), _col("question", "question", S, "text"),
        _col("language", "language", S, "text"), _col("device", "device", S, "text"), _col("os", "OS", S, "text"),
        _col("browser", "browser", S, "text"), _col("client", "client", S, "text"), _col("split", "split", S, "text"),
        _col("end_reason", "ended by", S, "text"), _col("consented", "consented", S, "bool"),
        _col("keys_purged", "raw keys deleted", S, "bool", "after 28 days only 30 s summaries are kept"),
        _col("schema", "schema", S),
        _col("length_s", "length", Z, "dur", "first to last event"), _col("active_windows", "active typing", Z, "win",
                                                                          "30 s windows with 20+ code keys"),
        _col("n_events", "events", Z), _col("key_presses", "code key presses", Z, "int", "not modifiers or auto-repeat"),
        *[_col(f"ev_{t}", t, E) for t in event_types],
        *[_col(f"key_{c}", c, K) for c in KEY_CLASSES],
        _col("key_repeat", "auto-repeat", K), _col("key_terminal", "terminal keys", K, "int", "Sandbox Labs terminal"),
        *[_col(k, lbl, D) for k, lbl, _ in EDIT_ORIGINS],
        _col("clip_copy", "copy", B), _col("clip_cut", "cut", B), _col("clip_paste", "paste", B),
        _col("clip_paste_chars", "pasted characters", B), _col("clip_drop", "drop", B),
        _col("clip_blocked", "outside pastes blocked", B),
        _col("left_window", "left the window or tab", F), _col("editor_out", "left the editor", F),
        _col("question_switch", "moved to another question", F),
        _col("runs", "runs", R), _col("runs_ok", "ran cleanly", R), _col("run_errors", "errors", R), _col("run_timeouts", "timeouts", R),
        *[_col(c, lbl + (f" ({u})" if u and u not in lbl else ""), H, "num") for _, c, lbl, u, _ in HABITS],
    ]


def _context(s, kind: dict[str, str]) -> str:
    if s["context"]:
        return s["context"]
    if s["lab_id"] in kind:
        return "competition" if kind[s["lab_id"]] == "competition" else "lab"
    return "sandbox" if s["lab_id"] else "practice"


def _habits(wins: list[dict] | None) -> dict:
    act = [w for w in (wins or []) if w.get("active")]
    out = {}
    for f, col, _, _, conv in HABITS:
        v = [w[f] for w in act if isinstance(w.get(f), (int, float)) and np.isfinite(w[f])]
        out[col] = round(float(conv(float(np.median(v)))), 3) if v else None
    return out


def _count_detail(r: dict, typ: str, detail: str, n: int, chars: float) -> None:
    if typ == "key":
        action, cls, rep, surface = (detail.split(":") + ["", "", "", ""])[:4]
        if action != "down":
            return
        if surface != "editor":
            r["key_terminal"] += n
        elif rep not in ("0", ""):
            r["key_repeat"] += n
        else:
            k = f"key_{cls}" if cls in KEY_CLASSES else "key_other"
            r[k] += n
    elif typ == "edit":
        for col, _, match in EDIT_ORIGINS:
            if match(detail or ""):
                r[col] += n
                break
    elif typ == "clipboard":
        action, blocked = (detail.split(":") + ["", ""])[:2]
        if blocked not in ("0", ""):
            r["clip_blocked"] += n
        if action in ("copy", "cut", "paste", "drop"):
            r[f"clip_{action}"] += n
            if action == "paste":
                r["clip_paste_chars"] += int(chars or 0)
    elif typ == "focus":
        target, state = (detail.split(":") + ["", ""])[:2]
        if state == "out":
            col = {"window": "left_window", "page": "left_window", "editor": "editor_out", "question": "question_switch"}.get(target)
            if col:
                r[col] += n
    elif typ == "run":
        r["runs"] += n
        r[{"ok": "runs_ok", "error": "run_errors", "timeout": "run_timeouts"}[detail]] += n
        if detail == "timeout":
            r["run_errors"] += n


def build(db: Database, reviewer=None) -> dict:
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
        detail = list(c.execute(_DETAIL))
        t_max: dict[str, float] = C.defaultdict(float)
        for r in detail:
            t_max[r["session_id"]] = max(t_max[r["session_id"]], r["t_max"] or 0.0)
        keys: C.Counter = C.Counter()
        active: C.Counter = C.Counter()
        for r in c.execute(_KEY_BINS, (WINDOW_MS,)):
            keys[r["session_id"]] += r["n"]
            # as the detector counts: deletions left out, whole windows only
            full = (r["b"] + 1) * WINDOW_MS <= t_max.get(r["session_id"], 0.0) + 1e-3
            active[r["session_id"]] += full and r["n_typed"] >= ACTIVE_KEYS
        stored: dict[str, list] = {}
        try:  # purged sessions: their 30 s windows
            for r in c.execute("SELECT session_id, windows_json FROM session_windows WHERE window_s = ?", (WINDOW_MS / 1000,)):
                stored[r["session_id"]] = json.loads(r["windows_json"])
        except Exception:
            pass
        runs_total = c.execute("SELECT COUNT(*) FROM runs").fetchone()[0]
        sessions = list(c.execute("SELECT * FROM sessions ORDER BY started_at"))

    by_type: C.Counter = C.Counter()
    for r in detail:
        by_type[r["type"]] += r["n"]
    event_types = [t for t, _ in by_type.most_common()]
    cols = columns(event_types)
    zero = {k["key"]: 0 for k in cols if k["kind"] == "int" and k["group"] not in ("Session", "Size")}

    cache = getattr(reviewer, "_windows", None)
    lock = getattr(reviewer, "_lock", None)
    W = getattr(reviewer, "window_s", WINDOW_MS / 1000)

    def cached_windows(sid: str):
        if cache is None:
            return None
        with lock:
            hit = cache.get((sid, W))
        return hit[1] if hit else None

    rows, fps, by_sid, habits_ready = [], C.defaultdict(set), {}, 0
    for s in sessions:
        meta = json.loads(s["client_meta"] or "{}")
        q = json.loads(s["question_json"]) if s["question_json"] else {}
        os_, browser, _ = ua_info(meta.get("user_agent"))
        client = "desktop" if (meta.get("client") or {}).get("kind") == "desktop" else "web"
        purged = s["keys_purged_at"] is not None
        n_keys, n_active = keys[s["id"]], active[s["id"]]
        wins = stored.get(s["id"]) if purged else None
        if wins is not None:
            n_keys = sum(int(w.get("n_keys") or 0) for w in wins)
            n_active = sum(1 for w in wins if w.get("active"))
        else:
            wins = cached_windows(s["id"])
        habits_ready += wins is not None
        fp = device_fingerprint(meta)
        fps[fp].add(s["student_id"])
        who = people.get(s["student_id"], {})
        row = {
            "id": s["id"], "student_id": s["student_id"], "name": who.get("name", ""), "role": who.get("role", "student"),
            "consented": consent.get(s["student_id"]) is not None,
            "started_at": s["started_at"], "ended": s["ended_at"] is not None, "end_reason": s["end_reason"],
            "context": _context(s, kind), "lab": (labs.get(s["lab_id"]) or {}).get("title", ""),
            "question": q.get("title") or "", "language": q.get("language") or "",
            "client": client, "os": os_, "browser": browser, "_fp": fp,
            "length_s": round(t_max.get(s["id"], 0.0) / 1000, 1), "n_events": 0,
            "key_presses": n_keys, "active_windows": n_active, "keys_purged": purged, "schema": s["schema_version"],
            "split": pilot_split(s["student_id"], s["started_at"]),
            **zero, **{f"ev_{t}": 0 for t in event_types}, **_habits(wins),
        }
        if purged:  # key classes went with the raw keys
            for k in KEY_CLASSES:
                row[f"key_{k}"] = None
            row["key_repeat"] = row["key_terminal"] = None
        rows.append(row)
        by_sid[s["id"]] = row
    for r in detail:
        row = by_sid.get(r["session_id"])
        if row is None:
            continue
        row["n_events"] += r["n"]
        row[f"ev_{r['type']}"] += r["n"]
        if not (row["keys_purged"] and r["type"] == "key"):
            _count_detail(row, r["type"], r["detail"], r["n"], r["chars"])
    for r in rows:
        r["device"] = device_class(r["client"], r["os"], len(fps[r.pop("_fp")]))
        # kept for the page's summary figures
        r["pastes_outside"], r["pastes_inside"], r["pastes_blocked"] = r["edit_paste_outside"], r["edit_paste_inside"], r["clip_blocked"]
    return {
        "generated_at": time.time(), "took_s": round(time.time() - t0, 2),
        "window_s": WINDOW_MS / 1000, "active_keys": ACTIVE_KEYS, "test_from": PILOT_TEST_FROM,
        "columns": cols, "habits_ready": habits_ready,
        "events_by_type": dict(by_type), "runs_stored": runs_total,
        "students_registered": len(consent), "students_consented": sum(v is not None for v in consent.values()),
        "sessions": rows,
    }


def session_windows(reviewer, session_id: str) -> list[dict]:
    """One session's 30 s windows with every habit feature in readable units (the page's
    per-window view). Computed by the review screen's own cache, so it matches the timeline."""
    s = next((x for x in reviewer._sessions() if x["id"] == session_id), None)
    if s is None:
        raise KeyError(session_id)
    out = []
    for w in reviewer.windows(s, WINDOW_MS / 1000):
        row = {"start": w["start"], "end": w["end"], "n_keys": int(w.get("n_keys") or 0), "active": bool(w.get("active"))}
        for f, col, _, _, conv in HABITS:
            v = w.get(f)
            row[col] = round(float(conv(float(v))), 3) if isinstance(v, (int, float)) and np.isfinite(v) else None
        out.append(row)
    return out


def habit_columns() -> list[dict]:
    return [c for c in columns([]) if c["group"].startswith("Typing habits")]


class Cache:
    """build() at most once per CACHE_S (sooner while the habit columns are still filling);
    `fresh=True` (the page's Refresh button) rebuilds now."""

    def __init__(self, db: Database, reviewer=None) -> None:
        self.db, self.reviewer, self.lock, self.value = db, reviewer, threading.Lock(), None

    def get(self, fresh: bool = False) -> dict:
        with self.lock:
            v = self.value
            ttl = CACHE_S if v is None or v["habits_ready"] >= len(v["sessions"]) else 60.0
            if fresh or v is None or time.time() - v["generated_at"] > ttl:
                self.value = build(self.db, self.reviewer)
            return self.value
