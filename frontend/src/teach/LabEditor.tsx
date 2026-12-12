import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { ExamSettingsCard } from "./ExamSettings";
import { useQuestionText, type LivePrompt } from "../questionText";
import { AnimatePresence, LayoutGroup, motion } from "motion/react";
import {
  ArrowDown, ArrowUp, Check, CheckCircle2, CircleDashed, Code2, FlaskConical, Globe, Pencil, Plus, Radio, Trash2,
  Trophy, UserPlus,
} from "lucide-react";
import { Badge, Button, Card, Checkbox, Dialog, EmptyState, Field, Input, Page, Spinner, TextArea, cn, pop, spring } from "../ui";
import { authConfig } from "../auth";
import { AuthError, get, send } from "../review/api";
import { Skeleton } from "../review/bits";
import { CompetitionPanel } from "../compete/CompetitionPanel";
import {
  ANY_LANGUAGE, LANGUAGES, parseIds, questionLanguages, STATUS, type GradeResult, type LabLanguage, type Language, type LabDetail, type LabStatus,
  type Question, type QuestionFields, type Variants,
} from "./api";
import { LanguageBadge, LanguagePills, LanguageSelect, SourceBadge, TestsEditor, TryAnswer } from "./bits";
import { SourcePicker } from "./SourcePicker";
import { href } from "../routes";
import { AttendancePage, ClassGroupsCard, PerformingDialog, SittingBar } from "./Attendance";
import type { LabClasses, RollCallSubject } from "./attendanceApi";

type SentDay = { day?: string; error?: string; results?: { label: string; present: number; total: number; error: string | null }[] };

const BLANK: QuestionFields = { title: "", prompt: "", starter_code: "", sample_input: "", tests: [] };

/** #/teach/labs/<id>: edit one lab's questions, roster and status, and watch progress.
 * #/teach/labs/<id>/attendance (view "attendance"): its attendance for Roll Call. */
