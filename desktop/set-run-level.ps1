<#
.SYNOPSIS
  Set the run level of the bunshin desktop helper's scheduled task and restart the helper.
  Windows PowerShell 5.1 compatible; ASCII only.

.DESCRIPTION
  -Elevated 1 makes the helper run with the highest privileges of its user ("Highest"),
  -Elevated 0 with a normal token ("Limited"). The running helper is ended and the task is
  started again, so the new level takes effect at once; the script waits up to 10 seconds for
  the task to be running. Needs an elevated (administrator) session.

  Used by install\install.ps1 after it registered the task, and by the gate when the
  "elevated desktop helper" switch of a machine changes, so there is one implementation.

  Prints exactly one line of JSON on stdout:
    {"ok":true,"runLevel":"Highest"}     exit code 0
    {"ok":false,"error":"..."}           exit code 1
  ok:true means the task has the requested level. When nobody is logged on at the desktop the
  helper cannot start right now; it starts with the new level at the next logon.

.EXAMPLE
  powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File desktop\set-run-level.ps1 -Elevated 1
#>
[CmdletBinding()]
param(
  # Checked below, not by the parameter binder: a wrong value must still produce the JSON line.
  [string] $Elevated = '',
  [string] $TaskName = 'bunshin-desktop'
)

$ErrorActionPreference = 'Stop'

# JSON string body, ASCII only (anything else as \uXXXX): error messages of Windows are
# localized and the caller must be able to parse the line whatever the console code page is.
function ConvertTo-JsonText([string] $s) {
  $sb = New-Object Text.StringBuilder
  foreach ($ch in $s.ToCharArray()) {
    $n = [int] $ch
    if ($n -eq 34) { [void] $sb.Append('\"') }
    elseif ($n -eq 92) { [void] $sb.Append('\\') }
    elseif ($n -lt 32 -or $n -gt 126) { [void] $sb.Append('\u' + $n.ToString('x4')) }
    else { [void] $sb.Append($ch) }
  }
  return $sb.ToString()
}

function Write-Result([string] $line, [int] $code) {
  [Console]::Out.WriteLine($line)
  exit $code
}

try {
  if ($Elevated -ne '0' -and $Elevated -ne '1') {
    throw 'usage: set-run-level.ps1 -Elevated <0|1> [-TaskName <name>]'
  }
  $level = 'Limited'
  if ($Elevated -eq '1') { $level = 'Highest' }

  $me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'changing the run level of the desktop helper needs elevation: run this from an elevated (administrator) session'
  }

  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) {
    throw ('the scheduled task "' + $TaskName + '" does not exist: run the bunshin installer again')
  }
  if ([string] $task.Principal.RunLevel -ne $level) {
    $task.Principal.RunLevel = $level
    Set-ScheduledTask -InputObject $task | Out-Null
    $now = [string] (Get-ScheduledTask -TaskName $TaskName).Principal.RunLevel
    if ($now -ne $level) { throw ('the run level of "' + $TaskName + '" is still ' + $now) }
  }

  # End the running helper: it keeps the token it was started with. A helper that was started by
  # hand (not by the task) is ended too, or it would keep the new one from starting.
  try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch { }
  Get-Process -Name 'bunshin-desktop' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  for ($i = 0; $i -lt 15 -and (Get-Process -Name 'bunshin-desktop' -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 200 }

  # Start it again and wait up to 10 s. Not running after that is not a failure of this script:
  # the level is set, and with nobody logged on at the desktop the task cannot start now.
  try {
    Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    for ($i = 0; $i -lt 50; $i++) {
      if ([string] (Get-ScheduledTask -TaskName $TaskName).State -eq 'Running') { break }
      Start-Sleep -Milliseconds 200
    }
  } catch { }

  Write-Result ('{"ok":true,"runLevel":"' + $level + '"}') 0
} catch {
  Write-Result ('{"ok":false,"error":"' + (ConvertTo-JsonText ([string] $_.Exception.Message)) + '"}') 1
}
