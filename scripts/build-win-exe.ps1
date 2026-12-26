param(
  [string]$OutDir = (Join-Path (Split-Path -Parent $PSScriptRoot) 'dist\AIWorkgroupHub')
)

$ErrorActionPreference = 'Stop'

$ProjectDir = Split-Path -Parent $PSScriptRoot
$LocalElectron = Join-Path $ProjectDir 'node_modules\electron\dist'
$FallbackElectron = Join-Path $env:USERPROFILE '.dsh\electron'
$ElectronSrc = if (Test-Path (Join-Path $LocalElectron 'electron.exe')) { $LocalElectron } else { $FallbackElectron }

if (-not (Test-Path (Join-Path $ElectronSrc 'electron.exe'))) {
  throw "Electron runtime not found. Run 'npm install' first (checked: $LocalElectron, $FallbackElectron)."
}

Write-Host "[1/4] Stopping any running AI工作群.exe..."
Get-Process -Name 'AI工作群' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 400

Write-Host "[2/4] Copying Electron runtime to $OutDir..."
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$runtimeFiles = Get-ChildItem -LiteralPath $ElectronSrc -Force | Where-Object { $_.Name -ne 'resources' }
foreach ($item in $runtimeFiles) {
  $destName = if ($item.Name -eq 'electron.exe') { 'AI工作群.exe' } else { $item.Name }
  $destPath = Join-Path $OutDir $destName
  if ($item.PSIsContainer) {
    if (-not (Test-Path $destPath)) {
      Copy-Item -LiteralPath $item.FullName -Destination $destPath -Recurse -Force
    }
  } else {
    if (-not (Test-Path $destPath) -or ((Get-Item -LiteralPath $destPath).Length -ne $item.Length)) {
      Copy-Item -LiteralPath $item.FullName -Destination $destPath -Force
    }
  }
}

Write-Host "[3/4] Syncing app bundle into resources\app..."
$appDest = Join-Path $OutDir 'resources\app'
if (Test-Path $appDest) {
  Remove-Item -LiteralPath $appDest -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $appDest | Out-Null

foreach ($sub in @('electron', 'server', 'public', 'assets')) {
  Copy-Item -LiteralPath (Join-Path $ProjectDir $sub) -Destination (Join-Path $appDest $sub) -Recurse -Force
}
Copy-Item -LiteralPath (Join-Path $ProjectDir 'package.json') -Destination (Join-Path $appDest 'package.json') -Force

Write-Host "[4/4] Updating Desktop shortcut..."
$exePath = Join-Path $OutDir 'AI工作群.exe'
$icoPath = Join-Path $appDest 'assets\icon.ico'
$sh = New-Object -ComObject WScript.Shell
$lnk = $sh.CreateShortcut((Join-Path $env:USERPROFILE 'Desktop\AI工作群.lnk'))
$lnk.TargetPath = $exePath
$lnk.Arguments = ''
$lnk.WorkingDirectory = $OutDir
$lnk.IconLocation = "$icoPath,0"
$lnk.Description = 'AI 工作群 - Local-first multi-AI group chat desktop hub'
$lnk.Save()

Write-Host "BUILD_OK: $exePath"
