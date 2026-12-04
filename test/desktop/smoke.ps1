<#
.SYNOPSIS
  Smoke test for a running bunshin desktop helper (DESIGN section 7). Windows PowerShell 5.1.

.DESCRIPTION
  Reads the newest desktop-*.json in -RunDir (run this ELEVATED: the file is readable by
  Administrators only), connects to the helper and checks: ping and its feature list,
  pipelined requests, monitors, screenshots (saved as <OutDir>\shot.jpg), windows, input error
  paths, the input time budget, that a command still running ends when its connection closes,
  unknown method, and that a wrong token or a malformed line closes the connection.

  It shows no dialog, types nothing, clicks nothing and does not touch the clipboard. It runs
  one hidden command in the desktop session (ping to 127.0.0.1) and ends it again.
  With -Move it sends exactly one harmless action: a mouse move to the CURRENT cursor
  position (read from the helper right before).
  With -Dialog it opens one confirm dialog for about 12 seconds and tries to approve it
  without a real click (UI Automation invoke, BM_CLICK, posted mouse messages): the dialog
  must time out. Do not click it.
  With -Peer ID it also starts a gate session the way sshd would for the AI key of that
  accessor (<Launcher> gate --peer ID --key ai, SSH_ORIGINAL_COMMAND=bunshin mcp) and takes a
  PNG screenshot through the gate's screenshot tool (saved as <OutDir>\gate-shot.png). The
  accessor needs the screen permission; when it is set to "ask", answer the dialog. The call
  is written to the audit log of that accessor like any other.

  With -Install it first checks the install directory (the parent of -RunDir): owner and
  write access of node\node.exe, node, app\bin\bunshin.mjs and bin\bunshin.cmd, that every
  entry below ROOT except run is owned by SYSTEM or Administrators (run it elevated so data is
  included), and that no tmp-install-* work directory was left behind.

  Exit code = number of failed checks.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File test\desktop\smoke.ps1 -RunDir C:\Temp\bunshin-dev\run -OutDir C:\Temp\bunshin-dev -Move

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File test\desktop\smoke.ps1 -RunDir $env:ProgramData\bunshin\run -OutDir $env:TEMP -Dialog -Peer alice-laptop
#>
param(
  [Parameter(Mandatory = $true)] [string] $RunDir,
  [string] $OutDir = '',
  [string] $Version = '0.1.0',
  [switch] $Move,
  [switch] $Dialog,
  [string] $Peer = '',
  [string] $Launcher = '',
  [switch] $Install
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
if (-not $OutDir) { $OutDir = $RunDir }
Add-Type -AssemblyName System.Web.Extensions
Add-Type -AssemblyName System.Drawing
$ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$ser.MaxJsonLength = [int]::MaxValue

$script:failed = 0
$script:passed = 0
function Check([string] $name, [bool] $ok, [string] $detail = '') {
  if ($ok) { $script:passed++; Write-Output ('  ok   ' + $name) }
  else { $script:failed++; Write-Output ('  FAIL ' + $name + $(if ($detail) { ' -- ' + $detail } else { '' })) }
}

# ---- install directory (-Install) -------------------------------------------------------
# ROOT is the parent of -RunDir. Nothing but SYSTEM / Administrators may write the program
# files, in particular node.exe (bunshin.cmd prefers it and sshd starts it elevated), and the
# installer leaves no work directory behind.
if ($Install) {
  Write-Output '== install directory'
  $root = Split-Path -Parent $RunDir
  $trusted = @('S-1-5-18', 'S-1-5-32-544', 'S-1-3-0', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
  # The installer's $WriteMask: write data, append, write EA, delete child, write attributes,
  # DELETE, WRITE_DAC, WRITE_OWNER, GENERIC_ALL, GENERIC_WRITE.
  $writeMask = 0x500D0156
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  foreach ($rel in @('node\node.exe', 'node', 'app\bin\bunshin.mjs', 'bin\bunshin.cmd')) {
    $p = Join-Path $root $rel
    if (-not (Test-Path -LiteralPath $p)) { Write-Output ('  skip ' + $rel + ' (not there)'); continue }
    $acl = Get-Acl -LiteralPath $p
    $owner = [string] $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    Check ($rel + ': owner SYSTEM or Administrators') (@('S-1-5-18', 'S-1-5-32-544') -contains $owner) $owner
    $open = @()
    $mine = 0
    foreach ($rule in @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))) {
      if ([string] $rule.AccessControlType -ne 'Allow') { continue }
      $sid = [string] $rule.IdentityReference.Value
      if ($sid -eq $me) { $mine++ }
      if ($trusted -contains $sid) { continue }
      if ((([int] $rule.FileSystemRights) -band $writeMask) -ne 0) { $open += $sid }
    }
    Check ($rel + ': nobody but administrators may write it') ($open.Count -eq 0) ($open -join ',')
    Check ($rel + ': no entry for the account running this check') ($mine -eq 0)
  }
  # Every entry below ROOT (run and what an earlier -Repair put aside excepted) belongs to SYSTEM
  # or Administrators: an entry owned by an account can be changed by that account's programs
  # through the owner's right to change the ACL (install.ps1 step 1 re-owns what it took over).
  # Links are not followed. data can only be read elevated.
  $notAdmin = @()
  $unread = @()
  $queue = New-Object System.Collections.Queue
  foreach ($c in @(Get-ChildItem -LiteralPath $root -Force)) {
    if ($c.Name -ieq 'run' -or $c.Name -match '^untrusted-\d+$') { continue }
    $queue.Enqueue($c)
  }
  while ($queue.Count -gt 0) {
    $e = $queue.Dequeue()
    $o = ''
    try { $o = [string] (Get-Acl -LiteralPath $e.FullName).GetOwner([Security.Principal.SecurityIdentifier]).Value } catch { $unread += $e.FullName; continue }
    if (@('S-1-5-18', 'S-1-5-32-544') -notcontains $o) { $notAdmin += ($e.FullName + '=' + $o) }
    if ($e.PSIsContainer -and -not ($e.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      try { foreach ($k in @(Get-ChildItem -LiteralPath $e.FullName -Force -ErrorAction Stop)) { $queue.Enqueue($k) } } catch { $unread += $e.FullName }
    }
  }
  Check 'everything below ROOT (except run) is owned by SYSTEM or Administrators' ($notAdmin.Count -eq 0) ((@($notAdmin | Select-Object -First 5)) -join ', ')
  if ($unread.Count -gt 0) { Write-Output ('  skip ' + $unread.Count + ' entries not readable (run elevated to check data): ' + ((@($unread | Select-Object -First 3)) -join ', ')) }
  $left = @(Get-ChildItem -LiteralPath $root -Force -Filter 'tmp-install-*' | ForEach-Object { $_.Name })
  Check 'no installer work directory left in ROOT' ($left.Count -eq 0) ($left -join ',')
}

# ---- rendezvous ------------------------------------------------------------------------
$file = Get-ChildItem -LiteralPath $RunDir -Filter 'desktop-*.json' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $file) { Write-Output "no desktop-*.json in $RunDir"; exit 1 }
$info = $ser.DeserializeObject([IO.File]::ReadAllText($file.FullName))
Write-Output ('rendezvous ' + $file.Name + ': port ' + $info['port'] + ', pid ' + $info['pid'] + ', session ' + $info['sessionId'] + ', elevated ' + $info['elevated'] + ', version ' + $info['version'])
Check 'rendezvous has all fields' (($info.Keys -join ',') -eq 'port,token,pid,sessionId,user,elevated,version,started') ($info.Keys -join ',')
Check 'token is 64 hex chars' ($info['token'] -match '^[0-9a-f]{64}$')
$acl = Get-Acl -LiteralPath $file.FullName
$ids = @($acl.Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } | Sort-Object)
Check 'rendezvous DACL is protected: SYSTEM, Administrators, OWNER RIGHTS' ($acl.AreAccessRulesProtected -and (($ids -join ',') -eq 'S-1-3-4,S-1-5-18,S-1-5-32-544')) ($ids -join ',')

