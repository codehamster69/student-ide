---
date: 2026-12-13
type: decision
title: Exam consent text (v1) approved by Rohan as drafted; exams may run
thesis-chapter: 04-system-design
---

## What happened

Rohan approved the exam consent text (`frontend/src/exam/ExamGate.tsx`, `CHECKS` and
`ExamConsent`, `EXAM_CONSENT_VERSION = 1`) exactly as drafted in PR #73, which was merged and
deployed on 2026-12-12. The code comment and `docs/exam-mode.md` no longer call it a draft.

## Why

The project rule is that students are always told what is monitored and that consent wording
needs Rohan's OK. The draft lists every check (desktop app only, locked window, focus and
display changes, VM and remote-session checks, named app categories, signed heartbeats), states
there is no webcam, microphone or screen recording, and that a flag only leads to a conversation.

## Evidence

Approval given in the project thread on 2026-12-13. The live site already serves this text
(deploy of 2026-12-12), so no redeploy was needed.

## Follow-ups

Any later wording change needs Rohan's OK and a bump of `EXAM_CONSENT_VERSION` so students
agree again. Still open: a lockdown test on a real Windows and Mac lab PC.