export function LabEditor({ id, view, onAuthLost }: { id: string; view?: "attendance"; onAuthLost: () => void }) {
  const [lab, setLab] = useState<LabDetail | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<string | null>(null); // question id, "new", or "pick" (from a platform)
  const [notes, setNotes] = useState<string[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const fail = useCallback((e: unknown) => {
    if (e instanceof AuthError) onAuthLost();
    else setError((e as Error).message);
  }, [onAuthLost]);

  useEffect(() => { get<LabDetail>(`/api/teach/labs/${id}`).then(setLab, fail); }, [id, fail]);

  /** Every write returns the whole lab, so the screen never drifts from the server. */
  const write = useCallback(async (method: string, path: string, body?: unknown) => {
    setError("");
    try {
      const next = await send<LabDetail & { imported?: string; notes?: string[] }>(method, path, body);
      setLab(next);
      return next;
    } catch (e) {
      fail(e);
      return null;
    }
  }, [fail]);

  // sittings: which attached class groups are performing while the lab is open
  const [sittings, setSittings] = useState<LabClasses | null>(null);
  const [picking, setPicking] = useState<"open" | "switch" | null>(null);
  const loadSittings = useCallback(() => get<LabClasses>(`/api/teach/labs/${lab?.id}/classes`).then(setSittings, () => setSittings(null)), [lab?.id]);
  useEffect(() => { if (lab?.id) void loadSittings(); }, [lab?.id, lab?.status, loadSittings]);
  const patchStatus = async (body: { status?: LabStatus; performing?: string[] }) => {
    if (!lab) return;
    const next = await write("PATCH", `/api/teach/labs/${lab.id}`, body) as (LabDetail & { attendance_sent?: SentDay[] }) | null;
    const sent = next?.attendance_sent ?? [];
    const results = sent.flatMap((d) => d.results ?? []).filter((x) => !(x as { skipped?: boolean }).skipped);
    const failed = results.filter((x) => x.error).length + sent.filter((d) => d.error).length;
    const what = body.status === "closed" ? "Lab closed" : "Sitting ended";
    if (sent.length) setNotes([failed ? `${what}, but attendance for ${failed} class group${failed === 1 ? "" : "s"} could not be sent to Roll Call. Open Attendance to retry.`
      : `${what}. Attendance sent to Roll Call: ${results.map((x) => `${x.label} ${x.present}/${x.total}`).join(",")}.`]);
    void loadSittings();
  };

  if (!lab) {
    return (
      <Page wide>
        {error ? <Card className="p-6 text-sm text-danger">{error}</Card> : <Skeleton className="h-40 w-full rounded-xl" />}
      </Page>
    );
  }

  if (view === "attendance") return <AttendancePage lab={lab} onAuthLost={onAuthLost} />;

  const move = (i: number, d: -1 | 1) => {
    const ids = lab.questions.map((q) => q.id);
    [ids[i], ids[i + d]] = [ids[i + d], ids[i]];
    void write("PUT", `/api/teach/labs/${lab.id}/order`, { question_ids: ids });
  };

  return (
    <Page wide>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <LabHeading lab={lab} onSave={(f) => write("PATCH", `/api/teach/labs/${lab.id}`, f)} />
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {lab.kind === "competition" && (
            <Button size="sm" onClick={() => { location.hash = href.board(lab.id); }}><Trophy className="size-3.5 text-gold" /> Leaderboard</Button>
          )}
          {lab.status === "open" && (
            <Button size="sm" onClick={() => { location.hash = href.liveLab(lab.id); }}><Radio className="size-3.5 text-success" /> Watch live</Button>
          )}
          <StatusSwitch value={lab.status} disabled={!lab.questions.length}
            onChange={async (status) => {
              if (status === "open") {
                // a lab with class groups asks which group is performing first
                const info = await get<LabClasses>(`/api/teach/labs/${lab.id}/classes`).catch(() => null);
                setSittings(info);
                if (info && info.classes.length) { setPicking("open"); return; }
              }
              await patchStatus({ status });
            }} />
          <Button variant="ghost" size="icon" aria-label="Delete lab" onClick={() => setConfirmDelete(true)}
            title={lab.n_sessions ? "Students have recorded work here; close the lab instead" : "Delete lab"} disabled={lab.n_sessions > 0}>
            <Trash2 className="size-4" />
          </Button>
        </div>
      </div>

      {lab.status === "open" && <SittingBar lab={lab} info={sittings} onSwitch={() => setPicking("switch")} />}
      <PerformingDialog open={!!picking} switching={picking === "switch"} groups={sittings?.classes ?? []}
        current={sittings?.current?.class_ids} onClose={() => setPicking(null)}
        onConfirm={async (ids) => {
          await patchStatus(picking === "switch" ? { performing: ids } : { status: "open", performing: ids });
          setPicking(null);
        }} />

      <AnimatePresence>
        {error && (
          <motion.p key={error} initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }}
            className="mb-4 overflow-hidden rounded-lg border border-danger/40 px-3 py-2 text-sm text-danger" role="alert">{error}</motion.p>
        )}
      </AnimatePresence>

      <div className="grid items-start gap-x-8 gap-y-8 lg:grid-cols-[minmax(0,1fr)_380px]">
        <section className="min-w-0">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[15px] font-semibold text-text">
              Questions <span className="ml-1 text-sm font-normal tabular-nums text-muted">{lab.questions.length}</span>
            </h2>
            <div className="flex gap-2">
              <Button size="sm" onClick={() => setEditing("pick")} disabled={editing === "pick"}>
                <Globe className="size-3.5" /> From a platform
              </Button>
              <Button size="sm" onClick={() => setEditing("new")} disabled={editing === "new"}>
                <Plus className="size-3.5" /> Add question
              </Button>
            </div>
          </div>

          <AnimatePresence>
            {notes.length > 0 && (
              <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }}
                className="mb-3 overflow-hidden rounded-lg border border-warn/40 px-3 py-2 text-xs text-warn" role="status">
                {notes.map((n) => <p key={n}>{n}</p>)}
                <button className="mt-1 font-medium underline" onClick={() => setNotes([])}>Dismiss</button>
              </motion.div>
            )}
          </AnimatePresence>

          <LayoutGroup>
            <motion.ol layout className={cn("divide-y divide-border overflow-hidden rounded-xl border border-border shadow-sm", !lab.questions.length && editing === null && "hidden")}>
              <AnimatePresence initial={false}>
                {lab.questions.map((q, i) => (
                  <motion.li key={q.id} layout transition={spring} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.15 } }}>
                    {editing === q.id ? (
                      <QuestionForm index={i} initial={q} harness={q.harness} livePrompt={!!q.source?.live_prompt} onCancel={() => setEditing(null)}
                        anyLanguage={lab.language === "any"}
                        onTry={(code, language) => send<GradeResult>("POST", `/api/teach/questions/${q.id}/check`, { code, language })}
                        onSave={async (f) => { if (await write("PATCH", `/api/teach/questions/${q.id}`, f)) setEditing(null); }}
                        onDelete={q.n_sessions ? undefined : async () => { if (await write("DELETE", `/api/teach/questions/${q.id}`)) setEditing(null); }} />
                    ) : (
                      <QuestionCard q={q} index={i} first={i === 0} last={i === lab.questions.length - 1} anyLanguage={lab.language === "any"}
                        onEdit={() => setEditing(q.id)} onMove={(d) => move(i, d)} />
                    )}
                  </motion.li>
                ))}
                {editing === "pick" && (
                  <motion.li key="pick" layout variants={pop} initial="initial" animate="animate" exit="exit">
                    <SourcePicker language={lab.language === "any" ? "python" : lab.language} anyLanguage={lab.language === "any"} onClose={() => setEditing(null)} onAuthLost={onAuthLost}
                      onImport={async (provider, ref) => {
                        const next = await write("POST", `/api/teach/labs/${lab.id}/import`, { provider, ref });
                        if (next) { setEditing(null); setNotes(next.notes ?? []); }
                        return !!next;
                      }}
                      onLink={async (provider, url, title) => {
                        const next = await write("POST", `/api/teach/labs/${lab.id}/link`, { provider, url, title });
                        if (next?.imported) setEditing(next.imported); // straight on to writing the prompt
                        return !!next;
                      }} />
                  </motion.li>
                )}
                {editing === "new" && (
                  <motion.li key="new" layout variants={pop} initial="initial" animate="animate" exit="exit">
                    <QuestionForm index={lab.questions.length} initial={BLANK} onCancel={() => setEditing(null)} anyLanguage={lab.language === "any"}
                      onSave={async (f) => { if (await write("POST", `/api/teach/labs/${lab.id}/questions`, f)) setEditing(null); }} />
                  </motion.li>
                )}
              </AnimatePresence>
            </motion.ol>
          </LayoutGroup>

          {lab.questions.length === 0 && editing === null && (
            <EmptyState icon={Code2} title="Add the first question"
              action={<>
                <Button size="sm" className="mr-2" onClick={() => setEditing("pick")}><Globe className="size-3.5" /> From a platform</Button>
                <Button variant="primary" size="sm" onClick={() => setEditing("new")}><Plus className="size-3.5" /> Add question</Button>
              </>}>
              Write your own (a prompt, optional starter code, a sample input and optional tests), or pick one from a platform.
            </EmptyState>
          )}

          <div className="mt-8"><Progress lab={lab} /></div>
        </section>

        <aside className="grid gap-4 lg:sticky lg:top-20">
          {lab.kind === "competition" && (
            <CompetitionPanel labId={lab.id} version={lab} onAuthLost={onAuthLost}
              onChanged={() => void get<LabDetail>(`/api/teach/labs/${id}`).then(setLab, fail)} />
          )}
          <Settings lab={lab} onSave={(f) => write("PATCH", `/api/teach/labs/${lab.id}`, f)} />
          <ExamSettingsCard labId={lab.id} onAuthLost={onAuthLost} />
          <Assign lab={lab} onSave={(student_ids, everyone) => write("PUT", `/api/teach/labs/${lab.id}/roster`, { student_ids, everyone })} onAuthLost={onAuthLost} />
          <ClassGroupsCard lab={lab} onAuthLost={onAuthLost} onRosterChanged={() => void get<LabDetail>(`/api/teach/labs/${id}`).then(setLab, fail)} />
          <Teachers lab={lab} onSave={(body) => write("PUT", `/api/teach/labs/${lab.id}/teachers`, body)} />
        </aside>
      </div>

      <Dialog open={confirmDelete} onClose={() => setConfirmDelete(false)} icon={<Trash2 className="size-5" />}
        title="Delete this lab?" description="Its questions and roster go too. No student has recorded anything here yet, so nothing else is lost."
        actions={<>
          <Button onClick={() => setConfirmDelete(false)} data-autofocus>Keep</Button>
          <Button variant="danger" onClick={async () => { if (await write("DELETE", `/api/teach/labs/${lab.id}`)) location.hash = href.labs; }}>Delete</Button>
        </>} />
    </Page>
  );
}

