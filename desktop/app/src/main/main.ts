/**
 * Scribelab desktop shell: one locked-down window on the Scribelab server.
 *
 * The window shows the server's own web app, so labs, sittings, competitions, the
 * learning lab, live view, review, attendance and View as student all work exactly
 * as on the web, and keystrokes are timed by the same Chromium. The shell adds:
 * browser sign-in, the `window.studentDesktop` bridge (src/shared/contract.ts) for
 * local features, mandatory updates (a minimum-version gate that installs the new
 * version by itself where it can, at a safe moment; modules/updates.ts), and an offline page. Navigation is locked
 * to the server origin; other links open in the system browser; camera, microphone,
 * screen and location permissions are always refused.
 */

import { app, BrowserWindow, Menu, nativeTheme, net, session, shell, type MenuItemConstructorOptions, type WebContents } from "electron";
import { join } from "node:path";
import { compareVersions, Config, setupPaths } from "./config";
import { Registry } from "./ipc";
import { modules } from "./modules";
import { downloadUrl, Updater } from "./modules/updates";

export interface Shell {
  config: Config;
  load(): void;
  focus(): void;
  /** the main window is on screen and in front (an update then waits for the person to be idle) */
  windowShown(): boolean;
  /** saves the page the window is on, to reopen it after an update restart */
  rememberPage(): void;
  /** the main window (Exam mode locks it) */
  window(): BrowserWindow | null;
  /** Exam mode on/off: menu cut to Edit, no links or windows outside, guide window closed */
  setExam(on: boolean): void;
  examActive(): boolean;
}

const portable = setupPaths();
const devtools = !app.isPackaged || process.env.STUDENTIDE_DEVTOOLS === "1";
const STATIC = join(__dirname, "..", "..", "static");

// --no-sandbox only for CI running as root (e2e/smoke.mjs); windows still get sandbox: true
if (!process.argv.includes("--no-sandbox")) app.enableSandbox();
if (!app.requestSingleInstanceLock()) app.quit();

let win: BrowserWindow | null = null;
let config: Config;
let registry: Registry;
let updater: Updater;
let examOn = false;

const server = () => config.server();
const sameOrigin = (url: string) => { try { return new URL(url).origin === server(); } catch { return false; } };
// during an exam nothing opens outside the locked window
const openOutside = (url: string) => { if (!examOn && /^https?:\/\//.test(url)) shell.openExternal(url).catch(() => undefined); };

const prefs = () => ({
  preload: join(__dirname, "..", "preload", "preload.js"),
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  webviewTag: false,
  spellcheck: false,
  devTools: devtools,
});

/** Applied to every window and frame the app ever creates. */
function harden(wc: WebContents) {
  registry.attach(wc);
  const guard = (e: { preventDefault(): void }, url: string) => {
    if (sameOrigin(url) || url.startsWith("file:") && wc.getURL().startsWith("file:")) return;
    e.preventDefault();
    openOutside(url);
  };
  wc.on("will-navigate", guard);
  wc.on("will-redirect", guard);
  wc.on("will-attach-webview", (e) => e.preventDefault());
  wc.setWindowOpenHandler(({ url }) => {
    if (sameOrigin(url) && !examOn) return { action: "allow", overrideBrowserWindowOptions: { webPreferences: prefs(), autoHideMenuBar: true } };
    openOutside(url);
    return { action: "deny" };
  });
}

function staticPage(name: string, params: Record<string, string>) {
  win?.loadFile(join(STATIC, name), { query: { server: server(), ...params } }).catch(() => undefined);
}

/** Loads the web app, unless the server says this app is too old: then the update page. */
async function load() {
  if (!win) return;
  try {
    const r = await net.fetch(`${server()}/api/desktop/config`, { cache: "no-store" });
    if (r.ok) {
      const cfg = (await r.json()) as { min_version?: string | null; download_url?: string | null };
      if (cfg.min_version && compareVersions(app.getVersion(), cfg.min_version) < 0) {
        showUpdatePage(cfg.min_version, cfg.download_url);
        return;
      }
    }
  } catch { /* offline: the load below fails and shows the offline page */ }
  updater.gated = false;
  const resume = config.takeResumeUrl();
  win.loadURL(resume && sameOrigin(resume) ? resume : server()).catch(() => undefined);
}

/** The blocking update page; where the app can update itself it does so straight away. */
function showUpdatePage(min: string, downloadLink?: string | null) {
  rememberPage();
  updater.gated = true;
  const auto = updater.status.mode === "auto";
  let download = downloadLink ? new URL(downloadLink, server()).href : "";
  if (download.startsWith(`${server()}/api/desktop/download`)) download = downloadUrl(server());
  staticPage("update.html", { version: app.getVersion(), min, download, auto: auto ? "1" : "",
                              reason: updater.status.mode === "manual" ? updater.status.reason ?? "" : "" });
  if (!auto) return;
  // show the download on the page, restart into the new version when it is here
  updater.onChange = (st) => {
    const text = st.state === "downloading" ? `Downloading the update… ${st.percent ?? 0}%`
      : st.state === "ready" ? "Installing… the app opens again by itself."
      : st.state === "error" ? `${st.reason ?? "The update failed."} Trying again in a moment, or use the download link below.`
      : "Looking for the update…";
    win?.webContents.executeJavaScript(`window.setProgress && window.setProgress(${JSON.stringify(text)})`).catch(() => undefined);
    if (st.state === "error") setTimeout(() => void updater.forceUpdate(), 30_000);
  };
  void updater.forceUpdate();
}

/** The web app page the window is on (not the update or offline page). */
function rememberPage() {
  const url = win?.webContents.getURL() ?? "";
  if (sameOrigin(url)) config.save({ resumeUrl: url });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1320, height: 860, minWidth: 900, minHeight: 600, show: false, title: "Scribelab",
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#0b0b0f" : "#f6f6f1", // --bg in frontend/src/ui/tokens.css
    autoHideMenuBar: true,
    webPreferences: prefs(),
  });
  win.once("ready-to-show", () => win?.show());
  win.on("closed", () => { win = null; });
  // a full page load drops whatever the old page said about open work; the web app says it again
  win.webContents.on("did-navigate", () => updater.setBusy(false));
  win.webContents.on("did-fail-load", (_e, code, desc, url, isMain) => {
    // -3 = aborted (a navigation replaced this one)
    if (isMain && code !== -3 && sameOrigin(url)) staticPage("offline.html", { reason: desc });
  });
  void load();
}

