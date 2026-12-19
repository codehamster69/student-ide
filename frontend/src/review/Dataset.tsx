import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Database, Download, RefreshCw, Search } from "lucide-react";
import { Badge, Button, Card, EmptyState, Input, Page, PageHeader, cn } from "../ui";
import { href } from "../routes";
import { AuthError, get } from "./api";
import { Skeleton } from "./bits";
import { RawSession } from "./RawSession";

/**
 * #/review/dataset: everything Scribelab has recorded, live from the database, for an
 * admin to show (a thesis panel, a supervisor) without having to explain much. One row per
 * session from GET /api/admin/dataset (backend/studentide/dataset.py); every tile and chart
 * is worked out here from those rows, so the filters change all of them at once.
 * Admins only: it names students. Docs: docs/dataset.md.
 */

interface Row {
  id: string; student_id: string; name: string; role: string; consented: boolean;
  started_at: number; ended: boolean; end_reason: string | null;
  context: string; lab: string; question: string; language: string;
  client: string; os: string; browser: string; device: string;
  length_s: number; n_events: number; key_presses: number; active_windows: number;
  pastes_outside: number; pastes_inside: number; pastes_blocked: number; runs: number; run_errors: number;
  left_window: number; keys_purged: boolean; schema: number; split: "dev" | "test";
  /** every behaviour column, keyed as Column.key */
  [col: string]: unknown;
}
interface Column { key: string; label: string; group: string; kind: "int" | "num" | "text" | "time" | "bool" | "dur" | "win"; about: string }
interface Data {
  generated_at: number; took_s: number; window_s: number; active_keys: number; test_from: number;
  events_by_type: Record<string, number>; runs_stored: number;
  students_registered: number; students_consented: number; sessions: Row[];
  columns: Column[]; habits_ready: number;
}

const STUDY = ["lab", "competition", "practice", "sandbox"];
const CONTEXT_LABEL: Record<string, string> = {
  lab: "Lab", competition: "Competition", practice: "Practice", sandbox: "Sandbox Lab",
  learn: "Learning lab (not study data)", preview: "Staff preview (not study data)",
};
const DEVICE_LABEL: Record<string, string> = {
  "lab-PC-like": "Lab PC (machine shared by 3+ students)", "personal-like": "Own laptop / PC",
  phone: "Phone or tablet", "desktop app": "Scribelab desktop app",
};
const SPLIT_LABEL = { dev: "Development (tuning)", test: "Held-out test" };
const PAGE = 100;

const n = (x: number) => x.toLocaleString("en-US");
const dayOf = (u: number) => new Date(u * 1000).toLocaleDateString("en-CA"); // YYYY-MM-DD, local
const shortDay = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short" });
const when = (u: number) => new Date(u * 1000).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
const ms = (v: unknown) => (typeof v === "number" ? `${Math.round(v)} ms` : "—");
const mins = (s: number) => (s >= 3600 ? `${(s / 3600).toFixed(1)} h` : `${Math.round(s / 60)} min`);

