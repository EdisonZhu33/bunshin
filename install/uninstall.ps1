<#
.SYNOPSIS
  bunshin uninstaller for Windows (Windows PowerShell 5.1; elevates itself).

.DESCRIPTION
  Runs `bunshin uninstall` (DESIGN 13.3): removes MCP registrations, the authorized_keys block,
  the scheduled task, the shortcut, the PATH entry, the firewall rule and sshd changes recorded
  in install-state.json, the install directory and, unless -KeepData, the client home and gate
  data.

  When the app is gone or its uninstall fails, this script undoes the same things itself from
  install-state.json (the fallback). In both cases only bunshin's own directories inside the
  install directory are deleted, and only when the directory carries bunshin's markers; anything
  else found there is kept and listed. Files that are in use are registered for deletion at the
  next restart and listed.

  ASCII-only like install.ps1 (works with `irm | iex` and `-File` on any code page).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File "$env:ProgramData\bunshin\app\install\uninstall.ps1"
#>
[CmdletBinding()]
param(
  [switch] $KeepData,
  [switch] $Yes,
  [switch] $Relaunched
)

$BunshinSelf = ''
if ($MyInvocation.MyCommand.CommandType -eq 'ExternalScript') { $BunshinSelf = $MyInvocation.MyCommand.Path }

& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $RawBase = 'https://raw.githubusercontent.com/EdisonZhu33/bunshin/main/install'
  if ($env:BUNSHIN_INSTALL_BASE) { $RawBase = $env:BUNSHIN_INSTALL_BASE.TrimEnd('/') }
  $Root = Join-Path $env:ProgramData 'bunshin'
  if ($env:BUNSHIN_ROOT) { $Root = $env:BUNSHIN_ROOT }
  $StateFile = Join-Path $Root 'data\install-state.json'
  $TaskName = 'bunshin-desktop'
  $St = @{
    code = 1
    kept = (New-Object System.Collections.Generic.List[string])
    pending = (New-Object System.Collections.Generic.List[string])
    stuck = (New-Object System.Collections.Generic.List[string])
  }
  # The children of the install directory that bunshin creates. Nothing else in it is deleted.
  $Known = @('app', 'app.prev', 'bin', 'node', 'engine', 'run')
  # What an interrupted install, update or rollback of bunshin can leave next to them
  # (app.swap-<pid>: src/ops/bundle.js rollbackApp; engine.old- / engine.staging-:
  # src/ops/engine-install.js; tmp-update-: src/ops/update.js; <dir>.new-<guid>: a directory
  # install.ps1 New-ClosedDir made and had not yet renamed into place; update.lock,
  # update.takeover.lock (the guard held while a stale lock is replaced) and the
  # .stale-<hex>.lock names of both: src/ops/lockfile.js, held by `bunshin update` and install.ps1).
  $KnownLeftover = '^(app\.new|app\.prev\.old|app\.prev-\d+|app\.swap-\d+|(bin|data|run)\.new-[0-9a-f]{32}|node\.new|node\.old-\d+|engine\.old-[0-9a-f]+|engine\.staging-[0-9a-f]+|tmp-install-[0-9a-f]+|tmp-update-[0-9a-z]+|update(\.takeover)?(\.stale-[0-9a-f]+)?\.lock|incoming)$'

  function T([string] $s) { return [regex]::Unescape($s) }
  function Say([string] $m) { Write-Host $m }
  function Warn([string] $m) { Write-Host ((T '\u6ce8\u610f\uff1a') + $m) -ForegroundColor Yellow }

  function Test-Admin {
    $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  }

  function Quote-Arg([string] $s) {
    $s = $s -replace '(\\*)"', '$1$1\"'
    $s = $s -replace '(\\+)$', '$1$1'
    return '"' + $s + '"'
  }

  # node.exe used by the installed launcher: ROOT\node, else the path pinned in bunshin.cmd, else PATH.
  function Find-Node {
    $ours = Join-Path $Root 'node\node.exe'
    if (Test-Path -LiteralPath $ours) { return $ours }
    $cmd = Join-Path $Root 'bin\bunshin.cmd'
    if (Test-Path -LiteralPath $cmd) {
      foreach ($line in [IO.File]::ReadAllLines($cmd)) {
        if ($line -match '^set "BUNSHIN_NODE=(.+)"\s*$' -and $Matches[1] -ne 'node' -and (Test-Path -LiteralPath $Matches[1])) { return $Matches[1] }
      }
    }
    $g = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($g) { return $g.Source }
    return $null
  }

  # The install directory is bunshin's only when it carries one of these.
  function Test-RootMarkers {
    return ((Test-Path -LiteralPath (Join-Path $Root 'app\bin\bunshin.mjs')) -or (Test-Path -LiteralPath $StateFile))
  }

  # --- deleting --------------------------------------------------------------------------------
  # Stop what still runs from the install directory (the management UI, an MCP gateway, gate
  # sessions, the helper): their files could not be deleted. This script's own process and the
  # ones it was started from are left alone.
  function Stop-RootProcesses {
    $prefix = $Root.TrimEnd('\') + '\'
    $procs = @(Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue)
    $parentOf = @{}
    foreach ($p in $procs) { $parentOf[[int] $p.ProcessId] = [int] $p.ParentProcessId }
    $skip = @{}
    $cur = [int] $PID
    for ($i = 0; $i -lt 32 -and $cur -gt 0 -and -not $skip.ContainsKey($cur); $i++) {
      $skip[$cur] = $true
      if ($parentOf.ContainsKey($cur)) { $cur = $parentOf[$cur] } else { $cur = 0 }
    }
    foreach ($p in $procs) {
      $id = [int] $p.ProcessId
      if ($skip.ContainsKey($id)) { continue }
      $exe = [string] $p.ExecutablePath
      $cl = [string] $p.CommandLine
      $ours = $false
      if ($exe -and $exe.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { $ours = $true }
      # A system Node running bunshin's code.
      if ([string] $p.Name -ieq 'node.exe' -and $cl -and $cl.IndexOf($prefix, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $ours = $true }
      if ($ours) {
        try { Stop-Process -Id $id -Force -ErrorAction Stop; Say ((T '\u5df2\u7ed3\u675f\u8fdb\u7a0b ') + $p.Name + ' (' + $id + ')') } catch { }
      }
    }
    Start-Sleep -Milliseconds 500
  }

  # Delete a tree and go on past files that are in use. Links are removed, never followed.
  function Remove-Tree([string] $path) {
    $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    if (-not $item) { return }
    $link = (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)
    if ($item.PSIsContainer -and -not $link) {
      try { [IO.Directory]::Delete($path, $true); return } catch { }
      foreach ($c in @(Get-ChildItem -LiteralPath $path -Force -ErrorAction SilentlyContinue)) { Remove-Tree $c.FullName }
      try { [IO.Directory]::Delete($path, $false) } catch { }
      return
    }
    try {
      if ($item.PSIsContainer) { [IO.Directory]::Delete($path, $false) }
      else {
        if ($item.IsReadOnly) { $item.IsReadOnly = $false }
        [IO.File]::Delete($path)
      }
    } catch { }
  }

  # What is still there is in use: register it for deletion at the next restart (files first,
  # then directories from the deepest up, because a directory is deleted only when empty).
  function Register-RebootDelete([string] $path) {
    $all = @()
    $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    if (-not $item) { return }
    if ($item.PSIsContainer -and (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0)) {
      $rest = @(Get-ChildItem -LiteralPath $path -Recurse -Force -ErrorAction SilentlyContinue)
      $all += @($rest | Where-Object { -not $_.PSIsContainer } | ForEach-Object { $_.FullName })
      $all += @($rest | Where-Object { $_.PSIsContainer } | Sort-Object -Property @{ Expression = { $_.FullName.Length } } -Descending | ForEach-Object { $_.FullName })
    }
    $all += $path
    $ok = $true
    try {
      if (-not ('Bunshin.NativeFile' -as [type])) {
        Add-Type -Namespace Bunshin -Name NativeFile -MemberDefinition '[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool MoveFileEx(string lpExistingFileName, IntPtr lpNewFileName, int dwFlags);'
      }
      foreach ($p in $all) {
        $full = $p
        if ($full.Length -ge 248 -and $full -match '^[A-Za-z]:\\') { $full = '\\?\' + $full }
        # MOVEFILE_DELAY_UNTIL_REBOOT with no new name = delete at the next restart
        if (-not [Bunshin.NativeFile]::MoveFileEx($full, [IntPtr]::Zero, 4)) { $ok = $false }
      }
    } catch { $ok = $false }
    if ($ok) { [void] $St.pending.Add($path) } else { [void] $St.stuck.Add($path) }
  }

  function Remove-Known([string] $path) {
    Remove-Tree $path
    if (Test-Path -LiteralPath $path) { Register-RebootDelete $path }
  }

  # The only place that deletes inside the install directory. Called after a successful
  # `bunshin uninstall`, or by the fallback when the directory carries bunshin's markers.
  function Remove-RootFiles {
    if (-not (Test-Path -LiteralPath $Root)) { return }
    Stop-RootProcesses
    $names = @($Known)
    if (-not $KeepData) { $names += 'data' }
    foreach ($item in @(Get-ChildItem -LiteralPath $Root -Force -ErrorAction SilentlyContinue)) {
      $n = $item.Name.ToLowerInvariant()
      if ($names -contains $n -or $n -match $KnownLeftover) { Remove-Known $item.FullName; continue }
      if ($n -eq 'data') { [void] $St.kept.Add($item.FullName + (T '\uff08\u5b88\u95e8\u6570\u636e\uff0c\u6309 -KeepData \u4fdd\u7559\uff09')); continue }
      [void] $St.kept.Add($item.FullName + (T '\uff08\u4e0d\u662f bunshin \u7684\u6587\u4ef6\uff09'))
    }
    # The directory itself goes only when nothing is left in it.
    if (@(Get-ChildItem -LiteralPath $Root -Force -ErrorAction SilentlyContinue).Count -eq 0) {
      try { Remove-Item -LiteralPath $Root -Force -ErrorAction Stop } catch { Register-RebootDelete $Root }
    }
  }

  # --- fallback: undo what install-state.json records ------------------------------------------
  # Remove the managed block from administrators_authorized_keys; every other line stays.
  function Remove-KeysBlock([bool] $created) {
    $file = Join-Path $env:ProgramData 'ssh\administrators_authorized_keys'
    if (-not (Test-Path -LiteralPath $file)) { return }
    $text = [IO.File]::ReadAllText($file)
    $begin = '# >>> bunshin managed block'
    $end = '# <<< bunshin managed block'
    if ($text.IndexOf($begin) -lt 0) { return }
    $nl = "`n"
    if ($text.Contains("`r`n")) { $nl = "`r`n" }
    $lines = @($text -split "`r?`n")
    if ($lines.Count -gt 0 -and $lines[$lines.Count - 1] -eq '') { $lines = @($lines | Select-Object -First ($lines.Count - 1)) }
    $out = New-Object System.Collections.Generic.List[string]
    $i = 0
    while ($i -lt $lines.Count) {
      $line = $lines[$i].Trim()
      if (-not $line.StartsWith($begin)) { $out.Add($lines[$i]); $i++; continue }
      $last = -1
      for ($j = $i + 1; $j -lt $lines.Count; $j++) {
        $l = $lines[$j].Trim()
        if ($l.StartsWith($end)) { $last = $j; break }
        if ($l.StartsWith($begin)) { break }
      }
      if ($last -lt 0) {
        # No end marker: drop only the lines that are clearly bunshin's.
        $last = $i
        while ($last + 1 -lt $lines.Count -and ($lines[$last + 1].Trim() -eq '' -or $lines[$last + 1] -cmatch '\sbunshin:(pair|[a-z0-9][a-z0-9-]*:(ai|admin))\s*$')) { $last++ }
      }
      $i = $last + 1
    }
    $next = ''
    if ($out.Count -gt 0) { $next = ($out.ToArray() -join $nl) + $nl }
    if (-not $next.Trim() -and $created) {
      Remove-Item -LiteralPath $file -Force
      Say ((T '\u5df2\u5220\u9664 ') + $file + (T '\uff08\u7531 bunshin \u521b\u5efa\uff09'))
      return
    }
    # Written in place so the file keeps its ACL (sshd refuses the file otherwise).
    $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes($next)
    $fs = [IO.File]::Open($file, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::Read)
    try {
      $fs.Write($bytes, 0, $bytes.Length)
      $fs.SetLength($bytes.Length)
      $fs.Flush()
    } finally { $fs.Close() }
    Say ((T '\u5df2\u79fb\u9664 ') + $file + (T ' \u4e2d\u7684 bunshin \u533a\u5757'))
  }

  # Remove exactly the entry the installer added to the Machine Path (CONTRACTS J.1).
  function Remove-MachinePath([string] $dir) {
    $want = $dir.TrimEnd('\')
    $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\CurrentControlSet\Control\Session Manager\Environment', $true)
    if (-not $key) { return }
    try {
      $cur = [string] $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      $parts = @($cur -split ';')
      $keep = @($parts | Where-Object { [Environment]::ExpandEnvironmentVariables($_).Trim().TrimEnd('\') -ine $want })
      if (-not $cur -or $keep.Count -eq $parts.Count) { return }
      $key.SetValue('Path', ($keep -join ';'), $key.GetValueKind('Path'))
    } finally { $key.Close() }
    try {
      if (-not ('Bunshin.NativeEnv' -as [type])) {
        Add-Type -Namespace Bunshin -Name NativeEnv -MemberDefinition '[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'
      }
      $r = [UIntPtr]::Zero
      [void] [Bunshin.NativeEnv]::SendMessageTimeout([IntPtr] 0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref] $r)
    } catch { }
    Say ((T '\u5df2\u4ece\u7cfb\u7edf PATH \u79fb\u9664 ') + $want)
  }

  function Remove-Leftovers {
    $state = $null
    if (Test-Path -LiteralPath $StateFile) {
      try { $state = [IO.File]::ReadAllText($StateFile) | ConvertFrom-Json } catch { Warn ((T 'install-state.json \u8bfb\u4e0d\u4e86\uff0c\u53ea\u80fd\u6e05\u7406\u56fa\u5b9a\u540d\u5b57\u7684\u9879\u76ee\uff1a') + $_.Exception.Message) }
    }
    # Which of the engine's own state directories the engine install created: read now, the
    # engine directory is deleted later. $null = no record.
    $engineState = $null
    $marker = Join-Path $Root 'engine\bunshin-engine.json'
    if (Test-Path -LiteralPath $marker) {
      try {
        $m = [IO.File]::ReadAllText($marker) | ConvertFrom-Json
        if ($m.PSObject.Properties['stateCreated']) { $engineState = @($m.stateCreated | ForEach-Object { ([string] $_).TrimEnd('\') }) }
      } catch { }
    }

    # Scheduled task, helper.
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
      Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
      Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
      Say ((T '\u5df2\u5220\u9664\u8ba1\u5212\u4efb\u52a1 ') + $TaskName)
    }
    Get-Process -Name 'bunshin-desktop' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

    # Start-menu shortcut.
    $lnk = Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\bunshin.lnk'
    if ($state -and $state.shortcut) { $lnk = [string] $state.shortcut }
    if (Test-Path -LiteralPath $lnk) { Remove-Item -LiteralPath $lnk -Force; Say ((T '\u5df2\u5220\u9664\u5feb\u6377\u65b9\u5f0f ') + $lnk) }

    # Firewall rule: only the one the installer recorded as its own.
    $rule = ''
    if ($state -and $state.firewall -and $state.firewall.rule) { $rule = [string] $state.firewall.rule }
    elseif ($state -and $state.firewallRule) { $rule = [string] $state.firewallRule }
    if ($rule -and (Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue)) {
      Remove-NetFirewallRule -Name $rule
      Say ((T '\u5df2\u5220\u9664\u9632\u706b\u5899\u89c4\u5219 ') + $rule)
    }

    # PATH: only when the installer added the entry.
    if ($state -and $state.pathAdded -eq $true) {
      try { Remove-MachinePath (Join-Path $Root 'bin') } catch { Warn ((T '\u6ca1\u80fd\u4ece\u7cfb\u7edf PATH \u79fb\u9664 bunshin\uff1a') + $_.Exception.Message) }
    }

    # authorized_keys.
    $created = $false
    if ($state -and $state.authorizedKeysCreated -eq $true) { $created = $true }
    try { Remove-KeysBlock $created } catch { Warn ((T 'authorized_keys \u91cc\u7684 bunshin \u533a\u5757\u6ca1\u80fd\u79fb\u9664\uff1a') + $_.Exception.Message) }

    # sshd_config and the sshd service.
    $sshd = $null
    if ($state) { $sshd = $state.sshd }
    $cfg = Join-Path $env:ProgramData 'ssh\sshd_config'
    $restart = $false
    if ($sshd -and $sshd.configBackup) {
      $bak = [string] $sshd.configBackup
      if (Test-Path -LiteralPath $bak) {
        Copy-Item -LiteralPath $bak -Destination $cfg -Force
        Remove-Item -LiteralPath $bak -Force
        $restart = $true
        Say (T 'sshd_config \u5df2\u6062\u590d\u4e3a\u5b89\u88c5\u524d\u7684\u5185\u5bb9')
      }
    } elseif ($sshd -and $sshd.configCreated -eq $true) {
      if (Test-Path -LiteralPath $cfg) { Remove-Item -LiteralPath $cfg -Force; $restart = $true; Say (T '\u5df2\u5220\u9664 bunshin \u521b\u5efa\u7684 sshd_config') }
    }
    # What the service was before the first install: the recorded word; Absent when an older
    # installer recorded that it installed the OpenSSH server itself; else not known.
    $before = ''
    $clientOnly = $false
    if ($state -and $state.clientOnly -eq $true) { $clientOnly = $true }
    if ($sshd) {
      $sb = [string] $sshd.statusBefore
      if (@('Running', 'Stopped', 'Absent') -contains $sb) { $before = $sb }
      elseif (-not $sb -and $sshd.capabilityInstalled -eq $true) { $before = 'Absent' }
    }
    $startup = ''
    if ($sshd -and (@('Automatic', 'Manual', 'Disabled') -contains [string] $sshd.startupTypeBefore)) { $startup = [string] $sshd.startupTypeBefore }
    elseif ($before -eq 'Absent') { $startup = 'Manual' }
    $svc = Get-Service -Name sshd -ErrorAction SilentlyContinue
    if ($svc) {
      if ($before -eq 'Stopped' -or $before -eq 'Absent') {
        # It was not running before bunshin was installed: put that back.
        Stop-Service -Name sshd -Force -ErrorAction SilentlyContinue
        if ($before -eq 'Absent') { Say (T 'OpenSSH \u670d\u52a1\u5668\u5df2\u505c\u6b62\uff08\u5b83\u7531 bunshin \u5b89\u88c5\uff1b\u4e0d\u518d\u9700\u8981\u7684\u8bdd\u53ef\u4ee5\u5728\u300c\u53ef\u9009\u529f\u80fd\u300d\u91cc\u5378\u8f7d\uff09') }
        else { Say (T 'OpenSSH \u670d\u52a1\u5668\u5df2\u505c\u6b62\uff08\u5b89\u88c5 bunshin \u4e4b\u524d\u5b83\u5c31\u662f\u505c\u7740\u7684\uff09') }
        if ($startup) { Set-Service -Name sshd -StartupType $startup; Say ((T 'sshd \u542f\u52a8\u7c7b\u578b\u5df2\u6062\u590d\u4e3a ') + $startup) }
      } else {
        if ($startup) { Set-Service -Name sshd -StartupType $startup; Say ((T 'sshd \u542f\u52a8\u7c7b\u578b\u5df2\u6062\u590d\u4e3a ') + $startup) }
        if ($restart -and $svc.Status -eq 'Running') { Restart-Service -Name sshd -Force -ErrorAction SilentlyContinue }
        # A client-only install (install.ps1 -ClientOnly) never touched sshd: nothing to say.
        if (-not $before -and -not $clientOnly -and $svc.Status -eq 'Running') {
          [void] $St.kept.Add((T 'OpenSSH \u670d\u52a1\u5668\uff08sshd\uff09\u4ecd\u5728\u8fd0\u884c\uff1a\u5b89\u88c5\u8bb0\u5f55\u91cc\u6ca1\u6709\u5b83\u5728\u5b89\u88c5 bunshin \u4e4b\u524d\u7684\u72b6\u6001\uff0c\u6240\u4ee5\u6ca1\u6709\u505c\u3002\u4e0d\u518d\u9700\u8981\u7684\u8bdd\uff0c\u5728\u7ba1\u7406\u5458 PowerShell \u91cc\u8fd0\u884c Stop-Service sshd'))
        }
      }
    }
    if (-not $state) {
      [void] $St.kept.Add((T '\u6ca1\u6709\u5b89\u88c5\u8bb0\u5f55\uff08install-state.json\uff09\uff1a\u9632\u706b\u5899\u89c4\u5219 bunshin-sshd\u3001sshd \u7684\u8bbe\u7f6e\u548c\u7cfb\u7edf PATH \u6ca1\u6709\u52a8\uff0c\u5982\u6709\u9700\u8981\u8bf7\u624b\u5de5\u68c0\u67e5'))
    }

    # The engine's own state in this account's profile: only what its install recorded as created.
    foreach ($rel in @('.claude-server-commander', '.claude-server-commander-logs')) {
      $p = Join-Path $env:USERPROFILE $rel
      if (-not (Test-Path -LiteralPath $p)) { continue }
      if ($null -ne $engineState -and ($engineState -icontains $p)) {
        Remove-Tree $p
        if (Test-Path -LiteralPath $p) { Register-RebootDelete $p } else { Say ((T '\u5df2\u5220\u9664\u5f15\u64ce\u81ea\u5df1\u7684\u8bb0\u5f55 ') + $p) }
      } elseif ($null -ne $engineState) {
        [void] $St.kept.Add($p + (T '\uff08\u5f15\u64ce Desktop Commander \u7684\u914d\u7f6e\u548c\u8c03\u7528\u65e5\u5fd7\uff1b\u5b89\u88c5 bunshin \u4e4b\u524d\u5c31\u6709\uff09'))
      } else {
        [void] $St.kept.Add($p + (T '\uff08\u5f15\u64ce Desktop Commander \u7684\u914d\u7f6e\u548c\u8c03\u7528\u65e5\u5fd7\uff1b\u6ca1\u6709\u5b89\u88c5\u8bb0\u5f55\uff0c\u4e0d\u80fd\u786e\u5b9a\u662f\u4e0d\u662f bunshin \u5e26\u6765\u7684\u3002\u4e0d\u518d\u9700\u8981\u53ef\u4ee5\u81ea\u5df1\u5220\u9664\uff09'))
      }
    }

    # Client home (keys, machine list) of this account.
    $clientHome = Join-Path $env:USERPROFILE '.bunshin'
    if ($env:BUNSHIN_HOME) { $clientHome = $env:BUNSHIN_HOME }
    if (Test-Path -LiteralPath $clientHome) {
      $looksOurs = (Test-Path -LiteralPath (Join-Path $clientHome 'config.json')) -or (Test-Path -LiteralPath (Join-Path $clientHome 'keys'))
      if ($KeepData) {
        [void] $St.kept.Add($clientHome + (T '\uff08\u5bc6\u94a5\u548c\u673a\u5668\u5217\u8868\uff0c\u6309 -KeepData \u4fdd\u7559\uff09'))
      } elseif ($looksOurs) {
        Remove-Tree $clientHome
        if (Test-Path -LiteralPath $clientHome) { Register-RebootDelete $clientHome } else { Say ((T '\u5df2\u5220\u9664\u5ba2\u6237\u7aef\u76ee\u5f55 ') + $clientHome + (T '\uff08\u5bc6\u94a5\u3001\u673a\u5668\u5217\u8868\uff09')) }
      } else {
        [void] $St.kept.Add($clientHome + (T '\uff08\u770b\u8d77\u6765\u4e0d\u662f bunshin \u7684\u5ba2\u6237\u7aef\u76ee\u5f55\uff09'))
      }
    }
    [void] $St.kept.Add((T 'Claude Code / Codex \u91cc\u540d\u4e3a bunshin \u7684 MCP \u6ce8\u518c\u548c\u8bf4\u660e\u5757\uff08\u7a0b\u5e8f\u6587\u4ef6\u4e0d\u5728\u4e86\uff0c\u6ca1\u6cd5\u81ea\u52a8\u79fb\u9664\uff1b\u53ef\u4ee5\u8fd0\u884c claude mcp remove bunshin\uff0c\u5e76\u5220\u6389 CLAUDE.md / AGENTS.md \u91cc\u7684 bunshin \u8bf4\u660e\u5757\uff09'))
  }

  function Main {
    if (-not (Test-Admin)) {
      if ($Relaunched) { throw (T '\u63d0\u5347\u6743\u9650\u5931\u8d25\uff1a\u4ecd\u7136\u4e0d\u662f\u7ba1\u7406\u5458\u3002') }
      Say (T '\u9700\u8981\u7ba1\u7406\u5458\u6743\u9650\uff0c\u6b63\u5728\u8bf7\u6c42\u63d0\u5347\uff08\u8bf7\u5728 UAC \u7a97\u53e3\u70b9\u300c\u662f\u300d\uff09\u2026')
      $self = $BunshinSelf
      if (-not $self -or -not (Test-Path -LiteralPath $self)) {
        $self = Join-Path $env:TEMP 'bunshin-uninstall.ps1'
        $r = Invoke-WebRequest -UseBasicParsing -Uri ($RawBase + '/uninstall.ps1')
        [IO.File]::WriteAllText($self, [string] $r.Content, (New-Object Text.UTF8Encoding($false)))
      }
      $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Quote-Arg $self), '-Relaunched')
      if ($KeepData) { $a += '-KeepData' }
      if ($Yes) { $a += '-Yes' }
      try {
        $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList ($a -join ' ') -Wait -PassThru
      } catch {
        throw (T '\u6ca1\u6709\u83b7\u5f97\u7ba1\u7406\u5458\u6743\u9650\uff08UAC \u88ab\u53d6\u6d88\uff09\u3002')
      }
      $St.code = $p.ExitCode
      return
    }

    $interactive = [Environment]::UserInteractive -and -not [Console]::IsInputRedirected
    if (-not $Yes) {
      if (-not $interactive) { throw (T '\u6ca1\u6709\u7ec8\u7aef\u53ef\u4ee5\u786e\u8ba4\uff1a\u52a0 -Yes \u624d\u4f1a\u5378\u8f7d\u3002') }
      if ($KeepData) { Say ((T '\u5c06\u5378\u8f7d bunshin\uff08\u4fdd\u7559\u5bc6\u94a5\u3001\u673a\u5668\u5217\u8868\u548c\u5b88\u95e8\u6570\u636e\uff09\uff1a') + $Root) }
      else { Say ((T '\u5c06\u5378\u8f7d bunshin\uff0c\u5e76\u5220\u9664\u672c\u673a\u7684 bunshin \u5bc6\u94a5\u3001\u673a\u5668\u5217\u8868\u548c\u5b88\u95e8\u6570\u636e\uff1a') + $Root) }
      $ans = Read-Host (T '\u7ee7\u7eed\uff1f[y/N]')
      if (-not $ans -or $ans.Trim() -notmatch '^(?i)(y|yes|\u662f)$') { Say (T '\u5df2\u53d6\u6d88\u3002'); $St.code = 1; return }
    }

    # Never keep a working directory inside ROOT (it could not be deleted).
    Set-Location -LiteralPath $env:TEMP
    $node = Find-Node
    $app = Join-Path $Root 'app\bin\bunshin.mjs'
    $done = $false
    if ($node -and (Test-Path -LiteralPath $app)) {
      $a = @($app, 'uninstall', '--yes')
      if ($KeepData) { $a += '--keep-data' }
      $before = $env:BUNSHIN_ROOT
      $env:BUNSHIN_ROOT = $Root
      $code = 1
      try { & $node @a; $code = $LASTEXITCODE } catch { $code = 1 } finally { $env:BUNSHIN_ROOT = $before }
      if ($code -eq 0) { $done = $true }
      else { Warn ((T 'bunshin uninstall \u6ca1\u6709\u6210\u529f\uff08\u9000\u51fa\u7801 ') + $code + (T '\uff09\uff0c\u6539\u4e3a\u6309\u5b89\u88c5\u8bb0\u5f55\u76f4\u63a5\u6e05\u7406\u3002')) }
    } else {
      Warn (T '\u627e\u4e0d\u5230 bunshin \u7a0b\u5e8f\uff0c\u6309\u5b89\u88c5\u8bb0\u5f55\u76f4\u63a5\u6e05\u7406\u3002')
    }

    if ($done) {
      # Whatever the CLI could not delete because it was running from there itself.
      Remove-RootFiles
    } else {
      $marked = Test-RootMarkers
      Remove-Leftovers
      if ($marked) {
        Remove-RootFiles
        if ($KeepData -and (Test-Path -LiteralPath $StateFile)) { Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue }
      } elseif (Test-Path -LiteralPath $Root) {
        Warn ($Root + (T ' \u91cc\u6ca1\u6709 bunshin \u7684\u5b89\u88c5\u6807\u8bb0\uff08app\u005cbin\u005cbunshin.mjs \u6216 data\u005cinstall-state.json\uff09\uff1a\u91cc\u9762\u7684\u6587\u4ef6\u4e00\u4e2a\u90fd\u6ca1\u6709\u5220\u9664\u3002'))
      }
    }
    $St.code = 0

    if ($St.pending.Count -gt 0) {
      Warn (T '\u4e0b\u9762\u8fd9\u4e9b\u6b63\u88ab\u522b\u7684\u7a0b\u5e8f\u5360\u7528\uff08\u4f8b\u5982\u5f53\u524d\u76ee\u5f55\u5728\u91cc\u9762\u7684\u7ec8\u7aef\uff09\uff0c\u5df2\u767b\u8bb0\u4e3a\u4e0b\u6b21\u91cd\u542f\u7535\u8111\u65f6\u5220\u9664\uff1a')
      foreach ($p in $St.pending) { Say ('  ' + $p) }
    }
    if ($St.stuck.Count -gt 0) {
      Warn (T '\u4e0b\u9762\u8fd9\u4e9b\u6b63\u88ab\u5360\u7528\uff0c\u4e5f\u6ca1\u80fd\u767b\u8bb0\u4e3a\u91cd\u542f\u65f6\u5220\u9664\uff1a\u8bf7\u5173\u95ed\u5360\u7528\u5b83\u4eec\u7684\u7a0b\u5e8f\u540e\u624b\u5de5\u5220\u9664\uff1a')
      foreach ($p in $St.stuck) { Say ('  ' + $p) }
    }
    if ($St.kept.Count -gt 0) {
      Say (T '\u6ca1\u6709\u52a8\u7684\uff1a')
      foreach ($p in $St.kept) { Say ('  ' + $p) }
    }
    Say (T 'bunshin \u5df2\u5378\u8f7d\u3002')
  }

  try {
    Main
  } catch {
    Write-Host ''
    Write-Host ((T 'bunshin \u5378\u8f7d\u5931\u8d25\uff1a') + $_.Exception.Message) -ForegroundColor Red
    $St.code = 1
  }
  if ($Relaunched -and -not $Yes -and [Environment]::UserInteractive) { [void] (Read-Host (T '\u6309\u56de\u8f66\u952e\u5173\u95ed\u7a97\u53e3')) }
  if ($BunshinSelf) { exit $St.code }
}
