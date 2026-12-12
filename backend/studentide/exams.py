"""Exam mode: a lab, competition or Sandbox Lab that runs only in the locked desktop app.

Plan: thesis/plans/2026-12-12-exam-mode.md; doc: docs/exam-mode.md.

A teacher switches Exam mode on for a lab (`exams` row, keyed by the lab id of any
kind: web labs and competitions share `labs.id`, Sandbox Labs have their own ids).
From then on a student can record a session in it only

  * from the desktop app (its User-Agent says StudentIDE-Desktop/<version>), and
  * inside a live exam attempt: the app ran the readiness check, the server accepted
    its report (`blockers`), the app locked the screen and keeps sending heartbeats.

The app reports what it checked (display count, a guest-VM or remote-session hint,
which *blocked* apps are running, its build hash). It never sends a process list:
the server hands it the signatures to look for (`APP_SIGNATURES`) and it answers
with matches only. Rules live here, so a teacher's settings and the blocked list
change without an app release.

Heartbeats (every 10 s) are signed with the same Ed25519 device key as the event
journal (batches.py) and hash-chained, so a dropped or forged heartbeat shows. They
carry the window state and new incidents. An incident is evidence for a
conversation, never a penalty: nothing here ends an exam or changes a grade by
itself, and the detector never reads it.

One attempt row per (lab, student). Leaving (hand-in, a crash, the teacher ending it)
sets state 'out'; coming back is automatic and logged, or needs the teacher's
"let back in" when the exam says so (`reentry = "teacher"`).

Endpoints
  Student (own_student; the app calls these):
    GET  /api/exams/{lab_id}?student_id=                  is it an exam, what to check, my attempt
    POST /api/exams/{lab_id}/start?student_id=  {code, report}   -> attempt + policy (409 blockers)
    POST /api/exams/attempts/{id}/heartbeat     {signed: {device_id, payload, sig}} | {payload}
    POST /api/exams/attempts/{id}/leave         {reason}
    POST /api/exams/consent?student_id=                   exam consent (EXAM_CONSENT_VERSION)
  Staff (auth.check_lab):
    GET/PUT /api/teach/exams/{lab_id}                     settings
    GET  /api/teach/exams/{lab_id}/board                  every attempt with its status
    GET  /api/teach/exams/attempts/{id}                   the incident timeline
    POST /api/teach/exams/attempts/{id}/action  {action: readmit | end}
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import sqlite3
import time
from typing import Callable

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from .db import Database

# Exam consent is its own text (asked once, before a student's first exam), kept apart
# from the linear lab/Sandbox versions so agreeing to it never implies the Sandbox text.
EXAM_CONSENT_VERSION = 1
HEARTBEAT_S = 10          # the app's interval
OFFLINE_AFTER_S = 35      # board shows "offline" after this long without a heartbeat
SESSION_GRACE_S = 90      # a session may start if the last heartbeat is at most this old
GAP_INCIDENT_S = 30       # a longer gap between heartbeats is recorded as an incident
MAX_PAYLOAD = 64_000
MAX_INCIDENTS = 200       # per heartbeat
CODE_ATTEMPTS = 10        # wrong start codes per student and exam before a 429

DEFAULTS: dict = {
    "start_code": "",              # "" = no code
    "block_vm": True,              # a guest VM refuses the start
    "block_remote": True,          # a remote desktop session refuses the start
    "single_display": True,        # more than one display refuses the start
    "block_apps": ["remote", "share", "recorder", "ai"],  # categories of APP_SIGNATURES
    "reentry": "auto",             # "auto" (logged) | "teacher" (needs "let back in")
    "capture_protection": True,    # screen shares and screenshots show a black window (Windows, macOS)
    "exam_clipboard": True,        # clipboard cleared on leaving/returning: nothing in from outside, nothing out
    "key_guard": False,            # Windows: block the Windows key and Alt+Tab (experimental helper)
}
CATEGORIES = {
    "remote": "Remote control",
    "share": "Meetings and screen sharing",
    "recorder": "Screen recorders",
    "ai": "AI overlay and answer apps",
}
# Process names (lower case, without .exe / path), per category. Matching is exact on
# the executable's base name, so a name here must be specific enough not to hit
# ordinary system processes. The app sends back only the names it found.
APP_SIGNATURES: dict[str, list[dict]] = {
    "remote": [
        {"name": "AnyDesk", "procs": ["anydesk"]},
        {"name": "TeamViewer", "procs": ["teamviewer", "teamviewer_service", "teamviewerd", "teamviewer_desktop"]},
        {"name": "RustDesk", "procs": ["rustdesk"]},
        {"name": "Chrome Remote Desktop", "procs": ["remoting_host", "remoting_desktop", "chrome-remote-desktop-host"]},
        {"name": "UltraViewer", "procs": ["ultraviewer_desktop", "ultraviewer_service"]},
        {"name": "Parsec", "procs": ["parsecd"]},
        {"name": "Splashtop", "procs": ["srservice", "srfeature", "splashtop streamer"]},
        {"name": "VNC server", "procs": ["winvnc", "tvnserver", "vncserver", "x11vnc", "vncserver-x11", "vino-server", "krfb"]},
        {"name": "Ammyy Admin", "procs": ["aa_v3", "ammyy_admin"]},
        {"name": "Supremo", "procs": ["supremo", "supremoservice"]},
        {"name": "Getscreen", "procs": ["getscreen"]},
        {"name": "Zoho Assist", "procs": ["zaservice", "zohoassist"]},
        {"name": "Quick Assist", "procs": ["quickassist"]},
        {"name": "Jump Desktop", "procs": ["jump desktop connect", "jumpconnect"]},
        {"name": "NoMachine", "procs": ["nxserver", "nxnode", "nxd"]},
        {"name": "DWService", "procs": ["dwagent", "dwagsvc"]},
    ],
    "share": [
        {"name": "Zoom", "procs": ["zoom", "zoom.us", "zoomus"]},
        {"name": "Microsoft Teams", "procs": ["teams", "ms-teams", "msteams", "microsoft teams"]},
        {"name": "Discord", "procs": ["discord", "discordptb", "discordcanary"]},
        {"name": "Skype", "procs": ["skype"]},
        {"name": "Slack", "procs": ["slack"]},
        {"name": "Webex", "procs": ["webex", "ciscowebexstart", "webexmta"]},
        {"name": "Google Meet app", "procs": ["google meet"]},
        {"name": "Telegram", "procs": ["telegram"]},
        {"name": "WhatsApp", "procs": ["whatsapp", "whatsapp.root"]},
    ],
    "recorder": [
        {"name": "OBS Studio", "procs": ["obs", "obs64", "obs32"]},
        {"name": "Streamlabs", "procs": ["streamlabs obs", "streamlabs desktop"]},
        {"name": "ShareX", "procs": ["sharex"]},
        {"name": "Bandicam", "procs": ["bdcam", "bandicam"]},
        {"name": "Camtasia", "procs": ["camtasiastudio", "camrecorder", "camtasia"]},
        {"name": "Loom", "procs": ["loom"]},
        {"name": "SimpleScreenRecorder", "procs": ["simplescreenrecorder"]},
        {"name": "Kazam", "procs": ["kazam"]},
        {"name": "vokoscreen", "procs": ["vokoscreenng", "vokoscreen"]},
    ],
    "ai": [
        {"name": "Cluely", "procs": ["cluely"]},
        {"name": "Interview Coder", "procs": ["interview coder", "interviewcoder", "interview-coder"]},
        {"name": "LeetCode Wizard", "procs": ["leetcode wizard", "leetcodewizard"]},
        {"name": "ChatGPT app", "procs": ["chatgpt"]},
        {"name": "Claude app", "procs": ["claude"]},
        {"name": "Copilot app", "procs": ["copilot", "microsoft copilot"]},
        {"name": "Perplexity app", "procs": ["perplexity"]},
        {"name": "Gemini app", "procs": ["gemini"]},
    ],
}
SEVERITIES = ("info", "warn", "block")
# Incident kinds the app may send, with their severity (anything else is stored as "info").
KINDS = {
    "entered": "info", "reentered": "warn", "left": "warn", "finished": "info",
    "focus_lost": "warn", "focus_back": "info", "kiosk_lost": "warn",
    "display_change": "warn", "app_opened": "warn", "app_closed": "info",
    "remote_session": "warn", "vm_detected": "warn",
    "screen_locked": "info", "screen_unlocked": "info", "suspend": "warn", "resume": "info",
    "clipboard_outside": "info", "close_attempt": "info", "devtools": "warn",
    "network_blocked": "info", "key_guard_off": "warn", "tamper": "warn", "offline": "info",
    "readmitted": "info", "ended_by_teacher": "info",
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS exams (
    lab_id        TEXT PRIMARY KEY,            -- labs.id (lab or competition) or sbx_labs.id
    enabled       INTEGER NOT NULL DEFAULT 0,
    settings_json TEXT NOT NULL DEFAULT '{}',  -- DEFAULTS, overridden key by key
    updated_by    TEXT,
    updated_at    REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS exam_attempts (
    id            TEXT PRIMARY KEY,
    lab_id        TEXT NOT NULL,
    student_id    TEXT NOT NULL,
    state         TEXT NOT NULL DEFAULT 'in' CHECK (state IN ('in', 'out')),
    out_reason    TEXT,                        -- finished | left | ended (teacher) | crashed
    locked        INTEGER NOT NULL DEFAULT 0,  -- 1 = may not come back until the teacher lets them
    entries       INTEGER NOT NULL DEFAULT 0,
    started_at    REAL NOT NULL,
    last_seen     REAL,
    device_id     TEXT,                        -- batches.devices.id that signs the heartbeats
    hb_seq        INTEGER NOT NULL DEFAULT -1,
    hb_hash       TEXT NOT NULL DEFAULT '',
    report_json   TEXT NOT NULL DEFAULT '{}',  -- the last readiness report
    state_json    TEXT NOT NULL DEFAULT '{}',  -- the last heartbeat's window state
    code_fails    INTEGER NOT NULL DEFAULT 0,
    readmit       INTEGER NOT NULL DEFAULT 0,  -- 1 = the teacher let them back in (used by the next start)
    UNIQUE (lab_id, student_id)
);
CREATE TABLE IF NOT EXISTS exam_incidents (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    attempt_id  TEXT NOT NULL REFERENCES exam_attempts(id),
    at          REAL NOT NULL,                 -- server time it arrived (or was derived)
    client_ms   REAL,                          -- the app's wall clock when it happened
    kind        TEXT NOT NULL,
    severity    TEXT NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS exam_incidents_by_attempt ON exam_incidents(attempt_id, at);
"""


