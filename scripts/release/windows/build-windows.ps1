[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string] $Dist,
  [string] $Engine,
  [string] $NodeZip,
  [string] $Checksums,
  [string] $SaveEngine,
  [string] $ISCC = $env:ISCC
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Dist = (Resolve-Path -LiteralPath $Dist).Path
$version = (Get-Content -Raw -LiteralPath "$Dist\app\package.json" | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$') { throw 'Invalid app version' }
$work = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('bunshin-iscc-' + [guid]::NewGuid().ToString('N')))
try {
  if (-not $NodeZip) {
    $NodeZip = Join-Path $work.FullName 'node-v24.23.0-win-x64.zip'
    Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/v24.23.0/node-v24.23.0-win-x64.zip" -OutFile $NodeZip
  }
  $NodeZip = (Resolve-Path -LiteralPath $NodeZip).Path
  $file = Split-Path -Leaf $NodeZip
  if ($file -notmatch '^node-(v24\.\d+\.\d+)-win-x64\.zip$') { throw "Expected an official v24 LTS win-x64 zip: $file" }
  if (-not $Checksums) {
    $Checksums = Join-Path $work.FullName 'SHASUMS256.txt'
    Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/$($Matches[1])/SHASUMS256.txt" -OutFile $Checksums
  }
  $pattern = '^([0-9a-fA-F]{64})\s+\*?' + [regex]::Escape($file) + '$'
  $match = @(Select-String -LiteralPath $Checksums -Pattern $pattern)
  if ($match.Count -ne 1 -or (Get-FileHash -LiteralPath $NodeZip).Hash -ne $match[0].Matches[0].Groups[1].Value) {
    throw 'Node.js zip failed SHA-256 verification.'
  }
  if (-not $Engine) {
    $savedTemp = $env:TEMP
    $savedTmp = $env:TMP
    $savedCache = $env:npm_config_cache
    $Engine = Join-Path $work.FullName 'engine-win-x64.tgz'
    try {
      $env:TEMP = $work.FullName
      $env:TMP = $work.FullName
      $env:npm_config_cache = Join-Path $work.FullName 'npm-cache'
      & node.exe "$PSScriptRoot\..\build-engine.mjs" --out $Engine
      if ($LASTEXITCODE) { throw 'Windows engine build failed' }
    } finally {
      $env:TEMP = $savedTemp
      $env:TMP = $savedTmp
      $env:npm_config_cache = $savedCache
    }
  }
  $Engine = (Resolve-Path -LiteralPath $Engine).Path
  if ($SaveEngine) { Copy-Item -LiteralPath $Engine -Destination $SaveEngine -Force }
  if (-not $ISCC) {
    $ISCC = @("$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe", "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
      (Get-Command ISCC.exe -ErrorAction SilentlyContinue).Source) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
  }
  # A portable compiler installed by an earlier build is reused.
  $innoCache = Join-Path $env:LOCALAPPDATA 'bunshin-release-cache\inno-6.7.4'
  if (-not $ISCC -and (Test-Path -LiteralPath (Join-Path $innoCache 'ISCC.exe'))) { $ISCC = Join-Path $innoCache 'ISCC.exe' }
  if (-not $ISCC) {
    $compiler = Join-Path $work.FullName 'innosetup-6.7.4.exe'
    Invoke-WebRequest -UseBasicParsing 'https://github.com/jrsoftware/issrc/releases/download/is-6_7_4/innosetup-6.7.4.exe' -OutFile $compiler
    if ((Get-FileHash $compiler).Hash -ne 'a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c') { throw 'Inno Setup checksum mismatch' }
    $dest = $innoCache
    $proc = Start-Process -Wait -PassThru $compiler -ArgumentList ('/PORTABLE=1 /CURRENTUSER /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR="' + $dest + '"')
    if ($proc.ExitCode) { throw "Inno Setup exited $($proc.ExitCode)" }
    $ISCC = Join-Path $dest 'ISCC.exe'
  }
  $license = Join-Path $work.FullName 'license.txt'
  $licenseText = [IO.File]::ReadAllText("$Dist\app\LICENSE") + "`r`n`r`n" + [IO.File]::ReadAllText("$Dist\app\NOTICE.md")
  [IO.File]::WriteAllText($license, $licenseText, [Text.Encoding]::UTF8)
  & $ISCC "/DVersion=$version" "/DDist=$Dist" "/DNodeZip=$NodeZip" "/DEngine=$Engine" "/DLicenseText=$license" "$PSScriptRoot\bunshin.iss"
  if ($LASTEXITCODE) { throw "ISCC exited $LASTEXITCODE" }
  Get-FileHash -Algorithm SHA256 -LiteralPath "$Dist\bunshin-setup-$version.exe" | Format-List
} finally {
  Remove-Item -LiteralPath $work.FullName -Recurse -Force
}
