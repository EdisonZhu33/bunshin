# Isolate the real offline Node installer. Main is never invoked.
param(
  [Parameter(Mandatory)] [string] $Installer,
  [Parameter(Mandatory)] [string] $NodeZip
)
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path $Installer).Path, [ref] $tokens, [ref] $errors)
if ($errors.Count) { throw ($errors -join [Environment]::NewLine) }
$needed = @('T','Say','Warn','Resolve-Full','Get-NodeVersion','Expand-Tar','Install-PrivateNode')
$functions = $ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $needed -contains $n.Name }, $true)
if ($functions.Count -ne $needed.Count) { throw 'Installer functions missing' }
foreach ($f in $functions) { . ([scriptblock]::Create($f.Extent.Text)) }

$Root = (New-Item -ItemType Directory (Join-Path $env:TEMP ('bunshin-node-test-' + [guid]::NewGuid()))).FullName
try {
  $Tmp = (New-Item -ItemType Directory (Join-Path $Root 'tmp')).FullName
  $St = @{}
  $NodeFrom = (Resolve-Path -LiteralPath $NodeZip).Path
  $NodeNeed = [version]'22.12.0'
  Install-PrivateNode
  if (-not $St.nodeOk) { throw 'Offline install failed' }
  $exe = Join-Path $Root 'node\node.exe'
  $digest = (Get-FileHash $exe).Hash
  Write-Output ("Installed: " + (& $exe -p "process.version+' '+process.platform+'/'+process.arch"))
  $Tmp = (New-Item -ItemType Directory (Join-Path $Root "tmp-retry")).FullName
  $NodeNeed = [version]'99.0.0'
  $rejected = $false
  try { Install-PrivateNode } catch { $rejected = $true }
  if (-not $rejected -or $St.nodeOk -or (Get-FileHash $exe).Hash -ne $digest) { throw 'Version rejection or preservation failed' }
  Write-Output 'Rejected an insufficient version and preserved installed node.exe'
} finally {
  Remove-Item -LiteralPath $Root -Recurse -Force
}
