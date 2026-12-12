"""Evidence for the teacher / interviewer review timeline (phase 3).

Turns a recorded session into what the review screen draws: every detector
channel's scores and CUSUM traces per window, the alarms with their
estimated switch time, which habits moved most at each alarm, and the
pastes, looks away and runs around them. Replay data (initial text plus
every edit) lets the browser rebuild the code at any moment.

The detector runs exactly as the evaluation harness froze it
(`thesis/evaluation/frozen-config.json`, or $STUDENTIDE_CONFIG): each
channel's window length and CUSUM k, the per-key-pair timing channel, the
population prior for short baselines and the calibrated thresholds h. The
population parts (ICC feature weights, the key-pair vocabulary, the prior)
are fitted on this class's own baseline sessions once MIN_POP_STUDENTS
students have a baseline, as the harness fits them on its training
students; before that, equal weights, the frozen vocabulary and no prior.
$STUDENTIDE_H ("identity=24,pairs=11.25,process=8.75") overrides h, e.g. after
calibrating on real data.

Baselines follow the study plan: a student's sessions in the first four
weeks after their first session are their baseline. A baseline session is
itself reviewed against the other baseline sessions, so every session can
be opened.

The wording on the screen, not this module, carries the policy, but it is
worth repeating: an alarm means "this part of the session is worth talking
about with the student", never "this student cheated".
"""

from __future__ import annotations

import json
import math
import os
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from .db import Database
from .retention import stored_windows
from .detector.detector import (CHANNELS, Baseline, channel_features, detect, feature_weights, pair_block_weights,
                                population_prior)
from .detector.features import (COMMENT_FEATURES, PAIR_PREFIX, squash, add_pair_features, feature_group,
                                finite_windows, fix_paste_frac, pair_vocabulary, streams, window_features)

BASELINE_DAYS = 28.0
MIN_BASELINE = 2  # sessions needed before anything is scored
MIN_POP_STUDENTS = 3  # students with a baseline needed to fit weights, vocabulary and prior from the class
MIN_WEIGHT_STUDENTS = MIN_POP_STUDENTS  # old name
CONFIG_PATH = Path(__file__).resolve().parents[2] / "thesis" / "evaluation" / "frozen-config.json"

# What a teacher can note after talking with the student about a moment (staff-only,
# never shown to students, never read by the detector). Order = order on screen.
OUTCOMES = {
    "own_work": "Explained, own work",
    "had_help": "Had help",
    "copied": "Copied",
    "not_discussed": "Not discussed",
}

CHANNEL_INFO = {
    "identity": ("Typing rhythm", "Are these the same hands? Key timing and digraph speed compared with the student's own baseline."),
    "pairs": ("Key-pair timing", "Which pairs of keys this person types quickly or slowly, relative to their own pace, compared with the student's own baseline."),
    "process": ("Way of working", "Pauses, revisions, build order, runs, looking away and pasting compared with the student's own baseline."),
}

# feature -> (plain-language label, unit kind). Unit kinds decode the stored
# value: "logms" is log milliseconds, the rest are stored as shown.
FEATURE_INFO: dict[str, tuple[str, str]] = {
    "dg_median": ("Time between keys", "logms"),
    "dg_lscale": ("Spread of key timing", "plain"),
    "hold_median": ("How long keys are held", "logms"),
    "dg_alt_hand": ("Speed, alternating hands", "logms"),
    "dg_same_hand": ("Speed, same hand", "logms"),
    "dg_to_space": ("Speed into the space bar", "logms"),
    "dg_from_space": ("Speed out of the space bar", "logms"),
    "dg_shifted": ("Speed into shifted characters", "logms"),
    "pause_per_100": ("Pauses per 100 keys", "plain"),
    "pause_median": ("Typical pause length", "logms"),
    "del_per_100": ("Deletions per 100 keys", "plain"),
    "del_burst": ("Length of deletion runs", "plain"),
    "fill_in_frac": ("Lines written above existing code", "frac"),
    "open_blocks": ("Blocks left open while writing", "plain"),
    "run_rate": ("Runs per minute", "plain"),
    "focus_out_rate": ("Looks away per minute", "plain"),
    "paste_frac": ("Share of code pasted", "frac"),
}

