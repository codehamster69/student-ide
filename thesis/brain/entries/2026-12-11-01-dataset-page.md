---
date: 2026-12-11
type: event
title: Live Dataset page for admins, to show the whole pilot dataset to the review panel
thesis-chapter: 06-study-design
---

## What happened

Rohan asked for the whole dataset in a form he can show the progress-review panel, with little
explaining, on the website and visible to admins at any time. Added an admin-only Dataset page
(`#/review/dataset`, `backend/studentide/dataset.py`, `frontend/src/review/Dataset.tsx`, docs/dataset.md):
headline numbers, sessions per class day, kind/language/device/OS breakdowns, the dev/test split,
every session (linked to its timeline), a data dictionary, the ch 7 evaluation numbers and a CSV download.

Same day, Rohan asked for a thorough view with every behaviour type as its own column, not only
summaries: the table gained an "Every behaviour column" view (88 columns on the demo data: events by
type, key classes, edit origins, clipboard, focus, runs, and the detector's 21 typing-habit features as
per-session medians of active windows), and the CSV carries all of them.

Then "everything that's recorded": opening a row shows the session's 30 s windows with every habit
feature (key timing, rhythm, hold, pauses, deletions, build order…), every raw event with all fields,
runs with code and output, and code snapshots, so each claim in the presentation can be shown on real data.

## Why

The thesis tables are a snapshot (1,118 sessions to 23 Nov); data collection continues to May 2027,
so a live view stays current with no export step. Rohan said de-identification is not needed for this
view. It names students, so it is admin-only and the data never leaves the server; `pilot.py` stays
the pseudonymous route for anything taken off the VM. An exported spreadsheet was considered first and
dropped for the live page at Rohan's request.

Counts only, from grouped SQL: scoring every session with the detector takes about a second a session,
too slow for a page. Habit medians are read from the review screen's window cache, never computed by
the page, so the view cannot slow a class; after a restart they fill in as that cache warms. Active typing uses the detector's window rule, so its hours agree with the evaluation.

## Evidence

`backend/tests/test_dataset.py`: per-session counts equal `pilot.session_rows`; a purged session keeps
its active windows exactly; the endpoint refuses non-admins.

## Follow-ups

- Screenshot of the page with real data for the thesis (ch 6) once deployed.
- If the event table grows past a few million rows, store per-session counts at session end instead of scanning.
