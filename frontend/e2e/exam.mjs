// Exam mode end to end (docs/exam-mode.md), in a browser standing in for the desktop app:
// a teacher turns Exam mode on; the website refuses the exam; "the app" (desktop user
// agent + a fake studentDesktop.exam bridge) goes through consent, the readiness check
// (Close them), the start code and into the locked workspace; signed heartbeats with
// incidents reach the teacher's exam board and timeline. Screenshots for the PR/thesis.
//
//   BASE=http://127.0.0.1:8000 TOKEN=change-me node frontend/e2e/exam.mjs [out-dir]

import { createRequire } from "node:module";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync } from "node:fs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const BASE = process.env.BASE ?? "http://127.0.0.1:8000";
const TOKEN = process.env.TOKEN ?? "change-me";
const OUT = process.argv[2] ?? "exam-shots";
mkdirSync(OUT, { recursive: true });
const STUDENT = `EX${Date.now().toString(36).slice(-6).toUpperCase()}`;
const DESKTOP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Electron/45.2.3 Safari/537.36 StudentIDE-Desktop/9.9.9";
const H = { "X-Admin-Token": TOKEN, "Content-Type": "application/json" };
const j = async (method, path, body, headers = H) => {
  const r = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  return r.json();
};
const ok = (cond, msg) => { if (!cond) throw new Error(`FAIL: ${msg}`); console.log(`ok - ${msg}`); };

// -- teacher: a lab with one question, Exam mode on with a start code
let lab = await j("POST", "/api/teach/labs", { title: "Midsem practical" });
lab = await j("POST", `/api/teach/labs/${lab.id}/questions`, { title: "Reverse a string", prompt: "Read a line and print it reversed.", starter_code: "s = input()\n", sample_input: "abc" });
await j("PUT", `/api/teach/labs/${lab.id}/roster`, { student_ids: [STUDENT] });
await j("PATCH", `/api/teach/labs/${lab.id}`, { status: "open" });
await j("PUT", `/api/teach/exams/${lab.id}`, { enabled: true, settings: { start_code: "Q7X2" } });

const browser = await chromium.launch();
const shot = async (page, name) => { await page.waitForTimeout(900); await page.screenshot({ path: `${OUT}/exam-${name}.png` }); };
const signIn = async (page) => {
  await page.goto(BASE);
  await page.fill("input", STUDENT);
  await page.click("button[type=submit]");
  if (await page.waitForSelector("text=Before you start", { timeout: 5000 }).catch(() => null)) {
    await page.check("input[type=checkbox]");
    await page.click('button:text-is("Start")');
  }
  await page.waitForSelector("text=Midsem practical");
};

// -- 1. the website refuses
{
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  await signIn(page);
  ok(await page.locator("text=Exam: desktop app").count() > 0, "lab card shows the Exam badge");
  await page.click("text=Reverse a string");
  await page.waitForSelector("text=opens only in the");
  await shot(page, "01-web-refuses");
  const r = await fetch(`${BASE}/api/sessions`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ student_id: STUDENT, question_id: lab.questions[0].id }) });
  ok(r.status === 403 && (await r.json()).detail.code === "exam_desktop_only", "server refuses exam sessions from the web");
  await page.close();
}