_KEY_NAMES = {"Space": "space", "Enter": "enter", "Tab": "tab", "Minus": "-", "Equal": "=", "Comma": ",",
              "Period": ".", "Slash": "/", "Semicolon": ";", "Quote": "'", "BracketLeft": "[",
              "BracketRight": "]", "Backslash": "\\", "Backquote": "`"}


def key_name(code: str) -> str:
    if code.startswith("Key") and len(code) == 4:
        return code[3].lower()
    if code.startswith("Digit") and len(code) == 6:
        return code[5]
    return _KEY_NAMES.get(code, code)


def feature_info(f: str, pairs_normalised: bool = True) -> tuple[str, str]:
    if f.startswith(PAIR_PREFIX):
        a, b = f[len(PAIR_PREFIX):].split(">", 1)
        return f"Key pair {key_name(a)} → {key_name(b)}", "pace" if pairs_normalised else "logms"
    return FEATURE_INFO[f]


@dataclass
class Settings:
    """How the detector runs on the review screen, from the frozen config."""
    channels: dict[str, list[str]]  # channel -> base features (pair features are added once a vocabulary exists)
    window_s: dict[str, float]
    k: dict[str, float]
    h: dict[str, float]
    weighting: dict[str, str]
    prior_n: float = 0.0
    pairs: dict | None = None  # the frozen "pairs" spec, see harness.methods.ChannelMethod
    pair_vocab: list[str] = field(default_factory=list)  # fallback vocabulary (fitted on dev students)
    source: str = "built-in"
    # pilot re-tune (brain 2026-11-25-06); both off in the frozen test config
    min_baseline_windows: int = 0  # active typing windows (30 s) a baseline needs before anything is scored
    device_baseline: bool = False  # compare with the student's sessions on the same device when there are enough
    own_pastes: bool = True  # pastes of the student's own text from inside the IDE are not counted as pasting

    @property
    def pair_channel(self) -> str | None:
        return self.pairs.get("channel", "identity") if self.pairs else None


# what the harness froze on 2026-10-26; used when no config file is found
_FALLBACK = {"methods": {"thesis": {"kind": "thesis", "process_w": 90, "prior_n": 2.0,
                                    "pairs": {"normalise": True, "min_count": 1, "channel": "pairs", "k": 0.5, "n": 80}}},
             "operating_point": {"h": {"identity": 24.0, "process": 8.75, "pairs": 11.25}}}


def load_settings(path: str | os.PathLike | None = None, h_override: str | None = None) -> Settings:
    path = Path(path or os.environ.get("STUDENTIDE_CONFIG") or CONFIG_PATH)
    fz, source = (json.loads(path.read_text()), str(path)) if path.exists() else (_FALLBACK, "built-in")
    th = fz["methods"]["thesis"]
    op = fz.get("operating_point", {})
    chans, W, k, wt = {}, {}, {}, {}
    for ch, (_, weighting, k0) in CHANNELS.items():
        feats = [f for f in channel_features(ch, th.get("features")) if feature_group(f) != "pairs"]
        if feats:
            chans[ch], wt[ch] = feats, weighting
            W[ch] = float(th.get("identity_w", 30) if ch == "identity" else th.get("process_w", 30))
            k[ch] = float((th.get("k") or {}).get(ch, k0))
    pairs = th.get("pairs")
    if pairs and pairs.get("channel") == "pairs":
        chans["pairs"], wt["pairs"] = [], "equal"
        W["pairs"], k["pairs"] = W.get("identity", 30.0), float(pairs.get("k", 1.0))
    W.update({ch: float(v) for ch, v in op.get("window_s", {}).items() if ch in chans})
    k.update({ch: float(v) for ch, v in op.get("k", {}).items() if ch in chans})
    h = {ch: float(op.get("h", {}).get(ch, 10.0)) for ch in chans}
    h = parse_h(h_override if h_override is not None else os.environ.get("STUDENTIDE_H"), h)
    return Settings(chans, W, k, h, wt, float(th.get("prior_n", 0.0)), pairs, list(op.get("pair_vocab", [])), source,
                    int(th.get("min_baseline_windows", 0)), bool(th.get("device_baseline", False)),
                    bool(th.get("own_pastes", True)))