function LabHeading({ lab, onSave }: { lab: LabDetail; onSave: (f: { title?: string; description?: string }) => Promise<unknown> }) {
  const [title, setTitle] = useState(lab.title);
  const [description, setDescription] = useState(lab.description);
  const [saved, setSaved] = useState(false);
  useEffect(() => { setTitle(lab.title); setDescription(lab.description); }, [lab.title, lab.description]);

  const commit = async () => {
    const f: { title?: string; description?: string } = {};
    if (title.trim() && title.trim() !== lab.title) f.title = title.trim();
    if (description !== lab.description) f.description = description;
    if (!Object.keys(f).length) return setTitle(lab.title);
    if (await onSave(f)) { setSaved(true); window.setTimeout(() => setSaved(false), 1400); }
  };

  return (
    <div className="min-w-[min(100%,18rem)] max-w-3xl flex-1">
      <div className="flex items-center gap-3">
        <input value={title} onChange={(e) => setTitle(e.target.value)} onBlur={() => void commit()} maxLength={120}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} aria-label="Lab title"
          className="-mx-2 min-w-0 flex-1 rounded-lg bg-transparent px-2 py-0.5 text-[22px] font-semibold leading-tight tracking-[-0.015em] text-text border border-transparent outline-none transition-[border-color,transform,box-shadow] duration-150 hover:border-border-strong focus:ring-4 focus:ring-accent/15" />
        <AnimatePresence>
          {saved && (
            <motion.span initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }}
              className="inline-flex items-center gap-1 text-xs font-medium text-success"><Check className="size-3.5" /> Saved</motion.span>
          )}
        </AnimatePresence>
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-[13px] text-muted">
        <Badge tone={lab.status === "open" ? "success" : lab.status === "closed" ? "warn" : "neutral"} className="h-5 px-2 text-[11px]">{STATUS[lab.status].label}</Badge>
        {lab.kind === "competition" && <Badge tone="accent" className="h-5 px-2 text-[11px]"><Trophy className="size-3" /> Competition</Badge>}
        <LanguageBadge language={lab.language} />
        {lab.subject && <span>{lab.subject}</span>}
        <span className="text-faint">·</span>
        <span className="tabular-nums">{lab.questions.length} {lab.questions.length === 1 ? "question" : "questions"}</span>
        <span className="text-faint">·</span>
        <span className="tabular-nums">{lab.everyone ? "Everyone assigned" : `${lab.roster.length} assigned`}</span>
        {lab.n_sessions > 0 && <><span className="text-faint">·</span><span className="tabular-nums">{lab.n_sessions} {lab.n_sessions === 1 ? "session" : "sessions"}</span></>}
      </div>
      <textarea value={description} onChange={(e) => setDescription(e.target.value)} onBlur={() => void commit()} rows={1} maxLength={4000}
        placeholder="Add instructions for students" aria-label="Instructions for students"
        className="-mx-2 mt-2 block w-full max-w-3xl resize-none rounded-lg bg-transparent px-2 py-1 text-sm text-muted outline-none [field-sizing:content] placeholder:text-faint focus:ring-4 focus:ring-accent/15" />
    </div>
  );
}