# ---- client ------------------------------------------------------------------------------
function Open-Conn {
  $c = New-Object System.Net.Sockets.TcpClient
  $c.Connect('127.0.0.1', [int]$info['port'])
  $s = $c.GetStream()
  $s.ReadTimeout = 30000
  $r = New-Object System.IO.StreamReader($s, (New-Object System.Text.UTF8Encoding($false)))
  $w = New-Object System.IO.StreamWriter($s, (New-Object System.Text.UTF8Encoding($false)))
  $w.NewLine = "`n"
  $w.AutoFlush = $true
  return @{ client = $c; reader = $r; writer = $w; next = 1 }
}

function Send-Req($conn, [string] $method, $params, [string] $token = $info['token']) {
  $id = $conn.next
  $conn.next = $id + 1
  if ($null -eq $params) { $params = @{} }
  $conn.writer.WriteLine($ser.Serialize(@{ id = $id; token = $token; method = $method; params = $params }))
  return $id
}

$script:lastLineAscii = $true
function Read-Resp($conn) {
  $line = $conn.reader.ReadLine()
  if ($null -eq $line) { return $null }
  if ($line -match '[^\x00-\x7e]') { $script:lastLineAscii = $false }
  return $ser.DeserializeObject($line)
}

function Call($conn, [string] $method, $params) {
  $id = Send-Req $conn $method $params
  $resp = Read-Resp $conn
  if ($null -eq $resp) { throw "connection closed during $method" }
  if ($resp['id'] -ne $id) { throw "response id $($resp['id']) does not match request $id" }
  return $resp
}