def parse_h(raw: str | None, default: dict[str, float] | None = None) -> dict[str, float]:
    h = dict(default if default is not None else load_settings(h_override="").h)
    for part in (raw or "").split(","):
        if "=" in part:
            k, v = part.split("=", 1)
            if k.strip() in h:
                h[k.strip()] = float(v)
    return h


def _device(session: dict) -> str:
    """The machine a session ran on (pilot.device_fingerprint): rhythm moves with the keyboard."""
    from .pilot import device_fingerprint
    return device_fingerprint(json.loads(session.get("client_meta") or "{}"))


def _strings(o) -> list[str]:
    if isinstance(o, str):
        return [o]
    if isinstance(o, dict):
        return [x for v in o.values() for x in _strings(v)]
    if isinstance(o, list):
        return [x for v in o for x in _strings(v)]
    return []


def _num(v) -> float | None:
    """JSON-safe float (NaN and inf become null)."""
    if v is None:
        return None
    v = float(v)
    return round(v, 4) if math.isfinite(v) else None


def display_value(feature: str, v: float, pairs_normalised: bool = True) -> float:
    kind = feature_info(feature, pairs_normalised)[1]
    if kind in ("logms", "pace"):
        return math.exp(v)
    if kind == "frac":
        return 100 * v
    return v


def display_unit(feature: str, pairs_normalised: bool = True) -> str:
    return {"logms": "ms", "frac": "%", "plain": "", "pace": "× own pace"}[feature_info(feature, pairs_normalised)[1]]


@dataclass
class _Population:
    vocab: list[str]
    features: dict[str, list[str]]
    weights: dict[str, dict[str, float] | None]
    prior: dict[str, dict | None]


# During a class every open session grows by the second, and the review list,
# the live view and each student's moments all ask for the same detector
# results. Without these limits each request refitted everything (seconds per
# session), requests piled up and the whole site stopped answering.
SESSIONS_TTL_S = 5.0   # one sessions query (it counts every session's events) serves requests this close together
FRESH_S = 30.0         # a growing session's windows, the class population and baselines are recomputed at most this often


