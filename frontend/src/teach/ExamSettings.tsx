// Exam mode settings for one lab, competition or Sandbox Lab (backend exams.py,
// docs/exam-mode.md). Shown in the lab editors; the board link opens #/teach/labs/<id>/exam.

import { useEffect, useState } from "react";
import { ExternalLink, Lock } from "lucide-react";
import { AuthError } from "../review/api";
import { href } from "../routes";
import { Button, Card, Checkbox, Input, Spinner, cn } from "../ui";
import { examConfig, saveExamConfig, type ExamConfig, type ExamSettings as Settings } from "../exam/api";

const TOGGLES: { key: keyof Settings; label: string; hint: string }[] = [
  { key: "single_display", label: "One display only", hint: "A second monitor or projector must be unplugged before the start." },
  { key: "block_vm", label: "No virtual machines", hint: "Refuse to start inside VirtualBox, VMware, Hyper-V guests and the like." },
  { key: "block_remote", label: "No remote sessions", hint: "Refuse to start in a Remote Desktop, SSH or screen-sharing session." },
  { key: "capture_protection", label: "Hide the exam from screen capture", hint: "Screen shares and screenshots show a black window (Windows, macOS)." },
  { key: "exam_clipboard", label: "Exam clipboard", hint: "Nothing copied outside comes in, nothing copied in the exam goes out. In-editor copy and paste still work." },
  { key: "key_guard", label: "Block the Windows key and Alt+Tab (experimental)", hint: "Windows only. A small script the app starts; some antivirus tools stop it, which is then recorded." },
];

export function ExamSettingsCard({ labId, onAuthLost, className }: { labId: string; onAuthLost: () => void; className?: string }) {
  const [cfg, setCfg] = useState<ExamConfig | null>(null);
  const [draft, setDraft] = useState<{ enabled: boolean; settings: Settings } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    examConfig(labId).then((c) => { setCfg(c); setDraft({ enabled: c.enabled, settings: c.settings }); },
      (e) => (e instanceof AuthError ? onAuthLost() : setError(e.message)));
  }, [labId, onAuthLost]);

  if (!cfg || !draft) return <Card className={cn("p-5 text-sm text-muted", className)}>{error || <Spinner />}</Card>;
  const s = draft.settings;
  const set = (patch: Partial<Settings>) => { setSaved(false); setDraft({ ...draft, settings: { ...s, ...patch } }); };
  const dirty = JSON.stringify(draft) !== JSON.stringify({ enabled: cfg.enabled, settings: cfg.settings });

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      const c = await saveExamConfig(labId, draft.enabled, draft.settings);
      setCfg(c);
      setDraft({ enabled: c.enabled, settings: c.settings });
      setSaved(true);
    } catch (e) {
      if (e instanceof AuthError) onAuthLost(); else setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className={cn("p-5", className)}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex gap-3">
          <Lock className="mt-0.5 size-4 shrink-0 text-danger" />
          <div>
            <h3 className="text-sm font-semibold text-text">Exam mode</h3>
            <p className="mt-0.5 max-w-xl text-[13px] text-muted">
              Students can open it only in the desktop app, which locks the screen until they hand in, checks the computer first and
              reports anything unusual to the exam board. No webcam, no screen recording. Anything it notices is for a conversation,
              never an automatic penalty.
            </p>
          </div>
        </div>
        <label className="flex cursor-pointer items-center gap-2 text-sm font-medium text-text">
          <Checkbox checked={draft.enabled} onChange={(e) => { setSaved(false); setDraft({ ...draft, enabled: e.target.checked }); }} />
          On
        </label>
      </div>

      {draft.enabled && (
        <div className="mt-4 grid gap-4 border-t border-border pt-4">
          <label className="grid gap-1 text-sm">
            <span className="font-medium text-text">Start code <span className="font-normal text-faint">(optional)</span></span>
            <span className="text-[13px] text-muted">Say it in the room when everyone is seated, so no one starts from home.</span>
            <Input value={s.start_code} maxLength={32} placeholder="e.g. Q7X2" className="max-w-48 font-mono tracking-widest"
              onChange={(e) => set({ start_code: e.target.value.toUpperCase() })} />
          </label>

          <div className="grid gap-2 sm:grid-cols-2">
            {TOGGLES.map((t) => (
              <label key={t.key} className="flex cursor-pointer gap-2.5 text-sm">
                <Checkbox checked={Boolean(s[t.key])} onChange={(e) => set({ [t.key]: e.target.checked } as Partial<Settings>)} />
                <span><span className="text-text">{t.label}</span><span className="block text-[13px] text-muted">{t.hint}</span></span>
              </label>
            ))}
          </div>

          <div className="text-sm">
            <p className="font-medium text-text">Apps that must be closed</p>
            <div className="mt-1.5 grid gap-2 sm:grid-cols-2">
              {Object.entries(cfg.categories).map(([cat, label]) => (
                <label key={cat} className="flex cursor-pointer gap-2.5">
                  <Checkbox checked={s.block_apps.includes(cat)}
                    onChange={(e) => set({ block_apps: e.target.checked ? [...s.block_apps, cat] : s.block_apps.filter((c) => c !== cat) })} />
                  <span><span className="text-text">{label}</span>
                    <span className="block text-[13px] text-muted">{(cfg.apps[cat] ?? []).slice(0, 6).join(", ")}{(cfg.apps[cat] ?? []).length > 6 ? "…" : ""}</span></span>
                </label>
              ))}
            </div>
            <p className="mt-1.5 text-[13px] text-muted">Apps in an unticked group may run, but opening one during the exam is still noted.</p>
          </div>

          <div className="text-sm">
            <p className="font-medium text-text">If a student leaves or the app crashes</p>
            <div className="mt-1.5 flex flex-wrap gap-4">
              {(["auto", "teacher"] as const).map((v) => (
                <label key={v} className="flex cursor-pointer items-center gap-2">
                  <input type="radio" name={`reentry-${labId}`} checked={s.reentry === v} onChange={() => set({ reentry: v })} className="accent-[var(--cta)]" />
                  <span className="text-text">{v === "auto" ? "They can go straight back in (noted)" : "You let them back in from the exam board"}</span>
                </label>
              ))}
            </div>
          </div>
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button size="sm" variant="primary" disabled={!dirty || busy} onClick={() => void save()}>{busy && <Spinner className="size-3.5" />}Save exam settings</Button>
        {saved && !dirty && <span className="text-[13px] text-success">Saved</span>}
        {error && <span className="text-[13px] text-danger">{error}</span>}
        {cfg.enabled && (
          <a href={href.exam(labId)} className="ml-auto inline-flex items-center gap-1.5 text-[13px] font-medium text-accent hover:underline">
            Open the exam board <ExternalLink className="size-3.5" />
          </a>
        )}
      </div>
    </Card>
  );
}
