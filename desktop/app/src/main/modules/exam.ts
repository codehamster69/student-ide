/**
 * `exam.*`: Exam mode in the main process (see shared/api/exam.ts, docs/exam-mode.md).
 *
 * While an exam attempt is active this module owns the window: kiosk full screen and
 * always on top, closing refused, the menu cut to Edit, links and new windows kept
 * inside (main.ts asks `shell.examActive()`), the window hidden from screen capture,
 * the network limited to the server (and local Sandbox previews), and the exam
 * clipboard. It watches focus, full screen, displays, screen lock/sleep, devtools and
 * blocked apps, and sends a signed, hash-chained heartbeat with the new incidents.
 *
 * It cannot stop everything on an unsigned app (Ctrl+Alt+Del, the power button, a
 * patched build): what it cannot stop it records, and an incident only ever leads to
 * a conversation.
 */

import { app, clipboard, powerMonitor, screen, session, type BrowserWindow } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { ExamIncident, ExamPolicy, ExamReport, ExamState } from "../../shared/api/exam";
import { fail, type DesktopModule, type ModuleContext } from "../ipc";
import type { Shell } from "../main";
import { appBuild, detectRemote, detectVm, killProcesses, listProcesses, matchApps } from "../exam/probe";
import { journalActivity } from "./journal";

const SCAN_MS = 15_000;
const REMOTE_MS = 60_000;
const ENFORCE_MS = 2_000;
const MAX_QUEUE = 2_000;

interface Active {
  attemptId: string;
  policy: ExamPolicy;
  seq: number;
  prevHash: string;
  /** the heartbeat text waiting for the server's answer: resent unchanged, so a retry is not a "replay" */
  pendingText: string | null;
  pendingCount: number;
  queue: ExamIncident[];
  focused: boolean;
  kiosk: boolean;
  displays: number;
  online: boolean;
  lastBeat: number | null;
  blurAt: number | null;
  running: Set<string>;
  keyGuard: ChildProcess | null;
  undo: (() => void)[];
  busy: boolean;
}

const sha256 = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");

