# Usage (PowerShell, on a Windows computer):
#   .\installer\planted-dll-sweep.ps1 -Exe <built installer> -Dir <an empty throwaway folder> [-SeparateCwd]
# It opens the installer window two or three times and closes it again. Never press Install.
# Pass: the planted run is "running", with 0 modules from the planted folder and 0 missing.
# A module count that is short on one run and whole on the next is timing: run it again.
#
# Planted-file sweep for the GUI installer.
# Puts an 8-byte junk file beside a copy of the installer for EVERY DLL name in System32, starts the
# copy, and compares what it loaded with a clean run. A junk file is never run: Windows refuses it.
# If Windows even LOOKS at one, the installer dies or a module goes missing, and that is a leak.
param(
  [Parameter(Mandatory=$true)][string]$Exe,
  [Parameter(Mandatory=$true)][string]$Dir,
  [int]$WaitSec = 10,
  [string[]]$Only,           # plant only these names (for narrowing down)
  [switch]$SeparateCwd       # also start with a current folder that is not the installer's folder
)
$ErrorActionPreference = 'Stop'
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class PinakoSweepEm { [DllImport("kernel32.dll")] public static extern uint SetErrorMode(uint m); }
"@
[PinakoSweepEm]::SetErrorMode(0x8003) | Out-Null   # no "Bad Image" boxes; the child inherits it

function Start-Probe([string]$exePath, [string]$cwd) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exePath; $psi.WorkingDirectory = $cwd; $psi.UseShellExecute = $false
  $p = [System.Diagnostics.Process]::Start($psi)
  Start-Sleep -Seconds $WaitSec
  $p.Refresh()
  $r = [ordered]@{ exited = $p.HasExited; code = $null; title = $null; modules = @() }
  if ($p.HasExited) {
    $r.code = ('0x{0:X8}' -f $p.ExitCode)
  } else {
    $r.title = $p.MainWindowTitle
    $r.modules = @($p.Modules | ForEach-Object { $_.FileName })
    & taskkill.exe /PID $p.Id /T /F | Out-Null     # only the process this script started, and its children
    $p.WaitForExit(5000) | Out-Null
  }
  return $r
}

$clean = Join-Path $Dir 'clean'; $planted = Join-Path $Dir 'planted'; $cwdOnly = Join-Path $Dir 'cwd'
foreach ($d in @($clean, $planted, $cwdOnly)) { New-Item -ItemType Directory -Force $d | Out-Null }
$name = Split-Path $Exe -Leaf
Copy-Item $Exe (Join-Path $clean $name) -Force
Copy-Item $Exe (Join-Path $planted $name) -Force

"== clean run"
$base = Start-Probe (Join-Path $clean $name) $clean
if ($base.exited) { "clean run EXITED $($base.code): cannot go on"; exit 2 }
"clean: running, title='$($base.title)', $($base.modules.Count) modules"

$sys = Join-Path $env:SystemRoot 'System32'
$names = if ($Only) { $Only } else { @(Get-ChildItem $sys -File | Where-Object { $_.Extension -in '.dll', '.drv' } | ForEach-Object { $_.Name }) }
Get-ChildItem $planted -File | Where-Object { $_.Name -ne $name } | Remove-Item -Force
$junk = [byte[]](0x4A, 0x55, 0x4E, 0x4B, 0, 1, 2, 3)
foreach ($n in $names) { [System.IO.File]::WriteAllBytes((Join-Path $planted $n), $junk) }
"planted $($names.Count) junk files beside the installer"

"== planted run"
$run = Start-Probe (Join-Path $planted $name) $planted
if ($run.exited) { "PLANTED RUN EXITED $($run.code)  <-- a planted file was looked at" }
else {
  "planted: running, title='$($run.title)', $($run.modules.Count) modules"
  $fromPlanted = @($run.modules | Where-Object { $_ -like "$planted*" -and (Split-Path $_ -Leaf) -ne $name })
  "modules loaded from the planted folder: $($fromPlanted.Count)"; $fromPlanted
  $baseNames = @($base.modules | ForEach-Object { (Split-Path $_ -Leaf).ToLower() } | Sort-Object -Unique)
  $runNames  = @($run.modules  | ForEach-Object { (Split-Path $_ -Leaf).ToLower() } | Sort-Object -Unique)
  $missing = @($baseNames | Where-Object { $_ -notin $runNames })
  "modules in the clean run but missing from the planted run: $($missing.Count)"; $missing
  $extra = @($runNames | Where-Object { $_ -notin $baseNames })
  "modules only in the planted run: $($extra.Count)"; $extra
  $outside = @($run.modules | Where-Object { $_ -notmatch '\\Windows\\(System32|WinSxS|SystemApps|Fonts|Globalization)\\' -and (Split-Path $_ -Leaf) -ne $name })
  "modules from outside the Windows folders:"; $outside
}

if ($SeparateCwd) {
  foreach ($n in $names) { [System.IO.File]::WriteAllBytes((Join-Path $cwdOnly $n), $junk) }
  "== run from the clean copy with the current folder full of junk"
  $c = Start-Probe (Join-Path $clean $name) $cwdOnly
  if ($c.exited) { "CWD RUN EXITED $($c.code)  <-- a planted file was looked at" }
  else {
    $cNames = @($c.modules | ForEach-Object { (Split-Path $_ -Leaf).ToLower() } | Sort-Object -Unique)
    $baseNames = @($base.modules | ForEach-Object { (Split-Path $_ -Leaf).ToLower() } | Sort-Object -Unique)
    "cwd: running, title='$($c.title)', $($c.modules.Count) modules; missing vs clean: " + (@($baseNames | Where-Object { $_ -notin $cNames }) -join ', ')
  }
}
$base.modules | Set-Content (Join-Path $Dir 'clean-modules.txt') -Encoding utf8
if (-not $run.exited) { $run.modules | Set-Content (Join-Path $Dir 'planted-modules.txt') -Encoding utf8 }