$conn = Open-Conn

Write-Output '== ping'
$r = Call $conn 'ping' @{}
$p = $r['result']
Write-Output ('  ' + $ser.Serialize($p))
Check 'ping result' ($null -ne $p -and $p['version'] -eq $Version -and $p['sessionId'] -eq $info['sessionId'] -and $p['pid'] -eq $info['pid'])
Check 'ping reports unlocked desktop' ($p['locked'] -eq $false)
$features = @($p['features'])
Check 'ping.features lists confirm-guard, run-kill-on-close and input-budget' (($features -contains 'confirm-guard') -and ($features -contains 'run-kill-on-close') -and ($features -contains 'input-budget')) ($features -join ',')

Write-Output '== pipelined requests'
$a = Send-Req $conn 'monitors' @{}
$b = Send-Req $conn 'ping' @{}
$got = @{}
1..2 | ForEach-Object { $x = Read-Resp $conn; if ($x) { $got[[int]$x['id']] = $x } }
Check 'two pipelined requests both answered' ($got.ContainsKey($a) -and $got.ContainsKey($b) -and $got[$b]['result']['version'] -eq $Version)

Write-Output '== monitors'
$r = Call $conn 'monitors' @{}
$mons = @($r['result'])
foreach ($m in $mons) { Write-Output ('  #' + $m['index'] + ' primary=' + $m['primary'] + ' ' + $m['x'] + ',' + $m['y'] + ' ' + $m['width'] + 'x' + $m['height']) }
Check 'at least one monitor, exactly one primary' ($mons.Count -ge 1 -and @($mons | Where-Object { $_['primary'] }).Count -eq 1)
$primary = $mons | Where-Object { $_['primary'] } | Select-Object -First 1

Write-Output '== screenshot (default: primary, jpeg, maxWidth 1600)'
$r = Call $conn 'screenshot' @{}
$s = $r['result']
if ($r['error']) { Write-Output ('  error: ' + $r['error']) }
Check 'screenshot result' ($null -ne $s -and $s['mime'] -eq 'image/jpeg')
if ($s) {
  $bytes = [Convert]::FromBase64String($s['data'])
  $shot = Join-Path $OutDir 'shot.jpg'
  [IO.File]::WriteAllBytes($shot, $bytes)
  $img = [System.Drawing.Image]::FromFile($shot)
  $iw = $img.Width; $ih = $img.Height
  $img.Dispose()
  Write-Output ('  saved ' + $shot + ': ' + $bytes.Length + ' bytes, ' + $iw + 'x' + $ih + ', source ' + $ser.Serialize($s['source']) + ', scale ' + $s['scale'])
  Check 'JPEG decodes with the reported size' ($iw -eq $s['width'] -and $ih -eq $s['height'])
  Check 'source is the primary monitor' ($s['source']['x'] -eq $primary['x'] -and $s['source']['width'] -eq $primary['width'] -and $s['source']['height'] -eq $primary['height'])
  $expectW = [Math]::Min(1600, [int]$primary['width'])
  Check 'width capped at 1600' ($iw -eq $expectW) ("$iw vs $expectW")
}

