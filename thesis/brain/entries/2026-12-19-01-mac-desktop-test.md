---
date: 2026-12-19
type: result
title: First real Mac run of desktop 0.3.2: self-update works, Exam mode check blocked every Mac (Apple's parsecd)
thesis-chapter: 04-system-design
---

## What happened

Desktop 0.3.2 was tested on Rohan's MacBook Air (Apple silicon, macOS 26.6), the first run of
Exam mode on real Mac hardware (docs/exam-mode.md said the kiosk and capture protection still
needed one).

- **Mac self-update (macupdate.ts)**: installed 0.3.1 over an old 0.2.0 copy, launched it, and
  with nobody at the keyboard it downloaded the 0.3.2 .dmg within about 90 s, checked the SHA-256
  the server publishes, swapped the bundle in `/Applications` and reopened. The new
  `app.asar` hash equals `build-hashes.json` for `darwin-arm64`, so the exam build check sees a
  known build. The ad-hoc signature stays valid after the swap.
- **Exam pre-check bug**: the blocked-app check compares running executable names with
  `exams.APP_SIGNATURES`. macOS always runs Apple's CoreParsec daemon,
  `/System/Library/PrivateFrameworks/CoreParsec.framework/parsecd`, which has the same name as
  the Parsec remote-desktop host (`parsecd`). With the default settings (every app group
  refuses the start) **no Mac could start an exam**. Fixed in `desktop/app/src/main/exam/probe.ts`
  (`macUserProcesses`): on macOS, programs in the SIP-protected system folders (`/System`,
  `/usr/bin|sbin|libexec`, `/bin`, `/sbin`) are left out before matching; no third-party app can
  install there. The real Parsec (`/Applications/Parsec.app/.../parsecd`) still matches.
  Every other signature was checked against all 7,637 executables in those folders: no other clash.

## Why

Filtering by folder keeps the server's name list (and the privacy rule of sending names only)
unchanged. The alternatives, dropping `parsecd` from the list or sending paths to the server,
would either miss the real Parsec or send more than names.

## Evidence

- `desktop/app/test/probe.test.mjs`: new test for the system-folder filter (7/7 pass).
- Probe run on the Mac after the fix: no VM, no remote session, one display, no `parsecd`.
- Release checksum for `Scribelab-0.3.2-mac-arm64.dmg` matches `/api/desktop/release`.

## Follow-ups

- The fix ships only in a new desktop release (0.3.3); until then Mac students can't start an exam
  with the default "remote control" group on.
- An updated Mac copy keeps its old bundle name (`studentide.app`), so Finder shows "studentide".
- Kiosk lock, capture protection and the teacher board on a Mac: see the next entry if run.
