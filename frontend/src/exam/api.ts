// Exam mode (backend/studentide/exams.py, docs/exam-mode.md): student and staff calls.
// Student calls go straight to fetch so the server's structured errors
// ({code, message, blockers}) reach the exam screen intact.

import type { ExamPolicy } from "../desktop";
import { get, send } from "../review/api";

export type { ExamPolicy };

export interface Blocker { code: string; title: string; detail?: string; fix?: string; apps?: string[] }

export interface ExamStatus {
  exam: boolean;
  policy?: ExamPolicy;
  consented?: boolean;
  consent_version?: number;
  desktop?: boolean;
  attempt?: { id: string; state: "in" | "out"; out_reason: string | null; entries: number; may_enter: boolean } | null;
}

export class ExamError extends Error {
  constructor(public code: string, message: string, public status: number, public blockers: Blocker[] = []) { super(message); }
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, method === "GET" ? {} : {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const d = data.detail;
    if (d && typeof d === "object") throw new ExamError(d.code ?? "error", d.message ?? "Something went wrong.", res.status, d.blockers ?? []);
    throw new ExamError("error", typeof d === "string" ? d : `request failed (${res.status})`, res.status);
  }
  return data as T;
}

const q = (sid: string) => `student_id=${encodeURIComponent(sid)}`;

export const examStatus = (labId: string, sid: string) => call<ExamStatus>("GET", `/api/exams/${labId}?${q(sid)}`);
export const examConsent = (sid: string) => call<{ consented: boolean }>("POST", `/api/exams/consent?${q(sid)}`);
export const examStart = (labId: string, sid: string, code: string, report: unknown) =>
  call<{ attempt_id: string; policy: ExamPolicy; build: string }>("POST", `/api/exams/${labId}/start?${q(sid)}`, { code, report });

// -- staff ----------------------------------------------------------------------------

export interface ExamSettings {
  start_code: string;
  block_vm: boolean;
  block_remote: boolean;
  single_display: boolean;
  block_apps: string[];
  reentry: "auto" | "teacher";
  capture_protection: boolean;
  exam_clipboard: boolean;
  key_guard: boolean;
}

export interface ExamConfig {
  enabled: boolean;
  settings: ExamSettings;
  categories: Record<string, string>;
  apps: Record<string, string[]>;
}

export type BoardStatus = "in" | "warning" | "offline" | "out";

export interface BoardRow {
  attempt_id: string;
  student_id: string;
  status: BoardStatus;
  out_reason: string | null;
  locked: boolean;
  entries: number;
  started_at: number;
  last_seen: number | null;
  window: { focused?: boolean; kiosk?: boolean; displays?: number };
  platform?: string;
  warnings: number;
  last_warning: { kind: string; at: number; detail: Record<string, unknown> } | null;
}

export interface Board { lab_id: string; now: number; attempts: BoardRow[]; summary: Record<BoardStatus, number> }

export interface Incident { id: number; at: number; client_ms: number | null; kind: string; severity: "info" | "warn" | "block"; detail: Record<string, any> }

export interface Timeline {
  attempt: { id: string; lab_id: string; student_id: string; state: string; out_reason: string | null; locked: number; entries: number;
             started_at: number; last_seen: number | null; status: BoardStatus; report: Record<string, any>; window: Record<string, any> };
  incidents: Incident[];
  sessions: { id: string; question_id: string; started_at: number; ended_at: number | null }[];
}

export const examConfig = (labId: string) => get<ExamConfig>(`/api/teach/exams/${labId}`);
export const saveExamConfig = (labId: string, enabled: boolean, settings: ExamSettings) =>
  send<ExamConfig>("PUT", `/api/teach/exams/${labId}`, { enabled, settings });
export const examBoard = (labId: string) => get<Board>(`/api/teach/exams/${labId}/board`);
export const examTimeline = (attemptId: string) => get<Timeline>(`/api/teach/exams/attempts/${attemptId}`);
export const examAction = (attemptId: string, action: "readmit" | "end") =>
  send<Timeline>("POST", `/api/teach/exams/attempts/${attemptId}/action`, { action });

/** Plain words for an incident, for teachers and students alike. */
export function describe(kind: string, d: Record<string, any> = {}): string {
  const s = (n: number) => (n === 1 ? "" : "s");
  switch (kind) {
    case "entered": return "Started the exam";
    case "reentered": return `Came back into the exam${d.away_s ? ` after ${Math.round(d.away_s / 60)} min` : ""}${d.after ? ` (${d.after})` : ""}`;
    case "finished": return "Handed in and left exam mode";
    case "left": return "Left the exam early";
    case "focus_lost": return "Switched away from the exam window";
    case "focus_back": return `Back in the exam window${d.away_ms ? ` after ${Math.max(1, Math.round(d.away_ms / 1000))} s` : ""}`;
    case "kiosk_lost": return "Full screen was left (restored)";
    case "display_change": return `Displays changed: ${d.from} → ${d.to}`;
    case "app_opened": return `Opened ${(d.apps ?? []).join(", ") || "a blocked app"}`;
    case "app_closed": return `Closed ${(d.apps ?? []).join(", ")}`;
    case "remote_session": return `Remote session detected${d.hint ? ` (${d.hint})` : ""}`;
    case "vm_detected": return "Virtual machine detected";
    case "screen_locked": return "Screen locked";
    case "screen_unlocked": return "Screen unlocked";
    case "suspend": return "Computer went to sleep";
    case "resume": return "Computer woke up";
    case "clipboard_outside": return "Something copied outside the app was cleared from the clipboard";
    case "close_attempt": return d.quit ? "The app was quit from outside" : "Tried to close the exam window";
    case "devtools": return "Developer tools were opened (closed again)";
    case "network_blocked": return `Blocked a connection to ${d.host ?? "another site"}`;
    case "key_guard_off": return "Windows key guard stopped";
    case "tamper": return { chain_break: "Heartbeat chain broken", bad_signature: "Heartbeat signature did not match", replayed: "Old heartbeat sent again",
      other_device: "Heartbeat from another device", device_changed: "Device changed mid-exam", unsigned: "Unsigned heartbeat",
      "not a released build": "App is not a released build" }[String(d.why)] ?? "Possible tampering";
    case "offline": return `No heartbeat for ${d.gap_s ?? "?"} s${d.gap_s > 120 ? ` (${Math.round(d.gap_s / 60)} min)` : ""}`;
    case "readmitted": return "Teacher let them back in";
    case "ended_by_teacher": return "Teacher ended the exam for them";
    default: return kind.replace(/_/g, " ") + (Object.keys(d).length ? ` (${Object.keys(d).length} detail${s(Object.keys(d).length)})` : "");
  }
}