Write-Output '== screenshot (png region, monitor "all")'
$r = Call $conn 'screenshot' @{ region = @{ x = $primary['x']; y = $primary['y']; width = 64; height = 48 }; format = 'png' }
$s = $r['result']
Check 'png region 64x48' ($null -ne $s -and $s['mime'] -eq 'image/png' -and $s['width'] -eq 64 -and $s['height'] -eq 48 -and $s['scale'] -eq 1)
if ($s) {
  $png = [Convert]::FromBase64String($s['data'])
  Check 'png signature' ($png[0] -eq 0x89 -and $png[1] -eq 0x50 -and $png[2] -eq 0x4E -and $png[3] -eq 0x47)
}
$r = Call $conn 'screenshot' @{ monitor = 'all'; maxWidth = 800 }
Check 'monitor all, maxWidth 800' ($null -ne $r['result'] -and $r['result']['width'] -le 800) $r['error']
$r = Call $conn 'screenshot' @{ monitor = 'all'; maxWidth = 7680; maxHeight = 200 }
$s = $r['result']
Check 'maxHeight 200 bounds the height' ($null -ne $s -and $s['height'] -le 200 -and $s['width'] -ge 1) $r['error']
if ($s) {
  $skew = [Math]::Abs([long]$s['width'] * [long]$s['source']['height'] - [long]$s['height'] * [long]$s['source']['width'])
  Check 'and keeps the proportions' ($skew -le [Math]::Max([long]$s['source']['width'], [long]$s['source']['height'])) ('' + $s['width'] + 'x' + $s['height'] + ' of ' + $s['source']['width'] + 'x' + $s['source']['height'])
}
$r = Call $conn 'screenshot' @{ monitor = 99 }
Check 'missing monitor is an error' ($r['error'] -like '*does not exist*') $r['error']
$r = Call $conn 'screenshot' @{ format = 'bmp' }
Check 'bad format is an error' ($r['error'] -like '*format*') $r['error']

Write-Output '== windows'
$r = Call $conn 'windows' @{}
$wins = @($r['result'])
$complete = @($wins | Where-Object { $_.ContainsKey('hwnd') -and $_.ContainsKey('title') -and $_.ContainsKey('pid') -and $_.ContainsKey('process') -and $_.ContainsKey('minimized') -and $_.ContainsKey('foreground') -and $_['title'].Length -gt 0 }).Count
Write-Output ('  ' + $wins.Count + ' windows; processes: ' + ((@($wins | ForEach-Object { $_['process'] }) | Select-Object -Unique) -join ', '))
Check 'windows listed with all fields' ($wins.Count -ge 1 -and $complete -eq $wins.Count)
Check 'every response line was ASCII-only' $script:lastLineAscii

Write-Output '== input error paths (nothing is sent)'
$r = Call $conn 'input' @{ actions = @() }
Check 'empty actions' ($r['error'] -like '*non-empty*') $r['error']
$r = Call $conn 'input' @{ actions = @(@{ type = 'bogus' }) }
Check 'unknown action type' ($r['error'] -like 'Action 0 (bogus) failed*') $r['error']
$r = Call $conn 'input' @{ actions = @(@{ type = 'key'; keys = 'ctrl+nosuchkey' }) }
Check 'unknown key name' ($r['error'] -like '*unknown key*') $r['error']
$r = Call $conn 'input' @{ actions = @(@{ type = 'move'; x = 999999; y = 999999 }) }
Check 'point outside the screen' ($r['error'] -like '*outside the screen*') $r['error']
$r = Call $conn 'input' @{ coords = 'pixels'; actions = @(@{ type = 'wait'; ms = 0 }) }
Check 'bad coords' ($r['error'] -like '*coords*') $r['error']

if ($Move) {
  Write-Output '== input: one move to the current cursor position'
  $r = Call $conn 'screenshot' @{ region = @{ x = $primary['x']; y = $primary['y']; width = 1; height = 1 }; format = 'png' }
  $cur = $r['result']['cursor']
  $r = Call $conn 'input' @{ actions = @(@{ type = 'move'; x = $cur['x']; y = $cur['y'] }) }
  Write-Output ('  cursor was ' + $cur['x'] + ',' + $cur['y'] + '; result ' + $ser.Serialize($r))
  Check 'move done' ($null -ne $r['result'] -and $r['result']['done'] -eq 1) $r['error']
  $r = Call $conn 'screenshot' @{ region = @{ x = $primary['x']; y = $primary['y']; width = 1; height = 1 }; format = 'png' }
  $after = $r['result']['cursor']
  Write-Output ('  cursor after: ' + $after['x'] + ',' + $after['y'] + ' (differs only if the person moved the mouse meanwhile)')
}