// The guide opens in its own window so a running lab session in the main window is never interrupted.
let guideWin: BrowserWindow | null = null;
function openGuide(page = "") {
  const url = `${server()}/#/help${page}`;
  if (guideWin) { void guideWin.loadURL(url); guideWin.show(); guideWin.focus(); return; }
  guideWin = new BrowserWindow({
    width: 1100, height: 800, minWidth: 600, minHeight: 500, title: "Scribelab guide",
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#0b0b0f" : "#f6f6f1",
    autoHideMenuBar: true, webPreferences: prefs(),
  });
  guideWin.on("closed", () => { guideWin = null; });
  void guideWin.loadURL(url);
}

function menu() {
  const mac = process.platform === "darwin";
  if (examOn) {
    // Exam mode: Edit only (copy and paste inside the editor still need its shortcuts on macOS)
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(mac ? [{ label: "Scribelab", submenu: [{ role: "about" as const }] }] : []),
      { role: "editMenu" },
    ]));
    return;
  }
  const template: MenuItemConstructorOptions[] = [
    ...(mac ? [{ role: "appMenu" as const }] : []),
    { role: "editMenu" },
    { label: "View", submenu: [
      { role: "reload" }, { type: "separator" },
      { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" },
      ...(devtools ? [{ role: "toggleDevTools" as const }] : []),
    ] },
    { role: "windowMenu" },
    { role: "help", submenu: [
      { label: "Student guide", click: () => openGuide("/student") },
      { label: "Teacher guide", click: () => openGuide("/teacher") },
      { label: "Keyboard shortcuts", accelerator: "F1", click: () => openGuide("/student/shortcuts") },
      { type: "separator" },
      { label: "Sandbox Labs on this computer", click: () => openGuide("/student/sandbox-labs") },
    ] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const shellApi: Shell = {
  get config() { return config; },
  load: () => { void load(); },
  focus: () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } },
  windowShown: () => Boolean(win && win.isVisible() && !win.isMinimized() && win.isFocused()),
  rememberPage,
  window: () => win,
  setExam: (on: boolean) => {
    examOn = on;
    if (on) guideWin?.close();
    menu();
  },
  examActive: () => examOn,
};

app.on("second-instance", () => shellApi.focus());
app.on("web-contents-created", (_e, wc) => harden(wc));
app.on("window-all-closed", () => app.quit());

app.whenReady().then(() => {
  config = new Config(portable);
  registry = new Registry(server);
  const ctx = {
    handle: registry.handle.bind(registry),
    emit: registry.emit.bind(registry),
    server,
    fetch: (path: string, init?: RequestInit) => session.defaultSession.fetch(server() + path, { credentials: "include", ...init }),
    userData: app.getPath("userData"),
  };
  updater = new Updater(shellApi);
  const mods = modules(shellApi, updater);
  for (const m of mods) m.register(ctx as never);
  let disposed = false;
  app.on("before-quit", (e) => {
    if (disposed) return;
    e.preventDefault(); // let modules stop lab instances and flush uploads first (at most 10 s)
    disposed = true;
    const done = Promise.all(mods.map((m) => m.dispose?.().catch(() => {})));
    Promise.race([done, new Promise((r) => setTimeout(r, 10_000))]).finally(() => app.quit());
  });

  const ses = session.defaultSession;
  ses.setUserAgent(`${ses.getUserAgent()} StudentIDE-Desktop/${app.getVersion()}`);
  // the web app needs none of these; the consent promise is no webcam, microphone or screen
  ses.setPermissionRequestHandler((wc, permission, cb) => cb(permission === "clipboard-sanitized-write" && sameOrigin(wc.getURL())));
  ses.setPermissionCheckHandler((_wc, permission, origin) => permission === "clipboard-sanitized-write" && sameOrigin(origin));
  ses.setDisplayMediaRequestHandler((_req, cb) => cb({}));

  let online = net.isOnline();
  setInterval(() => {
    const now = net.isOnline();
    if (now !== online) registry.emit("app.online", { online: (online = now) });
  }, 3000);

  menu();
  createWindow();
  app.on("activate", () => { if (!win) createWindow(); });
});