def init(db: Database) -> None:
    with db.connect() as conn:
        conn.executescript(SCHEMA)
        have = {r[1] for r in conn.execute("PRAGMA table_info(students)")}
        if "exam_consent_version" not in have:
            conn.execute("ALTER TABLE students ADD COLUMN exam_consent_version INTEGER")
            conn.execute("ALTER TABLE students ADD COLUMN exam_consented_at REAL")
        have = {r[1] for r in conn.execute("PRAGMA table_info(sessions)")}
        if "exam_attempt_id" not in have:
            conn.execute("ALTER TABLE sessions ADD COLUMN exam_attempt_id TEXT")


# -- settings ---------------------------------------------------------------------------

def settings_of(row) -> dict:
    s = dict(DEFAULTS)
    if row is not None:
        try:
            s.update({k: v for k, v in json.loads(row["settings_json"]).items() if k in DEFAULTS})
        except (TypeError, ValueError):
            pass
    return s


def get_exam(db: Database, lab_id: str | None) -> dict | None:
    """The exam settings when Exam mode is on for this lab, else None."""
    if not lab_id:
        return None
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM exams WHERE lab_id = ?", (lab_id,)).fetchone()
    return settings_of(row) if row is not None and row["enabled"] else None


def exam_lab_ids(db: Database) -> set[str]:
    try:
        with db.connect() as conn:
            return {r[0] for r in conn.execute("SELECT lab_id FROM exams WHERE enabled = 1")}
    except sqlite3.OperationalError:  # a database exams.init has not touched (some module tests)
        return set()