export function Dataset({ admin, onAuthLost }: { admin: boolean; onAuthLost: () => void }) {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [ctx, setCtx] = useState("study");
  const [lang, setLang] = useState("");
  const [split, setSplit] = useState("");
  const [q, setQ] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [full, setFull] = useState(false);
  const [open, setOpen] = useState<Row | null>(null);

  const load = (fresh = false) => {
    setBusy(true);
    setError("");
    get<Data>(`/api/admin/dataset${fresh ? "?fresh=1" : ""}`)
      .then(setData)
      .catch((e: Error) => (e instanceof AuthError ? (admin ? onAuthLost() : setError("This page is for admins only.")) : setError(e.message)))
      .finally(() => setBusy(false));
  };
  useEffect(() => {
    load();
    const t = setInterval(() => document.visibilityState === "visible" && load(), 60_000);
    return () => clearInterval(t);
  }, []);

  const rows = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (data?.sessions ?? []).filter((r) =>
      (ctx === "all" || (ctx === "study" ? STUDY.includes(r.context) : r.context === ctx))
      && (!lang || r.language === lang) && (!split || r.split === split)
      && (!s || `${r.student_id} ${r.name} ${r.lab} ${r.question}`.toLowerCase().includes(s)));
  }, [data, ctx, lang, split, q]);
  useEffect(() => setShown(PAGE), [ctx, lang, split, q]);

  const stats = useMemo(() => summarise(rows, data?.window_s ?? 30), [rows, data]);
  const options = useMemo(() => ({
    contexts: [...new Set((data?.sessions ?? []).map((r) => r.context))].sort(),
    languages: [...new Set((data?.sessions ?? []).map((r) => r.language).filter(Boolean))].sort(),
  }), [data]);

  if (!admin && !data && error) {
    return <Page><EmptyState icon={Database} title="Admins only">{error}</EmptyState></Page>;
  }

  return (
    <Page wide>
      <PageHeader
        title="Recorded dataset"
        description="Everything Scribelab has recorded in real IIIT Surat classes, read live from the database. Each row below is one session: one student working on one question in one sitting. Admins only, because it names students."
        meta={data && <>
          <Badge tone="success">Live</Badge>
          <span className="text-xs text-muted tabular-nums">Updated {when(data.generated_at)} · checks every minute</span>
        </>}
        actions={<>
          <Button onClick={() => load(true)} disabled={busy}><RefreshCw className={cn("h-4 w-4", busy && "animate-spin")} /> Refresh</Button>
          <Button variant="primary" disabled={!rows.length} onClick={() => downloadCsv(rows, data?.columns ?? [])}><Download className="h-4 w-4" /> Download CSV</Button>
        </>}
      />
      {error && <p className="mb-4 rounded-lg border border-danger px-3 py-2 text-sm text-danger">Could not load the dataset: {error}</p>}

      {!data ? <Skeleton className="h-96" /> : <>
        <p className="mb-6 max-w-4xl text-[17px] leading-relaxed text-text">
          {stats.first ? <>From <b>{shortDay(stats.first)}</b> to <b>{shortDay(stats.last)}</b>, <b className="tabular-nums">{n(stats.students)}</b> students
            worked through <b className="tabular-nums">{n(rows.length)}</b> sessions on <b className="tabular-nums">{n(stats.days.length)}</b> class days,
            with <b className="tabular-nums">{stats.activeHours.toFixed(1)}</b> hours of active typing and <b className="tabular-nums">{n(stats.keys)}</b> key presses recorded.</>
            : "No sessions match these filters."}
        </p>

        <Filters ctx={ctx} setCtx={setCtx} lang={lang} setLang={setLang} split={split} setSplit={setSplit} q={q} setQ={setQ} options={options} />

        <div className="mb-8 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <Tile label="Students" value={n(stats.students)} note={`${n(data.students_consented)} accepted the consent screen`} />
          <Tile label="Sessions" value={n(rows.length)} note={`${n(stats.typed)} with typing`} />
          <Tile label="Class days" value={n(stats.days.length)} note={stats.first ? `${shortDay(stats.first)} – ${shortDay(stats.last)}` : ""} />
          <Tile label="Active typing" value={`${stats.activeHours.toFixed(1)} h`} note={`30 s windows with ${data.active_keys}+ keys`} />
          <Tile label="Key presses" value={n(stats.keys)} note={`median ${n(stats.medianKeys)} a session`} />
          <Tile label="Code runs" value={n(stats.runs)} note={`${n(stats.events)} events in all`} />
        </div>

        <Section title="What each session records" id="recorded">
          <div className="grid gap-3 md:grid-cols-3">
            <Explain title="Recorded" tone="ok">Every key press and release with its time (to the millisecond), every change to the code and whether it was typed,
              pasted or autocompleted, copy and paste, program runs and their errors, and when the student left or came back to the window.</Explain>
            <Explain title="Not recorded" tone="muted">No webcam, microphone or screen recording, and nothing outside the Scribelab editor.
              Pastes copied from other websites are blocked during labs. Learning-lab practice and staff previews are kept apart and never analysed.</Explain>
            <Explain title="How it is kept" tone="muted">Students see a consent screen first. Raw key presses are deleted after 28 days; only 30-second
              summaries are kept (marked "summary only" below). A student can have all their data erased. A flag only ever leads to a conversation.</Explain>
          </div>
        </Section>

        <Section title="Sessions per class day" id="per-day" note="Each bar is one day; hover or tap for the count.">
          <DayBars days={stats.days} />
        </Section>

        <div className="mb-8 grid gap-6 lg:grid-cols-2">
          <Breakdown title="Kind of session" rows={stats.byContext} label={(k) => CONTEXT_LABEL[k] ?? k} />
          <Breakdown title="Programming language" rows={stats.byLanguage} label={(k) => k || "none (practice)"} />
          <Breakdown title="Device" rows={stats.byDevice} label={(k) => DEVICE_LABEL[k] ?? k}
            note="From the browser's fingerprint: a machine used by 3 or more students is a lab PC." />
          <Breakdown title="Operating system" rows={stats.byOs} label={(k) => k} />
        </div>

        <Section title="How the data is split for the thesis" id="split"
          note={`Detector settings are tuned only on the development part. The held-out part (30% of students, chosen by a fixed hash, plus every session from ${new Date(data.test_from * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}) is scored once at the end and logged.`}>
          <div className="grid gap-3 sm:grid-cols-2">
            {(["dev", "test"] as const).map((s) => (
              <Card key={s} className="p-4">
                <div className="text-sm text-muted">{SPLIT_LABEL[s]}</div>
                <div className="mt-1 text-2xl font-semibold tabular-nums">{n(stats.split[s].sessions)} <span className="text-sm font-normal text-muted">sessions</span></div>
                <div className="text-sm text-muted tabular-nums">{n(stats.split[s].students)} students · {stats.split[s].hours.toFixed(1)} h active typing</div>
              </Card>
            ))}
          </div>
        </Section>

        <Section title={`Every session (${n(rows.length)})`} id="sessions"
          note={full
            ? `Every behaviour Scribelab records, one column each (${data.columns.length} columns, grouped; scroll sideways). Open a row for its raw events. Habit columns are medians over the session's active 30-second windows. Blank key classes: raw keys already deleted after 28 days.`
            : "Newest first. Open a row to see everything that session recorded: every event with all its fields, every run with its code and output, and every code snapshot. Key presses marked * come from the kept 30-second summaries (raw keys deleted after 28 days), which leave out deletions."}>
          <div className="mb-3 flex flex-wrap items-center gap-3">
            <div className="flex rounded-lg border border-border p-0.5 text-sm" role="tablist" aria-label="Columns">
              {([[false, "Summary"], [true, `Every behaviour column (${data.columns.length})`]] as const).map(([v, label]) => (
                <button key={label} role="tab" aria-selected={full === v} onClick={() => setFull(v)}
                  className={cn("rounded-md border px-3 py-1.5", full === v ? "border-accent text-accent" : "border-transparent text-muted hover:text-text")}>{label}</button>
              ))}
            </div>
            {full && data.habits_ready < data.sessions.length && (
              <span className="text-xs text-muted">Typing-habit columns ready for {n(data.habits_ready)} of {n(data.sessions.length)} sessions; the rest fill in as the server finishes its start-up work (this page checks again every minute).</span>
            )}
          </div>
          {full ? <FullTable rows={rows} cols={data.columns} shown={shown} windowS={data.window_s} onOpen={setOpen} /> : <SessionTable rows={rows} shown={shown} onOpen={setOpen} />}
          {open && <RawSession row={open} onClose={() => setOpen(null)} />}
          {rows.length > shown && (
            <div className="mt-3 flex justify-center">
              <Button onClick={() => setShown((s) => s + PAGE * 5)}>Show {n(Math.min(PAGE * 5, rows.length - shown))} more</Button>
            </div>
          )}
        </Section>

        <Section title="Data dictionary" id="dictionary" note="What is stored at each level, and what the analysis uses it for.">
          <Dictionary />
        </Section>

        <Section title="Evaluation so far (thesis, 25 Nov 2026)" id="evaluation"
          note="Fixed numbers from the thesis evaluation, not live. Takeovers are made by splicing two real sessions on the same question, because no real takeover is labelled.">
          <Evaluation />
        </Section>
      </>}
    </Page>
  );
}

