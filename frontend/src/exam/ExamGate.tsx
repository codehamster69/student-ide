// The student's way into an exam (Exam mode, backend exams.py, docs/exam-mode.md):
// desktop app only, exam consent once, a readiness check with fixes, the start
// code, then the app locks (studentDesktop.exam.enter) and the lab opens.
// No typing is recorded on this screen (the start code is not study data).

import { useCallback, useEffect, useState } from "react";
import { motion } from "motion/react";
import {
  AlertTriangle, ArrowLeft, ArrowRight, Ban, CheckCircle2, ClipboardX, Download, EyeOff, Globe, HeartPulse, Lock, Monitor,
  MonitorX, RefreshCw, ShieldCheck, XCircle,
} from "lucide-react";
import { desktop, desktopError, type ExamReport } from "../desktop";
import { href } from "../routes";
import { Button, Card, Checkbox, Input, Spinner, cn, item, stagger } from "../ui";
import { ExamError, examConsent, examStart, examStatus, type Blocker, type ExamPolicy, type ExamStatus } from "./api";

/** Exam consent v1 (exams.EXAM_CONSENT_VERSION). Approved by Rohan on 2026-12-13; changing it needs his OK and a version bump. */
const CHECKS = [
  { icon: Lock, text: "The exam fills the screen and stays in front until you hand in. Your teacher sees when you leave the exam window, and for how long." },
  { icon: Monitor, text: "Before you start, it checks that one display is connected and that the computer is not a virtual machine or a remote desktop session." },
  { icon: MonitorX, text: "It looks for apps on a blocked list (remote control, screen sharing and meeting apps, screen recorders, AI answer apps) and asks you to close them. Only the names of blocked apps it finds are sent, never a list of your other apps." },
  { icon: ClipboardX, text: "It clears the clipboard when you leave the exam window or come back, so text can't move between the exam and other apps. Copy and paste inside the editor work as usual." },
  { icon: EyeOff, text: "The exam window is hidden from screenshots and screen sharing (Windows and macOS)." },
  { icon: Globe, text: "During the exam the app connects only to Scribelab." },
  { icon: HeartPulse, text: "Every 10 seconds the app tells the server it is still locked, with anything that changed: focus, full screen, displays, the screen locking or the computer sleeping." },
];

type Phase = "loading" | "web" | "update" | "consent" | "locked" | "check" | "starting" | "error";

