// Always on screen while an exam is locked (Exam mode): says the app is locked and
// whether the server hears it, shows the last thing exam mode noticed, and offers
// "Leave exam". It sits outside the editor and never animates per keystroke
// (ui/README.md, motion rules): text changes only when an incident arrives.

import { useEffect, useState } from "react";
import { DoorOpen, Lock, WifiOff } from "lucide-react";
import { desktop, type ExamState } from "../desktop";
import { Button, Dialog, LiveDot } from "../ui";
import { describe } from "./api";

const SHOWN = new Set(["focus_lost", "display_change", "app_opened", "kiosk_lost", "clipboard_outside", "network_blocked", "remote_session", "key_guard_off"]);

export function ExamBar({ onLeft, onEnded }: {
  /** the student chose to leave early (recorded); the app is unlocked */
  onLeft: () => void;
  /** the server ended the exam (teacher), the app is unlocked */
  onEnded: (reason: string) => void;
}) {
  const [st, setSt] = useState<ExamState | null>(null);
  const [last, setLast] = useState<string>("");
  const [ask, setAsk] = useState(false);

  useEffect(() => {
    if (!desktop?.exam) return;
    void desktop.exam.state().then(setSt);
    const offs = [
      desktop.on("exam.state", setSt),
      desktop.on("exam.incident", (i) => { if (SHOWN.has(i.kind)) setLast(`${describe(i.kind, i.detail ?? {})}. Your teacher can see this.`); }),
      desktop.on("exam.ended", (e) => onEnded(e.reason)),
    ];
    return () => offs.forEach((f) => f());
  }, [onEnded]);

  const online = st?.online ?? true;
  return (
    <>
      <div role="status"
        className="fixed bottom-3 left-3 z-50 flex max-w-[min(42rem,calc(100vw-1.5rem))] items-center gap-3 rounded-full border border-danger/40 bg-surface py-1 pl-3 pr-1 text-xs text-muted shadow-lg">
        <Lock className="size-3.5 shrink-0 text-danger" />
        <strong className="shrink-0 font-semibold text-text">Exam mode</strong>
        {online ? <span className="flex shrink-0 items-center gap-1.5"><LiveDot tone="success" />locked</span>
          : <span className="flex shrink-0 items-center gap-1.5 text-warn"><WifiOff className="size-3.5" />reconnecting, keep working</span>}
        {last && <span className="truncate">{last}</span>}
        <Button size="sm" variant="ghost" className="h-7 shrink-0 rounded-full" onClick={() => setAsk(true)}><DoorOpen className="size-3.5" />Leave exam</Button>
      </div>
      <Dialog open={ask} onClose={() => setAsk(false)} title="Leave the exam now?"
        description="Your work so far is saved. Leaving early is recorded, and depending on the exam you may need your teacher to let you back in. To hand in, use the lab's own Finish or Submit instead."
        icon={<DoorOpen className="size-5 text-danger" />}
        actions={<>
          <Button data-autofocus onClick={() => setAsk(false)}>Stay in the exam</Button>
          <Button variant="danger" onClick={async () => { setAsk(false); await desktop?.exam?.leave("left"); onLeft(); }}>Leave exam</Button>
        </>} />
    </>
  );
}