// -- numbers ----------------------------------------------------------------

type Count = { key: string; sessions: number; students: number };

function summarise(rows: Row[], windowS: number) {
  const students = new Set(rows.map((r) => r.student_id));
  const byDay = new Map<string, number>();
  for (const r of rows) byDay.set(dayOf(r.started_at), (byDay.get(dayOf(r.started_at)) ?? 0) + 1);
  const days = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b));
  const group = (f: (r: Row) => string): Count[] => {
    const m = new Map<string, { s: number; st: Set<string> }>();
    for (const r of rows) {
      const g = m.get(f(r)) ?? { s: 0, st: new Set() };
      g.s += 1; g.st.add(r.student_id); m.set(f(r), g);
    }
    return [...m.entries()].map(([key, g]) => ({ key, sessions: g.s, students: g.st.size })).sort((a, b) => b.sessions - a.sessions);
  };
  const keysSorted = rows.map((r) => r.key_presses).sort((a, b) => a - b);
  const part = (s: "dev" | "test") => {
    const p = rows.filter((r) => r.split === s);
    return { sessions: p.length, students: new Set(p.map((r) => r.student_id)).size,
      hours: p.reduce((a, r) => a + r.active_windows, 0) * windowS / 3600 };
  };
  return {
    students: students.size, days, first: days[0]?.[0] ?? "", last: days.at(-1)?.[0] ?? "",
    typed: rows.filter((r) => r.key_presses > 0).length,
    activeHours: rows.reduce((a, r) => a + r.active_windows, 0) * windowS / 3600,
    keys: rows.reduce((a, r) => a + r.key_presses, 0),
    medianKeys: keysSorted.length ? keysSorted[Math.floor(keysSorted.length / 2)] : 0,
    runs: rows.reduce((a, r) => a + r.runs, 0), events: rows.reduce((a, r) => a + r.n_events, 0),
    byContext: group((r) => r.context), byLanguage: group((r) => r.language),
    byDevice: group((r) => r.device), byOs: group((r) => r.os),
    split: { dev: part("dev"), test: part("test") },
  };
}