def clean_settings(raw: dict) -> dict:
    s = dict(DEFAULTS)
    for k, v in (raw or {}).items():
        if k not in DEFAULTS:
            continue
        if isinstance(DEFAULTS[k], bool):
            s[k] = bool(v)
        elif k == "start_code":
            s[k] = str(v or "").strip()[:32]
        elif k == "reentry":
            if v not in ("auto", "teacher"):
                raise HTTPException(400, "reentry must be auto or teacher")
            s[k] = v
        elif k == "block_apps":
            if not isinstance(v, list) or any(c not in CATEGORIES for c in v):
                raise HTTPException(400, f"block_apps: pick from {', '.join(CATEGORIES)}")
            s[k] = [c for c in CATEGORIES if c in v]
    return s


def public_policy(s: dict) -> dict:
    """What the app needs to check and lock (never the start code)."""
    return {
        "block_vm": s["block_vm"], "block_remote": s["block_remote"], "single_display": s["single_display"],
        "capture_protection": s["capture_protection"], "exam_clipboard": s["exam_clipboard"], "key_guard": s["key_guard"],
        "needs_code": bool(s["start_code"]), "reentry": s["reentry"], "heartbeat_s": HEARTBEAT_S,
        "watch": [{"category": c, "label": CATEGORIES[c], "apps": APP_SIGNATURES[c], "blocked": c in s["block_apps"]}
                  for c in CATEGORIES],
    }


# -- readiness ----------------------------------------------------------------------------

