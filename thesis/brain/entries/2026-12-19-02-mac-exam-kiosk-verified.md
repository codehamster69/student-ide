---
date: 2026-12-19
type: result
title: Exam mode kiosk verified on a real Mac (desktop 0.3.3); Mac self-update worked twice
thesis-chapter: 04-system-design
---

## What happened

Follow-up to `2026-12-19-01-mac-desktop-test.md`, after the parsecd fix shipped as desktop 0.3.3.
The installed 0.3.2 updated itself to 0.3.3 without help (the second unattended Mac bundle swap
in one day). Rohan has only staff accounts and the server refuses exams to staff, so I ran the
student side of the installed 0.3.3 app against a local server (`--server=http://127.0.0.1:8765`,
roll-number login). The app code is the same; only the server differs.

On the MacBook Air (Apple silicon, macOS 26.6), as a test student:

- Study consent, then exam consent, then the check: one display, no VM, no remote session.
  Blocked apps listed **RustDesk, WhatsApp, Claude app**, all really running. Parsec no longer
  shows up (`snapshots/exam/exam-10-mac-check.png`).
- With the app groups set to warn only, **Start exam** locked the Mac: kiosk, always on top.
  Screenshots of the window came out blank, so capture protection works. **Cmd+Tab, Cmd+Q
  and Cmd+Option+Esc (Force Quit)** did nothing, and none of them reported focus loss.
- **Leave exam** (with its confirm step) unlocked the Mac. The board showed `out (left)`.
- Automatic re-entry reused the same attempt (`entries 2`, logged `reentered … after 1 min`).
  Teacher **End exam** unlocked the app at the next heartbeat. Opening the exam again then said to
  ask the teacher. The board and timeline showed every step
  (`snapshots/exam/exam-11-mac-timeline-ended.png`).

## Why

The kiosk lock, capture protection and the key blocking can only be checked on real hardware
(docs/exam-mode.md, Tests). Playwright can't drive the packaged app because the release turns off
the Node inspector fuse (good hardening), so I drove the real UI with screen control.

## Evidence

- Local server attempt `9747811cb28b8ddf`: incidents entered, left, reentered, ended_by_teacher.
- Small fix in the same PR: the locked message said "You left this exam earlier" even when
  the teacher had ended it. It now says the teacher ended it (`frontend/src/exam/ExamGate.tsx`).

## Follow-ups

- Heartbeats arrived **unsigned** in this run. The journal learns the student from `/api/me`,
  which roll-number mode doesn't serve, so no device key was registered. On the live site
  (Google sign-in) `/api/me` works. Check one live attempt for a `device_id` the first time a
  real student sits an exam on the site.
- "Check again" on the exam gate reuses the policy loaded with the page, so a teacher's
  settings change only shows after Back and reopening. Minor.
- The board's window details (kiosk, protected) keep the last heartbeat's values after a student
  leaves. Cosmetic.