function downloadCsv(rows: Row[], cols: Column[]) {
  const cell = (v: unknown) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const keys = ["id", ...cols.map((c) => c.key)];
  const lines = [["started_local", ...keys.map((k) => { const c = cols.find((x) => x.key === k); return c ? `${c.group}: ${c.label}` : k; })].map(cell).join(","),
    ...rows.map((r) => [when(r.started_at), ...keys.map((k) => r[k])].map(cell).join(","))];
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
  a.download = `scribelab-dataset-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// -- pieces -----------------------------------------------------------------

const selectCls = "h-10 appearance-none rounded-lg border border-border bg-transparent px-3 text-sm text-text outline-none hover:border-border-strong focus:border-accent";

function Filters({ ctx, setCtx, lang, setLang, split, setSplit, q, setQ, options }: {
  ctx: string; setCtx: (v: string) => void; lang: string; setLang: (v: string) => void; split: string; setSplit: (v: string) => void;
  q: string; setQ: (v: string) => void; options: { contexts: string[]; languages: string[] };
}) {
  return (
    <div className="mb-6 flex flex-wrap items-center gap-2">
      <select className={selectCls} value={ctx} onChange={(e) => setCtx(e.target.value)} aria-label="Kind of session">
        <option value="study">Study sessions (labs, competitions, practice)</option>
        <option value="all">Everything, incl. learning lab and previews</option>
        {options.contexts.map((c) => <option key={c} value={c}>{CONTEXT_LABEL[c] ?? c} only</option>)}
      </select>
      <select className={selectCls} value={lang} onChange={(e) => setLang(e.target.value)} aria-label="Language">
        <option value="">Every language</option>
        {options.languages.map((l) => <option key={l} value={l}>{l}</option>)}
      </select>
      <select className={selectCls} value={split} onChange={(e) => setSplit(e.target.value)} aria-label="Split">
        <option value="">Development and test</option>
        <option value="dev">{SPLIT_LABEL.dev} only</option>
        <option value="test">{SPLIT_LABEL.test} only</option>
      </select>
      <div className="relative min-w-[220px] flex-1">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-faint" />
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Roll number, name, lab or question" className="h-10 pl-9" aria-label="Search" />
      </div>
    </div>
  );
}

function Section({ title, note, id, children }: { title: string; note?: string; id: string; children: ReactNode }) {
  return (
    <section id={id} className="mb-8">
      <h2 className="text-[15px] font-semibold">{title}</h2>
      {note && <p className="mb-3 mt-1 max-w-4xl text-sm text-muted">{note}</p>}
      {!note && <div className="mb-3" />}
      {children}
    </section>
  );
}

function Tile({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <Card className="p-4">
      <div className="text-sm text-muted">{label}</div>
      <div className="mt-1 font-display text-[26px] font-semibold leading-tight tabular-nums">{value}</div>
      <div className="mt-1 text-xs text-muted">{note}</div>
    </Card>
  );
}

function Explain({ title, tone, children }: { title: string; tone: "ok" | "muted"; children: ReactNode }) {
  return (
    <div className={cn("border-l-2 py-1 pl-4", tone === "ok" ? "border-cta" : "border-border-strong")}>
      <div className="text-sm font-semibold">{title}</div>
      <p className="mt-1 text-sm leading-relaxed text-muted">{children}</p>
    </div>
  );
}

function DayBars({ days }: { days: [string, number][] }) {
  const max = Math.max(1, ...days.map(([, c]) => c));
  if (!days.length) return <p className="text-sm text-muted">No sessions.</p>;
  return (
    <Card className="p-4">
      <div className="flex h-44 items-end gap-[3px]" role="img" aria-label={`Sessions per day, ${days.length} days, most ${max}`}>
        {days.map(([d, c]) => (
          <div key={d} className="group relative flex h-full min-w-[6px] flex-1 flex-col justify-end">
            <div className="rounded-t-sm bg-cta/80 transition-colors group-hover:bg-cta" style={{ height: `${(c / max) * 100}%` }} />
            <div className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 hidden -translate-x-1/2 whitespace-nowrap rounded-md border border-border bg-surface px-2 py-1 text-xs tabular-nums shadow-sm group-hover:block">
              {shortDay(d)}: {c} sessions
            </div>
          </div>
        ))}
      </div>
      <div className="mt-2 flex justify-between text-xs text-muted tabular-nums">
        <span>{shortDay(days[0][0])}</span><span>busiest day {max} sessions</span><span>{shortDay(days.at(-1)![0])}</span>
      </div>
    </Card>
  );
}

function Breakdown({ title, rows, label, note }: { title: string; rows: Count[]; label: (k: string) => string; note?: string }) {
  const max = Math.max(1, ...rows.map((r) => r.sessions));
  const total = rows.reduce((a, r) => a + r.sessions, 0) || 1;
  return (
    <div>
      <h3 className="text-sm font-semibold">{title}</h3>
      {note && <p className="mt-0.5 text-xs text-muted">{note}</p>}
      <div className="mt-2 space-y-2">
        {rows.slice(0, 8).map((r) => (
          <div key={r.key}>
            <div className="flex justify-between gap-3 text-sm">
              <span className="truncate">{label(r.key)}</span>
              <span className="shrink-0 text-muted tabular-nums">{n(r.sessions)} · {Math.round((r.sessions / total) * 100)}% · {n(r.students)} students</span>
            </div>
            <div className="mt-1 h-1.5 rounded-full bg-surface-2"><div className="h-full rounded-full bg-accent-2" style={{ width: `${(r.sessions / max) * 100}%` }} /></div>
          </div>
        ))}
      </div>
    </div>
  );
}

function SessionTable({ rows, shown, onOpen }: { rows: Row[]; shown: number; onOpen: (r: Row) => void }) {
  const list = useMemo(() => [...rows].sort((a, b) => b.started_at - a.started_at).slice(0, shown), [rows, shown]);
  const th = "px-3 py-2 text-left font-medium text-muted whitespace-nowrap";
  const td = "px-3 py-2 whitespace-nowrap";
  return (
    <div className="overflow-x-auto rounded-xl border border-border">
      <table className="w-full text-sm">
        <thead className="border-b border-border">
          <tr>
            <th className={th}>When</th><th className={th}>Student</th><th className={th}>Lab · question</th><th className={th}>Kind</th>
            <th className={th}>Language</th><th className={th}>Device</th><th className={cn(th, "text-right")}>Length</th>
            <th className={cn(th, "text-right")}>Key presses</th><th className={cn(th, "text-right")}>Active typing</th>
            <th className={cn(th, "text-right")} title="median time between two keys while typing">Key gap</th>
            <th className={cn(th, "text-right")} title="median time a key is held down">Hold</th>
            <th className={cn(th, "text-right")} title="pauses of 2 s or more per 100 keys">Pauses /100</th>
            <th className={cn(th, "text-right")}>Pastes</th><th className={cn(th, "text-right")}>Runs</th>
            <th className={cn(th, "text-right")}>Left window</th><th className={th}>Split</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {list.map((r) => (
            <tr key={r.id} className="cursor-pointer hover:bg-surface-2/50" onClick={() => onOpen(r)}>
              <td className={cn(td, "tabular-nums")}>{when(r.started_at)}</td>
              <td className={td}><span className="font-mono text-xs">{r.student_id}</span>{r.name && <span className="ml-2 text-muted">{r.name}</span>}</td>
              <td className={cn(td, "max-w-[280px] truncate")} title={`${r.lab} · ${r.question}`}>{r.lab || "—"}{r.question && <span className="text-muted"> · {r.question}</span>}</td>
              <td className={td}>{(CONTEXT_LABEL[r.context] ?? r.context).replace(/ \(.*\)/, "")}</td>
              <td className={td}>{r.language || "—"}</td>
              <td className={cn(td, "text-muted")}>{r.device === "lab-PC-like" ? "Lab PC" : r.device === "personal-like" ? "Own device" : r.device} · {r.os}</td>
              <td className={cn(td, "text-right tabular-nums")}>{mins(r.length_s)}</td>
              <td className={cn(td, "text-right tabular-nums")}>{n(r.key_presses)}{r.keys_purged && <span className="text-muted" title="from the kept 30-second summaries">*</span>}</td>
              <td className={cn(td, "text-right tabular-nums")}>{mins(r.active_windows * 30)}</td>
              <td className={cn(td, "text-right tabular-nums")}>{ms(r.h_key_gap_ms)}</td>
              <td className={cn(td, "text-right tabular-nums")}>{ms(r.h_hold_ms)}</td>
              <td className={cn(td, "text-right tabular-nums")}>{typeof r.h_pauses_per_100 === "number" ? r.h_pauses_per_100.toFixed(1) : "—"}</td>
              <td className={cn(td, "text-right tabular-nums")} title={`${r.pastes_outside} from outside, ${r.pastes_inside} inside Scribelab, ${r.pastes_blocked} blocked`}>
                {r.pastes_outside + r.pastes_inside}{r.pastes_blocked > 0 && <span className="text-warn"> +{r.pastes_blocked} blocked</span>}
              </td>
              <td className={cn(td, "text-right tabular-nums")}>{r.runs}{r.run_errors > 0 && <span className="text-muted"> ({r.run_errors} err)</span>}</td>
              <td className={cn(td, "text-right tabular-nums")}>{r.left_window}</td>
              <td className={cn(td, "text-muted")}>{r.split}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function fmt(v: unknown, c: Column, windowS: number): string {
  if (v === null || v === undefined || v === "") return "—";
  switch (c.kind) {
    case "time": return when(v as number);
    case "bool": return v ? "yes" : "no";
    case "dur": return mins(v as number);
    case "win": return mins((v as number) * windowS);
    case "num": { const x = v as number; return Math.abs(x) >= 100 ? Math.round(x).toLocaleString("en-US") : x.toFixed(Math.abs(x) >= 10 ? 1 : 2); }
    case "int": return n(v as number);
    default: return String(v);
  }
}

function FullTable({ rows, cols, shown, windowS, onOpen }: { rows: Row[]; cols: Column[]; shown: number; windowS: number; onOpen: (r: Row) => void }) {
  const list = useMemo(() => [...rows].sort((a, b) => b.started_at - a.started_at).slice(0, shown), [rows, shown]);
  const groups: { name: string; span: number }[] = [];
  for (const c of cols) {
    const g = groups.at(-1);
    if (g && g.name === c.group) g.span += 1; else groups.push({ name: c.group, span: 1 });
  }
  const firstOf = new Set(cols.filter((c, i) => i > 0 && cols[i - 1].group !== c.group).map((c) => c.key));
  const right = (c: Column) => !["text", "time", "bool"].includes(c.kind);
  return (
    <div className="max-h-[75vh] overflow-auto rounded-xl border border-border">
      <table className="text-xs">
        <thead className="sticky top-0 z-10 bg-bg">
          <tr className="border-b border-border">
            {groups.map((g) => <th key={g.name} colSpan={g.span} className="border-l border-border px-2 py-1.5 text-left font-semibold first:border-l-0">{g.name}</th>)}
          </tr>
          <tr className="border-b border-border">
            {cols.map((c) => (
              <th key={c.key} title={c.about || undefined}
                className={cn("px-2 py-1.5 font-medium text-muted whitespace-nowrap", right(c) ? "text-right" : "text-left", firstOf.has(c.key) && "border-l border-border")}>{c.label}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {list.map((r) => (
            <tr key={r.id} className="cursor-pointer hover:bg-surface-2/50" onClick={() => onOpen(r)}>
              {cols.map((c) => (
                <td key={c.key} className={cn("px-2 py-1.5 whitespace-nowrap", right(c) && "text-right tabular-nums",
                  c.key === "student_id" && "font-mono", firstOf.has(c.key) && "border-l border-border",
                  (c.key === "lab" || c.key === "question") && "max-w-[200px] truncate")}>{fmt(r[c.key], c, windowS)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const DICT: [string, string, string, string][] = [
  ["Event", "key", "Each key press and release in the editor: down or up, which key (layout-independent code), key class (letter, digit, space, punctuation, backspace…), auto-repeat and modifiers, time in ms. The character itself is not stored with the key.", "Typing rhythm and key-pair timing"],
  ["Event", "edit", "Each change to the code: how it happened (typed, pasted, pasted from inside Scribelab, autocomplete, delete, undo…), where, and the text inserted.", "Way of working; code replay"],
  ["Event", "clipboard", "Copy, cut, paste or drop: length, lines, and whether an outside paste was blocked.", "Copying signs"],
  ["Event", "run", "The student ran the program: exit code, time taken, error type.", "Way of working"],
  ["Event", "focus", "The editor, window or tab lost or got focus; moving between questions in a lab.", "Looking away before a paste"],
  ["Event", "snapshot", "The whole code at the start, every 30 s if it changed, before each run and at the end.", "Checks that the replay is exact"],
  ["Event", "cursor", "Clicks and arrow-key moves that are not edits (at most one per 100 ms).", "Replay"],
  ["Window (30 s)", "typing rhythm", "Median and spread of the time between keys, median hold time.", "Identity channel"],
  ["Window (30 s)", "key-pair timing", "Time for the student's frequent two-key pairs, compared with their own earlier typing.", "Pairs channel"],
  ["Window (30 s)", "way of working", "Deletions and long pauses per 100 keys, edits inside existing code (build order), share of pasted text.", "Process channel"],
  ["Window (30 s)", "active", `A window with at least 20 code key presses. Only active windows are scored.`, "Active typing time"],
  ["Session", "student, lab, question", "Who, which lab or competition, which question and language.", "Baselines; splicing two real sessions on the same question"],
  ["Session", "device", "Browser, operating system and screen, used only to tell a lab PC from an own laptop or a phone.", "Device change (RQ3), fairness (RQ4)"],
  ["Session", "baseline and flags", "The student's earliest active typing forms their baseline; later windows are compared with it and a CUSUM per channel raises review moments.", "Review timeline"],
];

function Dictionary() {
  return (
    <div className="overflow-x-auto rounded-xl border border-border">
      <table className="w-full text-sm">
        <thead className="border-b border-border"><tr>
          {["Level", "Field", "What it holds", "Used for"].map((h) => <th key={h} className="px-3 py-2 text-left font-medium text-muted">{h}</th>)}
        </tr></thead>
        <tbody className="divide-y divide-border">
          {DICT.map(([lvl, f, what, use]) => (
            <tr key={lvl + f}><td className="px-3 py-2 align-top text-muted whitespace-nowrap">{lvl}</td><td className="px-3 py-2 align-top font-mono text-xs whitespace-nowrap">{f}</td>
              <td className="px-3 py-2 align-top">{what}</td><td className="px-3 py-2 align-top text-muted">{use}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const EVAL: [string, string, string, string, string, string][] = [
  ["Development part (cross-fitted)", "Calibrated thresholds", "0.22", "31%", "10.0", "90 real sessions, 27.7 h, 45 spliced takeovers"],
  ["Development part (cross-fitted)", "Live-site thresholds", "1.59", "64%", "7.5", "same"],
  ["Held-out test (scored once)", "Calibrated thresholds", "0.15", "25%", "19.5", "21 sessions, 6.5 h, 4 spliced takeovers"],
  ["Held-out test (scored once)", "Live-site thresholds", "1.23", "75%", "12.0", "same"],
];

function Evaluation() {
  return (
    <>
      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full text-sm">
          <thead className="border-b border-border"><tr>
            {["Data", "Detector setting", "False alarms per typing hour", "Takeovers caught", "Median delay (min)", "Based on"].map((h) =>
              <th key={h} className="px-3 py-2 text-left font-medium text-muted">{h}</th>)}
          </tr></thead>
          <tbody className="divide-y divide-border">
            {EVAL.map((r) => <tr key={r[0] + r[1]}>{r.map((c, i) => <td key={i} className={cn("px-3 py-2", i >= 2 && i <= 4 && "tabular-nums")}>{c}</td>)}</tr>)}
          </tbody>
        </table>
      </div>
      <p className="mt-2 max-w-4xl text-sm text-muted">The held-out test is small, so its numbers are wide; data collection continues to May 2027 and the test is rerun then.
        The live site keeps the higher-recall thresholds because every flag only starts a conversation.</p>
    </>
  );
}
