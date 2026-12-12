// #/teach/labs/<id>/exam: the exam board (Exam mode, backend exams.py). One row per
// student who started: locked, warning, offline or out; click a row for the incident
// timeline, let a student back in or end their exam. Refreshes every 5 s.
// Everything here is a reason to look up and walk over, never a verdict.

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CircleCheck, CircleOff, DoorOpen, Lock, MessagesSquare, RefreshCw, WifiOff, X } from "lucide-react";
import { AuthError } from "../review/api";
import { Badge, Button, Card, EmptyState, Page, PageHeader, Spinner, cn, type Tone } from "../ui";
import { describe, examAction, examBoard, examTimeline, type Board, type BoardRow, type BoardStatus, type Timeline } from "../exam/api";

const STATUS: Record<BoardStatus, { label: string; tone: Tone; icon: typeof Lock }> = {
  in: { label: "Locked in", tone: "success", icon: Lock },
  warning: { label: "Look up", tone: "warn", icon: AlertTriangle },
  offline: { label: "No signal", tone: "danger", icon: WifiOff },
  out: { label: "Out", tone: "neutral", icon: DoorOpen },
};
const OUT: Record<string, string> = { finished: "handed in", left: "left early", ended: "ended by teacher", crashed: "app closed" };

const ago = (now: number, t: number | null) => {
  if (!t) return "never";
  const s = Math.max(0, Math.round(now - t));
  return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};
const clock = (t: number) => new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

export function ExamBoard({ id, onAuthLost }: { id: string; onAuthLost: () => void }) {
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(() => {
    examBoard(id).then((b) => { setBoard(b); setError(""); }, (e) => (e instanceof AuthError ? onAuthLost() : setError(e.message)));
  }, [id, onAuthLost]);
  useEffect(() => {
    load();
    const t = window.setInterval(load, 5000);
    return () => window.clearInterval(t);
  }, [load]);

  return (
    <Page wide>
      <PageHeader title="Exam board" description="Who is locked in, who needs a look, and what exam mode noticed."
        actions={<Button size="sm" onClick={load}><RefreshCw className="size-3.5" /> Refresh</Button>} />

      <Card className="mb-6 flex gap-3 px-5 py-4 text-[13px] leading-relaxed text-muted shadow-none">
        <MessagesSquare className="mt-0.5 size-4 shrink-0 text-accent" />
        <p><span className="text-text">Every entry here is a reason to look up or have a word, never proof of cheating.</span> A
          switch away can be a notification popping up; a gap can be Wi-Fi. Nothing on this board changes a mark.</p>
      </Card>

      {error && <Card className="mb-4 p-4 text-sm text-danger">{error}</Card>}
      {!board ? <Spinner /> : board.attempts.length === 0 ? (
        <EmptyState icon={Lock} title="No one has started yet">
          Students appear here as soon as they pass the check and the app locks. Make sure Exam mode is on in the lab's settings.
        </EmptyState>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap gap-2 text-xs">
            {(Object.keys(STATUS) as BoardStatus[]).map((k) => (
              <Badge key={k} tone={STATUS[k].tone}>{STATUS[k].label}: {board.summary[k] ?? 0}</Badge>
            ))}
          </div>
          <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border">
            {board.attempts.map((a) => <Row key={a.attempt_id} a={a} now={board.now} onOpen={() => setOpen(a.attempt_id)} />)}
          </ul>
        </>
      )}
      {open && <Drawer attemptId={open} onClose={() => { setOpen(null); load(); }} onAuthLost={onAuthLost} />}
    </Page>
  );
}

function Row({ a, now, onOpen }: { a: BoardRow; now: number; onOpen: () => void }) {
  const st = STATUS[a.status];
  return (
    <li>
      <button onClick={onOpen}
        className="flex w-full items-center gap-4 border-l-2 border-transparent px-4 py-2.5 text-left text-sm transition-[border-color] hover:border-border-strong">
        <span className="w-28 shrink-0 font-mono text-text">{a.student_id}</span>
        <Badge tone={st.tone}><st.icon className="size-3" />{st.label}{a.status === "out" && a.out_reason ? `: ${OUT[a.out_reason] ?? a.out_reason}` : ""}</Badge>
        <span className="min-w-0 flex-1 truncate text-muted">
          {a.last_warning ? `${describe(a.last_warning.kind, a.last_warning.detail)} · ${ago(now, a.last_warning.at)}` : "Nothing noticed"}
        </span>
        {a.warnings > 0 && <span className="shrink-0 text-xs tabular-nums text-warn">{a.warnings} note{a.warnings === 1 ? "" : "s"}</span>}
        <span className="hidden w-28 shrink-0 text-right text-xs text-faint sm:block">{a.platform ?? ""} · {ago(now, a.last_seen)}</span>
      </button>
    </li>
  );
}

function Drawer({ attemptId, onClose, onAuthLost }: { attemptId: string; onClose: () => void; onAuthLost: () => void }) {
  const [tl, setTl] = useState<Timeline | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    examTimeline(attemptId).then(setTl, (e) => (e instanceof AuthError ? onAuthLost() : setError(e.message)));
  }, [attemptId, onAuthLost]);
  const act = async (action: "readmit" | "end") => {
    setBusy(true);
    try { setTl(await examAction(attemptId, action)); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const a = tl?.attempt;
  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/30" onClick={onClose}>
      <aside className="h-full w-full max-w-lg overflow-y-auto border-l border-border bg-surface p-6 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs uppercase tracking-wide text-faint">Exam timeline</p>
            <h2 className="font-mono text-lg text-text">{a?.student_id ?? "…"}</h2>
          </div>
          <Button size="icon" variant="ghost" onClick={onClose} aria-label="Close"><X className="size-4" /></Button>
        </div>
        {error && <p className="mt-3 text-sm text-danger">{error}</p>}
        {!tl ? <Spinner /> : (
          <>
            <div className="mt-4 grid gap-1 text-[13px] text-muted">
              <p>{STATUS[a!.status].label}{a!.out_reason ? ` (${OUT[a!.out_reason] ?? a!.out_reason})` : ""} · entered {a!.entries}×
                {a!.report.platform ? ` · ${a!.report.platform}` : ""}{a!.report.app_version ? ` app ${a!.report.app_version}` : ""}</p>
              <p>Started {clock(a!.started_at)} · {tl.sessions.length} question session{tl.sessions.length === 1 ? "" : "s"}</p>
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              {(a!.state === "out" || !!a!.locked) && <Button size="sm" variant="primary" disabled={busy} onClick={() => void act("readmit")}>
                <CircleCheck className="size-3.5" /> Let back in</Button>}
              {a!.state === "in" && <Button size="sm" variant="danger" disabled={busy} onClick={() => void act("end")}>
                <CircleOff className="size-3.5" /> End exam for this student</Button>}
            </div>
            <ol className="mt-6 grid gap-0.5">
              {tl.incidents.map((i) => (
                <li key={i.id} className={cn("flex gap-3 border-l-2 py-1.5 pl-3 text-sm",
                  i.severity === "info" ? "border-border text-muted" : "border-warn text-text")}>
                  <span className="w-20 shrink-0 font-mono text-xs tabular-nums text-faint">{clock(i.client_ms ? i.client_ms / 1000 : i.at)}</span>
                  <span>{describe(i.kind, i.detail)}</span>
                </li>
              ))}
            </ol>
          </>
        )}
      </aside>
    </div>
  );
}
