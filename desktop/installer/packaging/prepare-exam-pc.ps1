<#
  Scribelab: harden a lab PC's exam account for Exam mode (run as administrator).
  docs/exam-mode.md, "Lab PCs". Optional: Exam mode works without it.

  For one local Windows account (the one students sign in to for exams) it sets:
    - Windows-key shortcuts off (Win+D, Win+Tab, Win+R ...)      Explorer policy NoWinKeys
    - Task Manager off                                           System policy DisableTaskMgr
    - notification pop-ups off (so a toast never steals focus)   PushNotifications ToastEnabled=0
    - Scribelab starts at sign-in                                Run key (with -App)
  Ctrl+Alt+Del itself can't be turned off; that is by Windows' design.

    powershell -ExecutionPolicy Bypass -File prepare-exam-pc.ps1 -User exam [-App "C:\Program Files\Scribelab\studentide.exe"]
    powershell -ExecutionPolicy Bypass -File prepare-exam-pc.ps1 -User exam -Undo

  The account must exist and must not be an administrator. Settings take effect at its next sign-in.
  Exit codes: 0 done, 1 failed.
#>
param(
  [Parameter(Mandatory = $true)][string]$User,
  [string]$App,
  [switch]$Undo
)
$ErrorActionPreference = 'Stop'

$id = [Security.Principal.WindowsIdentity]::GetCurrent()
if (-not ([Security.Principal.WindowsPrincipal]$id).IsInRole('Administrators')) { Write-Error 'Run this script as an administrator.'; exit 1 }

$account = Get-LocalUser -Name $User -ErrorAction SilentlyContinue
if (-not $account) { Write-Error "No local account named '$User'."; exit 1 }
if (Get-LocalGroupMember -Group Administrators -ErrorAction SilentlyContinue | Where-Object { $_.SID -eq $account.SID }) {
  Write-Error "'$User' is an administrator; use an ordinary account for exams."; exit 1
}
$sid = $account.SID.Value

# The account's registry: live under HKU\<SID> when signed in, otherwise load its NTUSER.DAT.
$loaded = $false
if (-not (Test-Path "Registry::HKEY_USERS\$sid")) {
  $profilePath = (Get-CimInstance Win32_UserProfile | Where-Object { $_.SID -eq $sid }).LocalPath
  if (-not $profilePath) { Write-Error "'$User' has never signed in on this PC; sign in once, then run this again."; exit 1 }
  & reg.exe load "HKU\$sid" (Join-Path $profilePath 'NTUSER.DAT') | Out-Null
  if ($LASTEXITCODE -ne 0) { Write-Error 'Could not load the account settings (is it signed in elsewhere?).'; exit 1 }
  $loaded = $true
}
$root = "Registry::HKEY_USERS\$sid\Software"

function Set-Value($path, $name, $value, $type = 'DWord') {
  if (-not (Test-Path $path)) { New-Item -Path $path -Force | Out-Null }
  New-ItemProperty -Path $path -Name $name -Value $value -PropertyType $type -Force | Out-Null
}
function Remove-Value($path, $name) {
  if (Test-Path $path) { Remove-ItemProperty -Path $path -Name $name -ErrorAction SilentlyContinue }
}

try {
  $explorer = "$root\Microsoft\Windows\CurrentVersion\Policies\Explorer"
  $system = "$root\Microsoft\Windows\CurrentVersion\Policies\System"
  $toasts = "$root\Microsoft\Windows\CurrentVersion\PushNotifications"
  $run = "$root\Microsoft\Windows\CurrentVersion\Run"
  if ($Undo) {
    Remove-Value $explorer 'NoWinKeys'; Remove-Value $system 'DisableTaskMgr'; Remove-Value $toasts 'ToastEnabled'; Remove-Value $run 'Scribelab'
    Write-Output "Exam settings removed for '$User'."
  } else {
    Set-Value $explorer 'NoWinKeys' 1
    Set-Value $system 'DisableTaskMgr' 1
    Set-Value $toasts 'ToastEnabled' 0
    if ($App) {
      if (-not (Test-Path $App)) { Write-Error "No app at $App"; exit 1 }
      Set-Value $run 'Scribelab' "`"$App`"" 'String'
    }
    Write-Output "Exam settings applied for '$User'. They take effect at the account's next sign-in."
  }
} finally {
  if ($loaded) { [gc]::Collect(); & reg.exe unload "HKU\$sid" | Out-Null }
}
exit 0