class Reviewer:
    """Computes review payloads, caching window features per session."""

    def __init__(self, db: Database, h: dict[str, float] | None = None, settings: Settings | None = None):
        self.db = db
        self.settings = settings or load_settings()
        if h:
            self.settings.h.update(h)
        self.h = self.settings.h
        self.window_s = self.settings.window_s.get("identity", min(self.settings.window_s.values()))
        self._lock = threading.Lock()
        # One computation at a time: it is CPU-bound (the GIL serialises it anyway), and without this
        # the warm-up, the live view's background thread and a request all computed the same windows.
        self._compute = threading.RLock()
        self.fresh_s = FRESH_S  # 0 recomputes whenever a session has new events (tests)
        self._windows: dict[tuple, tuple[int, list[dict], float]] = {}
        self._models: dict[tuple, tuple[tuple, _Population, float, dict[str, Baseline]]] = {}
        self._pop: tuple[tuple, tuple, _Population, float] | None = None
        self._sess: tuple[float, list[dict]] | None = None

    # -- data

    def _sessions(self) -> list[dict]:
        """Every session, tagged with its context: 'exam' for a session recorded
        inside an exam attempt (locked desktop app, exams.py), 'competition' for a
        session recorded in a class competition (timed, under pressure: a different
        behaviour with its own baseline), else 'lab'. Exams are measured like
        competitions: only against the student's *other* exams."""
        now = time.monotonic()
        with self._lock:
            hit = self._sess
        if self.fresh_s and hit and now - hit[0] < SESSIONS_TTL_S:
            return hit[1]
        out = self._load_sessions()
        with self._lock:
            self._sess = (now, out)
        return out

    def _load_sessions(self) -> list[dict]:
        with self.db.connect() as conn:
            comp = {r[0] for r in conn.execute("SELECT id FROM labs WHERE kind = 'competition'")}
        return [dict(r) | {"context": "exam" if _get(r, "exam_attempt_id") else "competition" if r["lab_id"] in comp else "lab",
                           "language": json.loads(r["question_json"]).get("language") if r["question_json"] else None}
                for r in self.db.list_sessions()]

    def windows(self, session: dict, window_s: float | None = None) -> list[dict]:
        W = window_s or self.window_s
        sid, n = session["id"], session["n_events"]
        now = time.monotonic()
        with self._lock:
            hit = self._windows.get((sid, W))
        if hit and (hit[0] == n or now - hit[2] < self.fresh_s):
            return hit[1]
        with self._compute:
            with self._lock:
                hit = self._windows.get((sid, W))
            if hit and (hit[0] == n or now - hit[2] < self.fresh_s):
                return hit[1]
            return self._compute_windows(session, W, now)

    def _compute_windows(self, session: dict, W: float, now: float) -> list[dict]:
        sid, n = session["id"], session["n_events"]
        w = stored_windows(self.db, sid, W) if session.get("keys_purged_at") else None
        stored = w is not None
        if not stored:  # still has its raw keys (or a window length nobody stored before the purge)
            events = list(self.db.iter_events(sid))
            w = window_features(streams(events, self.known_text(session), self.settings.own_pastes), W) if events else []
        else:
            w = finite_windows(w)
        if stored and self.settings.own_pastes and any("paste_frac" in x for x in w):
            # stored before pastes from inside the IDE were told apart: redo that one feature from
            # the edits, which the purge keeps
            w = fix_paste_frac(w, list(self.db.iter_events(sid, ("edit", "clipboard", "snapshot"))),
                               self.known_text(session))
        with self._lock:
            self._windows[(sid, W)] = (n, w, now)
        return w

    def known_text(self, session: dict) -> tuple[str, ...]:
        """Text the student had inside the IDE apart from this session's own: the
        question statement, and whatever they copied or cut in their other
        sessions that day (another question of the same sitting). A paste of
        it is not copying from outside (features.internal_paste)."""
        out = []
        if session.get("question_json"):
            q = json.loads(session["question_json"])
            out += [squash(v) for v in _strings(q) if len(v) >= 8]
        day = session["started_at"] - 12 * 3600
        with self.db.connect() as conn:
            rows = conn.execute(
                "SELECT e.data FROM events e JOIN sessions s ON s.id = e.session_id WHERE s.student_id = ? "
                "AND s.id != ? AND s.started_at BETWEEN ? AND ? AND e.type = 'clipboard'",
                (session["student_id"], session["id"], day, session["started_at"] + 12 * 3600)).fetchall()
        for (data,) in rows:
            d = json.loads(data)
            if d.get("action") in ("copy", "cut") and d.get("text"):
                out.append(squash(d["text"]))
        return tuple(out)

    def channel_windows(self, session: dict, ch: str, pop: _Population) -> list[dict]:
        w = self.windows(session, self.settings.window_s[ch])
        st = self.settings
        if ch == st.pair_channel and pop.vocab:
            w = add_pair_features(w, pop.vocab, st.pairs.get("normalise", True), st.pairs.get("min_count", 1))
        return w

    def baseline_ids(self, student_sessions: list[dict], context: str = "lab", lab_id: str | None = None,
                     language: str | None = None, device: str | None = None, exclude: str | None = None) -> list[str]:
        """Lab context: the student's lab sessions in the first BASELINE_DAYS
        after their first one. Competition context: the student's sessions
        from their *other* competitions (leave one competition out), so a
        competition is only ever compared with the same student under the
        same kind of pressure. The two never mix. In an any-language
        competition the student may type Python one day and C the next, and
        typing rhythm differs between languages (braces, semicolons, longer
        keywords), so a competition session is compared with the student's
        competition sessions in the same `language` once there are
        MIN_BASELINE of them, and with all of them until then."""
        mine = [s for s in student_sessions if s.get("context", "lab") == context and s["n_events"] > 0]
        if device is not None:
            # rhythm moves with the keyboard: same device when it has enough sessions of its own
            same_dev = [s for s in mine if _device(s) == device]
            if len([s for s in same_dev if s["id"] != exclude]) >= MIN_BASELINE:
                mine = same_dev
        if context in ("competition", "exam"):  # leave this competition / exam out
            others = [s for s in sorted(mine, key=lambda s: s["started_at"]) if s["lab_id"] != lab_id]
            same = [s for s in others if language and s.get("language") == language]
            return [s["id"] for s in (same if len(same) >= MIN_BASELINE else others)]
        if not mine:
            return []
        t0 = min(s["started_at"] for s in mine)
        return [s["id"] for s in sorted(mine, key=lambda s: s["started_at"])
                if s["started_at"] < t0 + BASELINE_DAYS * 86400]

    def population(self, by_id: dict[str, dict]) -> _Population:
        """Key-pair vocabulary, ICC weights and population prior from every
        student's baseline sessions (frozen vocabulary, equal weights and no
        prior until MIN_POP_STUDENTS students have a baseline)."""
        per_student: dict[str, list[dict]] = {}
        for s in by_id.values():
            per_student.setdefault(s["student_id"], []).append(s)
        base = {st: self.baseline_ids(ss) for st, ss in per_student.items()}
        base = {st: ids for st, ids in base.items() if len(ids) >= MIN_BASELINE}
        key = tuple(sorted((i, by_id[i]["n_events"]) for ids in base.values() for i in ids))
        ids_key = tuple(i for i, _ in key)
        now = time.monotonic()
        with self._compute:
            if self._pop and (self._pop[1] == key or (self._pop[0] == ids_key and now - self._pop[3] < self.fresh_s)):
                return self._pop[2]
            return self._fit_population(base, by_id, key, ids_key, now)

    def _fit_population(self, base: dict[str, list[str]], by_id: dict[str, dict], key: tuple, ids_key: tuple,
                        now: float) -> _Population:
        st = self.settings
        enough = len(base) >= MIN_POP_STUDENTS
        vocab = list(st.pair_vocab)
        if st.pairs and enough:
            W = st.window_s[st.pair_channel]
            vocab = pair_vocabulary([self.windows(by_id[i], W) for ids in base.values() for i in ids],
                                    st.pairs.get("n", 40))
        pop = _Population(vocab, {}, {}, {})
        for ch, feats in st.channels.items():
            if ch == st.pair_channel:
                feats = feats + [PAIR_PREFIX + p for p in vocab]
            pop.features[ch] = feats
            w = None
            if enough:
                bw = {s: [self.channel_windows(by_id[i], ch, pop) for i in ids] for s, ids in base.items()}
                w = feature_weights(bw, feats) if st.weighting[ch] == "icc" else None
            if ch == st.pair_channel and ch != "pairs":
                w = pair_block_weights(feats, w, st.pairs.get("block", 1.0))
            pop.weights[ch] = w
            pop.prior[ch] = None
            if enough and st.prior_n > 0:
                full = {s: Baseline.fit(s, bw[s], feats, w) for s in base}
                pop.prior[ch] = population_prior(full, st.prior_n)
        self._pop = (ids_key, key, pop, now)
        return pop

    def weights(self, by_id: dict[str, dict]) -> dict[str, dict[str, float] | None]:
        return self.population(by_id).weights

    def models(self, student: str, ids: list[str], by_id: dict[str, dict]) -> tuple[dict[str, Baseline], _Population]:
        pop = self.population(by_id)
        key, n = (student, tuple(ids)), tuple(by_id[i]["n_events"] for i in ids)
        now = time.monotonic()
        hit = self._models.get(key)
        if hit and hit[1] is pop and (hit[0] == n or now - hit[2] < self.fresh_s):
            return hit[3], pop
        models = {ch: Baseline.fit(student, [self.channel_windows(by_id[i], ch, pop) for i in ids],
                                   feats, pop.weights[ch], pop.prior[ch])
                  for ch, feats in pop.features.items() if feats}
        self._models[key] = (n, pop, now, models)  # one entry per student and baseline: replaced, never piles up
        return models, pop

    def warm(self) -> None:
        """Compute every session's windows ahead of the first list request."""
        for s in self._sessions():
            for W in set(self.settings.window_s.values()):
                self.windows(s, W)

    # -- review

    def review(self, session_id: str, detail: bool = True) -> dict:
        sessions = self._sessions()
        by_id = {s["id"]: s for s in sessions}
        if session_id not in by_id:  # started since the cached list: reload once
            sessions = self._load_sessions()
            with self._lock:
                self._sess = (time.monotonic(), sessions)
            by_id = {s["id"]: s for s in sessions}
        if session_id not in by_id:
            raise KeyError(session_id)
        s = by_id[session_id]
        st = self.settings
        mine = [x for x in sessions if x["student_id"] == s["student_id"]]
        context = s["context"]
        base_all = self.baseline_ids(mine, context, s["lab_id"], s.get("language"))
        in_baseline = context == "lab" and session_id in base_all
        if self.settings.device_baseline:
            base_all = self.baseline_ids(mine, context, s["lab_id"], s.get("language"),
                                         _device(s), session_id)
        base_ids = [i for i in base_all if i != session_id]
        base_typing = sum(sum(w["active"] for w in self.windows(by_id[i])) for i in base_ids)
        ready = len(base_ids) >= MIN_BASELINE and base_typing >= st.min_baseline_windows
        wins = self.windows(s)
        duration_s = max([wins[-1]["end"] if wins else 0.0] +
                         [self.windows(s, W)[-1]["end"] for W in set(st.window_s.values()) if self.windows(s, W)])

        out: dict = {
            "session": _session_json(s, duration_s, in_baseline),
            "window_s": self.window_s,
            "baseline": {"status": "ready" if ready else "insufficient",
                         "n_sessions": len(base_ids), "needed": MIN_BASELINE, "session_ids": base_ids,
                         "typing_min": round(base_typing * self.window_s / 60, 1),
                         "typing_min_needed": round(st.min_baseline_windows * self.window_s / 60, 1),
                         "days": BASELINE_DAYS, "context": context, "language": s.get("language"),
                         # competition baselines are per language once there are enough (see baseline_ids)
                         "same_language": all(by_id[i].get("language") == s.get("language") for i in base_ids)},
            "channels": {}, "alarms": [], "episodes": [],
        }
        if out["baseline"]["status"] == "ready" and wins:
            models, pop = self.models(s["student_id"], base_ids, by_id)
            alarms, cw = [], {}
            for ch, b in models.items():
                cw[ch] = self.channel_windows(s, ch, pop)
                d = detect(b, cw[ch], st.k[ch], st.h[ch])
                alarms += [(a, e, ch) for a, e in zip(d.alarms_s, d.switch_est_s)]
                label, about = CHANNEL_INFO[ch]
                out["channels"][ch] = {
                    "label": label, "about": about, "h": st.h[ch], "k": st.k[ch], "window_s": st.window_s[ch],
                    "start": [w["start"] for w in cw[ch]], "end": d.window_end_s,
                    "score": [_num(v) for v in d.score], "cusum": [_num(v) for v in d.cusum],
                    "peak": _num(max(d.cusum) / st.h[ch]) if d.cusum else 0.0,
                }
            alarms.sort()
            out["baseline"]["n_windows"] = max(b.n_windows for b in models.values())
            out["alarms"] = [{"t": a, "switch_est": e, "channel": ch} for a, e, ch in alarms]
            out["episodes"] = episodes(alarms, st.window_s)
            norm = (st.pairs or {}).get("normalise", True)
            for ep in out["episodes"]:
                ch = ep["channel"]
                ep["evidence"] = _evidence(models[ch], cw[ch], ep["switch_est"], ep["first_alarm"], norm) if detail else []
        out["other_outcomes"] = attach_outcomes(out["episodes"], self.db.moment_outcomes(session_id))
        if detail:
            out["windows"] = [{"start": w["start"], "end": w["end"], "active": bool(w["active"]),
                               "n_keys": int(w["n_keys"])} for w in wins]
            out["events"] = _evidence_events(list(self.db.iter_events(session_id, ("clipboard", "focus", "run", "session_end"))))
        return out

    def summary(self, session_id: str) -> dict:
        r = self.review(session_id, detail=False)
        spark = {}
        for ch, c in r["channels"].items():
            spark[ch] = _downsample([(v or 0.0) / c["h"] for v in c["cusum"]], 48)
        return {**r["session"], "baseline": r["baseline"]["status"],
                "alarms": r["alarms"], "episodes": r["episodes"],
                "peak": {ch: c["peak"] for ch, c in r["channels"].items()}, "spark": spark}


