# Scribelab exam key guard (Windows, experimental; docs/exam-mode.md "Windows key guard").
#
# While the exam window is in front, swallows the Windows keys, Alt+Tab, Alt+Esc and
# Ctrl+Esc, so a student can't switch away by accident. It is a low-level keyboard
# hook: every key passes through it, and it keeps none of them (no logging, no files,
# no network). It stops by itself when the Scribelab app exits.
#
# Started by desktop/app/src/main/modules/exam.ts only when the teacher turned on
# "Block the Windows key and Alt+Tab". It is a script, not a signed binary, so
# antivirus software may stop it; the app then records "key guard off" and carries on.
# Ctrl+Alt+Del can't be blocked by any app; that is by Windows' design.

param(
  [Parameter(Mandatory = $true)][int]$ParentPid,
  [Parameter(Mandatory = $true)][string]$Hwnd
)

$ErrorActionPreference = 'Stop'

Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class ScribelabKeyGuard {
  const int WH_KEYBOARD_LL = 13;
  const int LLKHF_ALTDOWN = 0x20;
  const int VK_TAB = 0x09, VK_ESCAPE = 0x1B, VK_LWIN = 0x5B, VK_RWIN = 0x5C, VK_CONTROL = 0x11;

  [StructLayout(LayoutKind.Sequential)]
  struct KBDLLHOOKSTRUCT { public int vkCode; public int scanCode; public int flags; public int time; public IntPtr extra; }

  delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);

  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int id, HookProc fn, IntPtr mod, uint thread);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int nCode, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vKey);
  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);

  static IntPtr hook = IntPtr.Zero;
  static IntPtr exam = IntPtr.Zero;
  static HookProc proc = Hook; // kept alive: the hook holds only a pointer

  static IntPtr Hook(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0 && GetForegroundWindow() == exam) {
      KBDLLHOOKSTRUCT k = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
      bool alt = (k.flags & LLKHF_ALTDOWN) != 0;
      bool ctrl = (GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0;
      if (k.vkCode == VK_LWIN || k.vkCode == VK_RWIN) return (IntPtr)1;
      if (alt && (k.vkCode == VK_TAB || k.vkCode == VK_ESCAPE)) return (IntPtr)1;
      if (ctrl && k.vkCode == VK_ESCAPE) return (IntPtr)1;
    }
    return CallNextHookEx(hook, nCode, wParam, lParam);
  }

  public static void Run(int parentPid, long hwnd) {
    exam = new IntPtr(hwnd);
    Process parent = Process.GetProcessById(parentPid);
    hook = SetWindowsHookEx(WH_KEYBOARD_LL, proc, GetModuleHandle(null), 0);
    if (hook == IntPtr.Zero) throw new Exception("hook refused: " + Marshal.GetLastWin32Error());
    Timer t = new Timer();
    t.Interval = 1000;
    t.Tick += (s, e) => { if (parent.HasExited) Application.Exit(); };
    t.Start();
    try { Application.Run(); } finally { UnhookWindowsHookEx(hook); }
  }
}
"@

[ScribelabKeyGuard]::Run($ParentPid, [long]$Hwnd)
