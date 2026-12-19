# Exam mode

A lab, competition or Sandbox Lab with Exam mode on opens **only in the desktop app**, which
locks the screen until the student hands in, checks the computer first, and reports
what it notices to a teacher's **exam board**. Benchmarked against HackerRank's Desktop App
Mode and Safe Exam Browser, without their webcam and screenshots (the thesis rules those out).
Plan and threat model: `thesis/plans/2026-12-12-exam-mode.md`. Guides:
`frontend/src/guide/pages/{teacher,student}/exam-mode.md`.

## How it fits

```
 teacher: lab editor ─ Exam mode card ──PUT /api/teach/exams/{lab}──► exams.py (exams row)
 student (desktop app): My labs ─ "Exam" card ─► exam/ExamGate.tsx
   1 GET /api/exams/{lab}            policy (checks, blocked-app signatures), consent, my attempt
   2 POST /api/exams/consent         exam consent v1, once (students.exam_consent_version)
   3 studentDesktop.exam.check()     displays, guest VM, remote session, blocked apps (names only), build hash
   4 POST /api/exams/{lab}/start     server re-checks the report → attempt (409 blockers, 423 ask teacher)
   5 studentDesktop.exam.enter()     kiosk lock + monitors + signed heartbeat every 10 s
   6 POST /api/sessions              allowed only from the app inside a live attempt (exam_attempt_id kept)
   7 hand-in / Back / Leave exam     studentDesktop.exam.leave() → POST /api/exams/attempts/{id}/leave
 teacher: #/teach/labs/{id}/exam     board (5 s refresh), incident timeline, Let back in / End exam
```

## What the app locks (desktop/app/src/main/modules/exam.ts)

| | Windows | macOS | Linux |
|---|---|---|---|
| Kiosk full screen, always on top, close refused, menu cut to Edit | yes | yes (also blocks Cmd+Tab, Force Quit) | yes (window manager dependent) |
| Links and new windows stay inside, network only to the server (+ localhost for Sandbox previews) | yes | yes | yes |
| Hidden from screen capture (`setContentProtection`) | Windows 10 2004+ | yes | not possible |
| Exam clipboard (cleared on blur and return; outside text cleared) | yes | yes | yes |
| Windows key / Alt+Tab blocked (`static/keyguard.ps1`, opt-in, experimental) | yes | n/a | n/a |
| Focus loss, kiosk loss, display change, lock/sleep, devtools: recorded | yes | yes | yes |

What it cannot stop it records. Ctrl+Alt+Del, the power button and a phone are out of reach of
any app; a patched unsigned build is made visible, not impossible.

## Checks (desktop/app/src/main/exam/probe.ts)

- **Displays**: `screen.getAllDisplays()`. Mirrored displays count as one (the OS reports them so).
- **Guest VM**: Windows `Win32_ComputerSystem` / `Win32_BIOS` vendor strings; macOS
  `kern.hv_vmm_present`; Linux DMI vendor/product and the cpuinfo `hypervisor` flag. A Hyper-V or
  WSL2 *host* reports its real vendor, so the Sandbox engine never trips it.
- **Remote session**: Windows `SESSIONNAME=RDP-*` or `TerminalServerSession`; macOS `screensharingd`
  running; Linux `SSH_*`, `XRDP_SESSION`, a forwarded `DISPLAY`.
- **Blocked apps**: the server sends signatures by category (`exams.APP_SIGNATURES`: remote control,
  meetings and screen sharing, recorders, AI overlays); the app compares running executable names
  locally and sends back **matched names only**. The server drops any name not in its list.
  On macOS, Apple's own programs (`/System`, `/usr/bin|sbin|libexec`, `/bin`, `/sbin`) are left out
  first: Apple's CoreParsec daemon is called `parsecd`, like the Parsec remote-desktop host.
- **Build**: sha256 of `resources/app.asar`, compared with `build-hashes.json` on the newest
  desktop release (CI writes it, `.github/workflows/desktop.yml`) or `$STUDENTIDE_DESKTOP_BUILD_HASHES`.
  Unknown build = a `tamper` incident, not a block (builds are unsigned). Unpackaged = `dev`.

The teacher picks which checks refuse the start (`exams.DEFAULTS`); Rohan's defaults: a VM, a
remote session, a second display and every blocked-app group refuse it.

## Heartbeat and incidents (backend/studentide/exams.py)

Every 10 s the app posts `{attempt_id, seq, prev_hash, wall_ms, mono_ms, state, incidents}`,
signed with the install's Ed25519 device key (the event journal's, `batches.py`) and
hash-chained. A retry resends the same text. The server records, never drops: a bad signature,
another device, a chain break or a replay becomes a `tamper` incident; a gap over 30 s an
`offline` one. The reply says `state: in | out`; `out` (the teacher ended it) unlocks the app.

Incident kinds and severities: `exams.KINDS`. Board status: `in` (quiet), `warning` (a non-info
incident in the last 2 min, or not focused / not kiosk), `offline` (no heartbeat for 35 s), `out`.

Re-entry: one attempt per (lab, student). Leaving sets `out`; coming back is automatic and
logged (`reentry = auto`) or needs **Let back in** (`teacher`). **End exam** locks the attempt
until let back in.

## Data and the thesis

- Exam sessions carry `sessions.exam_attempt_id` and the review gives them their own context
  `exam` (`review.Reviewer._load_sessions`): compared only with the same student's *other* exams,
  like competitions; never part of the lab baseline.
- Incidents live in `exam_incidents`, outside the event stream: no `SCHEMA_VERSION` change, and the
  detector never reads them. The frozen config is untouched.
- Exam consent is separate (`EXAM_CONSENT_VERSION = 1`, `students.exam_consent_version`), so
  agreeing to it never implies the Sandbox text. **The text in `frontend/src/exam/ExamGate.tsx`
  (`CHECKS`, `ExamConsent`) was approved by Rohan on 2026-12-13; any change needs his OK
  and a bump of `EXAM_CONSENT_VERSION`.**
- Staff "View as student" never enters exam mode and cannot start an attempt.
- Not yet in the harness/pilot tools: they still count exam sessions as `lab`. Add the `exam`
  context there before the first exam data is analysed.

## Settings (PUT /api/teach/exams/{lab_id})

`start_code`, `block_vm`, `block_remote`, `single_display`, `block_apps` (categories),
`reentry` (`auto` | `teacher`), `capture_protection`, `exam_clipboard`, `key_guard`. A Sandbox Lab
with open internet can't become an exam, and an exam's network can't be set to open.

## Lab PCs

`desktop/installer/packaging/prepare-exam-pc.ps1 -User exam [-App …]` (admin, optional) turns off
Windows-key shortcuts, Task Manager and notification pop-ups for one ordinary exam account and
starts Scribelab at sign-in; `-Undo` reverses it. Attached to each desktop release.

## Tests

`backend/tests/test_exams.py` (gate, readiness, heartbeat chain and tampering, re-entry, board,
build hashes, baseline context, sandbox network); `desktop/app/test/probe.test.mjs` (`npm test`
in `desktop/app`: parsers and VM/remote verdicts). The kiosk, capture protection and the key
guard need a real run on lab hardware: macOS was verified on 19 Dec 2026 (0.3.3, thesis brain
`2026-12-19-02`); Windows is still to do. The packaged app has the Node inspector fuse off, so
Playwright drives only the unpackaged app (`e2e/exam.mjs`).
