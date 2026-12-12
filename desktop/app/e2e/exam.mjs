// Exam mode in the real Electron shell (modules/exam.ts): check, enter (kiosk, capture
// protection, menu, links), heartbeat reaching the server, teacher End exam unlocking the app.
//   BASE=http://127.0.0.1:8000 TOKEN=change-me xvfb-run -a node e2e/exam.mjs   (after npm run build)
import { createRequire } from "node:module";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { _electron: electron } = require("playwright");
const BASE = process.env.BASE ?? "http://127.0.0.1:8000";
const TOKEN = process.env.TOKEN ?? "change-me";
const APP = join(import.meta.dirname, "..");
const H = { "X-Admin-Token": TOKEN, "Content-Type": "application/json" };
const j = async (method, path, body, headers = H) => {
  const r = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  return r.json();
};
const ok = (c, m) => { if (!c) throw new Error(`FAIL: ${m}`); console.log(`ok - ${m}`); };
const STUDENT = `EA${Date.now().toString(36).slice(-6).toUpperCase()}`;

let lab = await j("POST", "/api/teach/labs", { title: "Electron exam" });
lab = await j("POST", `/api/teach/labs/${lab.id}/questions`, { title: "Q", prompt: "p", starter_code: "", sample_input: "" });
await j("PUT", `/api/teach/labs/${lab.id}/roster`, { student_ids: [STUDENT] });
await j("PATCH", `/api/teach/labs/${lab.id}`, { status: "open" });
await j("PUT", `/api/teach/exams/${lab.id}`, { enabled: true, settings: {} });
await j("POST", "/api/consent", { student_id: STUDENT }, { "Content-Type": "application/json" });
await j("POST", `/api/exams/consent?student_id=${STUDENT}`, {}, { "Content-Type": "application/json" });

const app = await electron.launch({
  executablePath: require("electron"), // the app's own Electron
  args: [...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), APP, `--server=${BASE}`, `--user-data=${mkdtempSync(join(tmpdir(), "sid-exam-"))}`],
  env: { ...process.env, ELECTRON_ENABLE_LOGGING: "0" },
});
const page = await app.firstWindow();
await page.waitForFunction(() => !!window.studentDesktop?.exam, null, { timeout: 30000 });
const st = await j("GET", `/api/exams/${lab.id}?student_id=${STUDENT}`, undefined, {});
const report = await page.evaluate((p) => window.studentDesktop.exam.check(p), st.policy);
console.log("report", JSON.stringify({ ...report, build: report.build.packaged }));
ok(typeof report.displays === "number" && report.vm && report.remote && Array.isArray(report.apps), "check returns a report");

// start as the app would (the page's fetch carries the desktop user agent)
const a = await page.evaluate(async ({ lab, sid, report }) => {
  const r = await fetch(`/api/exams/${lab}/start?student_id=${sid}`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: "", report: { ...report, vm: { guest: false }, remote: { active: false }, displays: 1, apps: [] } }) });
  return r.json();
}, { lab: lab.id, sid: STUDENT, report });
ok(/^[0-9a-f]{16}$/.test(a.attempt_id ?? ""), "server started an attempt");
const state = await page.evaluate(({ id, policy }) => window.studentDesktop.exam.enter(id, policy), { id: a.attempt_id, policy: a.policy });
ok(state.active, "app entered exam mode");
const win = await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; return { kiosk: w.isKiosk(), top: w.isAlwaysOnTop() }; });
ok(win.kiosk && win.top, "window is kiosk and always on top");
const ext = await page.evaluate(() => window.studentDesktop.app.openExternal("https://example.com").then(() => "opened", (e) => e.code));
ok(ext === "exam_active", "links can't open outside during the exam");
const net = await page.evaluate(() => fetch("https://example.com/").then(() => "reached", () => "blocked"));
ok(net === "blocked", "the window can't reach other sites");
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
await page.waitForTimeout(500);
ok(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length) === 1, "closing the window is refused");

await page.waitForTimeout(12000);
const board = await j("GET", `/api/teach/exams/${lab.id}/board`);
ok(board.attempts[0].last_seen > board.attempts[0].started_at, "heartbeats reach the server");
const tl = await j("GET", `/api/teach/exams/attempts/${a.attempt_id}`);
console.log("incidents", tl.incidents.map((i) => i.kind).join(", "));
ok(tl.incidents.some((i) => i.kind === "close_attempt"), "the close attempt was reported");

await j("POST", `/api/teach/exams/attempts/${a.attempt_id}/action`, { action: "end" });
let after;
for (let i = 0; i < 25; i++) {
  after = await page.evaluate(() => window.studentDesktop.exam.state());
  if (!after.active) break;
  await page.waitForTimeout(1000);
}
console.log("after", JSON.stringify(after));
ok(!after.active, "teacher End exam unlocks the app at the next heartbeat");
ok(!(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isKiosk())), "kiosk is off again");
await app.close();