def episodes(alarms: list[tuple[float, float, str]], window_s: float | dict[str, float]) -> list[dict]:
    """Merge alarms into episodes. After an alarm CUSUM restarts, so a lasting
    change raises a chain of alarms, each starting where the last one fired.
    A reviewer needs one moment to ask about, not a dozen. `window_s`: one
    window length, or one per channel."""
    out: list[dict] = []
    last: dict[str, dict] = {}
    for a, e, ch in alarms:
        ep = last.get(ch)
        W = window_s[ch] if isinstance(window_s, dict) else window_s
        if ep and e <= ep["last_alarm"] + W + 1e-6:
            ep["last_alarm"] = a
            ep["n_alarms"] += 1
            continue
        ep = {"channel": ch, "label": CHANNEL_INFO[ch][0], "switch_est": e, "first_alarm": a, "last_alarm": a, "n_alarms": 1}
        last[ch] = ep
        out.append(ep)
    return sorted(out, key=lambda x: x["switch_est"])


def attach_outcomes(eps: list[dict], notes: list[dict]) -> list[dict]:
    """Put each staff note on its moment (`ep["outcome"]`, or None). Returns the notes
    whose moment is not shown now (the detector config changed since): kept, not lost."""
    by_key = {(n["channel"], round(n["start_s"], 1)): n for n in notes}
    for ep in eps:
        n = by_key.pop((ep["channel"], round(ep["switch_est"], 1)), None)
        ep["outcome"] = n["outcome"] if n else None
    return list(by_key.values())


