/**
 * `studentDesktop.exam`: Exam mode (backend/studentide/exams.py, docs/exam-mode.md).
 *
 * The web app asks the server for the exam's policy, runs `check(policy)` and
 * shows the readiness list, sends the report to POST /api/exams/{lab}/start,
 * then calls `enter()` with the attempt. From then on the main process owns the
 * lock: kiosk full screen, no closing, no links outside, capture protection,
 * the exam clipboard, and a signed heartbeat every 10 s with new incidents.
 * `leave()` ends it (hand-in, or the student leaves); the server can end it
 * too (`exam.ended`).
 *
 * What is checked is listed to the student before they agree. Nothing here
 * takes pictures, records the screen or reads other apps' windows: the app
 * looks for the blocked app names the server sends and reports matches only.
 */

export interface ExamWatchApp { name: string; procs: string[] }
export interface ExamWatch { category: string; label: string; apps: ExamWatchApp[]; blocked: boolean }

/** As GET /api/exams/{lab_id} returns it (`policy`). */
export interface ExamPolicy {
  block_vm: boolean;
  block_remote: boolean;
  single_display: boolean;
  capture_protection: boolean;
  exam_clipboard: boolean;
  key_guard: boolean;
  needs_code: boolean;
  reentry: "auto" | "teacher";
  heartbeat_s: number;
  watch: ExamWatch[];
}

export interface ExamReport {
  displays: number;
  vm: { guest: boolean; hint?: string };
  remote: { active: boolean; hint?: string };
  apps: { category: string; name: string; blocked: boolean }[];
  platform: string;
  app_version: string;
  build: { packaged: boolean; hash?: string };
  /** what this OS can and can't lock (shown to the student, not sent as a blocker) */
  can: { captureProtection: boolean; kioskBlocksSwitching: boolean; keyGuard: boolean };
}

export interface ExamState {
  active: boolean;
  attemptId: string | null;
  focused: boolean;
  kiosk: boolean;
  displays: number;
  online: boolean;
  /** incidents not yet accepted by the server */
  pending: number;
  /** last heartbeat the server answered (Date.now()), null before the first */
  lastBeat: number | null;
  keyGuard: boolean;
}

export interface ExamIncident { kind: string; t: number; detail?: Record<string, unknown> }

export interface ExamApi {
  /** Run the readiness checks the policy asks for (displays, VM, remote session, blocked apps). */
  check(policy: ExamPolicy): Promise<ExamReport>;
  /** Quit the running blocked apps with these names (only names in the policy's list). */
  closeApps(policy: ExamPolicy, names: string[]): Promise<ExamReport>;
  /** Lock the app for this attempt (the server accepted the report). */
  enter(attemptId: string, policy: ExamPolicy): Promise<ExamState>;
  /** Unlock: "finished" (handed in) or "left" (the student chose to leave early). */
  leave(reason: "finished" | "left"): Promise<void>;
  state(): Promise<ExamState>;
}

export interface ExamEvents {
  "exam.state": ExamState;
  /** something the student should see on the exam bar (it is also sent to the server) */
  "exam.incident": ExamIncident;
  /** the server ended the exam (teacher) or the attempt is no longer in: the app has unlocked */
  "exam.ended": { reason: string };
}
