import { Suspense, lazy, useEffect, useState } from "react";
import { DesktopBusy, DesktopUpdate } from "./screens/DesktopUpdate";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import { ArrowLeft, Eye } from "lucide-react";
import { setPreviewToken, type Lab, type LearnTrack, type Task } from "./api";
import { authConfig, currentUser, signOut as endGoogleSession, type AuthConfig } from "./auth";
import { newSittingId, startSession, type LiveSession } from "./editor/session";
import { page, spring } from "./ui";
import { Shell, type StudentTab } from "./screens/Shell";
import { Login } from "./screens/Login";
import { Consent } from "./screens/Consent";
import { Tasks } from "./screens/Tasks";
import { Workspace, type SessionSummary } from "./screens/Workspace";
import { Saved } from "./screens/Saved";
import { Arena } from "./compete/Arena";
import { Learn } from "./learn/Learn";
import { SandboxLab } from "./screens/SandboxLab";
import { ExamGate } from "./exam/ExamGate";
import { ExamBar } from "./exam/ExamBar";
import { desktop } from "./desktop";
import { href } from "./routes";

type Screen =
  | { name: "loading" }
  | { name: "login" }
  | { name: "consent"; studentId: string }
  | { name: "tasks"; studentId: string }
  | { name: "arena"; studentId: string; labId: string }
  | { name: "learn"; studentId: string }
  // the student guide (guide/), page by page
  | { name: "guide"; studentId: string; slug?: string }
  // a Sandbox lab in the desktop app (its own instance, files and terminal; screens/SandboxLab.tsx)
  | { name: "sandbox"; studentId: string; labId: string }
  // Exam mode (exam/ExamGate.tsx): desktop only, readiness check, then the app locks and `then` opens
  | { name: "exam"; studentId: string; labId: string; title?: string; then: "lab" | "competition" | "sandbox"; lab?: Lab; start?: number }
  // One practice task or competition question, a whole lab sitting (tasks = its questions),
  // or a learning-lab track (tasks = its lessons; back to the learning lab when done).
  | { name: "session"; studentId: string; tasks: Task[]; start: number; session: LiveSession; sitting?: string; arena?: string; learn?: boolean }
  | { name: "saved"; studentId: string; summary: SessionSummary };

// the guide is loaded on demand, like the teacher area, so the editor bundle stays small
const GuideReader = lazy(() => import("./guide/GuideView").then((m) => ({ default: m.GuideReader })));
const GuideIndex = lazy(() => import("./guide/GuideView").then((m) => ({ default: m.GuideIndex })));

/** The teacher area's dev-mode token (review/api.ts), read here so the student bundle stays small. */
const teacherToken = () => { try { return sessionStorage.getItem("studentide.review.token") ?? ""; } catch { return ""; } };