function StatusSwitch({ value, onChange, disabled }: { value: LabStatus; onChange: (s: LabStatus) => void; disabled: boolean }) {
  return (
    <LayoutGroup id="lab-status">
      <div className="flex rounded-lg border border-border p-0.5 shadow-sm" role="radiogroup" aria-label="Lab status">
        {(Object.keys(STATUS) as LabStatus[]).map((s) => {
          const off = disabled && s === "open";
          return (
            <button key={s} role="radio" aria-checked={value === s} disabled={off} title={off ? "Add a question first" : STATUS[s].about}
              onClick={() => value !== s && onChange(s)}
              className={cn("relative h-8 rounded-md px-3 text-[13px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45",
                value === s ? (s === "open" ? "text-success" : "text-text") : "text-muted hover:text-text")}>
              {value === s && (
                <motion.span layoutId="status-pill" transition={spring}
                  className={cn("absolute inset-0 rounded-md", s === "open" ? "border border-success/40" : "border border-border-strong")} />
              )}
              <span className="relative flex items-center gap-1.5">
                {s === "open" && <span className={cn("size-1.5 rounded-full", value === "open" ? "bg-success" : "bg-faint")} />}
                {STATUS[s].label}
              </span>
            </button>
          );
        })}
      </div>
    </LayoutGroup>
  );
}

function QuestionCard({ q, index, first, last, onEdit, onMove, anyLanguage }: {
  q: Question; index: number; first: boolean; last: boolean; onEdit: () => void; onMove: (d: -1 | 1) => void; anyLanguage?: boolean;
}) {
  const langs = anyLanguage ? questionLanguages(q) : [];
  const starter = anyLanguage ? Object.values(q.variants).find((v) => v?.starter_code)?.starter_code ?? "" : q.starter_code;
  return (
    <div className="group flex gap-4 px-4 py-3.5 border-l-2 border-transparent transition-[border-color,transform,box-shadow] duration-150 hover:border-border-strong">
      <span className="grid size-7 shrink-0 place-items-center rounded-md border border-cta/40 text-xs font-semibold tabular-nums text-accent">{index + 1}</span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <strong className="text-[15px] font-semibold text-text">{q.title}</strong>
          {starter && <Badge className="h-5 px-2 text-[11px]">Starter code</Badge>}
          {anyLanguage && (
            <Badge className="h-5 gap-1 px-2 text-[11px]">
              {langs.length === Object.keys(LANGUAGES).length ? "All 5 languages" : `Only ${langs.map((l) => LANGUAGES[l].label).join(",")}`}
            </Badge>
          )}
          {q.tests.length > 0 && (
            <Badge tone="accent" className="h-5 gap-1 px-2 text-[11px]"><FlaskConical className="size-3" />{q.tests.length} test{q.tests.length === 1 ? "" : "s"}</Badge>
          )}
          <SourceBadge source={q.source} />
          {q.n_sessions > 0 && <Badge tone="accent" className="h-5 px-2 text-[11px]">{q.n_sessions} session{q.n_sessions === 1 ? "" : "s"}</Badge>}
        </div>
        <p className="mt-1 line-clamp-2 whitespace-pre-line text-[13px] leading-relaxed text-muted">
          {q.prompt || (q.source?.live_prompt ? "Problem text loads live from the dataset when students open it"
            : q.source?.linked_only ? "Linked question: write the prompt in your own words" : "No prompt yet")}
        </p>
        {!q.prompt && q.source?.live_prompt && <LiveTextCheck live={q.source.live_prompt} />}
        {starter && (
          <pre className="mt-2.5 max-h-20 overflow-hidden rounded-lg border border-border bg-surface-2 px-3 py-2 font-mono text-[11.5px] leading-relaxed text-muted [mask-image:linear-gradient(to_bottom,black_60%,transparent)]">{starter}</pre>
        )}
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1 opacity-70 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
        <Button size="sm" onClick={onEdit}><Pencil className="size-3.5" /> Edit</Button>
        <div className="flex">
          <Button variant="ghost" size="icon" disabled={first} onClick={() => onMove(-1)} aria-label="Move up"><ArrowUp className="size-3.5" /></Button>
          <Button variant="ghost" size="icon" disabled={last} onClick={() => onMove(1)} aria-label="Move down"><ArrowDown className="size-3.5" /></Button>
        </div>
      </div>
    </div>
  );
}

