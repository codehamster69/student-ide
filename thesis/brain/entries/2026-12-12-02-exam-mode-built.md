---
date: 2026-12-12
type: event
title: Exam mode built (all three phases): locked desktop app, readiness check, signed heartbeats, exam board
thesis-chapter: 04-system-design
---

## What happened

Implemented the approved plan (`2026-12-12-01-exam-mode-plan.md`) in one PR:
`backend/studentide/exams.py` (settings, desktop-only session gate, readiness rules,
blocked-app signatures, signed hash-chained heartbeats, incidents, board), desktop
`modules/exam.ts` + `exam/probe.ts` (kiosk lock, capture protection, exam clipboard,
network limited to the server, VM/remote/app checks, build hash), `static/keyguard.ps1`
(opt-in Windows key guard), `prepare-exam-pc.ps1` (lab PC account policies), CI
`build-hashes.json` per release, and the web side (`frontend/src/exam/`, exam settings card,
exam board at `#/teach/labs/<id>/exam`). Docs: `docs/exam-mode.md`, teacher and student guides.

## Why

Choices that are not obvious from the code:
- The server owns the rules and the blocked-app list; the app reports only matches, so no
  process list ever leaves the student's computer and the list updates without a release.
- Guest-VM detection looks for "am I a guest" (vendor strings, `kern.hv_vmm_present`, the
  cpuinfo hypervisor flag), never "is a hypervisor present", because the Sandbox engine
  turns Hyper-V/WSL2 on for every Windows student.
- Exam sessions get their own review context (`exam`, leave-one-exam-out like
  competitions); incidents stay outside the event stream, so no schema bump and the frozen
  detector config is untouched.
- Exam consent is a separate version column, so it never implies the Sandbox text.
- An unknown build is an incident, not a block, because builds are unsigned.

## Evidence

- `backend/tests/test_exams.py` 17 tests; whole backend suite green.
- `desktop/app/test/probe.test.mjs` 6 tests (parsers, VM and remote verdicts).
- `desktop/app/e2e/exam.mjs` in real Electron under Xvfb: 11 checks (kiosk + always on top,
  links and other sites blocked, close refused, heartbeats arrive, teacher End unlocks).
  The cloud test machine itself was correctly reported as a VM guest, and a running
  `claude` process as a blocked AI app.
- `frontend/e2e/exam.mjs`: website refused, consent, Close them, start code, locked
  workspace, board and timeline. Screenshots: `thesis/latex/snapshots/exam/`.

## Follow-ups

- Exam consent text is a draft until Rohan approves it.
- Real Windows/macOS runs on lab hardware: kiosk, capture protection, key guard.
- Add the `exam` context to `pilot.py` and `harness/corpus.py` before analysing exam data.
