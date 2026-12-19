// Exam mode checks (src/main/exam/probe.ts): parsers and verdicts, without the OS.
// Run: npm test (builds first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyLinux, classifyMac, classifyRemote, classifyVm, macUserProcesses, matchApps, normalise, parsePs, parseTasklist } from "../dist/main/exam/probe.js";

const watch = [
  { category: "remote", label: "Remote", blocked: true, apps: [{ name: "AnyDesk", procs: ["anydesk"] }, { name: "TeamViewer", procs: ["teamviewer"] }] },
  { category: "share", label: "Share", blocked: false, apps: [{ name: "Zoom", procs: ["zoom", "zoom.us"] }] },
  { category: "recorder", label: "Rec", blocked: true, apps: [{ name: "SimpleScreenRecorder", procs: ["simplescreenrecorder"] }] },
];

test("normalise strips paths, quotes and .exe", () => {
  assert.equal(normalise('"C:\\Program Files\\AnyDesk\\AnyDesk.exe"'), "anydesk");
  assert.equal(normalise("/Applications/zoom.us.app/Contents/MacOS/zoom.us"), "zoom.us");
  assert.equal(normalise("  Zoom.EXE "), "zoom");
});

test("tasklist and ps output are parsed", () => {
  const tl = '"System Idle Process","0","Services","0","8 K"\r\n"AnyDesk.exe","4242","Console","1","20,000 K"\r\n';
  assert.deepEqual(parseTasklist(tl), ["System Idle Process", "AnyDesk.exe"]);
  assert.deepEqual(parsePs("/sbin/launchd\n/Applications/zoom.us.app/Contents/MacOS/zoom.us\n\n"), ["/sbin/launchd", "/Applications/zoom.us.app/Contents/MacOS/zoom.us"]);
});

test("only watched apps match, with the category's blocked flag", () => {
  const m = matchApps(["explorer.exe", "AnyDesk.exe", "/Applications/zoom.us.app/Contents/MacOS/zoom.us", "zoomer"], watch);
  assert.deepEqual(m.map((x) => [x.name, x.blocked]), [["AnyDesk", true], ["Zoom", false]]);
});

test("macOS system programs never match a watched app (Apple's parsecd is not Parsec)", () => {
  const ps = ["/sbin/launchd", "/System/Library/PrivateFrameworks/CoreParsec.framework/parsecd", "/usr/libexec/anydesk",
    "/Applications/Parsec.app/Contents/MacOS/parsecd", "/usr/local/bin/anydesk"];
  assert.deepEqual(macUserProcesses(ps), ["/Applications/Parsec.app/Contents/MacOS/parsecd", "/usr/local/bin/anydesk"]);
  const w = [{ category: "remote", label: "Remote", blocked: true, apps: [{ name: "Parsec", procs: ["parsecd"] }] }];
  assert.deepEqual(matchApps(macUserProcesses(ps.slice(0, 3)), w), []);
  assert.deepEqual(matchApps(macUserProcesses(ps), w).map((x) => x.name), ["Parsec"]);
});

test("Linux 15-character comm names still match", () => {
  assert.deepEqual(matchApps(["simplescreenrec"], watch).map((x) => x.name), ["SimpleScreenRecorder"]);
  assert.deepEqual(matchApps(["simplescreen"], watch), []); // shorter than 15: no prefix matching
});

test("VM verdicts: guests are caught, Hyper-V/WSL2 hosts are not", () => {
  assert.equal(classifyVm(["Microsoft Corporation", "Virtual Machine"]).guest, true);
  assert.equal(classifyVm(["innotek GmbH", "VirtualBox"]).guest, true);
  assert.equal(classifyVm(["VMware, Inc.", "VMware7,1"]).guest, true);
  assert.equal(classifyVm(["Dell Inc.", "Latitude 5440"]).guest, false);
  assert.equal(classifyVm(["Microsoft Corporation", "Surface Laptop 5"]).guest, false);
  assert.equal(classifyMac("1", "VirtualMac2,1").guest, true);
  assert.equal(classifyMac("0", "Mac14,2").guest, false);
  assert.equal(classifyLinux("QEMU", "Standard PC (Q35 + ICH9, 2009)", "").guest, true);
  assert.equal(classifyLinux("LENOVO", "20XW", "flags\t\t: fpu vme hypervisor sse\n").guest, true);
  assert.equal(classifyLinux("LENOVO", "20XW", "flags\t\t: fpu vme sse\n").guest, false);
});

test("remote session hints", () => {
  assert.equal(classifyRemote("win32", { SESSIONNAME: "RDP-Tcp#3" }, []).active, true);
  assert.equal(classifyRemote("win32", { SESSIONNAME: "Console" }, []).active, false);
  assert.equal(classifyRemote("darwin", {}, ["/System/Library/CoreServices/RemoteManagement/screensharingd"]).active, true);
  assert.equal(classifyRemote("darwin", {}, ["/sbin/launchd"]).active, false);
  assert.equal(classifyRemote("linux", { SSH_CONNECTION: "1 2 3 4" }, []).active, true);
  assert.equal(classifyRemote("linux", { DISPLAY: "localhost:10.0" }, []).active, true);
  assert.equal(classifyRemote("linux", { DISPLAY: ":0" }, []).active, false);
});