def blockers(s: dict, report: dict) -> list[dict]:
    """Why this report may not start the exam, in words a student can act on. Empty = go."""
    out: list[dict] = []
    if not isinstance(report, dict) or not report:
        return [{"code": "no_report", "title": "The app did not run its exam check.", "fix": "Update the Scribelab app."}]
    vm = report.get("vm") or {}
    if s["block_vm"] and vm.get("guest"):
        out.append({"code": "vm", "title": "This computer looks like a virtual machine.",
                    "detail": str(vm.get("hint", ""))[:200], "fix": "Take the exam on a real computer, not inside a VM."})
    remote = report.get("remote") or {}
    if s["block_remote"] and remote.get("active"):
        out.append({"code": "remote", "title": "This is a remote desktop session.",
                    "detail": str(remote.get("hint", ""))[:200], "fix": "Sit at the computer itself and open the app there."})
    displays = report.get("displays")
    if s["single_display"] and isinstance(displays, int) and displays > 1:
        out.append({"code": "displays", "title": f"{displays} displays are connected.",
                    "fix": "Unplug the extra monitor (or turn off extending the desktop), then check again."})
    found = matched_apps(report.get("apps"))
    bad = [a for a in found if a["category"] in s["block_apps"]]
    if bad:
        names = sorted({a["name"] for a in bad})
        out.append({"code": "apps", "title": "Close these apps first: " + ", ".join(names) + ".",
                    "apps": names, "fix": "Use Close them, or quit them yourself (also from the system tray)."})
    return out


def matched_apps(apps) -> list[dict]:
    """The report's app list reduced to known signatures (unknown names are dropped, never stored)."""
    known = {(c, a["name"]): a for c, lst in APP_SIGNATURES.items() for a in lst}
    out = []
    for a in apps if isinstance(apps, list) else []:
        if isinstance(a, dict) and (a.get("category"), a.get("name")) in known:
            out.append({"category": a["category"], "name": a["name"]})
    return out


# -- build hashes (phase 3) -------------------------------------------------------------------

class BuildHashes:
    """SHA-256 of the app bundle (app.asar) of every released build. CI publishes
    `build-hashes.json` ({"<version>": {"<platform>-<arch>": "<hex>"}}) with each
    desktop release; $STUDENTIDE_DESKTOP_BUILD_HASHES adds hashes by hand (comma list).
    None known at all = the check is off (dev servers), so no one is flagged."""

    def __init__(self, releases=None, extra: str | None = None, ttl: float = 900):
        self.releases = releases
        self.extra = {h.strip().lower() for h in (extra if extra is not None else os.environ.get(
            "STUDENTIDE_DESKTOP_BUILD_HASHES", "")).split(",") if h.strip()}
        self.ttl = ttl
        self._cache: tuple[float, set[str]] | None = None

    def known(self) -> set[str]:
        if self._cache and time.time() - self._cache[0] < self.ttl:
            return self._cache[1]
        hashes = set(self.extra)
        if self.releases is not None:
            try:
                data = json.loads(self.releases.text("build-hashes.json"))
                for per in data.values():
                    hashes |= {str(h).lower() for h in (per.values() if isinstance(per, dict) else [])}
            except Exception:  # no asset yet, GitHub down: keep what we have
                if self._cache:
                    hashes |= self._cache[1]
        self._cache = (time.time(), hashes)
        return hashes

    def verdict(self, build: dict | None) -> str:
        """'ok' | 'unknown' (not a released build) | 'dev' (unpackaged) | 'off' (nothing to compare)."""
        b = build or {}
        if not b.get("packaged"):
            return "dev"
        known = self.known()
        if not known:
            return "off"
        return "ok" if str(b.get("hash", "")).lower() in known else "unknown"


# -- the store ------------------------------------------------------------------------------

def _row(conn, attempt_id: str):
    return conn.execute("SELECT * FROM exam_attempts WHERE id = ?", (attempt_id,)).fetchone()


def add_incident(conn, attempt_id: str, kind: str, detail: dict | None = None, at: float | None = None,
                 client_ms: float | None = None, severity: str | None = None) -> None:
    sev = severity if severity in SEVERITIES else KINDS.get(kind, "info")
    conn.execute("INSERT INTO exam_incidents(attempt_id, at, client_ms, kind, severity, detail_json) VALUES (?,?,?,?,?,?)",
                 (attempt_id, at or time.time(), client_ms, kind[:40], sev, json.dumps(detail or {})[:4000]))


def active_attempt(db: Database, lab_id: str, student_id: str, now: float | None = None) -> dict | None:
    """The student's attempt if they are inside the exam right now (state 'in', recent heartbeat)."""
    now = now or time.time()
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM exam_attempts WHERE lab_id = ? AND student_id = ?", (lab_id, student_id)).fetchone()
    if row is None or row["state"] != "in" or (row["last_seen"] or 0) < now - SESSION_GRACE_S:
        return None
    return dict(row)


def require_attempt(db: Database, lab_id: str | None, student_id: str, request: Request) -> str | None:
    """Called before recording a session: None when the lab is not an exam, the attempt id when the
    student is inside it, else 403 with a code the web app turns into the exam screen."""
    if get_exam(db, lab_id) is None:
        return None
    if "StudentIDE-Desktop/" not in request.headers.get("user-agent", ""):
        raise HTTPException(403, {"code": "exam_desktop_only",
                                  "message": "This exam opens only in the Scribelab desktop app."})
    a = active_attempt(db, lab_id, student_id)
    if a is None:
        raise HTTPException(403, {"code": "exam_not_started", "message": "Start the exam from its exam screen first."})
    return a["id"]


