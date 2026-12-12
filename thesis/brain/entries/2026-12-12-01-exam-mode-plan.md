---
date: 2026-12-12
type: plan
title: Exam mode for the desktop app (HackerRank/SEB-style lock without camera or screen recording), approved
thesis-chapter: 04-system-design
---

## What happened

Rohan asked for exam-grade security in the desktop app, benchmarked against
HackerRank's Desktop App Mode and Safe Exam Browser. A three-phase plan
(`thesis/plans/2026-12-12-exam-mode.md`) was presented and approved on
2026-12-12 ("Approve all 3 phases"): exam sittings with a kiosk lock, readiness
check, signed heartbeat and a teacher exam board (1); blocked apps, VM/remote
checks, capture protection, exam clipboard and network (2); build hash,
optional Windows key guard and a lab-PC script (3).

## Why

Exams need a stronger guarantee than labs that the student works alone and in
the app. Commercial tools reach it with webcam and screenshots, which the
thesis rules out, so this design relies on OS-level checks that record only
what matched (a display count, a blocked app's name, a focus loss) and on the
existing keystroke evidence. A VM, a remote session or a second display
refuses the start (Rohan's pick); everything else is logged as an incident
that leads to a conversation. The app cannot be tamper-proof while builds are
unsigned, so tampering is made visible instead (signed heartbeat, build hash).

## Evidence

Sources: HackerRank Desktop App Mode help article; Safe Exam Browser user manual.
Plan: `thesis/plans/2026-12-12-exam-mode.md`.

## Follow-ups

Exam consent text needs Rohan's approval before exams run. Real Windows and
macOS runs (kiosk, capture protection, key guard) are still to be tested on
lab hardware.