export function App() {
  const [screen, setScreen] = useState<Screen>({ name: "loading" });
  const [cfg, setCfg] = useState<AuthConfig | null>(null);
  // "View as student" (#/student from the teacher area): a teacher or admin under their own staff id
  const [preview, setPreview] = useState(false);
  // Sandbox Labs ask for consent v3 once, the first time a student opens one (the server enforces it too)
  const [sandboxConsented, setSandboxConsented] = useState(false);
  // the lab whose exam has locked the app (exam/ExamBar.tsx is on screen while set)
  const [examLab, setExamLab] = useState<string | null>(null);
  const signedIn = (studentId: string, consented: boolean, sandbox?: boolean) => {
    setSandboxConsented(!!sandbox);
    setScreen(consented ? { name: "tasks", studentId } : { name: "consent", studentId });
  };
  const signOut = () => {
    if (preview) {
      location.hash = href.labs;
      return;
    }
    if (cfg?.mode === "google") void endGoogleSession();
    setScreen({ name: "login" });
  };

  const openLab = async (studentId: string, lab: Lab, start: number) => {
    const sitting = newSittingId();
    const session = await startSession(studentId, lab.questions[start], sitting);
    setScreen({ name: "session", studentId, tasks: lab.questions, start, session, sitting });
  };

  // Leaving the exam's own screens (hand-in, back to My labs) unlocks the app.
  const inExam = screen.name === "exam" || screen.name === "session" || screen.name === "arena" || screen.name === "sandbox";
  useEffect(() => {
    if (examLab && !inExam) {
      setExamLab(null);
      void desktop?.exam?.leave("finished").catch(() => {});
    }
  }, [examLab, inExam]);
  const examOver = () => { setExamLab(null); setScreen((s) => ("studentId" in s ? { name: "tasks", studentId: s.studentId } : s)); };

  // With Google sign-in the session cookie survives a reload, so pick up where the student was.
  useEffect(() => {
    authConfig().then(async (c) => {
      setCfg(c);
      const me = c.mode === "google" ? await currentUser() : null;
      const wantsPreview = location.hash.startsWith("#/student");
      if (me && me.role === "student") signedIn(me.student_id, me.consented, me.sandbox_consented);
      // staff skip consent: nothing they do here is study data (the server files it as a preview)
      else if (wantsPreview && me) { setPreview(true); setScreen({ name: "tasks", studentId: me.student_id }); }
      else if (wantsPreview && c.mode === "dev" && teacherToken()) {
        setPreviewToken(teacherToken());
        setPreview(true);
        setScreen({ name: "tasks", studentId: "STAFF_PREVIEW" });
      } else setScreen({ name: "login" });
    });
  }, []);

  // the signed-in student's top bar: My labs / Learning lab
  const tabs = (studentId: string, tab?: StudentTab) => ({
    tab,
    onTab: (t: StudentTab) => setScreen(t === "learn" ? { name: "learn", studentId } : t === "guide" ? { name: "guide", studentId } : { name: "tasks", studentId }),
  });

  let content;
  switch (screen.name) {
    case "loading":
      content = <Shell step={0}>{null}</Shell>;
      break;
    case "login":
      content = (
        <Shell step={0}>
          <Login cfg={cfg!} onDone={signedIn} onTeacher={() => { location.hash = href.labs; }} />
        </Shell>
      );
      break;
    case "consent":
      content = (
        <Shell step={1} studentId={screen.studentId} onSignOut={signOut}>
          <Consent studentId={screen.studentId} onDone={() => setScreen({ name: "tasks", studentId: screen.studentId })} />
        </Shell>
      );
      break;
    case "tasks":
      content = (
        <Shell step={2} studentId={screen.studentId} onSignOut={signOut} {...tabs(screen.studentId, "home")}>
          <Tasks
            studentId={screen.studentId}
            onPick={async (task) => {
              const session = await startSession(screen.studentId, task);
              setScreen({ name: "session", studentId: screen.studentId, tasks: [task], start: 0, session });
            }}
            onOpenLab={async (lab: Lab, start: number) => {
              if (lab.exam && !preview) { setScreen({ name: "exam", studentId: screen.studentId, labId: lab.id, title: lab.title, then: "lab", lab, start }); return; }
              await openLab(screen.studentId, lab, start);
            }}
            onCompetition={(labId, exam) => setScreen(exam && !preview
              ? { name: "exam", studentId: screen.studentId, labId, then: "competition" }
              : { name: "arena", studentId: screen.studentId, labId })}
            onLearn={() => setScreen({ name: "learn", studentId: screen.studentId })}
            onSandbox={(labId, exam) => setScreen(exam && !preview
              ? { name: "exam", studentId: screen.studentId, labId, then: "sandbox" }
              : { name: "sandbox", studentId: screen.studentId, labId })}
          />
        </Shell>
      );
      break;
    case "learn":
      content = (
        <Shell step={2} studentId={screen.studentId} onSignOut={signOut} {...tabs(screen.studentId, "learn")}>
          <Learn
            studentId={screen.studentId}
            onBack={() => setScreen({ name: "tasks", studentId: screen.studentId })}
            onOpen={async (track: LearnTrack, start: number) => {
              const session = await startSession(screen.studentId, track.lessons[start]);
              setScreen({ name: "session", studentId: screen.studentId, tasks: track.lessons, start, session, learn: true });
            }}
          />
        </Shell>
      );
      break;
    case "sandbox":
      content = sandboxConsented || preview
        ? <SandboxLab studentId={screen.studentId} labId={screen.labId} onBack={() => setScreen({ name: "tasks", studentId: screen.studentId })} />
        : (
          <Shell step={1} studentId={screen.studentId} onSignOut={signOut}>
            <Consent scope="sandbox" studentId={screen.studentId} onDone={() => setSandboxConsented(true)} />
          </Shell>
        );
      break;
    case "exam": {
      const ex = screen;
      content = (
        <Shell step={2} studentId={ex.studentId} onSignOut={signOut}>
          <ExamGate studentId={ex.studentId} labId={ex.labId} title={ex.title}
            onBack={() => setScreen({ name: "tasks", studentId: ex.studentId })}
            onEntered={async (attempt) => {
              if (attempt) setExamLab(ex.labId);
              if (ex.then === "competition") setScreen({ name: "arena", studentId: ex.studentId, labId: ex.labId });
              else if (ex.then === "sandbox") setScreen({ name: "sandbox", studentId: ex.studentId, labId: ex.labId });
              else await openLab(ex.studentId, ex.lab!, ex.start ?? 0);
            }} />
        </Shell>
      );
      break;
    }
    case "arena":
      content = (
        <Shell step={2} studentId={screen.studentId} onSignOut={signOut} {...tabs(screen.studentId, "home")}>
          <Arena
            studentId={screen.studentId}
            labId={screen.labId}
            onBack={() => setScreen({ name: "tasks", studentId: screen.studentId })}
            onPick={async (task) => {
              const session = await startSession(screen.studentId, task);
              setScreen({ name: "session", studentId: screen.studentId, tasks: [task], start: 0, session, arena: screen.labId });
            }}
          />
        </Shell>
      );
      break;
    case "session":
      content = (
        <Workspace
          studentId={screen.studentId}
          tasks={screen.tasks}
          start={screen.start}
          session={screen.session}
          openSession={(task, language) => startSession(screen.studentId, task, screen.sitting, language)}
          onFinished={(summary) => setScreen(screen.arena
            ? { name: "arena", studentId: screen.studentId, labId: screen.arena }
            : screen.learn ? { name: "learn", studentId: screen.studentId }
            : { name: "saved", studentId: screen.studentId, summary })}
        />
      );
      break;
    case "guide":
      content = (
        <Shell step={2} studentId={screen.studentId} onSignOut={signOut} {...tabs(screen.studentId, "guide")}>
          <Suspense fallback={null}><div className="-mt-8 w-full">
            {screen.slug
              ? <GuideReader audience="student" slug={screen.slug} audiences={["student"]}
                  nav={{ go: (_a, slug) => setScreen({ name: "guide", studentId: screen.studentId, slug }) }} />
              : <GuideIndex audiences={["student"]}
                  nav={{ go: (_a, slug) => setScreen({ name: "guide", studentId: screen.studentId, slug }) }} />}
          </div></Suspense>
        </Shell>
      );
      break;
    case "saved":
      content = (
        <Shell step={3} studentId={screen.studentId} onSignOut={signOut} {...tabs(screen.studentId)}>
          <Saved summary={screen.summary} onAnother={() => setScreen({ name: "tasks", studentId: screen.studentId })} />
        </Shell>
      );
      break;
  }

  // Sign-in screens share one Shell so the stepper animates between them; the
  // editor gets its own full-screen layer.
  const layer = screen.name === "session" ? `session-${screen.session.id}` : screen.name === "arena" ? `arena-${screen.labId}`
    : screen.name === "sandbox" ? `sandbox-${screen.labId}` : "shell";
  return (
    <MotionConfig reducedMotion="user">
      <DesktopBusy busy={layer !== "shell"} />
      <AnimatePresence mode="wait">
        <motion.div key={layer} variants={page} initial="initial" animate="animate" exit="exit" className="h-full">
          {content}
        </motion.div>
      </AnimatePresence>
      {preview && <PreviewBar />}
      {examLab && <ExamBar onLeft={examOver} onEnded={examOver} />}
      <DesktopUpdate hidden={layer !== "shell"} />
    </MotionConfig>
  );
}

/** Always on screen in "View as student", so a teacher never mistakes it for a student's account. */
function PreviewBar() {
  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0, transition: { delay: 0.3, ...spring } }}
      role="status"
      className="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-full border border-warn/40 bg-surface py-1.5 pl-3.5 pr-1.5 text-xs text-muted shadow-lg"
    >
      <Eye className="size-3.5 text-warn" />
      <span><strong className="font-semibold text-text">Student view.</strong> Your labs as students see them. Nothing here counts as student data.</span>
      <a href={href.labs} className="flex h-7 items-center gap-1 rounded-full bg-surface-3 px-2.5 font-medium text-text hover:bg-surface-2">
        <ArrowLeft className="size-3.5" />Back to Teach
      </a>
    </motion.div>
  );
}
