---
title: Exam mode
summary: Run an exam in the locked desktop app: settings, the start code, the readiness check, the exam board and what it can and can't stop.
order: 10
keywords: [exam, lockdown, kiosk, secure, cheating, proctoring, start code, exam board, remote desktop, virtual machine, second monitor, AnyDesk, screen share]
---

Exam mode turns a lab, a competition or a Sandbox Lab into an exam that opens **only in the desktop app**. The app locks the screen until the student hands in, checks the computer before the start and tells you about anything unusual on the **exam board**. There is no webcam and no screen recording.

## Turn it on

1. Open the lab (or competition, or a Sandbox Lab's *Publish* step) and find **Exam mode**. Tick **On**.
2. Pick what the check refuses: a second display, a virtual machine, a remote session, and which groups of apps must be closed (remote control, meetings and screen sharing, screen recorders, AI answer apps).
3. Optional: a **start code**. Say it in the room once everyone is seated, so no one starts from home.
4. Choose what happens when a student leaves or the app crashes: they go straight back in (noted), or you let them back in from the board.
5. **Save exam settings.** Students now see an *Exam* badge on the card. In a browser they are told to use the desktop app.

A Sandbox Lab in exam mode must have its network set to *No network* or *Package registries only*.

## During the exam

Open **Open the exam board** (or `#/teach/labs/<id>/exam`). Each student who started has one row:

| Status | Means |
|---|---|
| Locked in | The app is locked and its heartbeat arrives every 10 s |
| Look up | Something was noticed in the last 2 minutes, or the window is not in front |
| No signal | No heartbeat for over 35 s (Wi-Fi, a crash, a closed laptop) |
| Out | Handed in, left early, or you ended it |

Click a row for the student's timeline: started, switched away and for how long, displays changed, a blocked app opened, screen locked, came back after a crash. **Let back in** and **End exam for this student** are there too.

Everything on the board is a reason to look up or have a word. A switch away can be a notification; a gap can be the Wi-Fi. Nothing here changes a mark.

## What it can and can't stop

- It **locks** the window full screen, refuses to close, keeps links inside, hides the window from screen sharing and screenshots (Windows and macOS), keeps the clipboard inside the exam, and connects only to Scribelab.
- On macOS the lock also blocks Cmd+Tab and Force Quit. On Windows, Alt+Tab can't be blocked by an ordinary app: it is noted every time, and the optional *Block the Windows key and Alt+Tab* helper can stop it (some antivirus tools stop the helper; that is noted too).
- Nothing can block Ctrl+Alt+Del or a phone on the desk. The invigilator and the typing evidence on the review timeline cover those.
- The app is not code-signed yet, so a skilled student could patch it. Exam mode makes that visible (signed heartbeats, a check that the app is a released build) rather than impossible.

Exam sessions are compared only with the same student's other exams, like competitions, and nothing exam mode notices feeds the detector.
