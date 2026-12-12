import { useEffect, useMemo, useState } from "react";
import { Download, ExternalLink, X } from "lucide-react";
import { Button, cn } from "../ui";
import { href } from "../routes";
import { get } from "./api";

/**
 * Everything one session recorded, as stored: every event with all its fields, every run
 * (code, input, output) and every code snapshot. Opened from a row of the Dataset page
 * (review/Dataset.tsx); reads GET /api/sessions/<id>/events and /runs, which admins may read.
 */

interface WinCol { key: string; label: string }
interface Win { start: number; end: number; n_keys: number; active: boolean; [k: string]: number | boolean | null }
interface Ev { seq: number; t: number; type: string; data: Record<string, unknown> }
interface Run { id: string; created_at: number; code: string; stdin: string | null; stdout: string | null; stderr: string | null;
  exit_code: number | null; duration_ms: number | null; error_type: string | null; [k: string]: unknown }
export interface RawHeader { id: string; student_id: string; name: string; lab: string; question: string; started_at: number; keys_purged: boolean }

const PAGE = 300;
const clock = (ms: number) => {
  const s = Math.max(0, ms) / 1000;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(3).padStart(6, "0")}`;
};
const short = (v: unknown, max = 80): string => {
  const s = typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v) ?? String(v);
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

/** One event's fields as readable "name value" pairs; edit changes shown as position and inserted text. */
function fields(e: Ev): [string, string][] {
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(e.data ?? {})) {
    if (k === "text" && e.type === "snapshot") { out.push(["text", `${String(v).length} chars (see Code snapshots)`]); continue; }
    if (k === "changes" && Array.isArray(v)) {
      out.push(["changes", v.map((c) => Array.isArray(c) ? `${c[0]}–${c[1]} ${short(c[2], 60)}` : short(c)).join("; ")]);
      continue;
    }
    out.push([k, typeof v === "string" ? short(v, 120) : short(v, 120)]);
  }
  return out;
}

export function RawSession({ row, onClose }: { row: RawHeader; onClose: () => void }) {
  const [events, setEvents] = useState<Ev[] | null>(null);
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<"windows" | "events" | "runs" | "snapshots">("windows");
  const [wins, setWins] = useState<{ columns: WinCol[]; windows: Win[] } | null>(null);
  const [winErr, setWinErr] = useState("");
  const [type, setType] = useState("");
  const [shown, setShown] = useState(PAGE);

  useEffect(() => {
    setEvents(null); setRuns(null); setError(""); setType(""); setShown(PAGE); setWins(null); setWinErr("");
    get<{ columns: WinCol[]; windows: Win[] }>(`/api/admin/dataset/sessions/${row.id}/windows`).then(setWins).catch((e: Error) => setWinErr(e.message));
    get<Ev[]>(`/api/sessions/${row.id}/events`).then(setEvents).catch((e: Error) => setError(e.message));
    get<Run[]>(`/api/sessions/${row.id}/runs`).then(setRuns).catch(() => setRuns([]));
  }, [row.id]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const e of events ?? []) m.set(e.type, (m.get(e.type) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [events]);
  const list = useMemo(() => (events ?? []).filter((e) => !type || e.type === type), [events, type]);
  const snaps = useMemo(() => (events ?? []).filter((e) => e.type === "snapshot"), [events]);

  const save = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify({ session: row, windows: wins?.windows, events, runs }, null, 1)], { type: "application/json" }));
    a.download = `session-${row.student_id}-${row.id.slice(0, 8)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const tabBtn = (id: typeof tab, label: string) => (
    <button role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
      className={cn("border-b-2 px-3 py-2 text-sm", tab === id ? "border-accent text-accent" : "border-transparent text-muted hover:text-text")}>{label}</button>
  );

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label="Session data">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div className="relative flex h-full w-full max-w-[1100px] flex-col border-l border-border bg-bg shadow-lg">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <div className="text-[17px] font-semibold"><span className="font-mono">{row.student_id}</span>{row.name && <span className="ml-2 font-normal text-muted">{row.name}</span>}</div>
            <div className="mt-0.5 truncate text-sm text-muted">
              {new Date(row.started_at * 1000).toLocaleString()} · {row.lab || "Practice"}{row.question && ` · ${row.question}`}
            </div>
            {row.keys_purged && <div className="mt-1 text-xs text-warn">Raw key presses were deleted after 28 days as the consent screen promises; edits, runs, snapshots and the 30 s summaries remain.</div>}
          </div>
          <div className="flex items-center gap-2">
            <a href={href.session(row.id)} className="inline-flex items-center gap-1.5 rounded-lg border border-transparent px-3 py-2 text-sm hover:border-border">
              <ExternalLink className="h-4 w-4" /> Timeline
            </a>
            <Button onClick={save} disabled={!events}><Download className="h-4 w-4" /> JSON</Button>
            <Button onClick={onClose} aria-label="Close"><X className="h-4 w-4" /></Button>
          </div>
        </div>
        <div className="flex gap-1 border-b border-border px-4" role="tablist">
          {tabBtn("windows", `Typing, every 30 s${wins ? ` (${wins.windows.length})` : ""}`)}
          {tabBtn("events", `Every event${events ? ` (${events.length.toLocaleString("en-US")})` : ""}`)}
          {tabBtn("runs", `Runs${runs ? ` (${runs.length})` : ""}`)}
          {tabBtn("snapshots", `Code snapshots${events ? ` (${snaps.length})` : ""}`)}
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-5 py-4">
          {error && <p className="text-sm text-danger">Could not load this session: {error}</p>}
          {tab === "windows" && (winErr ? <p className="text-sm text-danger">Could not load the windows: {winErr}</p>
            : !wins ? <p className="text-sm text-muted">Measuring this session's typing…</p> : (
            <>
              <p className="mb-3 max-w-3xl text-sm text-muted">What the detector measures, for every 30-second window of this session: key timing, typing rhythm,
                hold time, pauses, deletions, build order, pastes, runs and window switches. Windows with fewer than 20 code keys are greyed: they are
                not scored. Times are medians in milliseconds.</p>
              <div className="overflow-auto rounded-lg border border-border">
                <table className="text-xs">
                  <thead className="sticky top-0 bg-bg"><tr className="border-b border-border text-left text-muted">
                    <th className="px-2 py-1.5 font-medium whitespace-nowrap">window</th><th className="px-2 py-1.5 text-right font-medium whitespace-nowrap">code keys</th>
                    {wins.columns.map((c) => <th key={c.key} className="px-2 py-1.5 text-right font-medium whitespace-nowrap">{c.label}</th>)}
                  </tr></thead>
                  <tbody className="divide-y divide-border">
                    {wins.windows.map((w) => (
                      <tr key={w.start} className={cn(!w.active && "text-faint")}>
                        <td className="px-2 py-1 tabular-nums whitespace-nowrap">{clock(w.start * 1000).slice(0, -4)}–{clock(w.end * 1000).slice(0, -4)}</td>
                        <td className="px-2 py-1 text-right tabular-nums">{w.n_keys}</td>
                        {wins.columns.map((c) => {
                          const v = w[c.key];
                          return <td key={c.key} className="px-2 py-1 text-right tabular-nums">{typeof v === "number" ? (Math.abs(v) >= 100 ? Math.round(v) : v.toFixed(2)) : "—"}</td>;
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ))}
          {tab !== "windows" && !events && !error && <p className="text-sm text-muted">Loading every event…</p>}
          {events && tab === "events" && (
            <>
              <div className="mb-3 flex flex-wrap gap-1.5">
                {[["", events.length] as [string, number], ...counts].map(([t, c]) => (
                  <button key={t || "all"} onClick={() => { setType(t); setShown(PAGE); }}
                    className={cn("rounded-md border px-2 py-1 text-xs tabular-nums", type === t ? "border-accent text-accent" : "border-border text-muted hover:text-text")}>
                    {t || "all"} {c.toLocaleString("en-US")}
                  </button>
                ))}
              </div>
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-bg"><tr className="border-b border-border text-left text-muted">
                  <th className="px-2 py-1.5 font-medium">#</th><th className="px-2 py-1.5 font-medium">time (m:ss.ms)</th>
                  <th className="px-2 py-1.5 font-medium">type</th><th className="px-2 py-1.5 font-medium">fields</th>
                </tr></thead>
                <tbody className="divide-y divide-border">
                  {list.slice(0, shown).map((e) => (
                    <tr key={e.seq} className="align-top">
                      <td className="px-2 py-1 tabular-nums text-muted">{e.seq}</td>
                      <td className="px-2 py-1 tabular-nums">{clock(e.t)}</td>
                      <td className="px-2 py-1">{e.type}</td>
                      <td className="px-2 py-1 font-mono">
                        {fields(e).map(([k, v]) => <span key={k} className="mr-3 inline-block"><span className="text-muted">{k}</span> {v}</span>)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {list.length > shown && (
                <div className="mt-3 flex justify-center">
                  <Button onClick={() => setShown((s) => s + PAGE * 5)}>Show {Math.min(PAGE * 5, list.length - shown).toLocaleString("en-US")} more</Button>
                </div>
              )}
            </>
          )}
          {tab === "runs" && runs && (runs.length ? (
            <div className="space-y-3">
              {runs.map((r, i) => (
                <details key={r.id} className="rounded-lg border border-border">
                  <summary className="cursor-pointer px-3 py-2 text-sm">
                    Run {i + 1} · {new Date(r.created_at * 1000).toLocaleTimeString()} · {r.error_type ?? (r.exit_code === 0 ? "ran cleanly" : `exit ${r.exit_code ?? "timeout"}`)}
                    {r.duration_ms != null && ` · ${r.duration_ms} ms`}
                  </summary>
                  <div className="grid gap-2 border-t border-border p-3 text-xs">
                    {(["code", "stdin", "stdout", "stderr"] as const).map((k) => r[k] ? (
                      <div key={k}><div className="mb-1 text-muted">{k}</div><pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-surface-2 p-2 font-mono">{r[k]}</pre></div>
                    ) : null)}
                  </div>
                </details>
              ))}
            </div>
          ) : <p className="text-sm text-muted">No runs in this session.</p>)}
          {events && tab === "snapshots" && (snaps.length ? (
            <div className="space-y-3">
              {snaps.map((e) => (
                <details key={e.seq} className="rounded-lg border border-border">
                  <summary className="cursor-pointer px-3 py-2 text-sm tabular-nums">{clock(e.t)} · {String(e.data.reason ?? "")} · {String(e.data.text ?? "").length} chars</summary>
                  <pre className="max-h-96 overflow-auto whitespace-pre-wrap border-t border-border p-3 font-mono text-xs">{String(e.data.text ?? "")}</pre>
                </details>
              ))}
            </div>
          ) : <p className="text-sm text-muted">No code snapshots in this session.</p>)}
        </div>
      </div>
    </div>
  );
}