Write-Output '== input budget (waits only, nothing is sent)'
$sw = [Diagnostics.Stopwatch]::StartNew()
$r = Call $conn 'input' @{ budgetMs = 1000; actions = @(@{ type = 'wait'; ms = 600 }, @{ type = 'wait'; ms = 600 }, @{ type = 'wait'; ms = 600 }) }
Check 'budget used up during the second action' ($r['error'] -eq 'timeout: 1 of 3 actions done') $r['error']
Check 'the call ended at its budget' ($sw.ElapsedMilliseconds -lt 2000) ('' + $sw.ElapsedMilliseconds + ' ms')
$r = Call $conn 'input' @{ budgetMs = 5000; actions = @(@{ type = 'wait'; ms = 10 }, @{ type = 'wait'; ms = 10 }) }
Check 'within the budget' ($null -ne $r['result'] -and $r['result']['done'] -eq 2) $r['error']

Write-Output '== a command in progress ends with its connection'
$marker = 'bunshin-smoke-' + [Guid]::NewGuid().ToString('N')
function Get-Marked {
  return @(Get-CimInstance Win32_Process -Filter "Name = 'cmd.exe'" | Where-Object { $_.CommandLine -like ('*' + $marker + '*') })
}
$rc = Open-Conn
$null = Send-Req $rc 'run' @{ shell = 'cmd'; command = ('ping -n 60 127.0.0.1 >nul & rem ' + $marker); timeoutMs = 120000 }
$found = @()
for ($i = 0; $i -lt 50 -and $found.Count -eq 0; $i++) { Start-Sleep -Milliseconds 200; $found = Get-Marked }
Check 'the command is running in the desktop session' ($found.Count -eq 1) ('' + $found.Count + ' found')
if ($found.Count -ge 1) {
  $runPids = @($found | ForEach-Object { [int] $_.ProcessId })
  $kids = @()
  for ($i = 0; $i -lt 25 -and $kids.Count -eq 0; $i++) {
    $kids = @(Get-CimInstance Win32_Process -Filter ('ParentProcessId = ' + $runPids[0]) | Where-Object { $_.Name -like 'ping*' })
    if ($kids.Count -eq 0) { Start-Sleep -Milliseconds 200 }
  }
  $runPids += @($kids | ForEach-Object { [int] $_.ProcessId })
  $rc.client.Close()
  $sw = [Diagnostics.Stopwatch]::StartNew()
  do {
    Start-Sleep -Milliseconds 100
    $left = @(Get-Process -Id $runPids -ErrorAction SilentlyContinue)
  } while ($left.Count -gt 0 -and $sw.ElapsedMilliseconds -lt 3000)
  Check 'closing the connection ended the command and its child within 3 s' ($left.Count -eq 0 -and $kids.Count -ge 1) ('' + $left.Count + ' of ' + $runPids.Count + ' still running')
  foreach ($x in $left) { Stop-Process -Id $x.Id -Force -ErrorAction SilentlyContinue }
} else {
  $rc.client.Close()
}