export const examModule = (s: Shell): DesktopModule => {
  let ctx: ModuleContext;
  let a: Active | null = null;

  const state = (): ExamState => ({
    active: !!a, attemptId: a?.attemptId ?? null, focused: a?.focused ?? true, kiosk: a?.kiosk ?? false,
    displays: a?.displays ?? screen.getAllDisplays().length, online: a?.online ?? true,
    pending: a ? a.queue.length : 0, lastBeat: a?.lastBeat ?? null, keyGuard: !!a?.keyGuard,
  });
  const emitState = () => ctx.emit("exam.state", state());

  /** Record an incident: shown on the exam bar, sent with the next heartbeat. */
  const note = (kind: string, detail?: Record<string, unknown>) => {
    if (!a) return;
    const inc: ExamIncident = { kind, t: Date.now(), ...(detail ? { detail } : {}) };
    a.queue.push(inc);
    if (a.queue.length > MAX_QUEUE) a.queue.splice(0, a.queue.length - MAX_QUEUE);
    ctx.emit("exam.incident", inc);
  };

  async function check(policy: ExamPolicy): Promise<ExamReport> {
    const procs = await listProcesses();
    const [vm, remote, build] = await Promise.all([detectVm(), detectRemote(process.platform, procs),
      appBuild(app.isPackaged, process.resourcesPath)]);
    return {
      displays: screen.getAllDisplays().length,
      vm, remote,
      apps: matchApps(procs, policy.watch ?? []).map(({ category, name, blocked }) => ({ category, name, blocked })),
      platform: process.platform, app_version: app.getVersion(), build,
      can: { captureProtection: process.platform === "win32" || process.platform === "darwin",
             kioskBlocksSwitching: process.platform === "darwin", keyGuard: process.platform === "win32" },
    };
  }

  async function beat(): Promise<void> {
    if (!a || a.busy) return;
    a.busy = true;
    const cur = a;
    try {
      if (!cur.pendingText) {
        const batch = cur.queue.slice(0, 200);
        cur.pendingCount = batch.length;
        cur.pendingText = JSON.stringify({
          attempt_id: cur.attemptId, seq: cur.seq, prev_hash: cur.prevHash, wall_ms: Date.now(),
          mono_ms: Math.round(performance.now()),
          state: { focused: cur.focused, kiosk: cur.kiosk, displays: cur.displays, online: cur.online,
                   protected: cur.policy.capture_protection, key_guard: !!cur.keyGuard },
          incidents: batch,
        });
      }
      const text = cur.pendingText;
      const body = await journalActivity.signed(text).then((signed) => ({ signed }), () => ({ payload: text }));
      const r = await ctx.fetch(`/api/exams/attempts/${encodeURIComponent(cur.attemptId)}/heartbeat`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!r.ok) {
        cur.online = r.status < 500 ? cur.online : false;
        if (r.status === 404 || r.status === 403) await unlock("The exam was not found on the server.");
        return;
      }
      const reply = (await r.json()) as { state: string; out_reason?: string | null };
      cur.prevHash = sha256(text);
      cur.seq += 1;
      cur.queue.splice(0, cur.pendingCount);
      cur.pendingText = null;
      cur.lastBeat = Date.now();
      cur.online = true;
      if (reply.state === "out" && a === cur) {
        await unlock(reply.out_reason === "ended" ? "Your teacher ended the exam for you." : "The exam is over.");
      }
    } catch {
      cur.online = false;
    } finally {
      cur.busy = false;
      if (a === cur) emitState();
    }
  }

  async function scanApps(): Promise<void> {
    if (!a) return;
    const found = matchApps(await listProcesses(), a.policy.watch ?? []);
    if (!a) return;
    const now = new Set(found.map((f) => f.name));
    const opened = found.filter((f) => !a!.running.has(f.name));
    const closed = [...a.running].filter((n) => !now.has(n));
    if (opened.length) note("app_opened", { apps: opened.map(({ category, name }) => ({ category, name })) });
    if (closed.length) note("app_closed", { apps: closed });
    a.running = now;
  }

  function startKeyGuard(win: BrowserWindow): ChildProcess | null {
    if (process.platform !== "win32") return null;
    const hwnd = win.getNativeWindowHandle();
    const handle = hwnd.length >= 8 ? hwnd.readBigUInt64LE(0) : BigInt(hwnd.readUInt32LE(0));
    // packaged: unpacked next to app.asar (electron-builder asarUnpack), since PowerShell can't read inside the archive
    const script = join(__dirname, "..", "..", "..", "static", "keyguard.ps1").replace(/app\.asar([\\/])/, "app.asar.unpacked$1");
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
      "-File", script, "-ParentPid", String(process.pid), "-Hwnd", handle.toString()], { windowsHide: true, stdio: "ignore" });
    child.on("exit", (code) => {
      if (a && a.keyGuard === child) { a.keyGuard = null; note("key_guard_off", { code }); emitState(); }
    });
    child.on("error", () => { if (a && a.keyGuard === child) { a.keyGuard = null; note("key_guard_off", { error: true }); } });
    return child;
  }

  async function enter(attemptId: unknown, policy: unknown): Promise<ExamState> {
    if (typeof attemptId !== "string" || !/^[0-9a-f]{8,64}$/.test(attemptId)) fail({ code: "bad_attempt", title: "That exam attempt is not valid." });
    const p = policy as ExamPolicy;
    if (!p || typeof p !== "object" || !Array.isArray(p.watch)) fail({ code: "bad_policy", title: "The exam settings could not be read.", fix: "Reload and try again." });
    if (a?.attemptId === attemptId) return state();
    if (a) await unlock();
    const win = s.window();
    if (!win) return fail({ code: "no_window", title: "The app window is not open." });
    const cur: Active = {
      attemptId: attemptId as string, policy: p, seq: 0, prevHash: "", pendingText: null, pendingCount: 0, queue: [],
      focused: win.isFocused(), kiosk: true, displays: screen.getAllDisplays().length, online: true, lastBeat: null,
      blurAt: null, running: new Set(), keyGuard: null, undo: [], busy: false,
    };
    a = cur;
    s.setExam(true);
    const on = <T extends (...args: any[]) => void>(em: { on(e: string, f: T): unknown; removeListener(e: string, f: T): unknown }, ev: string, f: T) => {
      em.on(ev, f);
      cur.undo.push(() => em.removeListener(ev, f));
    };

    if (win.isMinimized()) win.restore();
    win.show();
    win.setKiosk(true);
    win.setAlwaysOnTop(true, "screen-saver");
    win.focus();
    if (p.capture_protection) win.setContentProtection(true);
    if (p.exam_clipboard) clipboard.clear();

    // the window may reach only the server (and Sandbox Lab previews on this computer)
    const host = new URL(ctx.server()).host;
    let blocked = 0;
    session.defaultSession.webRequest.onBeforeRequest({ urls: ["*://*/*"] }, (d, cb) => {
      let ok = false;
      try {
        const u = new URL(d.url);
        ok = u.host === host || ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
      } catch { /* unreadable: block */ }
      if (!ok && blocked++ < 20) note("network_blocked", { host: (() => { try { return new URL(d.url).hostname; } catch { return "?"; } })() });
      cb({ cancel: !ok });
    });
    cur.undo.push(() => session.defaultSession.webRequest.onBeforeRequest(null));

    on(win, "blur", () => {
      cur.focused = false;
      cur.blurAt = Date.now();
      // the exam clipboard: what was copied inside stays inside
      if (p.exam_clipboard) clipboard.clear();
      note("focus_lost");
      emitState();
      // bring it back: kiosk + always-on-top usually wins, Alt+Tab on Windows may still get through for a moment
      setTimeout(() => { if (a === cur && !win.isDestroyed() && !win.isFocused()) { win.show(); win.focus(); win.moveTop(); } }, 300);
    });
    on(win, "focus", () => {
      cur.focused = true;
      const away = cur.blurAt ? Date.now() - cur.blurAt : 0;
      cur.blurAt = null;
      note("focus_back", { away_ms: away });
      emitState();
      // something copied in another app while away never reaches the editor
      if (p.exam_clipboard) {
        void clipboard.read().then((items) => {
          if (items.some((it) => it.types?.length) && a === cur) { clipboard.clear(); note("clipboard_outside"); }
        }, () => undefined);
      }
    });
    on(win, "close", (e: { preventDefault(): void }) => { e.preventDefault(); note("close_attempt"); });
    on(win, "minimize", () => { win.restore(); win.focus(); });
    on(win, "leave-full-screen", () => { cur.kiosk = false; note("kiosk_lost"); win.setKiosk(true); });
    const displays = () => {
      const n = screen.getAllDisplays().length;
      if (n !== cur.displays) { note("display_change", { from: cur.displays, to: n }); cur.displays = n; emitState(); }
    };
    on(screen, "display-added", displays);
    on(screen, "display-removed", displays);
    on(powerMonitor, "lock-screen", () => note("screen_locked"));
    on(powerMonitor, "unlock-screen", () => note("screen_unlocked"));
    on(powerMonitor, "suspend", () => note("suspend"));
    on(powerMonitor, "resume", () => { note("resume"); void beat(); });
    on(win.webContents, "devtools-opened", () => { note("devtools"); win.webContents.closeDevTools(); });

    const timers = [
      setInterval(() => void beat(), Math.max(5, p.heartbeat_s || 10) * 1000),
      setInterval(() => void scanApps(), SCAN_MS),
      setInterval(() => void detectRemote().then((r) => { if (r.active && a === cur) note("remote_session", { hint: r.hint }); }), REMOTE_MS),
      setInterval(() => {
        if (win.isDestroyed()) return;
        if (!win.isKiosk()) { cur.kiosk = false; note("kiosk_lost"); win.setKiosk(true); }
        else if (!cur.kiosk) { cur.kiosk = true; emitState(); }
      }, ENFORCE_MS),
    ];
    cur.undo.push(() => timers.forEach(clearInterval));
    if (p.key_guard) cur.keyGuard = startKeyGuard(win);
    // the apps already running (allowed ones) are the starting point; new ones are incidents
    void listProcesses().then((procs) => { if (a === cur) cur.running = new Set(matchApps(procs, p.watch).map((m) => m.name)); });
    void beat();
    emitState();
    return state();
  }

  /** Undo every lock. `reason`: shown to the student when the server ended it. */
  async function unlock(reason?: string): Promise<void> {
    const cur = a;
    if (!cur) return;
    a = null;
    for (const u of cur.undo.splice(0).reverse()) { try { u(); } catch { /* window gone */ } }
    try { cur.keyGuard?.kill(); } catch { /* already gone */ }
    const win = s.window();
    if (win && !win.isDestroyed()) {
      win.setContentProtection(false);
      win.setAlwaysOnTop(false);
      win.setKiosk(false);
    }
    if (cur.policy.exam_clipboard) clipboard.clear();
    s.setExam(false);
    if (reason) ctx.emit("exam.ended", { reason });
    emitState();
  }

  async function leave(reason: unknown): Promise<void> {
    const cur = a;
    if (!cur) return;
    const why = reason === "left" ? "left" : "finished";
    await beat().catch(() => undefined); // last incidents first
    await unlock();
    await ctx.fetch(`/api/exams/attempts/${encodeURIComponent(cur.attemptId)}/leave`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: why }),
    }).catch(() => undefined);
  }

  return {
    namespace: "exam",
    register(c) {
      ctx = c;
      c.handle("exam.check", (policy: unknown) => {
        const p = policy as ExamPolicy;
        if (!p || !Array.isArray(p.watch)) fail({ code: "bad_policy", title: "The exam settings could not be read." });
        return check(p);
      });
      c.handle("exam.closeApps", async (policy: unknown, names: unknown) => {
        const p = policy as ExamPolicy;
        if (!p || !Array.isArray(p.watch) || !Array.isArray(names)) fail({ code: "bad_policy", title: "The exam settings could not be read." });
        const want = new Set((names as unknown[]).map(String));
        const procs = matchApps(await listProcesses(), p.watch).filter((m) => want.has(m.name)).flatMap((m) => m.procs);
        await killProcesses(procs);
        await new Promise((r) => setTimeout(r, 800));
        return check(p);
      });
      c.handle("exam.enter", enter);
      c.handle("exam.leave", leave);
      c.handle("exam.state", () => state());
    },
    async dispose() {
      // quitting during an exam (only possible from outside the app): record it, then unlock
      if (!a) return;
      note("close_attempt", { quit: true });
      await leave("left");
    },
  };
};
