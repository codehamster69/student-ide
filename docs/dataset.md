# Dataset page (admins)

`#/review/dataset` in the teacher area (sidebar: Research, Dataset) shows the whole recorded
dataset, live, so an admin can show it to a thesis panel or supervisor without preparing
anything. Code: `backend/studentide/dataset.py` (API), `frontend/src/review/Dataset.tsx` (page).

## What it shows

- One sentence and six tiles: students, sessions, class days, active typing hours, key presses, code runs.
- What a session records and what it does not (no webcam, mic or screen; outside pastes blocked; 28-day key purge).
- Sessions per class day; sessions by kind (lab, competition, practice, Sandbox Lab, learning lab, staff preview),
  language, device class (lab PC / own device / phone / desktop app, as in `pilot.py`) and OS.
- The dev/test split (`harness.split.pilot_split`), with active hours per part.
- Every session, newest first, with student roll number and name, lab and question, length, key presses,
  active typing, pastes (outside, inside, blocked), runs, window switches and split. A row opens its timeline.
- **Every behaviour column** (toggle above the table): one column per behaviour, grouped: session facts;
  events by type; key presses by key class (letter, digit, space, enter, tab, punctuation, backspace, delete,
  navigation, modifier, auto-repeat, terminal); edits by origin (typed, pasted from outside, pasted inside
  Scribelab, autocomplete, auto-indent, deletions, undo, redo, reset); clipboard (copy, cut, paste, pasted
  characters, drop, blocked); focus (left window or tab, left editor, moved question); runs (clean, errors,
  timeouts); and the detector's typing-habit features as medians over the session's active 30 s windows
  (key-to-key time and spread, hold time, hand/space/shift gaps, pauses, deletions, edits inside code, build
  order, open brackets, jumps, paste share, run and window-switch rates, comment typing). The CSV has every column.
- **Open a row** for everything that session recorded: its 30 s windows with every typing-habit feature
  (`GET /api/admin/dataset/sessions/<id>/windows`, the review screen's own window computation), every event
  with all its fields (filter by type), every run with code, input and output, every code snapshot, and a
  JSON download. Raw key events are gone for sessions older than 28 days; the windows remain.
- A data dictionary (event, 30 s window, session) and the evaluation numbers from thesis ch 7 (fixed, labelled as such).
- Filters (kind, language, split, search) change every number; **Download CSV** saves the filtered rows.

The default filter is study sessions (lab, competition, practice, sandbox); learning-lab practice and
staff previews are shown only when asked for, as they are never study data.

## API

`GET /api/admin/dataset[?fresh=1]`: Google-mode admins, or the research token (dev mode, e2e).
Counts only: no key codes, code, clipboard text or run output. It names students, which is why it is
admin-only and stays on the server; anything taken off the server for analysis still goes through
the pseudonymous `pilot.py` (docs/pilot-data.md).

Built from two grouped SQL scans of `events` (no detector scoring), cached for 10 minutes (`CACHE_S`).
Habit medians are read from the review screen's in-memory window cache only, never computed here, so the
page adds no detector work; after a restart that cache fills in the background (`habits_ready`), and while
it fills the server rebuilds the dataset at most once a minute. The page asks every minute while visible;
**Refresh** rebuilds at once. On the demo seed (0.5 M events) a build takes about 1 s.

## Counting rules

- Key presses: editor key-downs that are not modifiers or auto-repeat (terminal keys left out).
- Active typing: 30 s windows with at least 20 code key presses, not counting deletions, whole windows only
  (the detector's rule), so it matches what the detector scores.
- After the 28-day purge, active windows and habits come from `session_windows` (exact) and key presses from the
  same windows, which leave out deletions and the last part-window (marked * on the page); key classes are blank.
- Length is first to last event, so a tab left open counts in full; active typing is the better measure.