def _session_json(s: dict, duration_s: float, in_baseline: bool) -> dict:
    meta = json.loads(s["client_meta"]) if isinstance(s["client_meta"], str) else s["client_meta"]
    out = {k: s[k] for k in ("id", "student_id", "task_id", "started_at", "ended_at", "end_reason", "n_events")}
    out["duration_s"] = duration_s
    q = json.loads(s["question_json"]) if s.get("question_json") else None
    out["lab_id"] = s.get("lab_id")
    out["sitting_id"] = s.get("sitting_id")  # sessions of one lab opening (one per question visited)
    out["task_title"] = q["title"] if q else None  # lab questions carry their own title; practice tasks are looked up client-side
    out["phase"] = "baseline" if in_baseline else "assessed"
    out["context"] = s.get("context", "lab")
    syn = meta.get("synthetic")
    out["synthetic"] = syn if isinstance(syn, dict) else None  # ground truth, demo data only
    return out


def _downsample(x: list[float], n: int) -> list[float]:
    if len(x) <= n:
        return [round(v, 3) for v in x]
    edges = np.linspace(0, len(x), n + 1).astype(int)
    return [round(float(max(x[a:b])), 3) for a, b in zip(edges[:-1], edges[1:])]


def _evidence(b: Baseline, wins: list[dict], start_s: float, alarm_s: float, norm: bool = True,
              top: int = 4) -> list[dict]:
    """Which habits moved most between the estimated switch and the alarm,
    in the student's own spread units, signed."""
    seg = [w for w in wins if w["active"] and w["start"] >= start_s - 1e-6 and w["end"] <= alarm_s + 1e-6]
    rows = []
    for f in b.features:
        if f not in b.centre or f in COMMENT_FEATURES:
            continue
        vals = [w[f] for w in seg if not math.isnan(w.get(f, math.nan))]
        if not vals:
            continue
        obs = float(np.median(vals))
        z = (obs - b.centre[f]) / b.spread[f]
        wt = b.weights.get(f, 0.0) if b.weights else 1.0
        rows.append((abs(z) * math.sqrt(wt), f, z, obs))
    rows.sort(reverse=True)
    return [{"feature": f, "label": feature_info(f, norm)[0], "group": feature_group(f), "z": round(z, 2),
             "baseline": round(display_value(f, b.centre[f], norm), 3), "observed": round(display_value(f, obs, norm), 3),
             "unit": display_unit(f, norm)} for _, f, z, obs in rows[:top]]


