<#
.SYNOPSIS
  Build the bunshin desktop helper (bunshin-desktop.exe) with the C# 5 compiler that ships
  with .NET Framework 4.x. Windows PowerShell 5.1 compatible; no other tools needed.

.DESCRIPTION
  Compiles desktop\BunshinDesktop.cs (with desktop\app.manifest embedded) into
  <OutDir>\bunshin-desktop.exe. The exe is built under a temporary name first; if an older
  bunshin-desktop.exe is running it is renamed aside (a running exe can be renamed but not
  overwritten) and removed on the next build.

  After a build of the real helper, the helper is run once with --write-icon to write
  <OutDir>\bunshin.ico (the icon of the Start-menu shortcut).

  Prints the full path of the exe on success (last line). Exit code 0 on success, 1 on failure.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File desktop\build.ps1 -OutDir C:\ProgramData\bunshin\app\desktop
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)] [string] $OutDir,
  [string] $Source = '',
  [string] $Manifest = '',
  [string] $Csc = '',
  # Extra source files compiled into the same assembly (tests use this with -Main).
  [string[]] $Extra = @(),
  [string] $Main = '',
  [string] $Name = 'bunshin-desktop.exe',
  [ValidateSet('winexe', 'exe')] [string] $Target = 'winexe'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

function Fail([string] $message) {
  [Console]::Error.WriteLine('bunshin build: ' + $message)
  exit 1
}

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $Source) { $Source = Join-Path $here 'BunshinDesktop.cs' }
if (-not $Manifest) { $Manifest = Join-Path $here 'app.manifest' }
foreach ($f in @($Source, $Manifest) + $Extra) {
  if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { Fail ('file not found: ' + $f) }
}

if (-not $Csc) {
  $candidates = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
  )
  foreach ($c in $candidates) {
    if (Test-Path -LiteralPath $c -PathType Leaf) { $Csc = $c; break }
  }
}
if (-not $Csc -or -not (Test-Path -LiteralPath $Csc -PathType Leaf)) {
  Fail 'csc.exe from .NET Framework 4.x was not found (expected under %WINDIR%\Microsoft.NET\Framework64\v4.0.30319).'
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path
$exePath = Join-Path $OutDir $Name
$stem = [IO.Path]::GetFileNameWithoutExtension($Name)
$tmp = Join-Path $OutDir ($stem + '.build-' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.exe')

# /codepage:65001 so the Chinese UI strings survive on any system code page (the source also
# carries a UTF-8 BOM); /platform:anycpu so the helper runs 64-bit on 64-bit Windows.
$cscArgs = @(
  '/nologo', ('/target:' + $Target), '/optimize+', '/platform:anycpu', '/codepage:65001',
  ('/out:' + $tmp), ('/win32manifest:' + $Manifest),
  '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.Web.Extensions.dll',
  # The base class of the confirm buttons' accessibility object implements IAccessible. The
  # compiler's default response file names this assembly too; do not depend on that.
  '/r:Accessibility.dll'
)
if ($Main) { $cscArgs += ('/main:' + $Main) }
$cscArgs += $Source
$cscArgs += $Extra

# csc reports errors on stdout; keep native output from being turned into PowerShell errors.
$ErrorActionPreference = 'Continue'
$output = & $Csc @cscArgs 2>&1
$code = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($output) { $output | ForEach-Object { Write-Host $_ } }
if ($code -ne 0 -or -not (Test-Path -LiteralPath $tmp -PathType Leaf)) {
  Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  Fail ('csc failed with exit code ' + $code)
}

if (Test-Path -LiteralPath $exePath) {
  try {
    Remove-Item -LiteralPath $exePath -Force -ErrorAction Stop
  } catch {
    # In use: move the running exe aside; it is deleted by a later build once it has exited.
    $aside = Join-Path $OutDir ($stem + '.old-' + (Get-Date -Format 'yyyyMMddHHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 4) + '.exe')
    Move-Item -LiteralPath $exePath -Destination $aside -Force
  }
}
Move-Item -LiteralPath $tmp -Destination $exePath -Force

Get-ChildItem -LiteralPath $OutDir -Filter ($stem + '.old-*.exe') -ErrorAction SilentlyContinue |
  ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }

# The Start-menu shortcut shows the helper's own tray icon: the helper draws it into an .ico
# file next to itself. Only for the real helper (tests build other entry points under other
# names). A failure here does not fail the build: the shortcut then keeps the default icon.
if (-not $Main -and $Name -eq 'bunshin-desktop.exe') {
  try {
    $ico = Join-Path $OutDir 'bunshin.ico'
    $p = Start-Process -FilePath $exePath -ArgumentList @('--write-icon', ('"' + $ico + '"')) -Wait -PassThru -WindowStyle Hidden
    if ($p.ExitCode -ne 0) { Write-Host ('bunshin build: the icon file was not written (exit code ' + $p.ExitCode + ')') }
  } catch {
    Write-Host ('bunshin build: the icon file was not written: ' + $_.Exception.Message)
  }
}

Write-Output $exePath
exit 0
