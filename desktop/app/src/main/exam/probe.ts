/**
 * Exam mode checks that look at this computer (docs/exam-mode.md). Every check runs
 * a stock OS tool with execFile (no shell) and keeps the answer on this machine;
 * only a verdict leaves it: a display count, "looks like a VM" with the vendor
 * string, "remote session", and the *names* of blocked apps that matched the
 * server's list. The process list itself is never sent or stored.
 *
 * The parsers are pure functions so they can be tested without the OS (test/probe.test.mjs).
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, join } from "node:path";
import type { ExamWatch } from "../../shared/api/exam";

const run = (cmd: string, args: string[], timeout = 8000): Promise<string> =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(err && !stdout ? "" : String(stdout)));
  });

/** "C:\\Program Files\\Zoom\\Zoom.exe" / "/Applications/zoom.us.app/Contents/MacOS/zoom.us" / "AnyDesk.exe" -> "zoom" / "zoom.us" / "anydesk" */
export function normalise(proc: string): string {
  const base = proc.trim().replace(/^"|"$/g, "").split(/[\\/]/).pop() ?? "";
  return base.replace(/\.exe$/i, "").trim().toLowerCase();
}

/** `tasklist /fo csv /nh` -> image names */
export function parseTasklist(out: string): string[] {
  const names: string[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^"([^"]+)"/.exec(line.trim());
    if (m) names.push(m[1]!);
  }
  return names;
}

/** `ps -axo comm=` -> executables (macOS gives full paths) */
export const parsePs = (out: string): string[] => out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

/**
 * macOS: drop Apple's own programs (SIP-protected system folders). No third-party app can
 * live there, and some share a name with a watched app: Apple's CoreParsec daemon is
 * `parsecd`, like Parsec's remote-desktop host, and runs on every Mac.
 */
export const macUserProcesses = (paths: string[]): string[] =>
  paths.filter((p) => !/^\/(System|usr\/(libexec|sbin|bin)|sbin|bin)\//.test(p));

export interface AppMatch { category: string; name: string; blocked: boolean; procs: string[] }

/**
 * Which watched apps are running. A name matches exactly; Linux cuts /proc comm names at
 * 15 characters, so a 15-character name also matches a longer signature it begins.
 */
export function matchApps(procs: string[], watch: ExamWatch[]): AppMatch[] {
  const running = new Set(procs.map(normalise).filter(Boolean));
  const out: AppMatch[] = [];
  for (const w of watch) {
    for (const app of w.apps) {
      const hit = app.procs.filter((p) => running.has(p) || [...running].some((r) => r.length === 15 && p.startsWith(r)));
      if (hit.length) out.push({ category: w.category, name: app.name, blocked: w.blocked, procs: hit });
    }
  }
  return out;
}

export async function listProcesses(platform = process.platform): Promise<string[]> {
  if (platform === "win32") return parseTasklist(await run("tasklist", ["/fo", "csv", "/nh"]));
  const names = parsePs(await run("ps", ["-axo", "comm="]));
  if (platform === "darwin") return macUserProcesses(names);
  if (platform === "linux") {
    // comm in ps is cut at 15 characters; the executable's own name is whole
    try {
      for (const pid of readdirSync("/proc")) {
        if (!/^\d+$/.test(pid)) continue;
        try { names.push(basename(readlinkSync(join("/proc", pid, "exe")))); } catch { /* not ours to read */ }
      }
    } catch { /* no /proc */ }
  }
  return names;
}

const VM_VENDOR = /virtualbox|vbox|vmware|kvm|qemu|virtual machine|xen|parallels|bochs|innotek|bhyve|utm virtual|amazon ec2|google compute|openstack|digitalocean|hvm domu/i;

/** Hardware strings -> a guest VM verdict. A Hyper-V or WSL2 *host* reports its real vendor, so it passes. */
export function classifyVm(strings: string[]): { guest: boolean; hint?: string } {
  const hit = strings.map((s) => s.trim()).find((s) => VM_VENDOR.test(s));
  return hit ? { guest: true, hint: hit.slice(0, 120) } : { guest: false };
}

/** macOS: kern.hv_vmm_present is 1 only inside a VM guest. */
export function classifyMac(hvVmmPresent: string, model: string): { guest: boolean; hint?: string } {
  if (hvVmmPresent.trim() === "1") return { guest: true, hint: `hypervisor guest (${model.trim() || "Mac"})` };
  return classifyVm([model]);
}

/** Linux: the cpuinfo "hypervisor" flag is set only in guests (WSL included). */
export function classifyLinux(vendor: string, product: string, cpuinfo: string): { guest: boolean; hint?: string } {
  const v = classifyVm([vendor, product]);
  if (v.guest) return v;
  if (/^flags\s*:.*\bhypervisor\b/m.test(cpuinfo)) return { guest: true, hint: `hypervisor guest (${product.trim() || vendor.trim() || "Linux"})` };
  return { guest: false };
}

const readText = (p: string) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };

export async function detectVm(platform = process.platform): Promise<{ guest: boolean; hint?: string }> {
  if (platform === "win32") {
    const out = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$c=Get-CimInstance Win32_ComputerSystem; $b=Get-CimInstance Win32_BIOS; " +
      "@($c.Manufacturer,$c.Model,$b.Manufacturer,$b.SMBIOSBIOSVersion,$b.SerialNumber) -join \"`n\""]);
    return classifyVm(out.split(/\r?\n/));
  }
  if (platform === "darwin") {
    return classifyMac(await run("sysctl", ["-n", "kern.hv_vmm_present"]), await run("sysctl", ["-n", "hw.model"]));
  }
  return classifyLinux(readText("/sys/class/dmi/id/sys_vendor"), readText("/sys/class/dmi/id/product_name"), readText("/proc/cpuinfo"));
}

/** Remote desktop / SSH session hints from this process's own environment and the process list. */
export function classifyRemote(platform: string, env: Record<string, string | undefined>, procs: string[]): { active: boolean; hint?: string } {
  const running = new Set(procs.map(normalise));
  if (platform === "win32") {
    const s = env.SESSIONNAME ?? "";
    if (/^rdp-/i.test(s)) return { active: true, hint: `Remote Desktop (${s})` };
  } else if (platform === "darwin") {
    // macOS Screen Sharing / Remote Management run only while someone is connected
    if (running.has("screensharingd")) return { active: true, hint: "macOS Screen Sharing" };
  } else {
    if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return { active: true, hint: "SSH session" };
    if (env.XRDP_SESSION || running.has("xrdp-sesman") && running.has("xrdp")) return { active: true, hint: "xrdp session" };
    // a host before the colon (localhost:10.0) is an X display forwarded over the network; local ones are ":0"
    if (/^[\w.-]+:\d+/.test(env.DISPLAY ?? "")) return { active: true, hint: `forwarded display ${env.DISPLAY}` };
  }
  return { active: false };
}

export async function detectRemote(platform = process.platform, procs?: string[]): Promise<{ active: boolean; hint?: string }> {
  const quick = classifyRemote(platform, process.env, procs ?? []);
  if (quick.active || platform !== "win32") return quick;
  // the session may have been taken over by RDP after the app started (SESSIONNAME is fixed at logon)
  const out = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SystemInformation]::TerminalServerSession"]);
  return /true/i.test(out) ? { active: true, hint: "Remote Desktop session" } : quick;
}

/** Quit running processes with these executable names (already checked against the watch list). */
export async function killProcesses(procs: string[], platform = process.platform): Promise<void> {
  for (const p of procs) {
    if (!/^[\w .+-]{1,64}$/.test(p)) continue;
    if (platform === "win32") await run("taskkill", ["/F", "/T", "/IM", `${p}.exe`]);
    else await run("pkill", ["-x", p]);
  }
}

let buildHash: Promise<{ packaged: boolean; hash?: string }> | null = null;
/** SHA-256 of the packaged app (resources/app.asar); compared on the server with the release's hashes. */
export function appBuild(packaged: boolean, resourcesPath: string): Promise<{ packaged: boolean; hash?: string }> {
  if (buildHash) return buildHash;
  const asar = join(resourcesPath, "app.asar");
  buildHash = !packaged || !existsSync(asar) ? Promise.resolve({ packaged: false }) : new Promise((resolve) => {
    const h = createHash("sha256");
    // Electron's fs treats app.asar as a folder; original-fs reads the archive file itself
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fsMod: typeof import("node:fs") = process.versions.electron ? require("original-fs") : require("node:fs");
    fsMod.createReadStream(asar).on("data", (d) => h.update(d)).on("end", () => resolve({ packaged: true, hash: h.digest("hex") }))
      .on("error", () => resolve({ packaged: true }));
  });
  return buildHash;
}