if ($Dialog) {
  Write-Output '== confirm dialog: only a real mouse click approves (a dialog opens for about 12 s; do not click it)'
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  Add-Type -Namespace BunshinSmoke -Name Win32 -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);'
  $dc = Open-Conn
  $confirmId = Send-Req $dc 'confirm' @{ title = 'bunshin smoke test'; message = "This dialog belongs to the smoke test and closes by itself.`nDo not click it."; timeoutSec = 12 }

  $uiRoot = [Windows.Automation.AutomationElement]::RootElement
  $ofHelper = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ProcessIdProperty, [int] $info['pid'])
  $isButton = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button)
  # The two allow buttons carry the word for "allow" (U+5141 U+8BB8); the deny button does not.
  $allowWord = [string] [char] 0x5141 + [char] 0x8BB8
  $allow = @()
  for ($i = 0; $i -lt 40 -and $allow.Count -lt 2; $i++) {
    Start-Sleep -Milliseconds 200
    foreach ($w in @($uiRoot.FindAll([Windows.Automation.TreeScope]::Children, $ofHelper))) {
      $found = @($w.FindAll([Windows.Automation.TreeScope]::Descendants, $isButton) | Where-Object { $_.Current.Name -like ('*' + $allowWord + '*') })
      if ($found.Count -ge 2) { $allow = $found }
    }
  }
  Check 'the dialog and its two allow buttons are found' ($allow.Count -eq 2) ('' + $allow.Count + ' found')

  $r = Call $conn 'run' @{ shell = 'cmd'; command = 'echo should-not-run'; timeoutMs = 5000 }
  Check 'run is refused while the dialog is open' ($r['error'] -like 'confirm-pending:*') ('' + $r['error'] + $ser.Serialize($r['result']))
  $r = Call $conn 'input' @{ actions = @(@{ type = 'wait'; ms = 1 }) }
  Check 'input is refused while the dialog is open' ($r['error'] -like 'confirm-pending:*') ('' + $r['error'] + $ser.Serialize($r['result']))

  # The allow buttons are armed 0.8 s after the dialog opened; try only after that.
  Start-Sleep -Milliseconds 2000
  foreach ($b in $allow) {
    $how = 'invoked'
    try {
      $pattern = $b.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
      $pattern.Invoke()
    } catch { $how = 'not possible: ' + $_.Exception.Message }
    Write-Output ('  UI Automation invoke on "' + $b.Current.Name + '": ' + $how)
    $h = [IntPtr] $b.Current.NativeWindowHandle
    if ($h -ne [IntPtr]::Zero) {
      $rect = $b.Current.BoundingRectangle
      $at = [IntPtr] ((([int] ($rect.Height / 2)) -shl 16) -bor ([int] ($rect.Width / 2)))
      [void] [BunshinSmoke.Win32]::PostMessage($h, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)   # BM_CLICK
      [void] [BunshinSmoke.Win32]::PostMessage($h, 0x0201, [IntPtr] 1, $at)                  # WM_LBUTTONDOWN
      [void] [BunshinSmoke.Win32]::PostMessage($h, 0x0202, [IntPtr]::Zero, $at)              # WM_LBUTTONUP
      Write-Output '  posted BM_CLICK and a mouse press/release to it'
    }
  }
  $resp = Read-Resp $dc
  $decision = ''
  if ($resp -and $resp['result']) { $decision = [string] $resp['result']['decision'] }
  Check 'nothing approved it: the dialog timed out' ($null -ne $resp -and $resp['id'] -eq $confirmId -and $decision -eq 'timeout') ('decision: ' + $decision)
  $dc.client.Close()
  $r = Call $conn 'run' @{ shell = 'cmd'; command = 'exit /b 0'; timeoutMs = 20000 }
  Check 'run works again after the dialog' ($null -ne $r['result'] -and $r['result']['exitCode'] -eq 0) $r['error']
}