def has_exam_consent(row) -> bool:
    try:
        return (row["exam_consent_version"] or 0) >= EXAM_CONSENT_VERSION
    except (IndexError, KeyError):
        return False


def status_of(row: dict, now: float, recent_warn: bool) -> str:
    """Board status: in (locked and quiet) | warning | offline | out."""
    if row["state"] == "out":
        return "out"
    if (row["last_seen"] or 0) < now - OFFLINE_AFTER_S:
        return "offline"
    st = _json(row["state_json"])
    if recent_warn or st.get("focused") is False or st.get("kiosk") is False:
        return "warning"
    return "in"


def _json(text) -> dict:
    try:
        v = json.loads(text or "{}")
        return v if isinstance(v, dict) else {}
    except ValueError:
        return {}


def _verify(public_key_b64: str, payload: bytes, sig_b64: str) -> bool:
    from .batches import _verify as verify
    return verify(public_key_b64, payload, sig_b64)


# -- HTTP ---------------------------------------------------------------------------------

class StartIn(BaseModel):
    code: str = Field(default="", max_length=64)
    report: dict = Field(default_factory=dict)


class LeaveIn(BaseModel):
    reason: str = Field(default="finished", pattern="^(finished|left|crashed)$")


class SettingsIn(BaseModel):
    enabled: bool
    settings: dict = Field(default_factory=dict)


class ActionIn(BaseModel):
    action: str = Field(pattern="^(readmit|end)$")


def may_enter(s: dict, row) -> bool:
    """Whether a start is allowed for this attempt row (None = first time)."""
    if row is None or row["entries"] == 0 or row["readmit"]:
        return True
    return not row["locked"] and not (row["state"] == "out" and s["reentry"] == "teacher")