def _evidence_events(events: list[dict]) -> dict:
    pastes, focus, runs = [], [], []
    away: dict[str, float] = {}
    for ev in events:
        t, d = ev["t"] / 1000, ev["data"]
        if ev["type"] == "clipboard" and d["action"] in ("paste", "drop"):
            if d.get("source") not in (None, "external"):
                continue  # v4: pasting or dragging the student's own code inside the IDE is ordinary editing
            text = d.get("text") or ""
            pastes.append({"t": t, "length": d["length"], "lines": d["lines"],
                           "preview": text[:240], "truncated": d.get("truncated", False) or len(text) > 240,
                           "blocked": bool(d.get("blocked"))})
        elif ev["type"] == "focus" and d["target"] in ("window", "page"):
            if d["state"] == "out":
                away.setdefault(d["target"], t)
            elif d["target"] in away:
                focus.append({"t": away.pop(d["target"]), "until": t, "target": d["target"]})
        elif ev["type"] == "run":
            runs.append({"t": t, "exit_code": d.get("exit_code"), "error_type": d.get("error_type")})
    focus.sort(key=lambda f: f["t"])
    return {"pastes": pastes, "focus": focus, "runs": runs}


def replay_data(db: Database, session_id: str) -> dict:
    """Everything the browser needs to rebuild the code at any moment, plus
    code key-press times for the rhythm strip. Offsets are UTF-16, like JS.

    A Sandbox Lab session holds several files (edit/snapshot `path`): `initial`
    and `edits` are the first file's (the assignment's main file, as before),
    and `files` lists every file the same way, so the review can switch between
    them. Web sessions have one document and `files` has one entry with path None."""
    files: dict = {}
    order: list = []
    keys = []
    for ev in db.iter_events(session_id, ("snapshot", "edit", "key")):
        d = ev["data"]
        if ev["type"] in ("snapshot", "edit"):
            p = d.get("path")
            if p not in files:
                files[p] = {"path": p, "initial": None, "edits": []}
                order.append(p)
            f = files[p]
            if ev["type"] == "snapshot":
                if f["initial"] is None and not f["edits"]:
                    f["initial"] = d["text"]
            else:
                if f["initial"] is None:
                    f["initial"] = ""
                f["edits"].append([round(ev["t"], 1), d["changes"], d["origin"]])
        elif ev["type"] == "key" and d["action"] == "down" and not d.get("repeat") \
                and d["cls"] not in ("modifier", "nav") and d.get("surface", "editor") == "editor":
            keys.append(round(ev["t"], 1))
    out = [files[p] | {"initial": files[p]["initial"] or ""} for p in order]
    main = out[0] if out else {"initial": "", "edits": []}
    return {"initial": main["initial"], "edits": main["edits"], "keys": keys, "files": out}


def _get(row, key: str):
    """A column that older databases may not have yet (sessions.exam_attempt_id, exams.py)."""
    try:
        return row[key]
    except (IndexError, KeyError):
        return None