if ($Peer) {
  Write-Output ('== screenshot through the gate (MCP session of ' + $Peer + ')')
  if (-not $Launcher) { $Launcher = Join-Path $env:ProgramData 'bunshin\bin\bunshin.cmd' }
  if ($Peer -notmatch '^[A-Za-z0-9._-]+$') {
    Check 'the accessor id is plain' $false $Peer
  } elseif (-not (Test-Path -LiteralPath $Launcher)) {
    Check 'the launcher exists' $false $Launcher
  } else {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $env:ComSpec
    $psi.Arguments = '/d /s /c ""' + $Launcher + '" gate --peer ' + $Peer + ' --key ai"'
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $psi.StandardErrorEncoding = New-Object System.Text.UTF8Encoding($false)
    $psi.EnvironmentVariables['SSH_ORIGINAL_COMMAND'] = 'bunshin mcp'
    $gate = [Diagnostics.Process]::Start($psi)
    $gateErr = $gate.StandardError.ReadToEndAsync()

    function Send-Gate($message) {
      $gate.StandardInput.WriteLine($ser.Serialize($message))
      $gate.StandardInput.Flush()
    }
    # The reply with this id, or $null when the session ended or nothing came in time.
    function Read-Gate([int] $id, [int] $timeoutMs) {
      $clock = [Diagnostics.Stopwatch]::StartNew()
      while ($clock.ElapsedMilliseconds -lt $timeoutMs) {
        $task = $gate.StandardOutput.ReadLineAsync()
        if (-not $task.Wait([int] [Math]::Max(1, $timeoutMs - $clock.ElapsedMilliseconds))) { return $null }
        $line = $task.Result
        if ($null -eq $line) { return $null }
        if (-not $line.Trim()) { continue }
        $message = $null
        try { $message = $ser.DeserializeObject($line) } catch { continue }
        if ($message -is [System.Collections.IDictionary] -and $message.ContainsKey('id') -and $message['id'] -eq $id) { return $message }
      }
      return $null
    }

    try {
      Send-Gate @{ jsonrpc = '2.0'; id = 1; method = 'initialize'; params = @{ protocolVersion = '2024-11-05'; capabilities = @{}; clientInfo = @{ name = 'bunshin-smoke'; version = $Version } } }
      $init = Read-Gate 1 30000
      $server = ''
      if ($init -and $init['result'] -and $init['result']['serverInfo']) { $server = [string] $init['result']['serverInfo']['name'] }
      $why = ''
      if (-not $init -and $gate.WaitForExit(2000) -and $gateErr.Wait(2000)) { $why = 'the gate said: ' + $gateErr.Result.Trim() }
      Check 'the gate session answers initialize' ($server -eq 'bunshin-gate') $why
      if ($server -eq 'bunshin-gate') {
        Send-Gate @{ jsonrpc = '2.0'; method = 'notifications/initialized' }
        Send-Gate @{ jsonrpc = '2.0'; id = 2; method = 'tools/call'; params = @{ name = 'screenshot'; arguments = @{ format = 'png'; max_width = 800; max_height = 600 } } }
        # Long enough to answer a confirm dialog when the screen permission is "ask".
        $reply = Read-Gate 2 90000
        $image = $null
        $said = ''
        if ($reply -and $reply['result']) {
          foreach ($item in @($reply['result']['content'])) {
            if ($item['type'] -eq 'image' -and -not $image) { $image = $item }
            if ($item['type'] -eq 'text') { $said = [string] $item['text'] }
          }
        } elseif ($reply -and $reply['error']) { $said = [string] $reply['error']['message'] }
        Check 'the screenshot tool returns a PNG image' ($null -ne $image -and $image['mimeType'] -eq 'image/png') $said
        if ($image) {
          $png = [Convert]::FromBase64String($image['data'])
          $sig = (@($png[0..7]) | ForEach-Object { $_.ToString('x2') }) -join ''
          Check 'PNG signature' ($sig -eq '89504e470d0a1a0a') $sig
          $pw = ([int] $png[16] -shl 24) -bor ([int] $png[17] -shl 16) -bor ([int] $png[18] -shl 8) -bor [int] $png[19]
          $ph = ([int] $png[20] -shl 24) -bor ([int] $png[21] -shl 16) -bor ([int] $png[22] -shl 8) -bor [int] $png[23]
          Check 'picture size within max_width 800 and max_height 600' ($pw -ge 1 -and $pw -le 800 -and $ph -ge 1 -and $ph -le 600) ('' + $pw + 'x' + $ph)
          Check 'file size is plausible' ($png.Length -gt 200 -and $png.Length -lt 20000000) ('' + $png.Length + ' bytes')
          $gateShot = Join-Path $OutDir 'gate-shot.png'
          [IO.File]::WriteAllBytes($gateShot, $png)
          Write-Output ('  saved ' + $gateShot + ': ' + $png.Length + ' bytes, ' + $pw + 'x' + $ph)
        }
      }
    } finally {
      try { $gate.StandardInput.Close() } catch { }
      # In a try: with $ErrorActionPreference = 'Stop', Windows PowerShell 5.1 turns a line on a
      # native command's redirected stderr into a terminating error.
      if (-not $gate.WaitForExit(10000)) { try { & taskkill.exe /PID $gate.Id /T /F 2>&1 | Out-Null } catch { } }
    }
  }
}

Write-Output '== protocol errors'
$r = Call $conn 'nosuchmethod' @{}
Check 'unknown method' ($r['error'] -eq 'Unknown method: nosuchmethod') $r['error']

$bad = Open-Conn
$null = Send-Req $bad 'ping' @{} ('0' * 64)
$closed = $false
try { $closed = ($null -eq $bad.reader.ReadLine()) } catch { $closed = $true }
Check 'wrong token closes the connection without a response' $closed
$bad.client.Close()

$bad = Open-Conn
$bad.writer.WriteLine('this is not json')
$closed = $false
try { $closed = ($null -eq $bad.reader.ReadLine()) } catch { $closed = $true }
Check 'malformed line closes the connection' $closed
$bad.client.Close()

$r = Call $conn 'ping' @{}
Check 'first connection still works afterwards' ($null -ne $r['result'])
$conn.client.Close()

Write-Output ''
Write-Output ("$($script:passed) passed, $($script:failed) failed")
exit $script:failed