export function ExamGate({ studentId, labId, title, onEntered, onBack }: {
  studentId: string; labId: string; title?: string;
  /** the app is locked for this attempt (null: the lab turned out not to be an exam) */
  onEntered: (attemptId: string | null) => void;
  onBack: () => void;
}) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [status, setStatus] = useState<ExamStatus | null>(null);
  const [report, setReport] = useState<ExamReport | null>(null);
  const [checking, setChecking] = useState(false);
  const [blockers, setBlockers] = useState<Blocker[]>([]);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");

  const runCheck = useCallback(async (policy: ExamPolicy) => {
    setChecking(true);
    try { setReport(await desktop!.exam!.check(policy)); setError(""); } catch (e) { setError(desktopError(e).message); }
    finally { setChecking(false); }
  }, []);

  const load = useCallback(async () => {
    setPhase("loading");
    try {
      const st = await examStatus(labId, studentId);
      setStatus(st);
      if (!st.exam) { onEntered(null); return; }
      if (!desktop) { setPhase("web"); return; }
      if (!desktop.exam) { setPhase("update"); return; }
      if (!st.consented) { setPhase("consent"); return; }
      if (st.attempt && !st.attempt.may_enter) { setPhase("locked"); return; }
      setPhase("check");
      void runCheck(st.policy!);
    } catch (e) {
      setError((e as Error).message);
      setPhase("error");
    }
  }, [labId, studentId, onEntered, runCheck]);
  useEffect(() => { void load(); }, [load]);

  const policy = status?.policy;
  const local = policy && report ? localBlockers(policy, report) : [];

  const start = async () => {
    if (!policy || !report) return;
    setPhase("starting");
    setBlockers([]);
    setError("");
    try {
      const fresh = await desktop!.exam!.check(policy); // the state right now, not when the page opened
      setReport(fresh);
      const a = await examStart(labId, studentId, code, { ...fresh, apps: fresh.apps.map(({ category, name }) => ({ category, name })) });
      await desktop!.exam!.enter(a.attempt_id, a.policy);
      onEntered(a.attempt_id);
    } catch (e) {
      if (e instanceof ExamError) {
        if (e.code === "exam_locked") { setPhase("locked"); return; }
        if (e.code === "exam_consent") { setPhase("consent"); return; }
        setBlockers(e.blockers);
        setError(e.blockers.length ? "" : e.message);
      } else setError(desktopError(e).message);
      setPhase("check");
    }
  };

  return (
    <motion.div variants={stagger(0.05)} initial="initial" animate="animate" className="mx-auto w-full max-w-2xl">
      <motion.div variants={item} className="mb-4">
        <Button variant="ghost" size="sm" onClick={onBack}><ArrowLeft className="size-4" /> Back to my labs</Button>
      </motion.div>
      <Card variants={item} className="overflow-hidden">
        <div className="p-8 pb-6">
          <div className="flex items-center gap-3">
            <span className="grid size-10 place-items-center rounded-xl border border-danger/40 text-danger"><Lock className="size-5" /></span>
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-faint">Exam</p>
              <h1 className="text-2xl font-semibold tracking-tight text-text">{title ?? "Exam"}</h1>
            </div>
          </div>

          {phase === "loading" && <p className="mt-6 flex items-center gap-2 text-sm text-muted"><Spinner /> Getting the exam ready…</p>}
          {phase === "error" && <p className="mt-6 text-sm text-danger">{error}</p>}

          {phase === "web" && (
            <div className="mt-5 grid gap-4 text-[15px] leading-relaxed text-muted">
              <p>This exam opens only in the <strong className="text-text">Scribelab desktop app</strong>. It locks the screen for the
                exam, which a browser tab can't do.</p>
              <p>Install the app (once), sign in with your college account, and open this exam from My labs there.</p>
              <div><a href={href.download} target="_blank" rel="noreferrer"
                className="inline-flex h-11 items-center gap-2 rounded-xl border border-transparent px-5 font-semibold text-cta hover:border-cta hover:shadow-[var(--button-glow)]">
                <Download className="size-4" /> Get the desktop app</a></div>
            </div>
          )}

          {phase === "update" && (
            <div className="mt-5 grid gap-4 text-[15px] text-muted">
              <p>This version of the app can't run exams yet. Update it, then open the exam again.</p>
              <div><Button variant="primary" onClick={() => void desktop?.updates?.updateNow?.()}><RefreshCw className="size-4" /> Update now</Button></div>
            </div>
          )}

          {phase === "consent" && <ExamConsent onAgree={async () => { await examConsent(studentId); await load(); }} />}

          {phase === "locked" && (
            <div className="mt-5 grid gap-4 text-[15px] text-muted">
              <p className="flex gap-3 rounded-xl border border-warn/40 px-4 py-3 text-text">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" />
                {status?.attempt?.out_reason === "ended" ? "Your teacher ended this exam for you." : "You left this exam earlier."} Ask your teacher to let you back in, then check again.
              </p>
              <div><Button onClick={() => void load()}><RefreshCw className="size-4" /> Check again</Button></div>
            </div>
          )}

          {(phase === "check" || phase === "starting") && policy && (
            <div className="mt-5">
              <p className="text-sm text-muted">Exam mode locks this app until you hand in. First, a quick check of this computer:</p>
              <ul className="mt-3 divide-y divide-border overflow-hidden rounded-xl border border-border">
                {checkRows(policy, report).map((r) => (
                  <li key={r.key} className="flex items-start gap-3 px-3 py-2.5 text-sm">
                    {checking && !report ? <Spinner className="mt-0.5 size-4" /> : r.ok
                      ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
                      : r.info ? <ShieldCheck className="mt-0.5 size-4 shrink-0 text-faint" /> : <XCircle className="mt-0.5 size-4 shrink-0 text-danger" />}
                    <div className="min-w-0 flex-1">
                      <p className="text-text">{r.label}</p>
                      {r.fix && !r.ok && <p className="mt-0.5 text-muted">{r.fix}</p>}
                    </div>
                    {r.key === "apps" && !r.ok && report && (
                      <Button size="sm" variant="danger" disabled={checking}
                        onClick={async () => {
                          setChecking(true);
                          try { setReport(await desktop!.exam!.closeApps(policy, report.apps.filter((a) => a.blocked).map((a) => a.name))); }
                          catch (e) { setError(desktopError(e).message); } finally { setChecking(false); }
                        }}>Close them</Button>
                    )}
                  </li>
                ))}
              </ul>
              {blockers.length > 0 && (
                <ul className="mt-3 grid gap-2">
                  {blockers.map((b) => (
                    <li key={b.code} className="flex gap-3 rounded-xl border border-danger/40 px-4 py-3 text-sm text-text">
                      <XCircle className="mt-0.5 size-4 shrink-0 text-danger" />
                      <span>{b.title} {b.fix && <span className="text-muted">{b.fix}</span>}</span>
                    </li>
                  ))}
                </ul>
              )}
              {policy.needs_code && (
                <label className="mt-4 grid gap-1.5 text-sm">
                  <span className="font-medium text-text">Start code</span>
                  <span className="text-muted">Your teacher gives it out in the room.</span>
                  <Input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} maxLength={32} autoComplete="off" spellCheck={false}
                    className="max-w-48 font-mono tracking-widest" />
                </label>
              )}
              {error && <p className="mt-3 text-sm text-danger">{error}</p>}
            </div>
          )}
        </div>

        {(phase === "check" || phase === "starting") && policy && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-8 py-4">
            <Button variant="ghost" size="sm" disabled={checking} onClick={() => void runCheck(policy)}>
              {checking ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />} Check again
            </Button>
            <Button variant="primary" size="lg" className="group"
              disabled={!report || checking || phase === "starting" || local.length > 0 || (policy.needs_code && !code.trim())}
              onClick={() => void start()}>
              {phase === "starting" && <Spinner />}
              Start exam
              {phase !== "starting" && <ArrowRight className="size-4 transition-transform duration-200 group-hover:translate-x-0.5" />}
            </Button>
          </div>
        )}
      </Card>
    </motion.div>
  );
}