/** Tab in the starter-code box indents (four spaces) instead of leaving the field. */
/** Warn before class when a question's live text can't be loaded from here (students would see only a link). */
function LiveTextCheck({ live }: { live: LivePrompt }) {
  const { status } = useQuestionText("", live);
  if (status !== "failed") return null;
  return (
    <p className="mt-2 rounded-lg border border-warn/40 px-3 py-2 text-xs text-warn" role="status">
      The problem text can't be loaded right now, so students would see only a link to the original. Write the prompt in
      your own words (Edit) to be safe.
    </p>
  );
}

function indentOnTab(e: KeyboardEvent<HTMLTextAreaElement>, set: (v: string) => void) {
  if (e.key !== "Tab" || e.shiftKey) return;
  e.preventDefault();
  const el = e.currentTarget;
  const { selectionStart: a, selectionEnd: b, value } = el;
  set(value.slice(0, a) + "    " + value.slice(b));
  requestAnimationFrame(() => el.setSelectionRange(a + 4, a + 4));
}

function QuestionForm({ index, initial, harness, livePrompt, onSave, onCancel, onDelete, onTry, anyLanguage }: {
  index: number; initial: QuestionFields; harness?: string; livePrompt?: boolean; onSave: (f: QuestionFields) => Promise<void>; onCancel: () => void;
  onDelete?: () => Promise<void>; onTry?: (code: string, language?: Language) => Promise<GradeResult>; anyLanguage?: boolean;
}) {
  const [f, setF] = useState<QuestionFields>({
    title: initial.title, prompt: initial.prompt, starter_code: initial.starter_code, sample_input: initial.sample_input,
    tests: initial.tests, ...(anyLanguage ? { variants: initial.variants ?? {} } : {}),
  });
  // any-language competitions: starter code per language (the test driver, if any, comes from the import and is kept)
  const langs = questionLanguages({ variants: initial.variants });
  const [lang, setLang] = useState<Language>(langs[0]);
  const variants: Variants = f.variants ?? {};
  const starterOf = (l: Language) => variants[l]?.starter_code ?? "";
  const setStarter = (v: string) => setF((p) => ({ ...p, variants: { ...p.variants, [lang]: { harness: p.variants?.[lang]?.harness ?? "", starter_code: v } } }));
  const firstHarness = Object.values(initial.variants ?? {}).find((v) => v?.harness)?.harness;
  const [busy, setBusy] = useState(false);
  const set = (k: Exclude<keyof QuestionFields, "tests">) => (v: string) => setF((p) => ({ ...p, [k]: v }));
  const isNew = !initial.title;

  const save = async () => { setBusy(true); await onSave(f); setBusy(false); };

  return (
    <div className="border-l-2 border-cta/40 p-5">
      <form onSubmit={(e) => { e.preventDefault(); void save(); }} className="grid gap-4">
        <div className="flex items-center gap-3">
          <span className="grid size-7 shrink-0 place-items-center rounded-md border border-cta text-xs font-semibold tabular-nums text-cta">{index + 1}</span>
          <h3 className="text-sm font-semibold text-text">{isNew ? "New question" : "Edit question"}</h3>
        </div>
        <Field label="Title">
          <Input autoFocus required maxLength={120} value={f.title} onChange={(e) => set("title")(e.target.value)} placeholder="Anagram check" />
        </Field>
        <Field label="Prompt" hint={livePrompt
          ? "Optional. Leave empty and students see the original problem text, loaded live (it is never stored here); or write it in your own words."
          : "What the student reads beside the editor."}>
          <TextArea rows={4} value={f.prompt} onChange={(e) => set("prompt")(e.target.value)}
            placeholder={livePrompt ? "Leave empty to show the original text" : "Read two words, one per line. Print YES if they are anagrams of each other, otherwise NO."} />
        </Field>
        <div className="grid gap-4 md:grid-cols-[1.5fr_1fr]">
          {anyLanguage ? (
            <Field label="Starter code" hint={langs.length < Object.keys(LANGUAGES).length
              ? "Students can answer this one only in the languages that have a test driver."
              : "Per language; students see the one for the language they pick. Leave empty for a blank file."}>
              <div className="grid gap-2">
                <LanguagePills value={lang} options={langs} onChange={setLang} marked={new Set(langs.filter((l) => starterOf(l)))} />
                <TextArea rows={6} spellCheck={false} value={starterOf(lang)} onChange={(e) => setStarter(e.target.value)}
                  onKeyDown={(e) => indentOnTab(e, setStarter)} aria-label={`Starter code in ${LANGUAGES[lang].label}`}
                  className="bg-surface-2 font-mono text-[12.5px] leading-relaxed" />
              </div>
            </Field>
          ) : (
          <Field label="Starter code" hint="Opens in the editor. Leave empty for a blank file.">
            <TextArea rows={6} spellCheck={false} value={f.starter_code} onChange={(e) => set("starter_code")(e.target.value)}
              onKeyDown={(e) => indentOnTab(e, set("starter_code"))} placeholder={"a = input()\nb = input()\n"}
              className="bg-surface-2 font-mono text-[12.5px] leading-relaxed" />
          </Field>
          )}
          <Field label="Sample input" hint="Prefilled in the input box.">
            <TextArea rows={6} spellCheck={false} value={f.sample_input} onChange={(e) => set("sample_input")(e.target.value)}
              placeholder={"listen\nsilent"} className="bg-surface-2 font-mono text-[12.5px] leading-relaxed" />
          </Field>
        </div>
        <TestsEditor tests={f.tests} onChange={(tests) => setF((p) => ({ ...p, tests }))} harness={anyLanguage ? firstHarness : harness} />
        {!isNew && onTry && initial.tests.length > 0 && (
          <TryAnswer run={onTry} starter={initial.starter_code} languages={anyLanguage ? langs : undefined} starters={initial.variants} />
        )}
        {!isNew && (
          <p className="text-xs text-faint">Sessions already recorded keep the version of the question the student saw, tests included.</p>
        )}
        <div className="flex items-center gap-2">
          {onDelete && !isNew && (
            <Button variant="ghost" size="sm" className="text-danger hover:text-danger" onClick={() => void onDelete()}>
              <Trash2 className="size-3.5" /> Remove
            </Button>
          )}
          <div className="ml-auto flex gap-2">
            <Button size="sm" onClick={onCancel}>Cancel</Button>
            <Button size="sm" type="submit" variant="primary" disabled={busy || !f.title.trim()}>
              {busy ? <Spinner className="size-3.5" /> : <Check className="size-3.5" />} {isNew ? "Add question" : "Save"}
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}

/** Subject and programming language for the whole lab. */
function Settings({ lab, onSave }: { lab: LabDetail; onSave: (f: { subject?: string; language?: LabLanguage }) => Promise<unknown> }) {
  const [subject, setSubject] = useState(lab.subject);
  const [known, setKnown] = useState<string[]>([]);
  useEffect(() => setSubject(lab.subject), [lab.subject]);
  // suggest Roll Call's subjects (when connected) and the subjects of the teacher's other labs
  useEffect(() => {
    const names = new Set<string>();
    void Promise.allSettled([
      get<RollCallSubject[]>("/api/teach/attendance/subjects").then((xs) => xs.forEach((x) => names.add(x.name))),
      get<{ subject: string }[]>("/api/teach/labs").then((ls) => ls.forEach((l) => l.subject && names.add(l.subject))),
    ]).then(() => setKnown([...names].sort()));
  }, []);
  return (
    <Card className="p-5">
      <h2 className="text-[15px] font-semibold text-text">Basics</h2>
      <div className="mt-3 grid gap-3">
        <Field label="Subject">
          <Input value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={120} placeholder="Data Structures" className="h-9 text-[13px]"
            list="lab-subjects" onBlur={() => subject.trim() !== lab.subject && void onSave({ subject })} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
          <datalist id="lab-subjects">{known.map((n) => <option key={n} value={n} />)}</datalist>
        </Field>
        <Field label="Programming language" hint={`${lab.language === "any"
          ? `${ANY_LANGUAGE.label}: each student picks C, C++, Java, JavaScript or Python per question, and is graded in it.`
          : `Students write and run ${LANGUAGES[lab.language].label} in ${LANGUAGES[lab.language].file}.`}${lab.n_sessions ? " Recorded sessions keep the language they used." : ""}`}>
          <LanguageSelect<LabLanguage> value={lab.language} any={lab.kind === "competition"} onChange={(language) => void onSave({ language })}
            className="[&_select]:h-9 [&_select]:text-[13px]" />
        </Field>
      </div>
    </Card>
  );
}

/** Who teaches this lab. Only they (and admins) see it, its sessions, live view and review. */
function Teachers({ lab, onSave }: {
  lab: LabDetail; onSave: (body: { co_teachers: string[]; owner_email?: string }) => Promise<unknown>;
}) {
  const [draft, setDraft] = useState("");
  const [owner, setOwner] = useState(lab.owner_email ?? "");
  const [google, setGoogle] = useState(false); // dev mode has no teacher accounts, so nothing to share
  useEffect(() => setOwner(lab.owner_email ?? ""), [lab.owner_email]);
  useEffect(() => { void authConfig().then((c) => setGoogle(c.mode === "google")); }, []);
  const canShare = lab.access !== "co_teacher";
  const admin = lab.access === "admin";
  const add = async () => {
    const ids = parseIds(draft);
    if (ids.length && await onSave({ co_teachers: [...lab.co_teachers, ...ids] })) setDraft("");
  };
  if (!google) return null;

  return (
    <Card className="p-5">
      <h2 className="text-[15px] font-semibold text-text">Sharing</h2>
      <p className="mt-1 text-xs text-muted">Only these teachers and admins see this lab, its live view, sessions and review.</p>
      <div className="mt-4 grid gap-1.5 text-[13px]">
        <span className="flex items-center gap-2">
          <span className="w-20 text-xs text-faint">Owner</span>
          {lab.owner_email ? <span className="font-mono text-text">{lab.owner_email}</span>
            : <Badge tone="warn" className="h-5 px-2 text-[11px]">No owner: admins only</Badge>}
        </span>
      </div>
      {admin && (
        <form className="mt-3 flex gap-2" onSubmit={(e) => { e.preventDefault(); void onSave({ co_teachers: lab.co_teachers, owner_email: owner }); }}>
          <Input value={owner} onChange={(e) => setOwner(e.target.value)} placeholder="teacher@college address" aria-label="Owner"
            className="h-9 font-mono text-[13px]" />
          <Button type="submit" size="sm" className="h-9" disabled={owner.trim().toLowerCase() === (lab.owner_email ?? "")}>Hand over</Button>
        </form>
      )}
      <div className="mt-4 flex min-h-8 flex-wrap gap-1.5">
        {lab.co_teachers.map((t) => (
          <button key={t} disabled={!canShare} title={canShare ? "Stop sharing" : undefined}
            onClick={() => void onSave({ co_teachers: lab.co_teachers.filter((x) => x !== t) })}
            className="group inline-flex h-7 items-center gap-1 rounded-full border border-accent/30 border border-cta/40 pl-2.5 pr-1.5 font-mono text-xs text-accent disabled:pr-2.5">
            {t}{canShare && <span className="grid size-4 place-items-center rounded-full text-accent/70 group-hover:text-text">×</span>}
          </button>
        ))}
        {lab.co_teachers.length === 0 && <span className="self-center text-xs text-faint">Not shared with anyone.</span>}
      </div>
      {canShare ? (
        <form onSubmit={(e) => { e.preventDefault(); void add(); }} className="mt-3 flex gap-2">
          <Input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Co-teacher's college address"
            className="h-9 font-mono text-[13px]" aria-label="Share with a co-teacher" />
          <Button type="submit" size="sm" className="h-9" disabled={!parseIds(draft).length}><UserPlus className="size-3.5" /> Share</Button>
        </form>
      ) : (
        <p className="mt-3 text-xs text-faint">Shared with you by the owner, who decides who else can see it.</p>
      )}
    </Card>
  );
}

function Assign({ lab, onSave, onAuthLost }: {
  lab: LabDetail; onSave: (ids: string[], everyone: boolean) => Promise<unknown>; onAuthLost: () => void;
}) {
  const [known, setKnown] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  useEffect(() => {
    get<{ student_id: string }[]>("/api/teach/students").then((s) => setKnown(s.map((x) => x.student_id)))
      .catch((e) => e instanceof AuthError && onAuthLost());
  }, [onAuthLost]);

  const roster = new Set(lab.roster);
  const add = async (ids: string[]) => { if (await onSave([...lab.roster, ...ids], lab.everyone)) setDraft(""); };
  const remove = (id: string) => void onSave(lab.roster.filter((s) => s !== id), lab.everyone);
  const suggestions = known.filter((s) => !roster.has(s));

  return (
    <Card className="p-5">
      <h2 className="text-[15px] font-semibold text-text">Roster</h2>
      <label className="mt-3 flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3">
        <Checkbox checked={lab.everyone} onChange={(e) => void onSave(lab.roster, e.target.checked)} className="mt-0.5" />
        <span>
          <span className="block text-[13px] font-medium text-text">Everyone who signs in</span>
          <span className="block text-xs text-muted">Handy for an open practice lab. Turn off to use the list below.</span>
        </span>
      </label>

      <motion.div animate={{ opacity: lab.everyone ? 0.45 : 1 }} className={cn("mt-4", lab.everyone && "pointer-events-none")} aria-disabled={lab.everyone}>
        <form onSubmit={(e) => { e.preventDefault(); const ids = parseIds(draft); if (ids.length) void add(ids); }} className="flex gap-2">
          <Input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Roll numbers"
            className="h-9 font-mono text-[13px]" aria-label="Add roll numbers" />
          <Button type="submit" size="sm" className="h-9" disabled={!parseIds(draft).length}><UserPlus className="size-3.5" /> Add</Button>
        </form>
        <p className="mt-1.5 text-xs text-faint">Paste a whole class list; commas, spaces and new lines all work.</p>

        <div className="mt-3 flex min-h-8 flex-wrap gap-1.5">
          <AnimatePresence initial={false}>
            {lab.roster.map((s) => (
              <motion.button key={s} layout initial={{ opacity: 0, scale: 0.85 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.85 }}
                transition={spring} onClick={() => remove(s)} title="Remove"
                className="group inline-flex h-7 items-center gap-1 rounded-full border border-accent/30 border border-cta/40 pl-2.5 pr-1.5 font-mono text-xs text-accent">
                {s}<span className="grid size-4 place-items-center rounded-full text-accent/70 group-hover:text-text">×</span>
              </motion.button>
            ))}
          </AnimatePresence>
          {lab.roster.length === 0 && <span className="self-center text-xs text-faint">Nobody assigned yet.</span>}
        </div>

        {suggestions.length > 0 && (
          <div className="mt-4 border-t border-border pt-3">
            <div className="mb-2 flex items-center justify-between">
              <p className="text-xs font-medium text-muted">Students who have signed in</p>
              <button className="text-xs font-medium text-accent hover:underline" onClick={() => void add(suggestions)}>Add all</button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {suggestions.slice(0, 40).map((s) => (
                <button key={s} onClick={() => void add([s])}
                  className="h-7 rounded-full border border-border px-2.5 font-mono text-xs text-muted transition-colors hover:border-accent/40 hover:text-text">
                  + {s}
                </button>
              ))}
            </div>
          </div>
        )}
      </motion.div>
    </Card>
  );
}

function Progress({ lab }: { lab: LabDetail }) {
  const students = useMemo(() => {
    const ids = new Set(lab.everyone ? [] : lab.roster);
    lab.progress.forEach((p) => ids.add(p.student_id));
    return [...ids].sort();
  }, [lab]);
  const cell = useMemo(() => {
    const m = new Map<string, { n: number; submitted: boolean }>();
    lab.progress.forEach((p) => m.set(`${p.student_id}|${p.question_id}`, p));
    return m;
  }, [lab.progress]);

  return (
    <Card className="overflow-hidden">
      <div className="flex items-center justify-between px-5 pb-3 pt-5">
        <h2 className="text-[15px] font-semibold text-text">Progress</h2>
        <a href={href.reviewLab(lab.id)} className="text-xs font-medium text-accent hover:underline">Open review timeline</a>
      </div>
      {students.length === 0 || lab.questions.length === 0 ? (
        <p className="px-5 pb-5 text-xs text-muted">Once students start, you'll see who has started and finished each question.</p>
      ) : (
        <div className="max-h-[360px] overflow-auto border-t border-border">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-bg">
              <tr>
                <th className="px-5 py-2 text-left font-semibold text-faint">Student</th>
                {lab.questions.map((q, i) => (
                  <th key={q.id} title={q.title} className="px-1.5 py-2 text-center font-mono font-semibold text-faint">Q{i + 1}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {students.map((s, si) => (
                <motion.tr key={s} initial={{ opacity: 0 }} animate={{ opacity: 1, transition: { delay: Math.min(si, 15) * 0.02 } }}
                  className="border-t border-border/70">
                  <td className="px-5 py-1.5 font-mono text-text">{s}</td>
                  {lab.questions.map((q) => {
                    const c = cell.get(`${s}|${q.id}`);
                    return (
                      <td key={q.id} className="px-1.5 py-1.5 text-center"
                        title={c ? `${c.n} session${c.n === 1 ? "" : "s"}${c.submitted ? ", finished" : ""}` : "not started"}>
                        {c?.submitted ? <CheckCircle2 className="mx-auto size-4 text-success" />
                          : c ? <CircleDashed className="mx-auto size-4 text-accent" />
                          : <span className="text-faint">·</span>}
                      </td>
                    );
                  })}
                </motion.tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="flex gap-4 border-t border-border px-5 py-2.5 text-[11px] text-faint">
        <span className="flex items-center gap-1"><CheckCircle2 className="size-3 text-success" /> finished</span>
        <span className="flex items-center gap-1"><CircleDashed className="size-3 text-accent" /> started</span>
      </div>
    </Card>
  );
}