def router(db: Database, require_admin: Callable, auth, clean_sid: Callable[[str], str],
           lab_open: Callable[[str, str], bool], builds: BuildHashes | None = None) -> APIRouter:
    """`lab_open(student_id, lab_id)`: the lab is open for this student (web lab, competition or
    Sandbox Lab). `builds`: release build hashes (phase 3); None = no build check."""
    init(db)
    builds = builds or BuildHashes(None, extra="")

    def sandbox_network(lab_id: str) -> str | None:
        """A Sandbox Lab's network mode (open | registries | off); None for web labs."""
        try:
            with db.connect() as conn:
                row = conn.execute("SELECT network FROM sbx_labs WHERE id = ?", (lab_id,)).fetchone()
        except sqlite3.OperationalError:
            return None
        return row[0] if row else None
    r = APIRouter()
    staff = APIRouter(prefix="/api/teach/exams", dependencies=[Depends(require_admin)])

    def exam_or_404(lab_id: str) -> dict:
        s = get_exam(db, lab_id)
        if s is None:
            raise HTTPException(404, "this lab is not an exam")
        return s

    def own_attempt(attempt_id: str, request: Request):
        with db.connect() as conn:
            row = _row(conn, attempt_id)
        if row is None:
            raise HTTPException(404, "unknown exam attempt")
        auth.own_student(request, row["student_id"])
        return row

    # -- student

    @r.get("/api/exams/{lab_id}")
    def exam_status(lab_id: str, request: Request, student_id: str = "") -> dict:
        sid = clean_sid(student_id)
        auth.own_student(request, sid)
        s = get_exam(db, lab_id)
        if s is None:
            return {"exam": False}
        st = db.get_or_create_student(sid)
        with db.connect() as conn:
            row = conn.execute("SELECT * FROM exam_attempts WHERE lab_id = ? AND student_id = ?", (lab_id, sid)).fetchone()
        attempt = None
        if row is not None:
            attempt = {"id": row["id"], "state": row["state"], "out_reason": row["out_reason"], "entries": row["entries"],
                       "may_enter": may_enter(s, row)}
        return {"exam": True, "policy": public_policy(s), "consented": has_exam_consent(st),
                "consent_version": EXAM_CONSENT_VERSION, "attempt": attempt,
                "desktop": "StudentIDE-Desktop/" in request.headers.get("user-agent", "")}

    @r.post("/api/exams/consent")
    def exam_consent(request: Request) -> dict:
        sid = clean_sid(request.query_params.get("student_id", ""))
        auth.own_student(request, sid)
        db.get_or_create_student(sid)
        with db.connect() as conn:
            conn.execute("UPDATE students SET exam_consent_version = ?, exam_consented_at = ? WHERE id = ?",
                         (EXAM_CONSENT_VERSION, time.time(), sid))
        return {"consented": True, "consent_version": EXAM_CONSENT_VERSION}

    @r.post("/api/exams/{lab_id}/start")
    def start(lab_id: str, body: StartIn, request: Request) -> dict:
        sid = clean_sid(request.query_params.get("student_id", ""))
        auth.own_student(request, sid)
        s = exam_or_404(lab_id)
        if auth.previewer(request):
            raise HTTPException(403, "staff can't sit an exam: use the exam board to see what students see")
        if "StudentIDE-Desktop/" not in request.headers.get("user-agent", ""):
            raise HTTPException(403, {"code": "exam_desktop_only", "message": "This exam opens only in the Scribelab desktop app."})
        if not lab_open(sid, lab_id):
            raise HTTPException(403, "this exam is not open for you")
        if not has_exam_consent(db.get_or_create_student(sid)):
            raise HTTPException(403, {"code": "exam_consent", "message": "Read and agree to what exam mode checks first."})
        now = time.time()
        with db.connect() as conn:
            row = conn.execute("SELECT * FROM exam_attempts WHERE lab_id = ? AND student_id = ?", (lab_id, sid)).fetchone()
            if row is not None and row["code_fails"] >= CODE_ATTEMPTS and s["start_code"]:
                raise HTTPException(429, "Too many wrong codes. Ask your teacher to let you in.")
            if s["start_code"] and not secrets.compare_digest(body.code.strip().upper(), s["start_code"].upper()):
                if row is not None:
                    conn.execute("UPDATE exam_attempts SET code_fails = code_fails + 1 WHERE id = ?", (row["id"],))
                else:
                    conn.execute("INSERT INTO exam_attempts(id, lab_id, student_id, state, started_at, code_fails) "
                                 "VALUES (?,?,?,'out',?,1)", (secrets.token_hex(8), lab_id, sid, now))
                raise HTTPException(403, {"code": "exam_code", "message": "That start code is not right."})
            if not may_enter(s, row):
                raise HTTPException(423, {"code": "exam_locked", "message": "Ask your teacher to let you back in."})
        found = blockers(s, body.report)
        if found:
            raise HTTPException(409, {"code": "exam_blocked", "message": "The exam can't start yet.", "blockers": found})
        build = (body.report or {}).get("build") or {}
        verdict = builds.verdict(build)
        report = {k: body.report.get(k) for k in ("displays", "vm", "remote", "platform", "build", "app_version")
                  if k in body.report} | {"apps": matched_apps(body.report.get("apps"))}
        with db.connect() as conn:
            row = conn.execute("SELECT * FROM exam_attempts WHERE lab_id = ? AND student_id = ?", (lab_id, sid)).fetchone()
            if row is None or row["entries"] == 0:
                aid = row["id"] if row is not None else secrets.token_hex(8)
                if row is None:
                    conn.execute("INSERT INTO exam_attempts(id, lab_id, student_id, started_at) VALUES (?,?,?,?)",
                                 (aid, lab_id, sid, now))
                kind, detail = "entered", {}
            else:
                aid = row["id"]
                kind = "reentered"
                detail = {"after": row["out_reason"] or ("crash or lost connection" if row["state"] == "in" else ""),
                          "away_s": round(now - (row["last_seen"] or now))}
            # a new entry restarts the heartbeat chain (the app starts again at 0)
            conn.execute("""UPDATE exam_attempts SET state = 'in', out_reason = NULL, locked = 0, entries = entries + 1,
                            last_seen = ?, hb_seq = -1, hb_hash = '', report_json = ?, state_json = '{}', code_fails = 0, readmit = 0
                            WHERE id = ?""", (now, json.dumps(report), aid))
            add_incident(conn, aid, kind, detail | {"platform": report.get("platform"), "app_version": report.get("app_version")}, now)
            if verdict == "unknown":
                add_incident(conn, aid, "tamper", {"why": "not a released build", "hash": str(build.get("hash", ""))[:64]}, now)
        return {"attempt_id": aid, "policy": public_policy(s), "build": verdict, "heartbeat_s": HEARTBEAT_S}

    @r.post("/api/exams/attempts/{attempt_id}/heartbeat")
    async def heartbeat(attempt_id: str, request: Request) -> dict:
        row = own_attempt(attempt_id, request)
        try:
            body = json.loads(await request.body() or b"{}")
            signed = body.get("signed")
            text = signed["payload"] if signed else body["payload"]
            if not isinstance(text, str) or len(text) > MAX_PAYLOAD:
                raise ValueError
            p = json.loads(text)
            seq = int(p["seq"])
            prev = str(p.get("prev_hash", ""))
            incidents = p.get("incidents") or []
            state = p.get("state") or {}
            if not isinstance(incidents, list) or not isinstance(state, dict):
                raise ValueError
        except (KeyError, TypeError, ValueError):
            raise HTTPException(400, "unreadable heartbeat")
        now = time.time()
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
        problems = []
        with db.connect() as conn:
            if signed:
                dev = conn.execute("SELECT * FROM devices WHERE id = ?", (str(signed.get("device_id", "")),)).fetchone()
                if dev is None or dev["student_id"] != row["student_id"]:
                    problems.append("other_device")
                elif p.get("attempt_id") != attempt_id or not _verify(dev["public_key"], text.encode("utf-8"), str(signed.get("sig", ""))):
                    problems.append("bad_signature")
                elif row["device_id"] and row["device_id"] != dev["id"] and seq == 0:
                    problems.append("device_changed")
                device = dev["id"] if dev is not None else None
            else:
                problems.append("unsigned")
                device = None
            if seq <= row["hb_seq"]:
                # a retry of a heartbeat we already have: fine when it is the same one
                if seq == row["hb_seq"] and digest == row["hb_hash"]:
                    return reply(conn, row)
                problems.append("replayed")
            elif prev != row["hb_hash"] or (row["hb_seq"] == -1 and seq != 0) or (row["hb_seq"] >= 0 and seq != row["hb_seq"] + 1):
                problems.append("chain_break")
            if row["state"] == "in" and row["last_seen"] and now - row["last_seen"] > GAP_INCIDENT_S:
                add_incident(conn, attempt_id, "offline", {"gap_s": round(now - row["last_seen"])}, now)
            for prob in problems:
                if prob == "unsigned" and seq != 0:
                    continue  # an app that can't sign (not signed in to the journal yet): noted once per entry
                add_incident(conn, attempt_id, "tamper", {"why": prob}, now, severity="info" if prob == "unsigned" else "warn")
            for inc in incidents[:MAX_INCIDENTS]:
                if isinstance(inc, dict) and isinstance(inc.get("kind"), str):
                    detail = inc.get("detail") if isinstance(inc.get("detail"), dict) else {}
                    if inc["kind"] == "app_opened":  # names only, and only known ones
                        detail = {"apps": [a["name"] for a in matched_apps(detail.get("apps"))]}
                        if not detail["apps"]:
                            continue
                    t = inc.get("t")
                    add_incident(conn, attempt_id, inc["kind"], detail, now,
                                 float(t) if isinstance(t, (int, float)) and not isinstance(t, bool) else None)
            keep = {k: state.get(k) for k in ("focused", "kiosk", "displays", "protected", "online", "key_guard") if k in state}
            if row["state"] == "in":
                conn.execute("UPDATE exam_attempts SET last_seen = ?, hb_seq = MAX(hb_seq, ?), hb_hash = ?, state_json = ?, "
                             "device_id = COALESCE(?, device_id) WHERE id = ?",
                             (now, seq, digest if seq > row["hb_seq"] else row["hb_hash"], json.dumps(keep), device, attempt_id))
            return reply(conn, _row(conn, attempt_id))

    def reply(conn, row) -> dict:
        """What the app does next: stay locked, or leave (teacher ended it, hand-in done elsewhere)."""
        return {"state": row["state"], "out_reason": row["out_reason"], "heartbeat_s": HEARTBEAT_S}

    @r.post("/api/exams/attempts/{attempt_id}/leave")
    def leave(attempt_id: str, body: LeaveIn, request: Request) -> dict:
        row = own_attempt(attempt_id, request)
        with db.connect() as conn:
            if row["state"] == "in":
                conn.execute("UPDATE exam_attempts SET state = 'out', out_reason = ?, last_seen = ? WHERE id = ?",
                             (body.reason, time.time(), attempt_id))
                add_incident(conn, attempt_id, "finished" if body.reason == "finished" else "left", {"reason": body.reason})
        return {"state": "out"}

    # -- staff

    def staff_lab(request: Request, lab_id: str):
        auth.check_lab(request, lab_id)

    def staff_attempt(request: Request, attempt_id: str):
        with db.connect() as conn:
            row = _row(conn, attempt_id)
        if row is None:
            raise HTTPException(404, "unknown exam attempt")
        auth.check_lab(request, row["lab_id"])
        return row

    @staff.get("/{lab_id}")
    def get_settings(lab_id: str, request: Request) -> dict:
        staff_lab(request, lab_id)
        with db.connect() as conn:
            row = conn.execute("SELECT * FROM exams WHERE lab_id = ?", (lab_id,)).fetchone()
        return {"enabled": bool(row and row["enabled"]), "settings": settings_of(row), "categories": CATEGORIES,
                "apps": {c: [a["name"] for a in lst] for c, lst in APP_SIGNATURES.items()},
                "consent_version": EXAM_CONSENT_VERSION}

    @staff.put("/{lab_id}")
    def put_settings(lab_id: str, body: SettingsIn, request: Request) -> dict:
        t = auth.teacher(request)
        staff_lab(request, lab_id)
        s = clean_settings(body.settings)
        if body.enabled and sandbox_network(lab_id) == "open":
            raise HTTPException(400, "An exam can't have open internet: set this Sandbox Lab's network to "
                                     "No network or Package registries only first.")
        with db.connect() as conn:
            conn.execute("""INSERT INTO exams(lab_id, enabled, settings_json, updated_by, updated_at) VALUES (?,?,?,?,?)
                            ON CONFLICT(lab_id) DO UPDATE SET enabled = excluded.enabled, settings_json = excluded.settings_json,
                            updated_by = excluded.updated_by, updated_at = excluded.updated_at""",
                         (lab_id, int(body.enabled), json.dumps(s), t.email, time.time()))
        return get_settings(lab_id, request)

    @staff.get("/{lab_id}/board")
    def board(lab_id: str, request: Request) -> dict:
        staff_lab(request, lab_id)
        now = time.time()
        with db.connect() as conn:
            rows = [dict(x) for x in conn.execute("SELECT * FROM exam_attempts WHERE lab_id = ? AND entries > 0 "
                                                   "ORDER BY student_id", (lab_id,))]
            counts = {(x["attempt_id"], x["severity"]): x["n"] for x in conn.execute(
                "SELECT attempt_id, severity, COUNT(*) n FROM exam_incidents WHERE attempt_id IN "
                "(SELECT id FROM exam_attempts WHERE lab_id = ?) GROUP BY attempt_id, severity", (lab_id,))}
            recent = {x[0] for x in conn.execute(
                "SELECT DISTINCT attempt_id FROM exam_incidents WHERE severity != 'info' AND at > ? AND attempt_id IN "
                "(SELECT id FROM exam_attempts WHERE lab_id = ?)", (now - 120, lab_id))}
            last = {x["attempt_id"]: dict(x) for x in conn.execute(
                "SELECT i.* FROM exam_incidents i JOIN (SELECT attempt_id, MAX(id) mid FROM exam_incidents WHERE severity != 'info' "
                "GROUP BY attempt_id) m ON m.mid = i.id WHERE i.attempt_id IN (SELECT id FROM exam_attempts WHERE lab_id = ?)", (lab_id,))}
        out = []
        for a in rows:
            st = _json(a["state_json"])
            li = last.get(a["id"])
            out.append({"attempt_id": a["id"], "student_id": a["student_id"], "status": status_of(a, now, a["id"] in recent),
                        "out_reason": a["out_reason"], "locked": bool(a["locked"]), "entries": a["entries"],
                        "started_at": a["started_at"], "last_seen": a["last_seen"], "window": st,
                        "platform": _json(a["report_json"]).get("platform"),
                        "warnings": counts.get((a["id"], "warn"), 0) + counts.get((a["id"], "block"), 0),
                        "last_warning": li and {"kind": li["kind"], "at": li["at"], "detail": _json(li["detail_json"])}})
        summary = {k: sum(1 for x in out if x["status"] == k) for k in ("in", "warning", "offline", "out")}
        return {"lab_id": lab_id, "now": now, "attempts": out, "summary": summary}

    @staff.get("/attempts/{attempt_id}")
    def timeline(attempt_id: str, request: Request) -> dict:
        row = staff_attempt(request, attempt_id)
        with db.connect() as conn:
            inc = [{"id": x["id"], "at": x["at"], "client_ms": x["client_ms"], "kind": x["kind"], "severity": x["severity"],
                    "detail": _json(x["detail_json"])}
                   for x in conn.execute("SELECT * FROM exam_incidents WHERE attempt_id = ? ORDER BY COALESCE(client_ms / 1000.0, at), id", (attempt_id,))]
            sessions = [dict(x) for x in conn.execute(
                "SELECT id, question_id, started_at, ended_at FROM sessions WHERE exam_attempt_id = ? ORDER BY started_at",
                (attempt_id,))]
        a = dict(row)
        return {"attempt": {k: a[k] for k in ("id", "lab_id", "student_id", "state", "out_reason", "locked", "entries",
                                               "started_at", "last_seen")}
                | {"report": _json(a["report_json"]), "window": _json(a["state_json"]), "status": status_of(a, time.time(), False)},
                "incidents": inc, "sessions": sessions}

    @staff.post("/attempts/{attempt_id}/action")
    def action(attempt_id: str, body: ActionIn, request: Request) -> dict:
        row = staff_attempt(request, attempt_id)
        t = auth.teacher(request)
        with db.connect() as conn:
            if body.action == "readmit":
                # one pass back in, used by the next start
                conn.execute("UPDATE exam_attempts SET locked = 0, code_fails = 0, readmit = 1 WHERE id = ?", (attempt_id,))
                add_incident(conn, attempt_id, "readmitted", {"by": t.email or "staff"}, severity="info")
            else:
                conn.execute("UPDATE exam_attempts SET state = 'out', out_reason = 'ended', locked = 1 WHERE id = ?", (attempt_id,))
                add_incident(conn, attempt_id, "ended_by_teacher", {"by": t.email or "staff"}, severity="info")
        return timeline(attempt_id, request)

    r.include_router(staff)
    return r