/** What the server would refuse, from the app's own report (the server checks again). */
function localBlockers(p: ExamPolicy, r: ExamReport): string[] {
  const out: string[] = [];
  if (p.block_vm && r.vm.guest) out.push("vm");
  if (p.block_remote && r.remote.active) out.push("remote");
  if (p.single_display && r.displays > 1) out.push("displays");
  if (r.apps.some((a) => a.blocked)) out.push("apps");
  return out;
}

function checkRows(p: ExamPolicy, r: ExamReport | null) {
  const blocked = r ? [...new Set(r.apps.filter((a) => a.blocked).map((a) => a.name))] : [];
  const rows = [
    p.single_display && { key: "displays", ok: !!r && r.displays <= 1,
      label: r && r.displays > 1 ? `${r.displays} displays connected` : "One display",
      fix: "Unplug the extra monitor or projector (or stop extending the desktop), then check again." },
    p.block_vm && { key: "vm", ok: !!r && !r.vm.guest, label: r?.vm.guest ? `Looks like a virtual machine${r.vm.hint ? ` (${r.vm.hint})` : ""}` : "Not a virtual machine",
      fix: "Take the exam on a real computer, not inside a VM." },
    p.block_remote && { key: "remote", ok: !!r && !r.remote.active, label: r?.remote.active ? `Remote session${r.remote.hint ? ` (${r.remote.hint})` : ""}` : "Not a remote session",
      fix: "Sit at the computer itself and open the app there." },
    { key: "apps", ok: !!r && blocked.length === 0, label: blocked.length ? `Close: ${blocked.join(", ")}` : "No blocked apps running",
      fix: "Use Close them, or quit them yourself (check the system tray too)." },
    r && p.capture_protection && !r.can.captureProtection && { key: "capture", ok: false, info: true,
      label: "This system can't hide the exam window from screen capture; screen sharing apps are checked instead." },
  ];
  return rows.filter(Boolean) as { key: string; ok: boolean; info?: boolean; label: string; fix?: string }[];
}

function ExamConsent({ onAgree }: { onAgree: () => Promise<void> }) {
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <div className="mt-5">
      <p className="text-[15px] leading-relaxed text-muted">
        On top of what every lab records, Exam mode does this while an exam is open:
      </p>
      <ul className="mt-3 divide-y divide-border overflow-hidden rounded-xl border border-border">
        {CHECKS.map(({ icon: Icon, text }) => (
          <li key={text} className="flex items-start gap-3 px-3 py-2 text-sm text-text">
            <span className="grid size-7 shrink-0 place-items-center rounded-lg border border-border text-cta"><Icon className="size-3.5" /></span>
            {text}
          </li>
        ))}
      </ul>
      <p className="mt-4 flex gap-3 rounded-xl border border-success/40 px-4 py-3 text-sm text-text">
        <Ban className="mt-0.5 size-4 shrink-0 text-success" />
        <span>It does <strong className="font-semibold">not</strong> use your webcam or microphone, take screenshots or record your
          screen, read other apps' windows, or look at your files or browsing.</span>
      </p>
      <p className="mt-4 text-sm leading-relaxed text-muted">
        Anything Exam mode notices goes on an exam timeline your teacher sees. It only ever leads to a conversation, never an
        automatic fail or a lower mark. If the app or the computer crashes, open the app and go back into the exam; coming back
        is recorded (your teacher may need to let you back in).
      </p>
      <div className="mt-5 flex flex-wrap items-center justify-between gap-4">
        <label className={cn("flex cursor-pointer items-center gap-3 text-sm font-medium", agreed ? "text-text" : "text-muted")}>
          <Checkbox checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
          I have read what Exam mode checks and agree.
        </label>
        <Button variant="primary" disabled={!agreed || busy} onClick={async () => { setBusy(true); try { await onAgree(); } finally { setBusy(false); } }}>
          {busy && <Spinner />} Continue
        </Button>
      </div>
    </div>
  );
}
