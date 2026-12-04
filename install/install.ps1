<#
.SYNOPSIS
  bunshin installer for Windows (Windows PowerShell 5.1; elevates itself).

.DESCRIPTION
  Creates the protected install directory, installs/enables the OpenSSH server, a firewall rule
  when needed, Node.js when missing or too old, the bunshin app, the engine, the desktop helper
  and its scheduled task, then sets up this machine's keys and gate (DESIGN 13.2). Safe to run
  again (this is also how an older install is upgraded): existing settings are kept.
  Every system change is recorded in %ProgramData%\bunshin\data\install-state.json so that
  `bunshin uninstall` (or install\uninstall.ps1) reverts exactly what this script changed.

  This file is kept ASCII-only so it works both with `irm ... | iex` and with `-File` on any
  code page. User-facing text is Chinese written as \uXXXX escapes inside T '...' literals
  (decoded at runtime by T).

.PARAMETER Repair
  Take over an install directory that already exists but is not trustworthy (owned by another
  account, or writable by non-administrators): ownership and permissions are reset. Program
  files that only administrators can change are removed and installed again; anything another
  account created or can still change is moved, in one rename, into ROOT\untrusted-<time>
  (closed, administrators only) and never walked or deleted. Data created by non-administrators
  or carrying a write entry for them is moved aside too; when another account could change the
  gate data as a whole, all of it is moved aside and the machine must be paired again.

.PARAMETER AsCurrentAccount
  First install only: accept that the account running the installer is not the user logged on
  at the desktop (keys and the machine list then belong to the account running the installer).

.PARAMETER ClientOnly
  Only the part that accesses other machines (the same split install.sh makes without --gate):
  Node.js, the app, the engine, the bunshin command and this account's keys. No OpenSSH server,
  no firewall rule, no gate and no desktop helper, so nobody can reach this machine through
  bunshin. A pairing code given with it must be an accessor code (`bunshin pair create
  --accessor` on the machine to be accessed). In the one-line form: $cl=1 next to $c.
  Refused on a machine whose gate is already set up (it would not switch that off).

.PARAMETER NodeFrom
  Official node-vVERSION-win-x64.zip to use offline when a private Node is needed.

.PARAMETER Quiet
  Unattended install. Use bunshin init afterwards to set a management passphrase.

.PARAMETER LogPath
  Save installer output to this file.

.PARAMETER InstallBase
  Same as the environment variable BUNSHIN_INSTALL_BASE: where the installers are served from.
  A raw.githubusercontent.com URL (.../<owner>/<repo>/<ref>/install) selects that repository
  and ref; any other URL must also hold the app bundle as bunshin.tgz.

.EXAMPLE
  $c='<pairing code>'; irm https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.ps1 | iex

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File install\install.ps1 -FromDir .
.EXAMPLE
  $c='<accessor code>'; $cl=1; irm https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.ps1 | iex
#>
[CmdletBinding()]
param(
  [string] $Bundle = '',
  [string] $FromDir = '',
  [string] $Id = '',
  [string] $Name = '',
  [string] $Pair = '',
  [int] $SshPort = 0,
  [string] $AllowFrom = 'LocalSubnet,100.64.0.0/10,fd7a:115c:a1e0::/48',
  [switch] $KeyOnly,
  [switch] $NoMcp,
  [switch] $DesktopElevated,
  [switch] $Yes,
  [string] $EngineFrom = '',
  [string] $NodeFrom = '',
  [switch] $Quiet,
  [string] $LogPath = '',
  [string] $PassphraseEnv = '',
  [string] $PassphraseMap = '',
  [switch] $Repair,
  [switch] $AsCurrentAccount,
  [switch] $ClientOnly,
  [string] $InstallBase = '',
  [switch] $Relaunched
)

# Run as a file (exit code allowed) or through `irm | iex` (never `exit`: it would close the
# user's window). The work happens in a child scope so settings do not leak into the session.
$BunshinSelf = ''
if ($MyInvocation.MyCommand.CommandType -eq 'ExternalScript') { $BunshinSelf = $MyInvocation.MyCommand.Path }
# -AllowFrom has a default value, so only $PSBoundParameters tells whether the user asked for a
# scope. A re-run without it must keep the scope of the existing firewall rule.
$BunshinAllowFromGiven = $false
try { if ($PSBoundParameters -and $PSBoundParameters.ContainsKey('AllowFrom')) { $BunshinAllowFromGiven = $true } } catch { }

& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

  # Where the installers and the app come from (CONTRACTS P.4).
  $Repo = 'EdisonZhu33/bunshin'
  $Ref = ''
  $AppUrl = ''
  $Base = $InstallBase
  if (-not $Base -and $env:BUNSHIN_INSTALL_BASE) { $Base = $env:BUNSHIN_INSTALL_BASE }
  if (-not $Base) { $Base = 'https://github.com/EdisonZhu33/bunshin/releases/latest/download' }
  if ($Base) {
    $Base = $Base.TrimEnd('/')
    if ($Base -match '^https://raw\.githubusercontent\.com/([^/]+/[^/]+)/([^/]+)/install$') { $Repo = $Matches[1]; $Ref = $Matches[2] }
    else { $AppUrl = $Base + '/bunshin.tgz' }
  }
  $RawBase = $Base
  $NodeDist = 'https://nodejs.org/dist/latest-v24.x'
  if ($env:BUNSHIN_NODE_DIST) { $NodeDist = $env:BUNSHIN_NODE_DIST.TrimEnd('/') }
  # The tool engine declares engines.node >= 22.12.0. A Node is used only from that version on;
  # anything older (or none) gets a private Node under ROOT\node.
  $NodeNeed = New-Object Version(22, 12, 0)
  # The gate, the gateway and the CLI themselves still start on Node 20: when no newer Node can
  # be downloaded (offline machine), an existing Node from this version on is kept with a warning.
  $NodeFloor = New-Object Version(20, 0, 0)
  $Root = Join-Path $env:ProgramData 'bunshin'
  if ($env:BUNSHIN_ROOT) { $Root = $env:BUNSHIN_ROOT }
  $AppDir = Join-Path $Root 'app'
  $DataDir = Join-Path $Root 'data'
  $RunDir = Join-Path $Root 'run'
  $BinDir = Join-Path $Root 'bin'
  $Launcher = Join-Path $BinDir 'bunshin.cmd'
  $StateFile = Join-Path $DataDir 'install-state.json'
  $SshDir = Join-Path $env:ProgramData 'ssh'
  $SshdConfig = Join-Path $SshDir 'sshd_config'
  $OpenSshDir = Join-Path $env:WINDIR 'System32\OpenSSH'
  $TaskName = 'bunshin-desktop'
  $Shortcut = Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\bunshin.lnk'
  # Work directory for downloads and unpacking: inside ROOT (created right after ROOT is closed),
  # never under %TEMP%. The installing account's Temp folder is writable by every non-elevated
  # program of that account, so anything checked or unpacked there could be swapped before the
  # elevated installer uses it, and a tree renamed from there into ROOT keeps the ACL it got in
  # Temp (full control for that account): node.exe, which sshd starts elevated, would stay
  # writable without elevation and every later run would be refused for it.
  $Tmp = Join-Path $Root ('tmp-install-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
  # reown: something below ROOT was taken over from an owner other than SYSTEM / Administrators
  # (step 1 then gives everything below ROOT, except run, to Administrators).
  $St = @{ code = 1; helperStopped = $false; helperStarted = $false; nodeOk = $false; aside = ''; updateLock = $false; reown = $false }
  # Held for the whole run: see Lock-Update.
  $UpdateLock = Join-Path $Root 'update.lock'
  # Held only while a stale update.lock is replaced (src/ops/lockfile.js takeoverGuardFile()).
  $TakeoverGuard = Join-Path $Root 'update.takeover.lock'

  # Well-known SIDs (names are localized, SIDs are not).
  $SidSystem = 'S-1-5-18'
  $SidAdmins = 'S-1-5-32-544'
  $SidUsers = 'S-1-5-32-545'
  $MeSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  # The final ACL of each kind of directory (icacls arguments after the path).
  $AclOf = @{
    root = @('/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-32-545:(OI)(CI)RX', '/Q')
    data = @('/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '/Q')
    run = @('/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-32-545:(WD)', '/Q')
  }
  # Rights that let their holder change a directory or what is in it: write data, append, write
  # EA, delete child, write attributes, DELETE, WRITE_DAC, WRITE_OWNER, GENERIC_ALL, GENERIC_WRITE.
  $WriteMask = 0x500D0156
  # Principals that may hold such rights: SYSTEM, Administrators, CREATOR OWNER (a placeholder
  # that only ever names whoever could already create something), TrustedInstaller.
  $TrustedWriters = @($SidSystem, $SidAdmins, 'S-1-3-0', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')

  # Decode a message literal (\uXXXX escapes).
  function T([string] $s) { return [regex]::Unescape($s) }
  function Say([string] $m) { Write-Host $m }
  function Warn([string] $m) { Write-Host ((T '\u6ce8\u610f\uff1a') + $m) -ForegroundColor Yellow }
  function Step([string] $m) { Write-Host ''; Write-Host ('== ' + $m) -ForegroundColor Cyan }

  function Test-Admin {
    $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  }

  # Quote one argument for a Windows command line (CommandLineToArgvW rules).
  function Quote-Arg([string] $s) {
    $s = $s -replace '(\\*)"', '$1$1\"'
    $s = $s -replace '(\\+)$', '$1$1'
    return '"' + $s + '"'
  }

  function Resolve-Full([string] $p) {
    if (-not $p) { return $p }
    if (-not [IO.Path]::IsPathRooted($p)) { $p = Join-Path (Get-Location).ProviderPath $p }
    return [IO.Path]::GetFullPath($p)
  }

  function Get-Text($content) {
    if ($content -is [byte[]]) { return [Text.Encoding]::UTF8.GetString($content) }
    return [string] $content
  }

  function Write-Utf8([string] $path, [string] $text) {
    [IO.File]::WriteAllText($path, $text, (New-Object Text.UTF8Encoding($false)))
  }

  # --- install-state.json: what this installer changed (uninstall reverts exactly that) ---------
  function Load-State {
    $s = @{ version = 1; sshd = @{} }
    if (Test-Path -LiteralPath $StateFile) {
      try {
        $o = [IO.File]::ReadAllText($StateFile) | ConvertFrom-Json
        foreach ($p in $o.PSObject.Properties) { if ($p.Name -ne 'sshd') { $s[$p.Name] = $p.Value } }
        if ($o.sshd) { foreach ($p in $o.sshd.PSObject.Properties) { $s.sshd[$p.Name] = $p.Value } }
      } catch { Warn ((T 'install-state.json \u65e0\u6cd5\u8bfb\u53d6\uff0c\u5c06\u91cd\u65b0\u8bb0\u5f55\uff1a') + $_.Exception.Message) }
    }
    return $s
  }
  # The data directory exists by now: it is created, closed, in step 1 and nowhere else.
  function Save-State($s) {
    $s.updated = (Get-Date).ToUniversalTime().ToString('o')
    Write-Utf8 $StateFile (($s | ConvertTo-Json -Depth 6) + "`n")
  }

  function Invoke-Native([string] $what, [scriptblock] $cmd) {
    & $cmd
    if ($LASTEXITCODE -ne 0) { throw ($what + (T ' \u5931\u8d25\uff08\u9000\u51fa\u7801 ') + $LASTEXITCODE + (T '\uff09')) }
  }

  function Invoke-Icacls([string[]] $a) {
    $ErrorActionPreference = 'Continue'
    $out = & icacls.exe @a 2>&1
    if ($LASTEXITCODE -ne 0) { throw ((T 'icacls \u5931\u8d25\uff1a') + (($out | Out-String).Trim())) }
  }

  # Same, for steps where a failure is reported by what is checked afterwards.
  function Invoke-IcaclsSoft([string[]] $a) {
    $ErrorActionPreference = 'Continue'
    $null = & icacls.exe @a 2>&1
  }

  # --- protected install directories (CONTRACTS J.6) ---------------------------------------------
  function Get-SidName([string] $sid) {
    try { return ((New-Object Security.Principal.SecurityIdentifier($sid)).Translate([Security.Principal.NTAccount]).Value + ' (' + $sid + ')') } catch { return $sid }
  }

  function Get-AccountSid([string] $account) {
    try { return (New-Object Security.Principal.NTAccount($account)).Translate([Security.Principal.SecurityIdentifier]).Value } catch { return '' }
  }

  # SID of the account at the desktop. Its name does not always translate here (an Azure AD
  # account, or a domain account while no domain controller answers): then the SID is taken from
  # an explorer.exe that runs as that account. '' when neither works.
  function Get-ConsoleUserSid([string] $account) {
    $sid = Get-AccountSid $account
    if ($sid) { return $sid }
    try {
      foreach ($p in @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'explorer.exe'")) {
        $o = Invoke-CimMethod -InputObject $p -MethodName GetOwner
        if ($o.ReturnValue -ne 0 -or ((([string] $o.Domain) + '\' + ([string] $o.User)) -ine $account)) { continue }
        $s = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid
        if ($s.ReturnValue -eq 0 -and $s.Sid) { return [string] $s.Sid }
      }
    } catch { }
    return ''
  }

  function Test-Reparse($item) {
    return (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)
  }

  # Owner Administrators, inheritance off, exactly the entries the directory is meant to have.
  function New-DirSecurity([string] $kind, [bool] $withOwner) {
    $sec = New-Object Security.AccessControl.DirectorySecurity
    $sec.SetAccessRuleProtection($true, $false)
    if ($withOwner) { $sec.SetOwner((New-Object Security.Principal.SecurityIdentifier($SidAdmins))) }
    $both = [Security.AccessControl.InheritanceFlags] 'ContainerInherit, ObjectInherit'
    $flat = [Security.AccessControl.InheritanceFlags] 'None'
    $prop = [Security.AccessControl.PropagationFlags] 'None'
    $allow = [Security.AccessControl.AccessControlType] 'Allow'
    foreach ($sid in @($SidSystem, $SidAdmins)) {
      $who = New-Object Security.Principal.SecurityIdentifier($sid)
      $sec.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($who, [Security.AccessControl.FileSystemRights] 'FullControl', $both, $prop, $allow)))
    }
    $users = New-Object Security.Principal.SecurityIdentifier($SidUsers)
    if ($kind -eq 'root') { $sec.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($users, [Security.AccessControl.FileSystemRights] 'ReadAndExecute', $both, $prop, $allow))) }
    if ($kind -eq 'run') { $sec.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($users, [Security.AccessControl.FileSystemRights] 'CreateFiles', $flat, $prop, $allow))) }
    return $sec
  }

  # Replace the whole DACL of $dir with the one its kind is meant to have (protected, nothing
  # inherited). icacls /grant:r only replaces the entries it names: an explicit entry for another
  # account would stay.
  function Set-DirAcl([string] $dir, [string] $kind) {
    $sec = New-DirSecurity $kind $false
    if ([IO.Directory].GetMethod('SetAccessControl', [Type[]] @([string], [Security.AccessControl.DirectorySecurity]))) {
      [IO.Directory]::SetAccessControl($dir, $sec)
    } else {
      # PowerShell 7 (.NET without that method): the extension method, called as a static one.
      [IO.FileSystemAclExtensions]::SetAccessControl((New-Object IO.DirectoryInfo($dir)), $sec)
    }
  }

  # Make $dir with its final owner and protected ACL. Returns $true when this call made it,
  # $false when $dir was already there (then nothing was changed). The directory is made under a
  # random name next to $dir and renamed into place: a rename fails when $dir exists, so a
  # directory someone else put there in the meantime is never taken for a new one.
  # (%ProgramData% lets Users create directories, and [IO.Directory]::CreateDirectory(path,
  # security) returns without an error, and without applying the security, when the directory
  # already exists.)
  function New-ClosedDir([string] $dir, [string] $kind) {
    $fresh = Join-Path (Split-Path -Parent $dir) ((Split-Path -Leaf $dir) + '.new-' + [Guid]::NewGuid().ToString('N'))
    $plain = $false
    if ([IO.Directory].GetMethod('CreateDirectory', [Type[]] @([string], [Security.AccessControl.DirectorySecurity]))) {
      # Created together with its security descriptor: it never exists with what its parent
      # would let it inherit.
      [void] [IO.Directory]::CreateDirectory($fresh, (New-DirSecurity $kind $true))
    } else {
      # Not Windows PowerShell (no such overload): create, then close at once and look below.
      New-Item -ItemType Directory -Path $fresh | Out-Null
      $plain = $true
    }
    $moved = $false
    try {
      Invoke-Icacls @($fresh, '/setowner', ('*' + $SidAdmins), '/Q')
      Set-DirAcl $fresh $kind
      if ($plain -and @(Get-ChildItem -LiteralPath $fresh -Force).Count -gt 0) {
        throw ($fresh + (T ' \u521a\u521b\u5efa\u5c31\u51fa\u73b0\u4e86\u522b\u4eba\u653e\u8fdb\u53bb\u7684\u6587\u4ef6\uff1a\u8bf7\u68c0\u67e5\u5e76\u5220\u9664\u8fd9\u4e2a\u76ee\u5f55\u540e\u91cd\u65b0\u5b89\u88c5\u3002'))
      }
      # MoveFile without MOVEFILE_REPLACE_EXISTING: fails when anything is at $dir by now.
      # (Test-Path does not see a dangling link; Get-Item does.)
      try { [IO.Directory]::Move($fresh, $dir); $moved = $true } catch {
        if (-not (Test-Path -LiteralPath $dir) -and -not (Get-Item -LiteralPath $dir -Force -ErrorAction SilentlyContinue)) { throw }
      }
    } finally {
      if (-not $moved) { try { [IO.Directory]::Delete($fresh, $false) } catch { } }
    }
    return $moved
  }

  # Give an install directory its final owner and protected ACL before anything is written into
  # it. A missing one is made closed (New-ClosedDir). One that is already there, also one that
  # appeared since the caller looked, is taken over only when nobody but administrators could
  # have changed it (Get-RootProblem for ROOT, Get-EntryProblem for the others): it is never
  # closed around what another account put into it.
  function Close-Dir([string] $dir, [string] $kind) {
    if (-not (Test-Path -LiteralPath $dir)) {
      if (New-ClosedDir $dir $kind) { return }
    }
    $item = $null
    try { $item = Get-Item -LiteralPath $dir -Force } catch { }
    if (-not $item) { throw ($dir + (T ' \u5df2\u7ecf\u5b58\u5728\uff0c\u4f46\u8bfb\u4e0d\u5230\u5b83\uff08\u53ef\u80fd\u662f\u5931\u6548\u7684\u94fe\u63a5\uff09\uff1a\u8bf7\u68c0\u67e5\u5e76\u5220\u9664\u540e\u91cd\u65b0\u5b89\u88c5\u3002')) }
    if ($dir -eq $Root) { $problem = Get-RootProblem } else { $problem = Get-EntryProblem $item $kind }
    if (-not $problem -and -not $item.PSIsContainer) { $problem = $dir + (T ' \u4e0d\u662f\u76ee\u5f55') }
    if ($problem) {
      throw ((T '\u5b89\u88c5\u76ee\u5f55\u4e0d\u80fd\u63a5\u7ba1\uff1a') + $problem + (T '\u3002\u522b\u7684\u8d26\u6237\u53ef\u80fd\u5728\u91cc\u9762\u653e\u4e86\u6587\u4ef6\uff1b\u786e\u8ba4\u8981\u63a5\u7ba1\u5b83\uff0c\u8bf7\u91cd\u65b0\u8fd0\u884c\u5e76\u52a0\u4e0a -Repair\u3002'))
    }
    # Taken over, not made here (also one that appeared while New-ClosedDir ran): what is below it
    # may still belong to the account that owned it, whose programs could change those files
    # through the owner's right to change their ACL. Step 1 gives them to Administrators.
    if (@($SidSystem, $SidAdmins) -notcontains (Get-OwnerSid $dir)) { $St.reown = $true }
    Invoke-Icacls @($dir, '/setowner', ('*' + $SidAdmins), '/Q')
    Set-DirAcl $dir $kind
    Invoke-Icacls (@($dir) + $AclOf[$kind])
  }

  # Owner SID of an entry ('' when it cannot be read). Callers have refused links before.
  function Get-OwnerSid([string] $path) {
    try { return [string] (Get-Acl -LiteralPath $path).GetOwner([Security.Principal.SecurityIdentifier]).Value } catch { return '' }
  }

  # Why an existing directory tree cannot be taken over as it is; '' when it can. $adminOwner:
  # the owner must be SYSTEM or Administrators (an account's own files can be changed by its
  # non-elevated programs through the owner's right to change the ACL).
  function Get-EntryProblem($item, [string] $role, [bool] $adminOwner = $false) {
    if (Test-Reparse $item) { return ($item.FullName + (T ' \u662f\u4e00\u4e2a\u94fe\u63a5\uff08junction / symlink\uff09\uff0c\u4e0d\u662f\u771f\u6b63\u7684\u76ee\u5f55\u6216\u6587\u4ef6')) }
    $acl = $null
    try { $acl = Get-Acl -LiteralPath $item.FullName } catch { return ((T '\u8bfb\u4e0d\u5230 ') + $item.FullName + (T ' \u7684\u6743\u9650\uff1a') + $_.Exception.Message) }
    $owner = [string] $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if (@($SidSystem, $SidAdmins, $MeSid) -notcontains $owner) {
      return ($item.FullName + (T ' \u7684\u6240\u6709\u8005\u662f ') + (Get-SidName $owner) + (T '\uff08\u4e0d\u662f SYSTEM\u3001Administrators \u7ec4\uff0c\u4e5f\u4e0d\u662f\u5f53\u524d\u8d26\u6237\uff09'))
    }
    if ($adminOwner -and @($SidSystem, $SidAdmins) -notcontains $owner) {
      return ($item.FullName + (T ' \u7684\u6240\u6709\u8005\u662f ') + (Get-SidName $owner) + (T '\uff08\u4e0d\u662f SYSTEM \u6216 Administrators \u7ec4\uff09'))
    }
    foreach ($rule in @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))) {
      if ([string] $rule.AccessControlType -ne 'Allow') { continue }
      $sid = [string] $rule.IdentityReference.Value
      if ($TrustedWriters -contains $sid) { continue }
      # Gate data: nobody else may even read it.
      if ($role -eq 'data') { return ($item.FullName + (T ' \u5141\u8bb8 ') + (Get-SidName $sid) + (T ' \u8bbf\u95ee')) }
      $w = ([int] $rule.FileSystemRights) -band $WriteMask
      # run: Users may create files (the helper's rendezvous file), nothing more.
      if ($role -eq 'run' -and $sid -eq $SidUsers -and ($w -band (-bnot 0x2)) -eq 0 -and [string] $rule.InheritanceFlags -eq 'None') { continue }
      if ($w -ne 0) { return ($item.FullName + (T ' \u5141\u8bb8 ') + (Get-SidName $sid) + (T ' \u5199\u5165')) }
    }
    return ''
  }

  # ROOT and its direct children: owner SYSTEM / Administrators / the account running this
  # installer (an install made by an earlier version may be owned by the administrator who ran
  # it), and no write access for anyone but administrators outside `run`.
  function Get-RootProblem {
    $p = Get-EntryProblem (Get-Item -LiteralPath $Root -Force) 'root'
    if ($p) { return $p }
    foreach ($c in @(Get-ChildItem -LiteralPath $Root -Force)) {
      $role = 'child'
      if ($c.Name -ieq 'data') { $role = 'data' }
      if ($c.Name -ieq 'run') { $role = 'run' }
      $p = Get-EntryProblem $c $role
      if ($p) { return $p }
    }
    return ''
  }

  # --- -Repair -----------------------------------------------------------------------------------
  # SIDs of the members of the local Administrators group (accounts whose files -Repair keeps).
  function Get-AdminSids {
    $sids = @($SidSystem, $SidAdmins, $MeSid)
    try {
      foreach ($m in @(Get-LocalGroupMember -SID $SidAdmins -ErrorAction Stop)) { $sids += [string] $m.SID.Value }
    } catch {
      # Get-LocalGroupMember fails on machines with orphaned members; ADSI still lists the rest.
      try {
        $name = (New-Object Security.Principal.SecurityIdentifier($SidAdmins)).Translate([Security.Principal.NTAccount]).Value
        $name = $name.Substring($name.IndexOf('\') + 1)
        $grp = [ADSI] ('WinNT://./' + $name + ',group')
        foreach ($m in @($grp.psbase.Invoke('Members'))) {
          $bytes = $m.GetType().InvokeMember('objectSid', 'GetProperty', $null, $m, $null)
          $sids += (New-Object Security.Principal.SecurityIdentifier($bytes, 0)).Value
        }
      } catch { }
    }
    return ,$sids
  }

  # Owner Administrators, ACL inherited from the parent (which is closed by then). One entry,
  # never through a link.
  function Take-Over([string] $path) {
    $ErrorActionPreference = 'Continue'
    $null = & takeown.exe /F $path /A 2>&1
    $null = & icacls.exe $path /reset /L /Q 2>&1
  }

  # Why a tree below the (already closed) ROOT must not be deleted in place; '' when it may be:
  # no link anywhere, every entry owned by SYSTEM or Administrators and writable by nobody else.
  # Only administrators can change such a tree, so nobody can swap one of its directories for a
  # junction while the elevated delete walks it (which would make the delete empty the target).
  # The check itself only reads.
  function Get-TreeProblem($item, [string] $role) {
    $p = Get-EntryProblem $item $role $true
    if ($p) { return $p }
    if (-not $item.PSIsContainer) { return '' }
    $kids = $null
    try { $kids = @(Get-ChildItem -LiteralPath $item.FullName -Force -ErrorAction Stop) }
    catch { return ((T '\u8bfb\u4e0d\u5230 ') + $item.FullName + (T ' \u7684\u5185\u5bb9\uff1a') + $_.Exception.Message) }
    foreach ($c in $kids) {
      $p = Get-TreeProblem $c 'child'
      if ($p) { return $p }
    }
    return ''
  }

  # Delete a tree without following links (Remove-Item -Recurse of Windows PowerShell 5.1 empties
  # the target of a junction). Only for trees that passed Get-TreeProblem. The plain way first;
  # where access is denied (read-only entries), each entry is taken over on the way down.
  function Remove-Tree([string] $path) {
    $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    if (-not $item) { return }
    if (-not $item.PSIsContainer) {
      try { [IO.File]::Delete($path); return } catch { }
      Take-Over $path
      try { [IO.File]::SetAttributes($path, [IO.FileAttributes]::Normal) } catch { }
      [IO.File]::Delete($path)
      return
    }
    if (Test-Reparse $item) { [IO.Directory]::Delete($path, $false); return }
    try { [IO.Directory]::Delete($path, $true); return } catch { }
    Take-Over $path
    foreach ($c in @(Get-ChildItem -LiteralPath $path -Force)) { Remove-Tree $c.FullName }
    [IO.Directory]::Delete($path, $false)
  }

  # Move something that is not trustworthy out of the way, into a closed directory under ROOT:
  # one rename, nothing below it is opened, changed or deleted.
  function Move-Aside([string] $path, [string] $label) {
    if (-not $St.aside) {
      $St.aside = Join-Path $Root ('untrusted-' + (Get-Date -Format 'yyyyMMddHHmmss'))
      Close-Dir $St.aside 'data'
    }
    $dest = Join-Path $St.aside ($label -replace '[\\/:]', '_')
    for ($i = 1; (Test-Path -LiteralPath $dest); $i++) { $dest = Join-Path $St.aside (($label -replace '[\\/:]', '_') + '.' + $i) }
    $item = Get-Item -LiteralPath $path -Force
    try {
      if ($item.PSIsContainer) { [IO.Directory]::Move($path, $dest) } else { [IO.File]::Move($path, $dest) }
    } catch {
      throw ((T '\u65e0\u6cd5\u79fb\u52a8 ') + $path + (T '\uff08\u6709\u6587\u4ef6\u6b63\u88ab\u5360\u7528\uff1f\u5173\u95ed\u6b63\u5728\u8fd0\u884c\u7684 bunshin / Claude Code \u540e\u91cd\u8bd5\uff09\uff1a') + $_.Exception.Message)
    }
    Say ((T '  \u5df2\u79fb\u5230\u4e00\u8fb9\uff1a') + $path + ' -> ' + $dest)
  }

  # Accounts other than administrators that could change the files of the gate data before
  # -Repair, judged on the ACL of data as it is (its own entries and what it inherits from ROOT)
  # before -Repair closes anything: a write right that reaches the files in it (object inherit),
  # or the right to change the directory's ACL or owner (a file the gate writes later, always a
  # new file renamed into place, inherits whatever was put there). Also the owner of data when
  # it is not an administrator. A right that only lets them create new entries is not counted:
  # what others created is recognised by its owner and moved aside on its own.
  function Get-DataWriters([string[]] $admins) {
    $who = @()
    $item = Get-Item -LiteralPath $DataDir -Force -ErrorAction SilentlyContinue
    # Missing, or a link (moved aside as a whole, nothing behind it is kept).
    if (-not $item -or (Test-Reparse $item)) { return ,$who }
    $acl = $null
    try { $acl = Get-Acl -LiteralPath $DataDir } catch { return ,@((T '\u8bfb\u4e0d\u5230 ') + $DataDir + (T ' \u7684\u6743\u9650\uff1a') + $_.Exception.Message) }
    $owner = [string] $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($admins -notcontains $owner) { $who += (Get-SidName $owner) }
    $objectInherit = [int] [Security.AccessControl.InheritanceFlags]::ObjectInherit
    foreach ($rule in @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))) {
      if ([string] $rule.AccessControlType -ne 'Allow') { continue }
      $sid = [string] $rule.IdentityReference.Value
      if ($TrustedWriters -contains $sid) { continue }
      $r = [int] $rule.FileSystemRights
      if (($r -band $WriteMask) -eq 0) { continue }
      # WRITE_DAC, WRITE_OWNER, GENERIC_ALL
      $aclRights = ($r -band 0x100C0000) -ne 0
      $toFiles = (([int] $rule.InheritanceFlags) -band $objectInherit) -ne 0
      if (($aclRights -or $toFiles) -and $who -notcontains (Get-SidName $sid)) { $who += (Get-SidName $sid) }
    }
    return ,$who
  }

  # Entries of the data directory that were not created by an administrator, that someone else
  # may change (an explicit entry granting write) or that are links are moved aside, with
  # everything below them. What is kept gets owner Administrators and the ACL of data, one entry
  # at a time and only after everything below it was looked at; the walk never goes through a
  # link and never resets a whole tree at once.
  function Repair-DataDir([string] $dir, [string] $label, [string[]] $admins) {
    foreach ($c in @(Get-ChildItem -LiteralPath $dir -Force)) {
      $name = $label + '_' + $c.Name
      if (Test-Reparse $c) { Move-Aside $c.FullName $name; continue }
      $acl = $null
      try { $acl = Get-Acl -LiteralPath $c.FullName } catch { }
      if (-not $acl) { Move-Aside $c.FullName $name; continue }
      if ($admins -notcontains [string] $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value) { Move-Aside $c.FullName $name; continue }
      $open = $false
      foreach ($rule in @($acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]))) {
        if ([string] $rule.AccessControlType -ne 'Allow') { continue }
        if ($TrustedWriters -contains [string] $rule.IdentityReference.Value) { continue }
        if ((([int] $rule.FileSystemRights) -band $WriteMask) -ne 0) { $open = $true }
      }
      if ($open) { Move-Aside $c.FullName $name; continue }
      if ($c.PSIsContainer) { Repair-DataDir $c.FullName $name $admins }
      Take-Over $c.FullName
    }
  }

  # Take ownership of ROOT, close it, delete the program files that nobody else can change (they
  # are installed again right after), move everything else aside, and keep only data that an
  # administrator created and nobody else could change.
  function Repair-Root {
    Say (T '-Repair\uff1a\u63a5\u7ba1\u5b89\u88c5\u76ee\u5f55\uff0c\u91cd\u7f6e\u6743\u9650\u3002\u7a0b\u5e8f\u6587\u4ef6\u53ea\u6709\u5728\u5176\u4ed6\u8d26\u6237\u6539\u4e0d\u4e86\u65f6\u624d\u539f\u5730\u5220\u9664\uff08\u4e4b\u540e\u91cd\u65b0\u5b89\u88c5\uff09\uff0c\u5426\u5219\u548c\u6765\u5386\u4e0d\u660e\u7684\u6587\u4ef6\u4e00\u8d77\u79fb\u5230\u4e00\u8fb9\uff1b\u4e0d\u662f\u7ba1\u7406\u5458\u521b\u5efa\u7684\u6570\u636e\u4f1a\u79fb\u5230\u4e00\u8fb9\uff1b\u5982\u679c\u5176\u4ed6\u8d26\u6237\u66fe\u7ecf\u80fd\u6539\u52a8\u5b88\u95e8\u6570\u636e\uff08data\uff09\uff0c\u5168\u90e8\u5b88\u95e8\u6570\u636e\u90fd\u4f1a\u79fb\u5230\u4e00\u8fb9\uff0c\u672c\u673a\u9700\u8981\u91cd\u65b0\u914d\u5bf9\u3002')
    if (Test-Reparse (Get-Item -LiteralPath $Root -Force)) {
      throw ($Root + (T ' \u662f\u4e00\u4e2a\u94fe\u63a5\uff08junction / symlink\uff09\uff0c\u4e0d\u662f\u771f\u6b63\u7684\u76ee\u5f55\uff1a\u8bf7\u5148\u624b\u5de5\u5220\u9664\u8fd9\u4e2a\u94fe\u63a5\uff0c\u518d\u91cd\u65b0\u5b89\u88c5\u3002'))
    }
    $admins = Get-AdminSids
    # Before anything is closed: closing ROOT changes what data inherits.
    $writers = Get-DataWriters $admins
    Stop-Helper
    # ROOT first, so that nothing new can appear below while the rest is looked at.
    $ErrorActionPreference = 'Continue'
    $null = & takeown.exe /F $Root /A 2>&1
    $ErrorActionPreference = 'Stop'
    try { [IO.Directory]::SetAccessControl($Root, (New-DirSecurity 'root' $false)) } catch { }
    Invoke-Icacls @($Root, '/setowner', ('*' + $SidAdmins), '/Q')
    Invoke-Icacls (@($Root) + $AclOf['root'])
    foreach ($c in @(Get-ChildItem -LiteralPath $Root -Force)) {
      $n = $c.Name
      if ($n -ieq 'data' -and $c.PSIsContainer -and -not (Test-Reparse $c)) { continue }
      # What an earlier -Repair put aside stays where it is (closed, only administrators).
      if ($n -match '^untrusted-\d+$' -and $c.PSIsContainer -and -not (Get-EntryProblem $c 'data' $true)) { continue }
      if ($n -match '^(?i)(app|node|engine)([.-].*)?$' -or $n -match '^(?i)tmp-install-[0-9a-f]+$' -or $n -match '^(?i)tmp-update-[0-9a-z]+$' -or $n -match '^(?i)update(\.takeover)?(\.stale-[0-9a-f]+)?\.lock$' -or @('bin', 'run', 'incoming') -contains $n.ToLowerInvariant()) {
        $role = 'child'
        if ($n -ieq 'run') { $role = 'run' }
        # Reads every entry: can take a while for node / engine.
        Say ((T '  \u68c0\u67e5 ') + $c.FullName + (T '\uff08\u5176\u4ed6\u8d26\u6237\u80fd\u5426\u6539\u52a8\u5176\u4e2d\u7684\u6587\u4ef6\uff09\u2026'))
        $why = Get-TreeProblem $c $role
        if (-not $why) {
          try { Remove-Tree $c.FullName }
          catch { throw ((T '\u65e0\u6cd5\u5220\u9664 ') + $c.FullName + (T '\uff08\u6709\u6587\u4ef6\u6b63\u88ab\u5360\u7528\uff1f\u5173\u95ed\u6b63\u5728\u8fd0\u884c\u7684 bunshin / Claude Code \u540e\u91cd\u8bd5\uff09\uff1a') + $_.Exception.Message) }
          Say ((T '  \u5df2\u5220\u9664\uff1a') + $c.FullName)
          continue
        }
        # Another account can still change something in it: an elevated delete walking it could
        # be redirected through a junction swapped in on the way.
        Say ((T '  \u4e0d\u539f\u5730\u5220\u9664\uff08') + $why + (T '\uff09\uff0c\u79fb\u5230\u4e00\u8fb9\u3002'))
      }
      # Nothing is deleted: it only leaves the directory.
      Move-Aside $c.FullName $n
    }
    if (Test-Path -LiteralPath $DataDir) {
      if ($writers.Count -gt 0) {
        # Nothing in it can be told apart from what those accounts wrote: keys, peers and
        # pairings are not kept, the gate starts anew.
        Warn ((T '\u4ee5\u4e0b\u8d26\u6237\u66fe\u7ecf\u80fd\u6539\u52a8\u5b88\u95e8\u6570\u636e\uff08') + $DataDir + (T '\uff09\uff1a') + ($writers -join ', ') + (T '\u3002\u8fd9\u4e9b\u6570\u636e\u65e0\u6cd5\u786e\u8ba4\u6ca1\u6709\u88ab\u6539\u8fc7\uff0c\u5df2\u7ecf\u6574\u4f53\u79fb\u5230\u4e00\u8fb9\uff0c\u672c\u673a\u7684\u5b88\u95e8\u7a0b\u5e8f\u4f1a\u91cd\u65b0\u521d\u59cb\u5316\uff1a\u4e4b\u524d\u914d\u5bf9\u7684\u4e3b\u63a7\u548c\u52a0\u5165\u7684\u673a\u5668\u90fd\u9700\u8981\u91cd\u65b0\u914d\u5bf9\uff0c\u6388\u6743\uff08peer\uff09\u4e5f\u8981\u91cd\u65b0\u8bbe\u7f6e\u3002\u5b89\u88c5\u8bb0\u5f55\uff08install-state.json\uff09\u4e5f\u4e00\u8d77\u79fb\u8d70\u4e86\uff1a\u5378\u8f7d\u65f6\u4e0d\u518d\u77e5\u9053 sshd \u539f\u6765\u7684\u72b6\u6001\uff0c\u4f1a\u4fdd\u6301\u5b83\u8fd0\u884c\u3002'))
        Move-Aside $DataDir 'data'
      } else {
        $ErrorActionPreference = 'Continue'
        $null = & takeown.exe /F $DataDir /A 2>&1
        $ErrorActionPreference = 'Stop'
        try { [IO.Directory]::SetAccessControl($DataDir, (New-DirSecurity 'data' $false)) } catch { }
        Invoke-Icacls @($DataDir, '/setowner', ('*' + $SidAdmins), '/Q')
        Invoke-Icacls (@($DataDir) + $AclOf['data'])
        Repair-DataDir $DataDir 'data' $admins
      }
    }
    if ($St.aside) { Warn ((T '\u6765\u5386\u4e0d\u660e\u7684\u6587\u4ef6\u6ca1\u6709\u5220\u9664\uff0c\u653e\u5728 ') + $St.aside + (T '\uff08\u53ea\u6709\u7ba1\u7406\u5458\u80fd\u6253\u5f00\uff09\uff1b\u786e\u8ba4\u4e0d\u9700\u8981\u540e\u53ef\u4ee5\u624b\u5de5\u5220\u9664\u3002')) }
  }

  # --- ROOT\update.lock: one replacement of ROOT\app at a time -------------------------------------
  # `bunshin update` and `update --rollback` (the automatic update too) hold ROOT\update.lock for
  # their whole swap (src/ops/update.js); this installer replaces ROOT\app as well, so it holds
  # the same lock from the moment ROOT is closed until it ends. Same format and rules as
  # src/ops/lockfile.js: the owner's pid on the first line; stale when that process is gone or
  # the lock is older than 2 hours (UPDATE_LOCK_STALE_MS); an empty lock is being written for
  # its first 10 s. A stale lock is replaced only while holding ROOT\update.takeover.lock (the
  # takeover guard, lockfile.js takeoverGuardFile()): with three or more contenders a rename-aside
  # without it can leave two of them holding the lock (NEW-lockfile-stale-takeover-3way).
  # Owner of a lock file: -2 none, 0 stale, -1 live but its pid not written yet, else the pid.
  # $staleMs: a lock older than this is stale whatever its pid (the guard: 10 s, GUARD_STALE_MS).
  function Get-LockOwner {
    param([string] $file, [double] $staleMs = 7200000)
    $item = Get-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
    if (-not $item) { return -2 }
    $age = ((Get-Date).ToUniversalTime() - $item.LastWriteTimeUtc).TotalMilliseconds
    $owner = 0
    try {
      $first = ([IO.File]::ReadAllText($file).Trim() -split '\s+')[0]
      if (-not [int]::TryParse($first, [ref] $owner)) { $owner = 0 }
    } catch {
      if (-not (Test-Path -LiteralPath $file)) { return -2 }
    }
    if ($owner -le 0) { if ($age -lt 10000) { return -1 } else { return 0 } }
    if ($age -gt $staleMs) { return 0 }
    if (Get-Process -Id $owner -ErrorAction SilentlyContinue) { return $owner }
    return 0
  }

  # What tells one lock file from the next one created at the same path (lockfile.js identityOf):
  # creation and write time, length and content, none of which a rename changes. $null when the
  # file is not there or cannot be read right now.
  function Get-LockIdentity([string] $file) {
    try {
      $fi = New-Object IO.FileInfo($file)
      if (-not $fi.Exists) { return $null }
      $text = [IO.File]::ReadAllText($file)
      return ('{0}|{1}|{2}|{3}' -f $fi.CreationTimeUtc.Ticks, $fi.LastWriteTimeUtc.Ticks, $fi.Length, $text)
    } catch { return $null }
  }

  # Remove $file only while it is still the file with identity $ident (lockfile.js removeIfSame):
  # it is moved to a name only this run uses (<name>.stale-<hex>.lock, which uninstall and -Repair
  # know) and compared there; anything else is moved back (Move never replaces a file). True when
  # it was removed or is gone.
  function Remove-LockIfSame([string] $file, [string] $ident) {
    if (-not $ident -or (Get-LockIdentity $file) -cne $ident) { return $false }
    $aside = ($file -replace '\.lock$', '') + '.stale-' + [Guid]::NewGuid().ToString('N').Substring(0, 12) + '.lock'
    try { [IO.File]::Move($file, $aside) } catch { return (-not (Test-Path -LiteralPath $file)) }
    if ((Get-LockIdentity $aside) -ceq $ident) {
      Remove-Item -LiteralPath $aside -Force -ErrorAction SilentlyContinue
      return $true
    }
    # Not the file that was looked at: put it back. When yet another file is in place by now,
    # that one counts (as in lockfile.js).
    try { [IO.File]::Move($aside, $file) } catch { Remove-Item -LiteralPath $aside -Force -ErrorAction SilentlyContinue }
    return $false
  }

  # Writes $text into a new file at $file; '' when it was created, else the error message
  # (the file exists, or it could not be created).
  function New-LockFile([string] $file, [string] $text) {
    try {
      # CreateNew: fails when the file exists, like Node's 'wx'.
      $fs = New-Object IO.FileStream($file, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite)
      try {
        $b = [Text.Encoding]::ASCII.GetBytes($text)
        $fs.Write($b, 0, $b.Length)
      } finally { $fs.Dispose() }
      return ''
    } catch {
      $m = $_.Exception.Message
      if (-not $m) { $m = 'error' }
      return $m
    }
  }

  # Take the takeover guard (lockfile.js takeGuard): returns the content this run wrote (pass it
  # to Exit-TakeoverGuard), or $null while another live process holds it. A guard whose owner is
  # gone, or older than 10 s (an empty or unreadable one too), is removed first, by identity.
  function Enter-TakeoverGuard {
    $mine = ([string] $PID) + ' ' + [Guid]::NewGuid().ToString('N').Substring(0, 16) + "`n"
    for ($a = 0; $a -lt 2; $a++) {
      if ((New-LockFile $TakeoverGuard $mine) -eq '') { return $mine }
      $ident = Get-LockIdentity $TakeoverGuard
      $g = Get-LockOwner $TakeoverGuard 10000
      if ($g -eq -2 -or -not $ident) { continue }
      if ($g -ne 0) { return $null }
      [void] (Remove-LockIfSame $TakeoverGuard $ident)
    }
    return $null
  }

  # Release the guard: deleted only while it still holds what this run wrote.
  function Exit-TakeoverGuard([string] $mine) {
    try {
      if ([IO.File]::ReadAllText($TakeoverGuard) -ceq $mine) { [IO.File]::Delete($TakeoverGuard) }
    } catch { }
  }

  function Lock-Update {
    $why = ''
    $busy = { param($who) (T '\u53e6\u4e00\u4e2a bunshin \u66f4\u65b0\u6216\u56de\u6eda\u6b63\u5728\u8fdb\u884c\uff08\u8fdb\u7a0b ') + $who + (T '\uff09\uff1a\u7b49\u5b83\u7ed3\u675f\u540e\u518d\u8fd0\u884c\u5b89\u88c5\u7a0b\u5e8f\u3002') }
    $deadline = (Get-Date).AddMilliseconds(2000)
    for ($i = 0; $i -lt 8; $i++) {
      $why = New-LockFile $UpdateLock (([string] $PID) + "`n")
      if ($why -eq '') {
        $St.updateLock = $true
        return
      }
      if (-not (Test-Path -LiteralPath $UpdateLock)) { continue }
      $ident = Get-LockIdentity $UpdateLock
      $owner = Get-LockOwner $UpdateLock
      if ($owner -eq -2 -or -not $ident) { continue }
      if ($owner -ne 0) {
        $who = [string] $owner
        if ($owner -lt 0) { $who = '?' }
        throw (& $busy $who)
      }
      # Stale. Never moved or deleted without the guard: holding it, check that the lock is still
      # the very file found stale (nobody can replace it while the guard is held), remove exactly
      # that file and create this run's lock.
      $guard = Enter-TakeoverGuard
      if (-not $guard) {
        # Another process is replacing the stale lock right now: wait for it, then look again.
        if ((Get-Date) -ge $deadline) { throw (& $busy '?') }
        Start-Sleep -Milliseconds (Get-Random -Minimum 10 -Maximum 31)
        $i--
        continue
      }
      try {
        if (Remove-LockIfSame $UpdateLock $ident) {
          $why = New-LockFile $UpdateLock (([string] $PID) + "`n")
          if ($why -eq '') {
            $St.updateLock = $true
            return
          }
        }
      } finally { Exit-TakeoverGuard $guard }
    }
    # Out of attempts: a live owner is reported as such; otherwise (no lock that could be created,
    # or a stale one that could not be removed) the last error.
    $owner = Get-LockOwner $UpdateLock
    if ($owner -gt 0 -or $owner -eq -1) {
      $who = [string] $owner
      if ($owner -lt 0) { $who = '?' }
      throw (& $busy $who)
    }
    throw ((T '\u6ca1\u80fd\u521b\u5efa ') + $UpdateLock + (T '\uff08\u9632\u6b62\u548c bunshin update \u540c\u65f6\u66ff\u6362\u7a0b\u5e8f\uff09\uff1a') + $why)
  }

  # Removes the lock only while it is still this run's.
  function Unlock-Update {
    if (-not $St.updateLock) { return }
    $St.updateLock = $false
    try {
      $first = ([IO.File]::ReadAllText($UpdateLock).Trim() -split '\s+')[0]
      if ($first -eq ([string] $PID)) { [IO.File]::Delete($UpdateLock) }
    } catch { }
  }

  # --- pairing codes -------------------------------------------------------------------------------
  # Kind of a pairing code (src/core/pairing.js: 'bunshin1.' + base64url JSON, k:'a' for an
  # accessor code): 'join', 'accessor', or '' when it cannot be read. Only used to refuse a join
  # code in client-only mode before anything is installed; `bunshin pair join` checks the code.
  function Get-CodeKind([string] $code) {
    $s = $code -replace '\s', ''
    if (-not $s.StartsWith('bunshin1.')) { return '' }
    $b = $s.Substring(9).TrimEnd('=').Replace('-', '+').Replace('_', '/')
    if (($b.Length % 4) -eq 1) { return '' }
    if (($b.Length % 4) -eq 2) { $b += '==' }
    if (($b.Length % 4) -eq 3) { $b += '=' }
    $o = $null
    try { $o = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b)) | ConvertFrom-Json } catch { return '' }
    if (-not $o) { return '' }
    if ($o.k -eq 'a') { return 'accessor' }
    if ($null -eq $o.k) { return 'join' }
    return ''
  }

  # --- sshd_config helpers -------------------------------------------------------------------------
  # Port of an existing sshd_config (first Port line before any Match block; 22 when none),
  # 0 when there is no config file yet.
  function Get-SshdPort([string] $cfg) {
    if (-not (Test-Path -LiteralPath $cfg)) { return 0 }
    foreach ($line in [IO.File]::ReadAllLines($cfg)) {
      $t = ($line -replace '#.*$', '').Trim()
      if ($t -match '^(?i)match\s') { break }
      if ($t -match '^(?i)port\s*(?:=\s*|\s+)(\d+)') { return [int] $Matches[1] }
    }
    return 22
  }

  # Set `key value` before any Match block: replace the first (possibly commented) occurrence,
  # else insert at the top.
  function Set-SshdOption([string[]] $lines, [string] $key, [string] $value) {
    $out = New-Object System.Collections.Generic.List[string]
    $done = $false
    $inMatch = $false
    foreach ($line in $lines) {
      $t = $line.Trim()
      if ($t -match '^(?i)match\s') { $inMatch = $true }
      if (-not $done -and -not $inMatch -and $t -match ('^(?i)#?\s*' + [regex]::Escape($key) + '(\s|=)')) {
        $out.Add($key + ' ' + $value)
        $done = $true
        continue
      }
      $out.Add($line)
    }
    if (-not $done) { $out.Insert(0, $key + ' ' + $value) }
    return ,$out.ToArray()
  }

  # True when another program (not sshd) listens on the TCP port (e.g. WSL mirrored networking).
  function Test-PortBusy([int] $port) {
    foreach ($l in @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)) {
      $proc = Get-Process -Id $l.OwningProcess -ErrorAction SilentlyContinue
      if (-not $proc -or $proc.ProcessName -ne 'sshd') { return $true }
    }
    return $false
  }

  # --- firewall ----------------------------------------------------------------------------------
  function Test-PortSpec($spec, [int] $port) {
    foreach ($s in @($spec)) {
      $t = [string] $s
      if ($t -eq 'Any' -or $t -eq [string] $port) { return $true }
      if ($t -match '^(\d+)-(\d+)$' -and $port -ge [int] $Matches[1] -and $port -le [int] $Matches[2]) { return $true }
    }
    return $false
  }

  # Name of a rule (other than ours) that already lets every wanted source reach sshd on TCP
  # <port>, or $null. A rule counts only when it is enabled, inbound, allow, applies to every
  # network profile that is active now, to any local address and interface, without IPsec, to
  # any remote address (or to every entry of $remote), and to any program / service or to sshd.
  # A rule that cannot be read counts as not covering: the installer then adds its own.
  function Find-CoveringRule([int] $port, [string[]] $remote) {
    $active = @()
    try {
      foreach ($p in @(Get-NetConnectionProfile -ErrorAction Stop)) {
        $n = [string] $p.NetworkCategory
        if ($n -eq 'DomainAuthenticated') { $n = 'Domain' }
        if ($active -notcontains $n) { $active += $n }
      }
    } catch { }
    if ($active.Count -eq 0) { $active = @('Domain', 'Private', 'Public') }
    $sshdExe = Join-Path $OpenSshDir 'sshd.exe'
    $filters = @(Get-NetFirewallPortFilter -All -ErrorAction SilentlyContinue | Where-Object { $_.Protocol -eq 'TCP' -and (Test-PortSpec $_.LocalPort $port) })
    foreach ($f in $filters) {
      foreach ($r in @($f | Get-NetFirewallRule -ErrorAction SilentlyContinue)) {
        try {
          if ([string] $r.Name -eq 'bunshin-sshd') { continue }
          if ([string] $r.Enabled -ne 'True' -or [string] $r.Direction -ne 'Inbound' -or [string] $r.Action -ne 'Allow') { continue }
          $prof = [string] $r.Profile
          if ($prof -ne 'Any') {
            $have = @($prof -split ',' | ForEach-Object { $_.Trim() })
            $miss = $false
            foreach ($a in $active) { if ($have -notcontains $a) { $miss = $true } }
            if ($miss) { continue }
          }
          $af = $r | Get-NetFirewallAddressFilter -ErrorAction Stop
          if (@($af.LocalAddress | ForEach-Object { [string] $_ }) -notcontains 'Any') { continue }
          $ra = @($af.RemoteAddress | ForEach-Object { [string] $_ })
          if ($ra -notcontains 'Any') {
            $miss = $false
            foreach ($w in $remote) { if ($ra -notcontains $w) { $miss = $true } }
            if ($miss) { continue }
          }
          $app = $r | Get-NetFirewallApplicationFilter -ErrorAction Stop
          $prog = [string] $app.Program
          if ($prog -and $prog -ne 'Any' -and [Environment]::ExpandEnvironmentVariables($prog) -ine $sshdExe) { continue }
          if ([string] $app.Package) { continue }
          $sf = $r | Get-NetFirewallServiceFilter -ErrorAction Stop
          $sn = [string] $sf.Service
          if ($sn -and $sn -ne 'Any' -and $sn -ine 'sshd') { continue }
          $itf = $r | Get-NetFirewallInterfaceTypeFilter -ErrorAction Stop
          if ([string] $itf.InterfaceType -ne 'Any') { continue }
          $sec = $r | Get-NetFirewallSecurityFilter -ErrorAction Stop
          if ([string] $sec.Authentication -ne 'NotRequired' -or [string] $sec.Encryption -ne 'NotRequired') { continue }
          if ([string] $sec.RemoteUser -and [string] $sec.RemoteUser -ne 'Any') { continue }
          if ([string] $sec.RemoteMachine -and [string] $sec.RemoteMachine -ne 'Any') { continue }
          return [string] $r.Name
        } catch { }
      }
    }
    return $null
  }

  # --- PATH (CONTRACTS J.1) ----------------------------------------------------------------------
  # Append $dir to the Machine Path when no entry equals it (case-insensitive, trailing backslash
  # ignored). The value is read and written unexpanded so %SystemRoot% entries stay as they are.
  # Returns $true only when the entry was added.
  function Add-MachinePath([string] $dir) {
    $want = $dir.TrimEnd('\')
    $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\CurrentControlSet\Control\Session Manager\Environment', $true)
    try {
      $cur = [string] $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      foreach ($e in ($cur -split ';')) {
        $t = $e.Trim().TrimEnd('\')
        if (-not $t) { continue }
        if ($t -ieq $want -or [Environment]::ExpandEnvironmentVariables($t).TrimEnd('\') -ieq $want) { return $false }
      }
      $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
      try { $kind = $key.GetValueKind('Path') } catch { }
      $new = $cur
      if ($new -and -not $new.EndsWith(';')) { $new += ';' }
      $new += $want
      $key.SetValue('Path', $new, $kind)
      return $true
    } finally { $key.Close() }
  }

  # Tell running programs (Explorer first of all) that the environment changed, so terminals
  # opened from now on see the new Path.
  function Send-EnvironmentChange {
    try {
      if (-not ('Bunshin.NativeEnv' -as [type])) {
        Add-Type -Namespace Bunshin -Name NativeEnv -MemberDefinition '[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'
      }
      $r = [UIntPtr]::Zero
      # HWND_BROADCAST, WM_SETTINGCHANGE, SMTO_ABORTIFHUNG
      [void] [Bunshin.NativeEnv]::SendMessageTimeout([IntPtr] 0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref] $r)
    } catch {
      # .NET broadcasts the same message after any change of a machine variable, also after
      # removing one that does not exist.
      try { [Environment]::SetEnvironmentVariable('BUNSHIN_PATH_REFRESH', $null, 'Machine') } catch { }
    }
  }

  # --- Node.js -----------------------------------------------------------------------------------
  # Version of a node.exe; 0.0.0 when it cannot be started.
  function Get-NodeVersion([string] $exe) {
    try {
      $ErrorActionPreference = 'Continue'
      $v = ((& $exe -v 2>$null) | Out-String).Trim()
      if ($v -match '^v(\d+)\.(\d+)\.(\d+)') { return (New-Object Version([int] $Matches[1], [int] $Matches[2], [int] $Matches[3])) }
    } catch { }
    return (New-Object Version(0, 0, 0))
  }

  # bunshin.cmd is written as ASCII (cmd.exe reads it in the console code page, which differs
  # between sessions): a path that goes into it must be plain ASCII without % and ".
  function Test-CmdSafe([string] $p) {
    return ($p -match '^[\x20-\x7e]+$' -and $p -notmatch '[%"]')
  }

  # The path itself when it can be written into bunshin.cmd, else its 8.3 short form when the
  # volume has one, else ''.
  function Get-AsciiPath([string] $p) {
    if (Test-CmdSafe $p) { return $p }
    try {
      $fso = New-Object -ComObject Scripting.FileSystemObject
      $short = [string] $fso.GetFile($p).ShortPath
      if ($short -and (Test-CmdSafe $short) -and (Test-Path -LiteralPath $short)) { return $short }
    } catch { }
    return ''
  }

  function Expand-Tar([string] $archive, [string] $dest) {
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    $tar = Join-Path $env:WINDIR 'System32\tar.exe'
    if (Test-Path -LiteralPath $tar) {
      & $tar -xf $archive -C $dest
      if ($LASTEXITCODE -ne 0) { throw ((T '\u89e3\u538b\u5931\u8d25\uff1a') + $archive) }
    } elseif ($archive -match '\.zip$') {
      Expand-Archive -LiteralPath $archive -DestinationPath $dest -Force
    } else {
      throw (T '\u627e\u4e0d\u5230 tar.exe\uff08Windows 10 1803 \u4ee5\u4e0a\u81ea\u5e26\uff09')
    }
  }

  # Download a private Node into ROOT\node. Sets $St.nodeOk; on any failure the Node that is
  # there stays untouched and the reason is printed.
  function Install-PrivateNode {
    $St.nodeOk = $false
    $arch = 'x64'
    if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { $arch = 'arm64' }
    try {
      if ($NodeFrom) {
        $zip = Join-Path $Tmp 'offline-node.zip'
        Copy-Item -LiteralPath (Resolve-Full $NodeFrom) -Destination $zip
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $archive = [IO.Compression.ZipFile]::OpenRead($zip)
        try {
          $entries = @($archive.Entries | Where-Object { $_.FullName -match '^node-v\d+\.\d+\.\d+-win-x64/node\.exe$' })
          if ($entries.Count -ne 1) { throw 'Expected an official Node.js win-x64 zip.' }
          $prefix = $entries[0].FullName.Split('/')[0] + '/'
          foreach ($entry in $archive.Entries) {
            if (-not $entry.FullName.StartsWith($prefix) -or $entry.FullName -match '[:\\]|(^|/)\.\.?(/|$)') { throw 'Unexpected path in Node.js zip.' }
          }
          $file = $prefix.TrimEnd('/') + '.zip'
        } finally { $archive.Dispose() }
      } else {
        Say ((T '\u4e0b\u8f7d Node.js\uff08win-') + $arch + (T '\uff09\u2026'))
        $sums = Get-Text (Invoke-WebRequest -UseBasicParsing -Uri ($NodeDist + '/SHASUMS256.txt')).Content
        $sum = ''
        $file = ''
        $ver = $null
        foreach ($line in ($sums -split "`n")) {
          if ($line -match ('^\s*([0-9a-f]{64})\s+\*?(node-v(\d+)\.(\d+)\.(\d+)-win-' + $arch + '\.zip)\s*$')) {
            $sum = $Matches[1]
            $file = $Matches[2]
            $ver = New-Object Version([int] $Matches[3], [int] $Matches[4], [int] $Matches[5])
            break
          }
        }
        if (-not $file) { throw ((T '\u4e0b\u8f7d\u5730\u5740\u4e0a\u627e\u4e0d\u5230 win-') + $arch + (T ' \u7684 Node.js\uff1a') + $NodeDist) }
        if ($ver -lt $NodeNeed) { throw ((T '\u4e0b\u8f7d\u5730\u5740\u63d0\u4f9b\u7684 Node.js ') + $ver + (T ' \u4f4e\u4e8e\u9700\u8981\u7684 ') + $NodeNeed) }
        $zip = Join-Path $Tmp $file
        Invoke-WebRequest -UseBasicParsing -Uri ($NodeDist + '/' + $file) -OutFile $zip
        $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash.ToLowerInvariant()
        if ($actual -ne $sum) { throw (T 'Node.js \u4e0b\u8f7d\u6821\u9a8c\u5931\u8d25\uff08SHA256 \u4e0d\u5339\u914d\uff09') }
      }
      # $Tmp is inside the closed ROOT: the archive cannot be swapped after its check, and the
      # rename below moves a tree whose ACL is ROOT's own (a tree renamed from %TEMP% would keep
      # the installing account's full control on node.exe).
      Expand-Tar $zip (Join-Path $Tmp 'node')
      $newNode = Join-Path $Root 'node.new'
      if (Test-Path -LiteralPath $newNode) { Remove-Item -LiteralPath $newNode -Recurse -Force }
      Move-Item -LiteralPath (Join-Path (Join-Path $Tmp 'node') ($file -replace '\.zip$', '')) -Destination $newNode
      # It must start here before it replaces the Node the launcher uses.
      if ((Get-NodeVersion (Join-Path $newNode 'node.exe')) -lt $NodeNeed) {
        Remove-Item -LiteralPath $newNode -Recurse -Force -ErrorAction SilentlyContinue
        throw (T '\u4e0b\u8f7d\u7684 Node.js \u5728\u672c\u673a\u4e0d\u80fd\u8fd0\u884c')
      }
      if ($NodeFrom -and ((& (Join-Path $newNode 'node.exe') -p "process.platform+'/'+process.arch") -ne 'win32/x64')) { throw 'Expected a Windows x64 Node.js executable.' }
      $oldNode = Join-Path $Root 'node'
      if (Test-Path -LiteralPath $oldNode) {
        # Renamed first: when a running bunshin still uses it, the rename fails and nothing changed.
        $aside = 'node.old-' + (Get-Date -Format 'yyyyMMddHHmmss')
        try { Rename-Item -LiteralPath $oldNode -NewName $aside }
        catch { throw ((T '\u73b0\u6709\u7684 Node.js \u6b63\u5728\u4f7f\u7528\uff0c\u65e0\u6cd5\u66ff\u6362\uff08\u5173\u95ed\u6b63\u5728\u8fd0\u884c\u7684 bunshin / Claude Code \u540e\u91cd\u8bd5\uff09\uff1a') + $oldNode) }
        Rename-Item -LiteralPath $newNode -NewName 'node'
        Remove-Item -LiteralPath (Join-Path $Root $aside) -Recurse -Force -ErrorAction SilentlyContinue
      } else {
        Rename-Item -LiteralPath $newNode -NewName 'node'
      }
      $St.nodeOk = $true
    } catch {
      if ($NodeFrom) { throw }
      Warn ((T '\u6ca1\u80fd\u5b89\u88c5\u65b0\u7684 Node.js\uff1a') + $_.Exception.Message)
    }
  }

  function Copy-App([string] $src, [string] $dest) {
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    foreach ($item in @(Get-ChildItem -LiteralPath $src -Force)) {
      if (@('.git', '.dev', 'test', 'node_modules') -contains $item.Name) { continue }
      Copy-Item -LiteralPath $item.FullName -Destination $dest -Recurse -Force
    }
  }

  function Find-AppRoot([string] $dir) {
    if (Test-Path -LiteralPath (Join-Path $dir 'bin\bunshin.mjs')) { return $dir }
    foreach ($d in @(Get-ChildItem -LiteralPath $dir -Directory -Force)) {
      if (Test-Path -LiteralPath (Join-Path $d.FullName 'bin\bunshin.mjs')) { return $d.FullName }
    }
    return $null
  }

  # --- desktop helper ----------------------------------------------------------------------------
  # From here on the helper is down; the `finally` at the end starts the task again unless a
  # later step already did (CONTRACTS H.5).
  function Stop-Helper {
    $St.helperStopped = $true
    $St.helperStarted = $false
    try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch { }
    Get-Process -Name 'bunshin-desktop' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    for ($i = 0; $i -lt 15 -and (Get-Process -Name 'bunshin-desktop' -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 200 }
  }

  # Re-run this script elevated with the same arguments; returns the elevated run's exit code.
  function Invoke-Elevated([string] $pairCode, [bool] $clientOnly) {
    Say (T '\u9700\u8981\u7ba1\u7406\u5458\u6743\u9650\uff0c\u6b63\u5728\u8bf7\u6c42\u63d0\u5347\uff08\u8bf7\u5728 UAC \u7a97\u53e3\u70b9\u300c\u662f\u300d\uff09\u2026')
    $self = $BunshinSelf
    if (-not $self -or -not (Test-Path -LiteralPath $self)) {
      $self = Join-Path $env:TEMP 'bunshin-install.ps1'
      $text = Get-Text (Invoke-WebRequest -UseBasicParsing -Uri ($RawBase + '/install.ps1')).Content
      Write-Utf8 $self $text
    }
    $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Quote-Arg $self), '-Relaunched')
    if ($Bundle) { $a += @('-Bundle', (Quote-Arg (Resolve-Full $Bundle))) }
    if ($FromDir) { $a += @('-FromDir', (Quote-Arg (Resolve-Full $FromDir))) }
    if ($NodeFrom) { $a += @('-NodeFrom', (Quote-Arg (Resolve-Full $NodeFrom))) }
    if ($LogPath) { $a += @('-LogPath', (Quote-Arg (Resolve-Full $LogPath))) }
    if ($Quiet) { $a += '-Quiet' }
    if ($EngineFrom) { $a += @('-EngineFrom', (Quote-Arg (Resolve-Full $EngineFrom))) }
    if ($Id) { $a += @('-Id', (Quote-Arg $Id)) }
    if ($Name) { $a += @('-Name', (Quote-Arg $Name)) }
    if ($pairCode) { $a += @('-Pair', (Quote-Arg $pairCode)) }
    # $cl from the one-liner is not visible in the elevated window: passed as the switch.
    if ($clientOnly) { $a += '-ClientOnly' }
    if ($SshPort -gt 0) { $a += @('-SshPort', [string] $SshPort) }
    # Only when the user gave it: the elevated run must see the same "given or not".
    if ($BunshinAllowFromGiven -and $AllowFrom) { $a += @('-AllowFrom', (Quote-Arg $AllowFrom)) }
    if ($PassphraseEnv) { $a += @('-PassphraseEnv', (Quote-Arg $PassphraseEnv)) }
    # The environment of the elevated window can be another account's.
    if ($Base) { $a += @('-InstallBase', (Quote-Arg $Base)) }
    if ($KeyOnly) { $a += '-KeyOnly' }
    if ($NoMcp) { $a += '-NoMcp' }
    if ($DesktopElevated) { $a += '-DesktopElevated' }
    if ($Repair) { $a += '-Repair' }
    if ($AsCurrentAccount) { $a += '-AsCurrentAccount' }
    if ($Yes) { $a += '-Yes' }
    try {
      $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList ($a -join ' ') -Wait -PassThru
    } catch {
      throw (T '\u6ca1\u6709\u83b7\u5f97\u7ba1\u7406\u5458\u6743\u9650\uff08UAC \u88ab\u53d6\u6d88\uff09\u3002\u8bf7\u7528\u300c\u4ee5\u7ba1\u7406\u5458\u8eab\u4efd\u8fd0\u884c\u300d\u6253\u5f00 PowerShell \u540e\u91cd\u8bd5\u3002')
    }
    if ($p.ExitCode -eq 0) { Say (T '\u5b89\u88c5\u5df2\u5728\u7ba1\u7406\u5458\u7a97\u53e3\u4e2d\u5b8c\u6210\u3002') }
    else { Warn ((T '\u7ba1\u7406\u5458\u7a97\u53e3\u4e2d\u7684\u5b89\u88c5\u6ca1\u6709\u5b8c\u6210\uff08\u9000\u51fa\u7801 ') + $p.ExitCode + (T '\uff09\u3002')) }
    return $p.ExitCode
  }

  # The elevated wizard creates a pagefile-backed mapping readable by SYSTEM and
  # Administrators. Consume its length-prefixed UTF-16 contents and wipe the view.
  function Read-SetupPassphrase([string] $mapName) {
    $map = [IO.MemoryMappedFiles.MemoryMappedFile]::OpenExisting($mapName, [IO.MemoryMappedFiles.MemoryMappedFileRights]::ReadWrite)
    try {
      $view = $map.CreateViewStream()
      try {
        $count = 2 * ($view.ReadByte() + 256 * $view.ReadByte())
        if ($count -lt 2 -or $count + 2 -gt $view.Length) { throw 'Invalid wizard passphrase data.' }
        $bytes = New-Object byte[] $count
        try {
          if ($view.Read($bytes, 0, $count) -ne $count) { throw 'Incomplete wizard passphrase data.' }
          return [Text.Encoding]::Unicode.GetString($bytes)
        } finally {
          [Array]::Clear($bytes, 0, $count)
          $view.Position = 2
          $view.Write($bytes, 0, $count)
        }
      } finally { $view.Dispose() }
    } finally { $map.Dispose() }
  }

  function Main {
    if ($PSVersionTable.PSVersion.Major -lt 5) { throw (T '\u9700\u8981 Windows PowerShell 5.1 \u6216\u66f4\u65b0\u7248\u672c\u3002') }
    if ($Bundle -and $FromDir) { throw (T '-Bundle \u548c -FromDir \u53ea\u80fd\u9009\u4e00\u4e2a\u3002') }

    $setupPassphrase = $null
    if ($PassphraseMap) {
      if (-not (Test-Admin) -or $PassphraseEnv -ne 'BUNSHIN_SETUP_PASSPHRASE') { throw 'Invalid wizard invocation.' }
      $setupPassphrase = Read-SetupPassphrase $PassphraseMap
    }

    # Pairing code: -Pair, or $c from the one-liner.
    $pairCode = $Pair
    if (-not $pairCode) {
      $cv = Get-Variable -Name c -ValueOnly -ErrorAction SilentlyContinue
      if ($cv -is [string] -and $cv.Trim().StartsWith('bunshin1.')) { $pairCode = $cv.Trim() }
    }
    # Client only: -ClientOnly, or $cl=1 from the one-liner (read like $c).
    $clientOnly = [bool] $ClientOnly
    if (-not $clientOnly) {
      $clv = Get-Variable -Name cl -ValueOnly -ErrorAction SilentlyContinue
      if (($clv -is [int] -and $clv -eq 1) -or ($clv -is [string] -and $clv.Trim() -eq '1') -or ($clv -is [bool] -and $clv)) { $clientOnly = $true }
    }
    if ($clientOnly) {
      if ($SshPort -gt 0 -or $KeyOnly -or $DesktopElevated -or $BunshinAllowFromGiven) { throw (T '-ClientOnly \u4e0d\u88c5 SSH \u670d\u52a1\u5668\u3001\u9632\u706b\u5899\u89c4\u5219\u548c\u684c\u9762\u52a9\u624b\uff1a-SshPort\u3001-AllowFrom\u3001-KeyOnly\u3001-DesktopElevated \u4e0d\u80fd\u548c\u5b83\u4e00\u8d77\u7528\u3002') }
      if ($pairCode) {
        $kind = Get-CodeKind $pairCode
        if (-not $kind) { throw (T '\u914d\u5bf9\u7801\u65e0\u6cd5\u8bc6\u522b\uff08\u590d\u5236\u5b8c\u6574\u4e86\u5417\uff1f\uff09') }
        # A join code makes this machine a target of the master: that needs sshd and a gate.
        if ($kind -ne 'accessor') { throw (T '\u8fd9\u4e2a\u914d\u5bf9\u7801\u662f\u8ba9\u672c\u673a\u52a0\u5165\u4e3b\u63a7\u3001\u7531\u4e3b\u63a7\u8bbf\u95ee\u7528\u7684\uff0c\u9700\u8981\u5b8c\u6574\u5b89\u88c5\uff08SSH \u670d\u52a1\u5668\u548c\u5b88\u95e8\u7a0b\u5e8f\uff09\uff1a\u53bb\u6389 -ClientOnly \u91cd\u65b0\u8fd0\u884c\uff08\u4e00\u884c\u547d\u4ee4\u5b89\u88c5\u65f6\uff1a\u5148\u8fd0\u884c Remove-Variable cl\uff0c\u518d\u8fd0\u884c\u4e0d\u5e26 $cl=1 \u7684\u547d\u4ee4\uff09\u3002\u53ea\u8bbf\u95ee\u522b\u7684\u673a\u5668\u8981\u7528\u90a3\u53f0\u673a\u5668\u4e0a bunshin pair create --accessor \u751f\u6210\u7684\u914d\u5bf9\u7801\u3002') }
      }
    }

    if (-not (Test-Admin)) {
      if ($Relaunched) { throw (T '\u63d0\u5347\u6743\u9650\u5931\u8d25\uff1a\u4ecd\u7136\u4e0d\u662f\u7ba1\u7406\u5458\u3002') }
      $St.code = Invoke-Elevated $pairCode $clientOnly
      return
    }
    # Client only never switches off what a full install set up, and must not half-update it.
    if ($clientOnly -and (Test-Path -LiteralPath (Join-Path $DataDir 'gate.json'))) { throw (T '\u672c\u673a\u5df2\u7ecf\u542f\u7528\u4e86\u5b88\u95e8\u7a0b\u5e8f\uff08\u53ef\u4ee5\u88ab\u6388\u6743\u7684\u673a\u5668\u8bbf\u95ee\uff09\uff1a-ClientOnly \u53ea\u7528\u4e8e\u65b0\u5b89\u88c5\u6216\u8005\u53ea\u88c5\u4e86\u8bbf\u95ee\u90e8\u5206\u7684\u673a\u5668\uff0c\u5b83\u4e0d\u4f1a\u5173\u6389\u5df2\u6709\u7684 SSH \u670d\u52a1\u5668\u548c\u5b88\u95e8\u7a0b\u5e8f\u3002\u66f4\u65b0\u8bf7\u53bb\u6389 -ClientOnly \u91cd\u65b0\u8fd0\u884c\uff08\u4e00\u884c\u547d\u4ee4\u5b89\u88c5\u65f6\uff1a\u5148\u8fd0\u884c Remove-Variable cl\uff09\uff1b\u5df2\u7ecf\u88c5\u597d\u7684\u673a\u5668\u7528\u914d\u5bf9\u7801\u52a0\u5165\uff1abunshin pair join <\u914d\u5bf9\u7801>') }

    $interactive = -not $Quiet -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    # The user at the desktop: the helper runs as this account (its SID goes into
    # install-state.json, where the gate reads which account a real helper belongs to).
    $consoleUser = $null
    try { $consoleUser = (Get-CimInstance -ClassName Win32_ComputerSystem).UserName } catch { }
    $userSid = ''
    if ($consoleUser) {
      # The task stays with the person at the desktop even when their SID cannot be found: it is
      # then left out of install-state.json and the gate uses the SID of the task's principal
      # (CONTRACTS H.1), which is that same account.
      $userSid = Get-ConsoleUserSid $consoleUser
    } else {
      # Nobody logged on at the console (an install over SSH, for example): the helper is for
      # the account running the installer.
      $consoleUser = $me
      $userSid = $MeSid
    }
    $otherAccount = $false
    if ($userSid) { $otherAccount = $userSid -ne $MeSid } else { $otherAccount = $consoleUser -ine $me }
    $firstInstall = -not (Test-Path -LiteralPath $StateFile)
    $run = '& "' + $Launcher + '"'

    Say (T 'bunshin\uff08\u5f71\u5206\u8eab\uff09\u5b89\u88c5')
    Say ((T '  \u5b89\u88c5\u76ee\u5f55\uff1a') + $Root)
    Say ((T '  \u5f53\u524d\u8d26\u6237\uff1a') + $me)
    if (-not $userSid) {
      Warn ((T '\u627e\u4e0d\u5230\u684c\u9762\u767b\u5f55\u7528\u6237 ') + $consoleUser + (T ' \u7684 SID\uff1a\u684c\u9762\u52a9\u624b\u4ecd\u7136\u4e3a\u8fd9\u4e2a\u8d26\u6237\u542f\u52a8\uff0c\u5b88\u95e8\u7a0b\u5e8f\u6309\u8ba1\u5212\u4efb\u52a1\u7684\u8d26\u6237\u786e\u8ba4\u684c\u9762\u52a9\u624b\u3002'))
    }
    if ($otherAccount) {
      # An existing install keeps the account it was made for; a new one must not end up, without
      # anybody noticing, with its keys in the profile of an account the user never works in.
      if ($firstInstall -and -not $AsCurrentAccount) {
        throw ((T '\u684c\u9762\u767b\u5f55\u7528\u6237\u662f ') + $consoleUser + (T '\uff0c\u4f46\u5b89\u88c5\u7a0b\u5e8f\u4ee5 ') + $me + (T ' \u8fd0\u884c\u3002bunshin \u7684\u5bc6\u94a5\u548c\u673a\u5668\u5217\u8868\u4f1a\u653e\u5728\u8fd0\u884c\u5b89\u88c5\u7a0b\u5e8f\u7684\u8d26\u6237\uff08') + $me + (T '\uff09\u7684\u7528\u6237\u76ee\u5f55\u91cc\uff0c\u4ee5\u540e\u8981\u7528\u8fd9\u4e2a\u8d26\u6237\u8fd0\u884c bunshin \u547d\u4ee4\uff1b\u684c\u9762\u52a9\u624b\u4ecd\u7136\u4e3a ') + $consoleUser + (T ' \u542f\u52a8\u3002\u4e24\u79cd\u505a\u6cd5\uff1a\u4e00\u3001\u7528 ') + $consoleUser + (T ' \u81ea\u5df1\u7684\u8d26\u6237\u300c\u4ee5\u7ba1\u7406\u5458\u8eab\u4efd\u8fd0\u884c\u300dPowerShell \u518d\u5b89\u88c5\uff08\u8be5\u8d26\u6237\u9700\u8981\u662f\u7ba1\u7406\u5458\uff09\uff1b\u4e8c\u3001\u786e\u8ba4\u5c31\u7528 ') + $me + (T '\uff1a\u91cd\u65b0\u8fd0\u884c\u5e76\u52a0\u4e0a -AsCurrentAccount\uff08\u4e00\u884c\u547d\u4ee4\u5b89\u88c5\u65f6\u5199\u6210\uff1a& ([scriptblock]::Create((irm ') + $RawBase + (T '/install.ps1))) -AsCurrentAccount\uff09\u3002'))
      }
      Warn ((T '\u684c\u9762\u767b\u5f55\u7528\u6237\u662f ') + $consoleUser + (T '\uff0c\u4f46\u5b89\u88c5\u7a0b\u5e8f\u4ee5 ') + $me + (T ' \u8fd0\u884c\uff1a\u5bc6\u94a5\u548c\u673a\u5668\u5217\u8868\u5728 ') + $me + (T ' \u7684\u7528\u6237\u76ee\u5f55\u91cc\uff0cbunshin \u547d\u4ee4\u8981\u7528\u8fd9\u4e2a\u8d26\u6237\u8fd0\u884c\u3002'))
    }
    if (-not $Yes -and $interactive) {
      if ($clientOnly) { Say (T '\u5c06\u4f1a\uff1a\u6ca1\u6709\u5408\u9002\u7684 Node.js \u65f6\u5b89\u88c5\u5b83\uff0c\u5b89\u88c5 bunshin \u7a0b\u5e8f\u548c\u5f15\u64ce\uff0c\u628a bunshin \u547d\u4ee4\u52a0\u5165 PATH\u3002\u53ea\u88c5\u8bbf\u95ee\u522b\u7684\u673a\u5668\u7528\u7684\u90e8\u5206\uff1a\u4e0d\u5b89\u88c5 SSH \u670d\u52a1\u5668\uff0c\u4e0d\u52a0\u9632\u706b\u5899\u89c4\u5219\uff0c\u4e0d\u542f\u7528\u5b88\u95e8\u7a0b\u5e8f\uff0c\u522b\u7684\u673a\u5668\u4e0d\u80fd\u901a\u8fc7 bunshin \u8bbf\u95ee\u672c\u673a\u3002') }
      else {
        Say (T '\u5c06\u4f1a\uff1a\u5b89\u88c5/\u542f\u7528 OpenSSH \u670d\u52a1\u5668\uff0c\u6309\u9700\u6dfb\u52a0\u9632\u706b\u5899\u89c4\u5219\uff08\u53ea\u5141\u8bb8\u5c40\u57df\u7f51\u548c Tailscale\uff09\uff0c\u6ca1\u6709\u5408\u9002\u7684 Node.js \u65f6\u5b89\u88c5\u5b83\uff0c\u5b89\u88c5 bunshin \u7a0b\u5e8f\u3001\u5f15\u64ce\u548c\u684c\u9762\u52a9\u624b\uff0c\u628a bunshin \u547d\u4ee4\u52a0\u5165 PATH\u3002')
      }
      $ans = Read-Host (T '\u7ee7\u7eed\uff1f[Y/n]')
      if ($ans -and $ans.Trim() -notmatch '^(?i)(y|yes|\u662f)$') { Say (T '\u5df2\u53d6\u6d88\u3002'); $St.code = 1; return }
    }

    # --- 1. Install directory: closed from the moment it exists (CONTRACTS J.6) ------------------
    Step (T '1/11 \u5b89\u88c5\u76ee\u5f55')
    if (Test-Path -LiteralPath $Root) {
      $problem = Get-RootProblem
      if ($problem) {
        if (-not $Repair) {
          throw ((T '\u5b89\u88c5\u76ee\u5f55\u5df2\u7ecf\u5b58\u5728\uff0c\u4f46\u4e0d\u80fd\u786e\u5b9a\u5b83\u662f\u53ef\u4fe1\u7684\uff1a') + $problem + (T '\u3002\u522b\u7684\u8d26\u6237\u53ef\u80fd\u5728\u91cc\u9762\u653e\u4e86\u6587\u4ef6\u3002\u786e\u8ba4\u8981\u63a5\u7ba1\u5b83\uff0c\u8bf7\u91cd\u65b0\u8fd0\u884c\u5e76\u52a0\u4e0a -Repair\uff08\u4f1a\u91cd\u7f6e\u6240\u6709\u8005\u548c\u6743\u9650\uff1b\u5176\u4ed6\u8d26\u6237\u6539\u4e0d\u4e86\u7684\u7a0b\u5e8f\u6587\u4ef6\u4f1a\u5220\u9664\u540e\u91cd\u65b0\u5b89\u88c5\uff0c\u5176\u4ed6\u8d26\u6237\u521b\u5efa\u6216\u80fd\u6539\u52a8\u7684\u6587\u4ef6\u53ea\u79fb\u5230\u4e00\u8fb9\u3001\u4e0d\u5220\u9664\uff1b\u5982\u679c\u5176\u4ed6\u8d26\u6237\u66fe\u7ecf\u80fd\u6539\u52a8\u5b88\u95e8\u6570\u636e\uff0c\u672c\u673a\u9700\u8981\u91cd\u65b0\u914d\u5bf9\uff09\u3002'))
        }
        Repair-Root
        $problem = Get-RootProblem
        if ($problem) { throw ((T '-Repair \u4e4b\u540e\u5b89\u88c5\u76ee\u5f55\u4ecd\u7136\u6709\u95ee\u9898\uff1a') + $problem) }
      } elseif ($Repair) {
        Say (T '\u5b89\u88c5\u76ee\u5f55\u7684\u6240\u6709\u8005\u548c\u6743\u9650\u6ca1\u6709\u95ee\u9898\uff0c-Repair \u6ca1\u6709\u9700\u8981\u505a\u7684\u4e8b\u3002')
      }
      # An install made by an earlier version, owned by the administrator's own account.
      if (@($SidSystem, $SidAdmins) -notcontains (Get-OwnerSid $Root)) { $St.reown = $true }
    }
    Close-Dir $Root 'root'
    Close-Dir $DataDir 'data'
    Close-Dir $RunDir 'run'
    Close-Dir $BinDir 'root'
    # Once more, now that they are closed: whatever was found or made above, nothing below ROOT
    # may be left that another account could have put there or can still change.
    $problem = Get-RootProblem
    if ($problem) { throw ((T '\u5173\u95ed\u5b89\u88c5\u76ee\u5f55\u4e4b\u540e\u4ecd\u7136\u6709\u95ee\u9898\uff1a') + $problem + (T '\u3002\u8bf7\u91cd\u65b0\u8fd0\u884c\u5e76\u52a0\u4e0a -Repair\u3002')) }
    # From here until the end no `bunshin update` (manual or automatic) can swap ROOT\app.
    Lock-Update
    # Created in the closed ROOT, so everything unpacked into it inherits ROOT's ACL (see $Tmp).
    New-Item -ItemType Directory -Force -Path $Tmp | Out-Null
    # Re-own decided on what was actually taken over: ROOT as found at the first look (an install
    # made by an earlier version, owned by the administrator's own account), any directory Close-Dir
    # adopted, also a ROOT that appeared while it was being created ($St.reown), and the direct
    # children of ROOT as they are now. A program of such an owner running without elevation
    # could change these files as their owner (peers.json, rendered into
    # administrators_authorized_keys; node.exe). run keeps what Users created in it; what an
    # earlier -Repair put aside is never used and is not walked (links may be in it).
    $reownKids = @(Get-ChildItem -LiteralPath $Root -Force | Where-Object { $_.Name -ine 'run' -and $_.Name -notmatch '^untrusted-\d+$' })
    foreach ($c in $reownKids) {
      if (@($SidSystem, $SidAdmins) -notcontains (Get-OwnerSid $c.FullName)) { $St.reown = $true }
    }
    if ($St.reown) {
      foreach ($c in $reownKids) { Invoke-IcaclsSoft @($c.FullName, '/setowner', ('*' + $SidAdmins), '/T', '/C', '/Q') }
    }
    Say (T '\u5b89\u88c5\u76ee\u5f55\uff1a\u7ba1\u7406\u5458\u53ef\u5199\u3001\u666e\u901a\u7528\u6237\u53ea\u8bfb\uff1b\u5b88\u95e8\u6570\u636e\uff08data\uff09\u53ea\u6709\u7ba1\u7406\u5458\u80fd\u8bfb\uff1brun \u76ee\u5f55\u666e\u901a\u7528\u6237\u53ea\u80fd\u65b0\u5efa\u6587\u4ef6\u3002')
    $firstInstall = -not (Test-Path -LiteralPath $StateFile)
    $state = Load-State
    if (-not $state.ContainsKey('installed')) { $state.installed = (Get-Date).ToUniversalTime().ToString('o') }
    $state.user = $me
    if ($userSid) { $state.userSid = $userSid } else { $state.Remove('userSid') }
    # A client-only install never touches sshd; the first full install after it records the
    # service as it finds it (the uninstallers then know there is nothing of sshd to undo).
    $sshdFirst = $firstInstall -or ($state.clientOnly -eq $true)
    if ($clientOnly) { $state.clientOnly = $true }

    # --- 2. OpenSSH server (3. firewall): not for a client-only install -------------------------
    if ($clientOnly) {
      Step (T '2/11 OpenSSH \u670d\u52a1\u5668')
      Say (T '\u53ea\u8bbf\u95ee\u522b\u7684\u673a\u5668\uff1a\u4e0d\u5b89\u88c5\u3001\u4e0d\u542f\u52a8 SSH \u670d\u52a1\u5668\u3002')
      Step (T '3/11 \u9632\u706b\u5899')
      Say (T '\u53ea\u8bbf\u95ee\u522b\u7684\u673a\u5668\uff1a\u4e0d\u52a0\u9632\u706b\u5899\u89c4\u5219\u3002')
    } else {
      # --- 2. OpenSSH server -----------------------------------------------------------------------
      Step (T '2/11 OpenSSH \u670d\u52a1\u5668')
      $svc = Get-Service -Name sshd -ErrorAction SilentlyContinue
      # What the service looked like before bunshin touched it: recorded once, by the first install.
      # A state file written by an earlier version has no such field and gets none: the original
      # state is not known any more, and uninstall then leaves the service running.
      if ($sshdFirst -and -not $state.sshd.ContainsKey('statusBefore')) {
        $before = 'Absent'
        if ($svc) {
          $before = 'Stopped'
          if (@('Running', 'StartPending') -contains [string] $svc.Status) { $before = 'Running' }
        }
        $state.sshd.statusBefore = $before
      }
      # A full install from here on: sshd is now part of what this installation changed.
      if ($state.ContainsKey('clientOnly')) { $state.Remove('clientOnly') }
      Save-State $state
      if (-not $svc) {
        Say (T '\u5b89\u88c5 OpenSSH \u670d\u52a1\u5668\uff08Windows \u53ef\u9009\u529f\u80fd\uff0c\u53ef\u80fd\u8981\u51e0\u5206\u949f\uff09\u2026')
        $cap = Get-WindowsCapability -Online | Where-Object { $_.Name -like 'OpenSSH.Server*' } | Select-Object -First 1
        if (-not $cap) { throw (T '\u627e\u4e0d\u5230 OpenSSH.Server \u53ef\u9009\u529f\u80fd\uff08\u8bbe\u7f6e \u2192 \u53ef\u9009\u529f\u80fd \u2192 \u6dfb\u52a0 OpenSSH \u670d\u52a1\u5668\uff09\u3002') }
        Add-WindowsCapability -Online -Name $cap.Name | Out-Null
        $state.sshd.capabilityInstalled = $true
        Save-State $state
        $svc = Get-Service -Name sshd -ErrorAction SilentlyContinue
        if (-not $svc) { throw (T 'OpenSSH \u670d\u52a1\u5668\u5df2\u5b89\u88c5\uff0c\u4f46\u8fd8\u627e\u4e0d\u5230 sshd \u670d\u52a1\uff1a\u8bf7\u91cd\u542f\u7535\u8111\u540e\u518d\u8fd0\u884c\u4e00\u6b21\u672c\u811a\u672c\u3002') }
      } else {
        Say (T 'OpenSSH \u670d\u52a1\u5668\u5df2\u5b89\u88c5\u3002')
      }
      if (-not $state.sshd.ContainsKey('startupTypeBefore')) { $state.sshd.startupTypeBefore = [string] $svc.StartType; Save-State $state }
      if ([string] $svc.StartType -ne 'Automatic') { Set-Service -Name sshd -StartupType Automatic }
      if (-not (Test-Path -LiteralPath $SshdConfig)) {
        # Never started on this machine: the first start creates %ProgramData%\ssh with the right
        # ACLs, the host keys and the default sshd_config. It may fail to bind its port (something
        # else on 22); the files are there all the same.
        try { Start-Service -Name sshd -ErrorAction Stop } catch { }
        for ($i = 0; $i -lt 20 -and -not (Test-Path -LiteralPath $SshdConfig); $i++) { Start-Sleep -Milliseconds 500 }
        $svc = Get-Service -Name sshd
      }

      $port = Get-SshdPort $SshdConfig
      $changes = @()
      if ($port -gt 0) {
        if ($SshPort -gt 0 -and $SshPort -ne $port) { $changes += 'Port'; $port = $SshPort }
        elseif ($svc.Status -ne 'Running' -and (Test-PortBusy $port)) {
          Say ((T '\u7aef\u53e3 ') + $port + (T ' \u5df2\u88ab\u5176\u4ed6\u7a0b\u5e8f\u5360\u7528\uff08\u4f8b\u5982 WSL \u955c\u50cf\u7f51\u7edc\uff09\uff0c\u6539\u7528 2222\u3002'))
          $changes += 'Port'
          $port = 2222
        } else {
          Say ((T '\u6cbf\u7528\u73b0\u6709 sshd \u914d\u7f6e\uff08\u7aef\u53e3 ') + $port + (T '\uff09\u3002'))
        }
      } else {
        if ($SshPort -gt 0) { $port = $SshPort }
        elseif (Test-PortBusy 22) { $port = 2222; Say (T '\u7aef\u53e3 22 \u5df2\u88ab\u5176\u4ed6\u7a0b\u5e8f\u5360\u7528\uff08\u4f8b\u5982 WSL \u955c\u50cf\u7f51\u7edc\uff09\uff0c\u6539\u7528 2222\u3002') }
        else { $port = 22 }
        if ($port -ne 22) { $changes += 'Port' }
      }
      if ($KeyOnly) { $changes += 'PasswordAuthentication' }
      if ($changes.Count -gt 0) {
        $lines = $null
        if (Test-Path -LiteralPath $SshdConfig) {
          if (-not $state.sshd.configBackup -and -not $state.sshd.configCreated) {
            $bak = $SshdConfig + '.bak-bunshin-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
            Copy-Item -LiteralPath $SshdConfig -Destination $bak -Force
            $state.sshd.configBackup = $bak
            Say ((T '\u5df2\u5907\u4efd sshd_config \u2192 ') + $bak)
          }
          $lines = [IO.File]::ReadAllLines($SshdConfig)
        } else {
          $default = Join-Path $OpenSshDir 'sshd_config_default'
          if (-not (Test-Path -LiteralPath $default)) { throw ((T '\u627e\u4e0d\u5230 ') + $default) }
          $lines = [IO.File]::ReadAllLines($default)
          if (-not (Test-Path -LiteralPath $SshDir)) {
            # sshd did not create its directory: make it the way sshd would (administrators and
            # SYSTEM full control, everyone else read only).
            New-Item -ItemType Directory -Force -Path $SshDir | Out-Null
            Invoke-Icacls @($SshDir, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-11:(OI)(CI)RX', '/Q')
          }
          $state.sshd.configCreated = $true
        }
        if ($changes -contains 'Port') { $lines = Set-SshdOption $lines 'Port' ([string] $port) }
        if ($changes -contains 'PasswordAuthentication') { $lines = Set-SshdOption $lines 'PasswordAuthentication' 'no' }
        Write-Utf8 $SshdConfig (($lines -join "`r`n") + "`r`n")
        $state.sshd.configChanged = $true
        Save-State $state
        Say ((T 'sshd \u914d\u7f6e\u5df2\u66f4\u65b0\uff1a') + ($changes -join ', '))
      }
      $state.sshd.port = $port
      try {
        $svc = Get-Service -Name sshd
        if ($svc.Status -ne 'Running') { Start-Service -Name sshd }
        elseif ($changes.Count -gt 0) { Restart-Service -Name sshd -Force }
      } catch {
        $why = $_.Exception.Message
        if ($changes.Count -gt 0) {
          if ($state.sshd.configBackup -and (Test-Path -LiteralPath $state.sshd.configBackup)) { Copy-Item -LiteralPath $state.sshd.configBackup -Destination $SshdConfig -Force }
          elseif ($state.sshd.configCreated) { Remove-Item -LiteralPath $SshdConfig -Force -ErrorAction SilentlyContinue }
          try { Start-Service -Name sshd } catch { }
        }
        throw ((T 'sshd \u542f\u52a8\u5931\u8d25\uff08\u914d\u7f6e\u5df2\u6062\u590d\uff09\uff1a') + $why)
      }
      $hostKeyFile = Join-Path $SshDir 'ssh_host_ed25519_key.pub'
      for ($i = 0; $i -lt 30 -and -not (Test-Path -LiteralPath $hostKeyFile); $i++) { Start-Sleep -Milliseconds 500 }
      if (-not (Test-Path -LiteralPath $hostKeyFile)) { throw ((T 'sshd \u6ca1\u6709\u751f\u6210\u4e3b\u673a\u5bc6\u94a5 ') + $hostKeyFile) }
      Save-State $state
      Say ((T 'sshd \u8fd0\u884c\u4e2d\uff0c\u7aef\u53e3 ') + $port + (T '\u3002'))

      # --- 3. Firewall ---------------------------------------------------------------------------------
      Step (T '3/11 \u9632\u706b\u5899')
      [string[]] $given = @($AllowFrom -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
      [string[]] $stored = @()
      if ($state.firewall -and $state.firewall.allowFrom) { $stored = @($state.firewall.allowFrom | ForEach-Object { [string] $_ }) }
      $ours = Get-NetFirewallRule -Name 'bunshin-sshd' -ErrorAction SilentlyContinue
      if ($ours) {
        [string[]] $scope = @()
        if ($BunshinAllowFromGiven) {
          Set-NetFirewallRule -Name 'bunshin-sshd' -Protocol TCP -LocalPort $port -RemoteAddress $given
          $scope = $given
        } else {
          # Without -AllowFrom the rule keeps the sources it has (the first install's, or what the
          # user changed them to); only the port follows sshd.
          Set-NetFirewallRule -Name 'bunshin-sshd' -Protocol TCP -LocalPort $port
          $scope = $stored
          if ($scope.Count -eq 0) {
            try { $scope = @(($ours | Get-NetFirewallAddressFilter).RemoteAddress | ForEach-Object { [string] $_ }) } catch { }
          }
        }
        $state.firewallRule = 'bunshin-sshd'
        $state.firewall = @{ rule = 'bunshin-sshd'; allowFrom = $scope }
        Say ((T '\u5df2\u66f4\u65b0\u9632\u706b\u5899\u89c4\u5219 bunshin-sshd\uff08TCP ') + $port + (T '\uff0c\u6765\u6e90 ') + ($scope -join ',') + (T '\uff09\u3002'))
      } else {
        [string[]] $want = $given
        if (-not $BunshinAllowFromGiven -and $stored.Count -gt 0) { $want = $stored }
        $cover = Find-CoveringRule $port $want
        if ($cover) {
          Say ((T '\u5df2\u6709\u5165\u7ad9\u89c4\u5219\u300c') + $cover + (T '\u300d\u5728\u5f53\u524d\u7f51\u7edc\u4e0a\u5141\u8bb8 TCP ') + $port + (T '\uff0c\u4e0d\u518d\u6dfb\u52a0\u3002'))
        } else {
          New-NetFirewallRule -Name 'bunshin-sshd' -DisplayName 'bunshin-sshd' -Description 'bunshin: OpenSSH for LAN / Tailscale' -Direction Inbound -Protocol TCP -LocalPort $port -RemoteAddress $want -Action Allow -Profile Any | Out-Null
          $state.firewallRule = 'bunshin-sshd'
          $state.firewall = @{ rule = 'bunshin-sshd'; allowFrom = $want }
          Say ((T '\u5df2\u6dfb\u52a0\u9632\u706b\u5899\u89c4\u5219 bunshin-sshd\uff08TCP ') + $port + (T '\uff0c\u6765\u6e90 ') + ($want -join ',') + (T '\uff09\u3002'))
        }
      }
      Save-State $state
    }

    # --- 4. Node.js ----------------------------------------------------------------------------------
    Step (T '4/11 Node.js')
    $nodeExe = ''
    $systemNode = $false
    $nodeOld = $false
    $ourNode = Join-Path $Root 'node\node.exe'
    $ourVer = New-Object Version(0, 0, 0)
    $hasOur = Test-Path -LiteralPath $ourNode
    if ($hasOur) { $ourVer = Get-NodeVersion $ourNode }
    # A system Node counts only when its path can be written into bunshin.cmd (ASCII).
    $sysNode = ''
    $sysVer = New-Object Version(0, 0, 0)
    $cmdNode = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmdNode -and $cmdNode.Source -ne $ourNode) {
      $sysNode = Get-AsciiPath $cmdNode.Source
      if ($sysNode) { $sysVer = Get-NodeVersion $sysNode }
      else { Say ((T '\u7cfb\u7edf\u91cc\u7684 Node.js \u8def\u5f84\u542b\u6709\u4e0d\u80fd\u5199\u8fdb\u542f\u52a8\u5668\u7684\u5b57\u7b26\uff0c\u6539\u7528 bunshin \u81ea\u5e26\u7684\uff1a') + $cmdNode.Source) }
    }
    # The launcher prefers ROOT\node whenever it exists, so that one is looked at first.
    if ($ourVer -ge $NodeNeed) {
      $nodeExe = $ourNode
    } elseif (-not $hasOur -and $sysVer -ge $NodeNeed) {
      $nodeExe = $sysNode
      $systemNode = $true
    } else {
      Install-PrivateNode | Out-Null
      if ($St.nodeOk) {
        $nodeExe = $ourNode
        $state.nodeInstalled = (Join-Path $Root 'node')
        Save-State $state
      } elseif ($hasOur -and $ourVer -ge $NodeFloor) {
        $nodeExe = $ourNode
        $nodeOld = $true
      } elseif (-not $hasOur -and $sysVer -ge $NodeFloor) {
        $nodeExe = $sysNode
        $systemNode = $true
        $nodeOld = $true
      } else {
        throw ((T '\u6ca1\u6709\u53ef\u7528\u7684 Node.js\uff08\u9700\u8981 >= ') + $NodeNeed + (T '\uff09\uff0c\u4e5f\u6ca1\u80fd\u4e0b\u8f7d\u3002'))
      }
      if ($nodeOld) { Warn ((T '\u6682\u65f6\u4f7f\u7528\u73b0\u6709\u7684 Node.js\uff1a\u5f15\u64ce\uff08\u6587\u4ef6\u7c7b\u5de5\u5177\uff09\u9700\u8981 Node.js >= ') + $NodeNeed + (T '\uff0c\u8054\u7f51\u540e\u91cd\u65b0\u8fd0\u884c\u672c\u811a\u672c\u5373\u53ef\u3002')) }
    }
    Say ((T '\u4f7f\u7528 Node.js\uff1a') + $nodeExe + ' (' + ((& $nodeExe -v) | Out-String).Trim() + ')')

    # --- 5. App, launcher, PATH ----------------------------------------------------------------------
    Step (T '5/11 bunshin \u7a0b\u5e8f')
    $source = 'github'
    $commit = $null
    $src = ''
    if ($FromDir) {
      $src = Resolve-Full $FromDir
      if (-not (Test-Path -LiteralPath (Join-Path $src 'bin\bunshin.mjs'))) { throw ($src + (T ' \u4e0d\u662f bunshin \u4ee3\u7801\u76ee\u5f55')) }
      $source = 'dir'
    } else {
      $tgz = ''
      if ($Bundle) {
        $tgz = Resolve-Full $Bundle
        if (-not (Test-Path -LiteralPath $tgz)) { throw ((T '\u627e\u4e0d\u5230\u5b89\u88c5\u5305\uff1a') + $tgz) }
        $source = 'bundle'
      } else {
        $url = $AppUrl
        if ($url) {
          $source = 'bundle'
        } else {
          $branch = 'main'
          $url = 'https://github.com/' + $Repo + '/archive/refs/heads/main.tar.gz'
          if ($Ref) { $branch = $Ref; $url = 'https://github.com/' + $Repo + '/archive/' + $Ref + '.tar.gz' }
          try {
            $sha = Invoke-RestMethod -Uri ('https://api.github.com/repos/' + $Repo + '/commits/' + $branch) -Headers @{ Accept = 'application/vnd.github.sha'; 'User-Agent' = 'bunshin-install' } -TimeoutSec 10
            if ([string] $sha -match '^[0-9a-f]{40}$') { $commit = [string] $sha; $url = 'https://github.com/' + $Repo + '/archive/' + $commit + '.tar.gz' }
          } catch { }
        }
        Say ((T '\u4e0b\u8f7d ') + $url + ' ...')
        $tgz = Join-Path $Tmp 'bunshin.tgz'
        try { Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $tgz }
        catch { throw ((T '\u4e0b\u8f7d\u5931\u8d25\uff1a') + $url + (T '\uff08\u4e5f\u53ef\u4ee5\u628a\u7a0b\u5e8f\u5305\u62f7\u8fc7\u6765\uff0c\u7528 -Bundle <\u6587\u4ef6> \u5b89\u88c5\uff09\uff1a') + $_.Exception.Message) }
      }
      $x = Join-Path $Tmp 'src'
      Expand-Tar $tgz $x
      $src = Find-AppRoot $x
      if (-not $src) { throw ($tgz + (T ' \u4e0d\u662f bunshin \u5b89\u88c5\u5305')) }
    }
    $new = $AppDir + '.new'
    if (Test-Path -LiteralPath $new) { Remove-Item -LiteralPath $new -Recurse -Force }
    Copy-App $src $new
    $version = ''
    try { $version = [string] (([IO.File]::ReadAllText((Join-Path $new 'package.json')) | ConvertFrom-Json).version) } catch { }
    $stamp = [ordered] @{ version = $version; source = $source; commit = $commit; installed = (Get-Date).ToUniversalTime().ToString('o') }
    Write-Utf8 (Join-Path $new '.bunshin-stamp.json') (($stamp | ConvertTo-Json) + "`n")
    $prev = $AppDir + '.prev'
    if (Test-Path -LiteralPath $prev) {
      try { Remove-Item -LiteralPath $prev -Recurse -Force } catch { $prev = $AppDir + '.prev-' + (Get-Date -Format 'yyyyMMddHHmmss') }
    }
    # The helper runs from app\desktop and would keep the directory from being renamed: it is
    # stopped only now, when everything that can fail without it is done.
    Stop-Helper
    if (Test-Path -LiteralPath $AppDir) {
      try { Rename-Item -LiteralPath $AppDir -NewName (Split-Path -Leaf $prev) }
      catch { throw ((T '\u7a0b\u5e8f\u76ee\u5f55\u88ab\u5360\u7528\uff0c\u65e0\u6cd5\u66ff\u6362\uff1a') + $AppDir + (T '\uff08\u5173\u95ed\u6b63\u5728\u8fd0\u884c\u7684 bunshin / Claude Code \u540e\u91cd\u8bd5\uff09')) }
    }
    Rename-Item -LiteralPath $new -NewName 'app'
    # Until step 7 has built the new helper, the scheduled task still needs something to start
    # (also when a later step fails): carry the previous build over.
    $helperExe = Join-Path $AppDir 'desktop\bunshin-desktop.exe'
    $oldHelper = Join-Path $prev 'desktop\bunshin-desktop.exe'
    if (-not (Test-Path -LiteralPath $helperExe) -and (Test-Path -LiteralPath $oldHelper) -and (Test-Path -LiteralPath (Join-Path $AppDir 'desktop'))) {
      try { Copy-Item -LiteralPath $oldHelper -Destination $helperExe -Force } catch { }
    }
    $nodeLine = 'set "BUNSHIN_NODE=node"'
    if ($systemNode) { $nodeLine = 'set "BUNSHIN_NODE=' + $nodeExe + '"' }
    $cmdText = @(
      '@echo off',
      'rem bunshin launcher (written by install.ps1)',
      'setlocal',
      'set "BUNSHIN_ROOT=%~dp0.."',
      $nodeLine,
      'if exist "%BUNSHIN_ROOT%\node\node.exe" set "BUNSHIN_NODE=%BUNSHIN_ROOT%\node\node.exe"',
      '"%BUNSHIN_NODE%" "%BUNSHIN_ROOT%\app\bin\bunshin.mjs" %*',
      'exit /b %ERRORLEVEL%'
    ) -join "`r`n"
    # ASCII: every line above is, and the Node path was checked in step 4.
    [IO.File]::WriteAllText($Launcher, $cmdText + "`r`n", [Text.Encoding]::ASCII)
    $state.appVersion = $version
    Save-State $state
    Say ((T 'bunshin ') + $version + (T ' \u5df2\u5b89\u88c5\u5230 ') + $AppDir)
    try {
      if (Add-MachinePath $BinDir) {
        $state.pathAdded = $true
        Save-State $state
        Send-EnvironmentChange
        Say ((T '\u5df2\u628a ') + $BinDir + (T ' \u52a0\u5165\u7cfb\u7edf PATH\uff1a\u65b0\u6253\u5f00\u7684\u7ec8\u7aef\u91cc\u53ef\u4ee5\u76f4\u63a5\u7528 bunshin \u547d\u4ee4\u3002'))
      }
    } catch { Warn ((T '\u6ca1\u80fd\u628a ') + $BinDir + (T ' \u52a0\u5165\u7cfb\u7edf PATH\uff1a') + $_.Exception.Message) }

    # --- 6. Engine -----------------------------------------------------------------------------------
    Step (T '6/11 \u5f15\u64ce')
    $engineOk = $true
    if ($EngineFrom) { & $Launcher engine install --from (Resolve-Full $EngineFrom) } else { & $Launcher engine install }
    if ($LASTEXITCODE -ne 0) { $engineOk = $false; Warn ((T '\u5f15\u64ce\u5b89\u88c5\u5931\u8d25\uff1a\u6587\u4ef6\u7c7b\u5de5\u5177\u6682\u4e0d\u53ef\u7528\uff08run \u7b49\u539f\u751f\u5de5\u5177\u4e0d\u53d7\u5f71\u54cd\uff09\u3002\u4e4b\u540e\u53ef\u5728\u7ba1\u7406\u5458 PowerShell \u91cc\u8fd0\u884c\uff1a') + $run + ' engine install') }

    # --- 7. Desktop helper ---------------------------------------------------------------------------
    Step (T '7/11 \u684c\u9762\u52a9\u624b')
    $helperOk = $false
    $registered = $false
    if ($clientOnly) {
      Say (T '\u53ea\u8bbf\u95ee\u522b\u7684\u673a\u5668\uff1a\u4e0d\u5b89\u88c5\u684c\u9762\u52a9\u624b\uff08\u622a\u5c4f\u3001\u952e\u9f20\u548c\u786e\u8ba4\u5f39\u7a97\u53ea\u5728\u88ab\u8bbf\u95ee\u7684\u673a\u5668\u4e0a\u7528\u5230\uff09\u3002')
    } else {
      $build = Join-Path $AppDir 'desktop\build.ps1'
      if (Test-Path -LiteralPath $build) {
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $build -OutDir (Join-Path $AppDir 'desktop')
        if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $helperExe)) { $helperOk = $true }
      }
      if ($helperOk) {
        $elevatedHelper = [bool] $DesktopElevated
        $gateJson = Join-Path $DataDir 'gate.json'
        if (-not $elevatedHelper -and (Test-Path -LiteralPath $gateJson)) {
          try { $elevatedHelper = [bool] (([IO.File]::ReadAllText($gateJson) | ConvertFrom-Json).features.desktopElevated) } catch { }
        }
        $action = New-ScheduledTaskAction -Execute $helperExe -Argument ('--root ' + (Quote-Arg $Root))
        # The account at the desktop, by name; by SID when its name does not translate here but its
        # SID was found (Get-ConsoleUserSid): the task scheduler takes either.
        $taskUser = $consoleUser
        if ($userSid -and -not (Get-AccountSid $consoleUser)) { $taskUser = $userSid }
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $taskUser
        $principal = New-ScheduledTaskPrincipal -UserId $taskUser -LogonType Interactive -RunLevel Limited
        # RestartCount / RestartInterval only cover a start that fails (Task Scheduler does not
        # restart a program that exited or was killed). A helper that died is started again by the
        # gate (`schtasks /Run` when no helper answers, src/gate/desktop-client.js, CONTRACTS H.5).
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
        try {
          Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'bunshin desktop helper' -Force -ErrorAction Stop | Out-Null
          $registered = $true
        } catch {
          # Never registered for another account instead: the helper must run as the person at
          # the desktop (its SID is what the gate trusts).
          Warn ((T '\u684c\u9762\u52a9\u624b\u7684\u8ba1\u5212\u4efb\u52a1\u6ca1\u80fd\u4e3a ') + $consoleUser + (T ' \u6ce8\u518c\uff1a') + $_.Exception.Message + (T '\u3002\u622a\u5c4f\u3001\u952e\u9f20\u3001\u786e\u8ba4\u5bf9\u8bdd\u6846\u6682\u4e0d\u53ef\u7528\uff1b\u7528\u8fd9\u4e2a\u8d26\u6237\u767b\u5f55\u540e\u91cd\u65b0\u8fd0\u884c\u5b89\u88c5\u7a0b\u5e8f\u3002'))
        }
      }
      if ($helperOk -and $registered) {
        $state.scheduledTask = $TaskName
        Save-State $state
        # One implementation sets the run level and (re)starts the helper: the script the gate also
        # runs when the "elevated helper" switch changes (CONTRACTS G.2).
        $runLevel = 'Limited'
        $levelArg = '0'
        if ($elevatedHelper) { $levelArg = '1' }
        $res = $null
        $setLevel = Join-Path $AppDir 'desktop\set-run-level.ps1'
        if (Test-Path -LiteralPath $setLevel) {
          $out = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $setLevel -Elevated $levelArg -TaskName $TaskName
          $line = @($out | ForEach-Object { [string] $_ } | Where-Object { $_.TrimStart().StartsWith('{') }) | Select-Object -Last 1
          if ($line) { try { $res = $line | ConvertFrom-Json } catch { } }
        }
        if ($res -and $res.ok) {
          $runLevel = [string] $res.runLevel
          # The gate re-applies a stored desktopElevated value only when it has no record of the
          # value last applied (src/gate/manage.js, desktop-run-level.json). Without this record the
          # first save of the same value after an install would ask the helper, and for a standard
          # user (whose helper is never elevated) run the script once more.
          try {
            $applied = @{ elevated = $elevatedHelper; at = (Get-Date).ToUniversalTime().ToString('o') }
            Write-Utf8 (Join-Path $DataDir 'desktop-run-level.json') (($applied | ConvertTo-Json -Compress) + "`n")
          } catch { }
          $taskState = ''
          try { $taskState = [string] (Get-ScheduledTask -TaskName $TaskName).State } catch { }
          if ($taskState -eq 'Running') { $St.helperStarted = $true }
          else { Warn (T '\u684c\u9762\u52a9\u624b\u6ca1\u80fd\u7acb\u5373\u542f\u52a8\uff08\u6ca1\u6709\u4eba\u767b\u5f55\u684c\u9762\u65f6\u5c5e\u6b63\u5e38\uff09\uff1a\u4e0b\u6b21\u767b\u5f55\u65f6\u4f1a\u81ea\u52a8\u542f\u52a8\u3002') }
        } else {
          $why = ''
          if ($res -and $res.error) { $why = [string] $res.error }
          if ($elevatedHelper) { Warn ((T '\u6ca1\u80fd\u628a\u684c\u9762\u52a9\u624b\u8bbe\u4e3a\u4ee5\u7ba1\u7406\u5458\u6743\u9650\u8fd0\u884c\uff1a') + $why) }
          try { Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop; $St.helperStarted = $true } catch { Warn ((T '\u684c\u9762\u52a9\u624b\u6ca1\u80fd\u7acb\u5373\u542f\u52a8\uff1a') + $_.Exception.Message) }
        }
        Say ((T '\u684c\u9762\u52a9\u624b\u5df2\u5b89\u88c5\uff1a') + $consoleUser + (T ' \u767b\u5f55\u65f6\u81ea\u52a8\u542f\u52a8\uff08') + $runLevel + (T '\uff09\u3002'))
      } elseif (-not $helperOk) {
        Warn (T '\u684c\u9762\u52a9\u624b\u7f16\u8bd1\u5931\u8d25\uff08\u9700\u8981 .NET Framework 4.x \u81ea\u5e26\u7684 csc.exe\uff09\uff1a\u622a\u5c4f\u3001\u952e\u9f20\u3001\u786e\u8ba4\u5bf9\u8bdd\u6846\u6682\u4e0d\u53ef\u7528\u3002')
      }
    }

    # --- 8. Start-menu shortcut ----------------------------------------------------------------------
    Step (T '8/11 \u5f00\u59cb\u83dc\u5355')
    $ws = New-Object -ComObject WScript.Shell
    $lnk = $ws.CreateShortcut($Shortcut)
    # The icon file is written by desktop\build.ps1 (the helper draws its own tray icon into it).
    $ico = Join-Path $AppDir 'desktop\bunshin.ico'
    if ($helperOk) {
      $lnk.TargetPath = $helperExe
      $lnk.Arguments = '--open-ui'
      $lnk.IconLocation = $helperExe + ',0'
    } else {
      $lnk.TargetPath = $Launcher
      $lnk.Arguments = 'ui'
    }
    if (Test-Path -LiteralPath $ico) { $lnk.IconLocation = $ico + ',0' }
    $lnk.WorkingDirectory = $Root
    $lnk.Description = 'bunshin'
    $lnk.Save()
    $state.shortcut = $Shortcut
    Save-State $state
    Say ((T '\u5df2\u6dfb\u52a0\u5f00\u59cb\u83dc\u5355\u5feb\u6377\u65b9\u5f0f\uff1a') + $Shortcut)

    # --- 9. Client home, gate, this machine as its own entry -----------------------------------------
    Step (T '9/11 \u672c\u673a\u5bc6\u94a5\u548c\u5b88\u95e8\u7a0b\u5e8f')
    if (-not $clientOnly) {
      $adminKeys = Join-Path $SshDir 'administrators_authorized_keys'
      if (-not $state.ContainsKey('authorizedKeysCreated')) { $state.authorizedKeysCreated = -not (Test-Path -LiteralPath $adminKeys) }
      Save-State $state
    }
    $initArgs = @('init')
    if ($Id) { $initArgs += @('--id', $Id) }
    if ($Name) { $initArgs += @('--name', $Name) }
    $passEnv = $PassphraseEnv
    if ($passEnv -and -not $setupPassphrase -and -not [Environment]::GetEnvironmentVariable($passEnv)) {
      Warn ((T '\u73af\u5883\u53d8\u91cf ') + $passEnv + (T ' \u5728\u7ba1\u7406\u5458\u7a97\u53e3\u91cc\u4e0d\u5b58\u5728\uff0c\u6539\u4e3a\u8be2\u95ee\u7ba1\u7406\u5bc6\u7801\u3002'))
      $passEnv = ''
    }
    if ($passEnv) { $initArgs += @('--passphrase-env', $passEnv) }
    elseif (-not $env:BUNSHIN_PASSPHRASE -and -not $interactive) { $initArgs += '--no-admin' }
    try {
      if ($setupPassphrase) { [Environment]::SetEnvironmentVariable($passEnv, $setupPassphrase, 'Process') }
      Invoke-Native 'bunshin init' { & $Launcher @initArgs }
    } finally {
      if ($setupPassphrase) {
        [Environment]::SetEnvironmentVariable($passEnv, $null, 'Process')
        $setupPassphrase = $null
      }
    }
    # The gate role and this machine as its own entry: only for a full install.
    if (-not $clientOnly) {
      $gateArgs = @('gate', 'init')
      if ($Id) { $gateArgs += @('--id', $Id) }
      if ($Name) { $gateArgs += @('--name', $Name) }
      Invoke-Native 'bunshin gate init' { & $Launcher @gateArgs }
      # Rewrites the managed block of authorized_keys in the format of this version (an upgrade
      # changes the forced command; CONTRACTS D.3).
      & $Launcher gate sync | Out-Null
      if ($LASTEXITCODE -ne 0) { Warn ((T '\u540c\u6b65 authorized_keys \u5931\u8d25\uff1b\u4e4b\u540e\u5728\u7ba1\u7406\u5458 PowerShell \u91cc\u8fd0\u884c\uff1a') + $run + ' gate sync') }
      if ($DesktopElevated) {
        $js = 'import(process.argv[1]).then(function (m) { var g = m.loadGate(); g.features.desktopElevated = true; m.saveGate(g); })'
        $mod = 'file:///' + ((Join-Path $AppDir 'src\core\gatestore.js') -replace '\\', '/')
        Invoke-Native 'desktopElevated' { & $nodeExe -e $js $mod }
      }
      Invoke-Native 'bunshin init --self' { & $Launcher init --self --ssh-port ([string] $port) --no-admin }
    }
    $clientHome = Join-Path $env:USERPROFILE '.bunshin'
    if ($env:BUNSHIN_HOME) { $clientHome = $env:BUNSHIN_HOME }
    $adminMissing = -not (Test-Path -LiteralPath (Join-Path $clientHome 'keys\admin.pem'))
    if ($PassphraseMap -and $adminMissing) { throw 'The management key was not created.' }

    # --- 10. Pairing and MCP -------------------------------------------------------------------------
    Step (T '10/11 \u914d\u5bf9\u548c MCP')
    $paired = $false
    if ($pairCode) {
      Invoke-Native 'bunshin pair join' { & $Launcher pair join $pairCode }
      $paired = $true
    } else {
      Say (T '\u6ca1\u6709\u914d\u5bf9\u7801\uff0c\u8df3\u8fc7\u914d\u5bf9\u3002')
    }
    # Always asked for unless -NoMcp: `mcp register` has its own detection (a Codex that exists
    # only as a .codex directory, a client installed later) and changes nothing when it finds none.
    $mcpState = ''
    if ($NoMcp) {
      Say (T '\u6309 -NoMcp \u8df3\u8fc7 MCP \u6ce8\u518c\u3002')
    } else {
      & $Launcher mcp register --instructions
      if ($LASTEXITCODE -ne 0) {
        $mcpState = 'failed'
        Warn ((T 'MCP \u6ce8\u518c\u5931\u8d25\uff1b\u4e4b\u540e\u8fd0\u884c\uff1a') + $run + ' mcp register --instructions')
      } else {
        $codexHome = Join-Path $env:USERPROFILE '.codex'
        if ($env:CODEX_HOME) { $codexHome = $env:CODEX_HOME }
        if ((Get-Command claude -ErrorAction SilentlyContinue) -or (Get-Command codex -ErrorAction SilentlyContinue) -or (Test-Path -LiteralPath $codexHome)) { $mcpState = 'done' }
        else { $mcpState = 'none' }
      }
    }

    # --- 11. Summary ---------------------------------------------------------------------------------
    Step (T '11/11 \u5b8c\u6210')
    Say (T 'bunshin \u5b89\u88c5\u5b8c\u6210')
    Say ((T '  \u7a0b\u5e8f\uff1a') + $AppDir + ' (' + $version + ')')
    Say ((T '  \u547d\u4ee4\uff1a') + $Launcher + (T '\uff08\u65b0\u6253\u5f00\u7684\u7ec8\u7aef\u91cc\u53ef\u4ee5\u76f4\u63a5\u5199 bunshin\uff1b\u6539\u8bbe\u7f6e\u7684\u547d\u4ee4\u8981\u5728\u300c\u4ee5\u7ba1\u7406\u5458\u8eab\u4efd\u8fd0\u884c\u300d\u7684 PowerShell \u91cc\u6267\u884c\uff09'))
    if ($clientOnly) { Say (T '  \u672c\u673a\uff1a\u53ea\u8bbf\u95ee\u522b\u7684\u673a\u5668\uff08\u6ca1\u6709 SSH \u670d\u52a1\u5668\u548c\u5b88\u95e8\u7a0b\u5e8f\uff0c\u522b\u7684\u673a\u5668\u4e0d\u80fd\u901a\u8fc7 bunshin \u8bbf\u95ee\u672c\u673a\uff09') }
    else { Say ((T '  SSH\uff1a\u7aef\u53e3 ') + $port) }
    if ($nodeOld) { Say ((T '  Node.js\uff1a') + $nodeExe + (T '\uff08\u4f4e\u4e8e ') + $NodeNeed + (T '\uff1b\u8054\u7f51\u540e\u91cd\u65b0\u8fd0\u884c\u672c\u811a\u672c\uff09')) }
    if ($engineOk) { Say (T '  \u5f15\u64ce\uff1a\u5df2\u5c31\u7eea') } else { Say ((T '  \u5f15\u64ce\uff1a\u672a\u5b89\u88c5\uff08\u4e4b\u540e\u8fd0\u884c ') + $run + (T ' engine install\uff09')) }
    if ($helperOk) { Say (T '  \u684c\u9762\u52a9\u624b\uff1a\u5df2\u5b89\u88c5') } elseif (-not $clientOnly) { Say (T '  \u684c\u9762\u52a9\u624b\uff1a\u672a\u5b89\u88c5') }
    if ($paired) { Say (T '  \u914d\u5bf9\uff1a\u5df2\u52a0\u5165\u4e3b\u63a7') }
    if ($mcpState -eq 'done') { Say (T '  MCP\uff1a\u5df2\u6ce8\u518c\u5230 Claude Code / Codex') }
    if ($mcpState -eq 'none') { Say ((T '  MCP\uff1a\u6ca1\u6709\u627e\u5230 Claude Code / Codex\uff1b\u88c5\u597d\u5b83\u4eec\u4e4b\u540e\u8fd0\u884c\uff1a') + $run + ' mcp register --instructions') }
    if ($mcpState -eq 'failed') { Say ((T '  MCP\uff1a\u6ce8\u518c\u5931\u8d25\uff08') + $run + (T ' mcp register --instructions\uff09')) }
    if ($adminMissing) {
      Say (T '  \u7ba1\u7406\u5bc6\u94a5\uff1a\u672a\u521b\u5efa\uff08\u6ca1\u6709\u7ec8\u7aef\u53ef\u4ee5\u8f93\u5165\u7ba1\u7406\u5bc6\u7801\uff09\u3002\u672c\u673a\u6682\u65f6\u4e0d\u80fd\u6539\u5176\u4ed6\u673a\u5668\u4e0a\u7684\u6743\u9650\u3002\u9700\u8981\u65f6\u5728\u300c\u4ee5\u7ba1\u7406\u5458\u8eab\u4efd\u8fd0\u884c\u300d\u7684 PowerShell \u91cc\u4f9d\u6b21\u8fd0\u884c\uff1a')
      Say ('    ' + $run + (T ' init                      \uff08\u8bbe\u7f6e\u7ba1\u7406\u5bc6\u7801\uff0c\u521b\u5efa\u7ba1\u7406\u5bc6\u94a5\uff09'))
      Say ('    ' + $run + (T ' machine admin-key --all   \uff08\u628a\u7ba1\u7406\u5bc6\u94a5\u767b\u8bb0\u5230\u5df2\u6709\u7684\u673a\u5668\u4e0a\uff09'))
    }
    Say ((T '  \u7ba1\u7406\u754c\u9762\uff1a\u5f00\u59cb\u83dc\u5355 \u2192 bunshin\uff0c\u6216\u8fd0\u884c ') + $run + ' ui')
    Say ((T '  \u81ea\u68c0\uff1a') + $run + ' doctor')
    if ($Quiet -and (-not $engineOk -or (-not $clientOnly -and (-not $helperOk -or -not $registered)))) {
      throw 'One or more selected components failed. See the messages above and rerun Setup.'
    }
    $St.code = 0
  }

  $logging = $LogPath -and (Test-Admin)
  try {
    if ($logging) { Main *> $LogPath } else { Main }
  } catch {
    Write-Host ''
    Write-Host ((T 'bunshin \u5b89\u88c5\u5931\u8d25\uff1a') + $_.Exception.Message) -ForegroundColor Red
    $St.code = 1
    if ($logging) { $_.Exception.Message | Out-File -LiteralPath $LogPath -Append }
  } finally {
    # Whatever happened after the helper was stopped: it is started again (CONTRACTS H.5).
    if ($St.helperStopped -and -not $St.helperStarted) {
      try { Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop } catch { }
    }
    Unlock-Update
    if (Test-Path -LiteralPath $Tmp) { Remove-Item -LiteralPath $Tmp -Recurse -Force -ErrorAction SilentlyContinue }
  }
  if ($Relaunched -and -not $Quiet -and -not $Yes -and [Environment]::UserInteractive) { [void] (Read-Host (T '\u6309\u56de\u8f66\u952e\u5173\u95ed\u7a97\u53e3')) }
  if ($BunshinSelf) { exit $St.code }
}
