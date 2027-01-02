param(
  [string]$OutDir = '',
  [switch]$SkipZip
)

$ErrorActionPreference = 'Stop'

$ProjectDir = Split-Path -Parent $PSScriptRoot
$Pkg = Get-Content -LiteralPath (Join-Path $ProjectDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$Version = [string]$Pkg.version
if (-not $OutDir) {
  $OutDir = Join-Path $ProjectDir ("dist\release-v{0}" -f $Version)
}

$LocalElectron = Join-Path $ProjectDir 'node_modules\electron\dist'
$FallbackElectron = Join-Path $env:USERPROFILE '.dsh\electron'
$ElectronSrc = if (Test-Path (Join-Path $LocalElectron 'electron.exe')) { $LocalElectron } else { $FallbackElectron }
if (-not (Test-Path (Join-Path $ElectronSrc 'electron.exe'))) {
  throw "Electron runtime not found. Checked: $LocalElectron, $FallbackElectron"
}

$RceditCandidates = @(
  (Join-Path $ProjectDir 'node_modules\rcedit\bin\rcedit-x64.exe'),
  (Join-Path $ProjectDir 'node_modules\rcedit\bin\rcedit.exe')
)
$RceditExe = $RceditCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $RceditExe) {
  $cmd = Get-Command rcedit-x64, rcedit -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd) { $RceditExe = $cmd.Source }
}

$MakensisCandidates = @(
  'C:\Program Files (x86)\NSIS\makensis.exe',
  'C:\Program Files\NSIS\makensis.exe'
)
$MakensisCmd = Get-Command makensis -ErrorAction SilentlyContinue | Select-Object -First 1
$MakensisExe = if ($MakensisCmd) {
  $MakensisCmd.Source
} else {
  $MakensisCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
}
if (-not $MakensisExe) {
  throw "NSIS makensis.exe not found. Please install NSIS 3.x."
}

$StageDir = Join-Path $OutDir 'AIWorkgroupHub'
$AppDest = Join-Path $StageDir 'resources\app'
$SetupName = "AIWorkgroupHub-Setup-v$Version-win-x64.exe"
$ZipName = "AIWorkgroupHub-v$Version-win-x64.zip"
$SetupPath = Join-Path $OutDir $SetupName
$ZipPath = Join-Path $OutDir $ZipName
$SumsPath = Join-Path $OutDir 'SHA256SUMS.txt'
$NsiPath = Join-Path $PSScriptRoot 'installer.nsi'

Write-Host "[1/4] Preparing isolated staging directory: $StageDir"
if (Test-Path -LiteralPath $StageDir) {
  Remove-Item -LiteralPath $StageDir -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $AppDest | Out-Null

$runtimeFiles = Get-ChildItem -LiteralPath $ElectronSrc -Force | Where-Object { $_.Name -ne 'resources' }
foreach ($item in $runtimeFiles) {
  $destName = if ($item.Name -eq 'electron.exe') { 'AI工作群.exe' } else { $item.Name }
  $destPath = Join-Path $StageDir $destName
  Copy-Item -LiteralPath $item.FullName -Destination $destPath -Recurse -Force
}

foreach ($sub in @('electron', 'server', 'public', 'assets')) {
  Copy-Item -LiteralPath (Join-Path $ProjectDir $sub) -Destination (Join-Path $AppDest $sub) -Recurse -Force
}
Copy-Item -LiteralPath (Join-Path $ProjectDir 'package.json') -Destination (Join-Path $AppDest 'package.json') -Force

if (Test-Path -LiteralPath (Join-Path $StageDir 'data')) { throw 'Unexpected data/ folder inside staging directory.' }
if (Test-Path -LiteralPath (Join-Path $AppDest 'data')) { throw 'Unexpected data/ folder inside app bundle.' }

$IcoPath = Join-Path $AppDest 'assets\icon.ico'
$ExePath = Join-Path $StageDir 'AI工作群.exe'
if ($RceditExe -and (Test-Path -LiteralPath $IcoPath)) {
  Write-Host "[2/4] Embedding icon & version metadata into AI工作群.exe..."
  $WinVer = if ($Version -match '^\d+\.\d+\.\d+$') { "$Version.0" } else { '2.9.0.0' }
  & $RceditExe $ExePath `
    --set-icon $IcoPath `
    --set-version-string 'ProductName' 'AI 工作群' `
    --set-version-string 'FileDescription' 'AI 工作群' `
    --set-version-string 'InternalName' 'AIWorkgroupHub' `
    --set-version-string 'OriginalFilename' 'AI工作群.exe' `
    --set-file-version $WinVer `
    --set-product-version $WinVer
  if ($LASTEXITCODE -ne 0) {
    throw "rcedit failed with exit code $LASTEXITCODE"
  }
}

Write-Host "[3/4] Compiling NSIS installer: $SetupPath"
if (Test-Path -LiteralPath $SetupPath) {
  Remove-Item -LiteralPath $SetupPath -Force
}
& $MakensisExe `
  /INPUTCHARSET UTF8 `
  "/DAPP_VERSION=$Version" `
  "/DSTAGE_DIR=$StageDir" `
  "/DAPP_ICON=$IcoPath" `
  "/DOUT_FILE=$SetupPath" `
  $NsiPath
if ($LASTEXITCODE -ne 0) {
  throw "makensis failed with exit code $LASTEXITCODE"
}

$Sums = @()
$SetupHash = (Get-FileHash -LiteralPath $SetupPath -Algorithm SHA256).Hash.ToLower()
$Sums += "$SetupHash  $SetupName"

if (-not $SkipZip) {
  Write-Host "[4/4] Creating portable archive: $ZipPath"
  if (Test-Path -LiteralPath $ZipPath) {
    Remove-Item -LiteralPath $ZipPath -Force
  }
  Push-Location $OutDir
  try {
    tar.exe -a -c -f $ZipPath 'AIWorkgroupHub'
    if ($LASTEXITCODE -ne 0) {
      throw "tar.exe failed with exit code $LASTEXITCODE"
    }
  } finally {
    Pop-Location
  }
  $ZipHash = (Get-FileHash -LiteralPath $ZipPath -Algorithm SHA256).Hash.ToLower()
  $Sums += "$ZipHash  $ZipName"
} else {
  Write-Host "[4/4] Skipping portable zip (-SkipZip specified)."
}

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($SumsPath, (($Sums -join "`n") + "`n"), $Utf8NoBom)

Write-Host "INSTALLER_OK: $SetupPath"
Write-Host "SETUP_SHA256: $SetupHash"