// -- 2. "the desktop app": desktop UA + fake bridge (first check finds Zoom, Close them clears it)
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, userAgent: DESKTOP_UA });
await ctx.addInitScript(() => {
  let zoom = true;
  const listeners = {};
  const report = () => ({
    displays: 1, vm: { guest: false }, remote: { active: false }, platform: "win32", app_version: "9.9.9",
    build: { packaged: true, hash: "ab".repeat(32) },
    apps: zoom ? [{ category: "share", name: "Zoom", blocked: true }] : [],
    can: { captureProtection: true, kioskBlocksSwitching: false, keyGuard: true },
  });
  const nope = () => Promise.reject({ code: "not_implemented", title: "not in this test" });
  const exam = {
    check: async () => report(),
    closeApps: async () => { zoom = false; return report(); },
    enter: async (id) => { window.__examAttempt = id; return { active: true, attemptId: id, focused: true, kiosk: true, displays: 1, online: true, pending: 0, lastBeat: null, keyGuard: false }; },
    leave: async () => { window.__examLeft = true; },
    state: async () => ({ active: !!window.__examAttempt, attemptId: window.__examAttempt ?? null, focused: true, kiosk: true, displays: 1, online: true, pending: 0, lastBeat: Date.now(), keyGuard: false }),
  };
  const ns = (o) => new Proxy(o, { get: (t, k) => (k in t ? t[k] : nope) });
  window.studentDesktop = {
    contract: 2,
    app: ns({ info: async () => ({ version: "9.9.9", contract: 2, platform: "win32", arch: "x64", electron: "45", chrome: "140", deviceId: "test", portable: false, server: location.origin }) }),
    auth: ns({}), engine: ns({}), sandbox: ns({}), terminal: ns({}), exam,
    on: (name, cb) => { (listeners[name] ??= []).push(cb); return () => {}; },
  };
  window.__emit = (name, data) => (listeners[name] ?? []).forEach((cb) => cb(data));
});
const page = await ctx.newPage();
await signIn(page);
await page.click("text=Reverse a string");
await page.waitForSelector("text=I have read what Exam mode checks");
await shot(page, "02-consent");
await page.check("input[type=checkbox]");
await page.click('button:text-is("Continue")');
await page.waitForSelector("text=Close: Zoom");
await shot(page, "03-check-blocked-app");
ok(await page.locator('button:has-text("Start exam")').isDisabled(), "Start exam is disabled while Zoom runs");
await page.click('button:text-is("Close them")');
await page.waitForSelector("text=No blocked apps running");
await page.fill("input.font-mono", "q7x2");
await shot(page, "04-check-ready");
await page.click('button:has-text("Start exam")');
await page.waitForSelector(".cm-content");
await page.waitForSelector("text=Exam mode");
const attempt = await page.evaluate(() => window.__examAttempt);
ok(/^[0-9a-f]{16}$/.test(attempt), "the app was locked with a server attempt id");

// signed heartbeats as the app sends them (same device key as the event journal)
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const pub = publicKey.export({ format: "jwk" }).x;
const dev = await j("POST", `/api/devices?student_id=${STUDENT}`, { public_key: Buffer.from(pub, "base64url").toString("base64"), app_version: "9.9.9", platform: "win32" }, { "Content-Type": "application/json" });
let prev = "";
const beat = async (seq, incidents, state = { focused: true, kiosk: true, displays: 1 }) => {
  const payload = JSON.stringify({ attempt_id: attempt, seq, prev_hash: prev, wall_ms: Date.now(), mono_ms: 1, state, incidents });
  const sig = sign(null, Buffer.from(payload), privateKey).toString("base64");
  const r = await j("POST", `/api/exams/attempts/${attempt}/heartbeat`, { signed: { device_id: dev.device_id, payload, sig } }, { "Content-Type": "application/json" });
  prev = createHash("sha256").update(payload).digest("hex");
  return r;
};
const now = Date.now();
await beat(0, []);
await beat(1, [{ kind: "focus_lost", t: now - 40_000 }, { kind: "focus_back", t: now - 31_000, detail: { away_ms: 9000 } }]);
await beat(2, [{ kind: "app_opened", t: now - 20_000, detail: { apps: [{ category: "share", name: "Discord" }] } },
               { kind: "display_change", t: now - 10_000, detail: { from: 1, to: 2 } }], { focused: true, kiosk: true, displays: 2 });
await page.evaluate(() => window.__emit("exam.incident", { kind: "display_change", t: Date.now(), detail: { from: 1, to: 2 } }));
await page.click(".cm-content");
await page.keyboard.type("print(s[::-1])", { delay: 30 });
await shot(page, "05-locked-workspace");

// -- 3. the teacher's exam board and timeline
const teacher = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
await teacher.addInitScript((t) => sessionStorage.setItem("studentide.review.token", t), TOKEN);
await teacher.goto(`${BASE}/#/teach/labs/${lab.id}`);
await teacher.waitForSelector("text=Exam mode");
await teacher.locator("text=Exam mode").first().scrollIntoViewIfNeeded();
await shot(teacher, "06-teacher-settings");
await teacher.goto(`${BASE}/#/teach/labs/${lab.id}/exam`);
await teacher.waitForSelector("text=Who is locked in");
await teacher.waitForSelector(`button:has-text("${STUDENT}")`);
ok(await teacher.locator("text=Look up").count() > 0, "board shows the student as Look up after the incidents");
await shot(teacher, "07-exam-board");
await teacher.click(`button:has-text("${STUDENT}")`);
await teacher.waitForSelector("text=Exam timeline");
await teacher.waitForSelector("text=Opened Discord");
await shot(teacher, "08-timeline");
await teacher.click('button:has-text("End exam for this student")');
await teacher.waitForSelector('button:has-text("Let back in")');
const r = await beat(3, []);
ok(r.state === "out" && r.out_reason === "ended", "after End exam the next heartbeat tells the app to unlock");

await browser.close();
console.log(`screenshots in ${OUT}/`);
