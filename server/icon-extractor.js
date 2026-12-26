'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const DATA_DIR = process.env.AI_HUB_DATA_DIR || path.join(__dirname, '..', 'data');
const EXTRACTED_ICONS_DIR = path.join(DATA_DIR, 'extracted-icons');

function ensureDir() {
  if (!fs.existsSync(EXTRACTED_ICONS_DIR)) {
    fs.mkdirSync(EXTRACTED_ICONS_DIR, { recursive: true });
  }
}

function safeId(id) {
  return String(id || 'icon').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

/**
 * 纯 Node 无损提取 Windows Vista/Win11 .ico 中内嵌的 PNG 大图（256x256 等），
 * 彻底避免 .NET System.Drawing.Icon 解码 PNG 压缩帧时出现花屏噪点。
 */
function extractEmbeddedPngFromIco(icoPath, destPngPath) {
  try {
    const buf = fs.readFileSync(icoPath);
    if (buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) return false;
    const count = buf.readUInt16LE(4);
    let best = null;
    for (let i = 0; i < count; i++) {
      const off = 6 + i * 16;
      if (off + 16 > buf.length) break;
      const w = buf.readUInt8(off) || 256;
      const h = buf.readUInt8(off + 1) || 256;
      const size = buf.readUInt32LE(off + 8);
      const imgOff = buf.readUInt32LE(off + 12);
      if (imgOff + size > buf.length || size < 16) continue;
      // Check PNG magic header: 89 50 4E 47 0D 0A 1A 0A
      if (
        buf[imgOff] === 0x89 &&
        buf[imgOff + 1] === 0x50 &&
        buf[imgOff + 2] === 0x4e &&
        buf[imgOff + 3] === 0x47
      ) {
        const area = w * h;
        if (!best || area > best.area || (area === best.area && size > best.size)) {
          best = { area, size, slice: buf.subarray(imgOff, imgOff + size) };
        }
      }
    }
    if (best) {
      fs.writeFileSync(destPngPath, best.slice);
      return true;
    }
  } catch (_e) {}
  return false;
}

/**
 * 在 Windows 上使用原生 PowerShell + .NET (System.Drawing + Shell32 SHIL_JUMBO 256x256)
 * 从任意 .exe / .lnk / .ico 提取高清图标为 PNG，无需 Python 或第三方依赖。
 */
function runPsIconExtract(sourcePath, destPngPath) {
  if (process.platform !== 'win32') return false;
  const script = `
param($Src, $Dst)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

if (-not (Test-Path -LiteralPath $Src)) { exit 2 }

$ext = [IO.Path]::GetExtension($Src).ToLowerInvariant()
$target = $Src

if ($ext -eq '.lnk') {
  $sh = New-Object -ComObject WScript.Shell
  $lnk = $sh.CreateShortcut($Src)
  $iconLoc = [string]$lnk.IconLocation
  if ($iconLoc -and $iconLoc.Contains(',')) {
    $iconPart = $iconLoc.Split(',')[0].Trim().Trim('"')
    if ($iconPart -and (Test-Path -LiteralPath $iconPart)) { $target = $iconPart }
  }
  if ($target -eq $Src -and $lnk.TargetPath -and (Test-Path -LiteralPath $lnk.TargetPath)) {
    $target = $lnk.TargetPath
  }
  $ext = [IO.Path]::GetExtension($target).ToLowerInvariant()
}

if ($ext -eq '.png' -or $ext -eq '.jpg' -or $ext -eq '.jpeg' -or $ext -eq '.webp') {
  Copy-Item -LiteralPath $target -Destination $Dst -Force
  exit 0
}

if ($ext -eq '.ico') {
  try {
    $ico = New-Object System.Drawing.Icon($target, (New-Object System.Drawing.Size(256, 256)))
    $bmp = $ico.ToBitmap()
    $bmp.Save($Dst, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose(); $ico.Dispose()
    exit 0
  } catch {
    try {
      $ico = [System.Drawing.Icon]::new($target)
      $bmp = $ico.ToBitmap()
      $bmp.Save($Dst, [System.Drawing.Imaging.ImageFormat]::Png)
      $bmp.Dispose(); $ico.Dispose()
      exit 0
    } catch {}
  }
}

# Try Shell32 SHIL_JUMBO (256x256) icon extraction for .exe / .dll / shortcuts
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Drawing;
public static class WinIconExtractor {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct SHFILEINFO {
    public IntPtr hIcon;
    public int iIcon;
    public uint dwAttributes;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
    public string szDisplayName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 80)]
    public string szTypeName;
  }
  [Guid("46EB5926-582E-4017-9FDF-E8998DAA0950"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IImageList {
    int Add(IntPtr hbmImage, IntPtr hbmMask, ref int pi);
    int ReplaceIcon(int i, IntPtr hicon, ref int pi);
    int SetOverlayImage(int iImage, int iOverlay);
    int Replace(int i, IntPtr hbmImage, IntPtr hbmMask);
    int AddMasked(IntPtr hbmImage, int crMask, ref int pi);
    int Draw(IntPtr pimldp);
    int Remove(int i);
    int GetIcon(int i, int flags, ref IntPtr picon);
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr SHGetFileInfo(string pszPath, uint dwFileAttributes, ref SHFILEINFO psfi, uint cbFileInfo, uint uFlags);
  [DllImport("shell32.dll", EntryPoint = "#727")]
  public static extern int SHGetImageList(int iImageList, ref Guid riid, ref IImageList ppv);
  [DllImport("user32.dll")]
  public static extern bool DestroyIcon(IntPtr hIcon);

  public static bool SaveJumboPng(string path, string outPng) {
    SHFILEINFO shfi = new SHFILEINFO();
    uint flags = 0x000004000; // SHGFI_SYSICONINDEX
    SHGetFileInfo(path, 0, ref shfi, (uint)Marshal.SizeOf(shfi), flags);
    Guid iid = new Guid("46EB5926-582E-4017-9FDF-E8998DAA0950");
    IImageList list = null;
    // Try SHIL_JUMBO (4 = 256x256), then SHIL_EXTRALARGE (2 = 48x48)
    foreach (int sz in new int[] { 4, 2 }) {
      int hr = SHGetImageList(sz, ref iid, ref list);
      if (hr == 0 && list != null) {
        IntPtr hIcon = IntPtr.Zero;
        list.GetIcon(shfi.iIcon, 1, ref hIcon);
        if (hIcon != IntPtr.Zero) {
          using (Icon ico = Icon.FromHandle(hIcon)) {
            using (Bitmap bmp = ico.ToBitmap()) {
              bmp.Save(outPng, System.Drawing.Imaging.ImageFormat.Png);
            }
          }
          DestroyIcon(hIcon);
          return true;
        }
      }
    }
    return false;
  }
}
"@

try {
  $ok = [WinIconExtractor]::SaveJumboPng($target, $Dst)
  if ($ok -and (Test-Path -LiteralPath $Dst)) { exit 0 }
} catch {}

# Fallback to Icon.ExtractAssociatedIcon
$assoc = [System.Drawing.Icon]::ExtractAssociatedIcon($target)
if ($assoc) {
  $bmp = $assoc.ToBitmap()
  $bmp.Save($Dst, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose(); $assoc.Dispose()
  exit 0
}
exit 3
`;
  const tmpPs = path.join(EXTRACTED_ICONS_DIR, `_extract_${process.pid}_${Date.now()}.ps1`);
  try {
    fs.writeFileSync(tmpPs, '\ufeff' + script, 'utf8');
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', tmpPs, '-Src', sourcePath, '-Dst', destPngPath],
      { stdio: ['ignore', 'ignore', 'ignore'], timeout: 10000, windowsHide: true }
    );
    return fs.existsSync(destPngPath) && fs.statSync(destPngPath).size > 200;
  } catch (_e) {
    return false;
  } finally {
    try {
      if (fs.existsSync(tmpPs)) fs.unlinkSync(tmpPs);
    } catch (_e) {}
  }
}

/**
 * 查找桌面 / 开始菜单中匹配关键词的快捷方式，或微软商店 UWP 包中的高清图标 PNG
 */
function findLocalIconSource(keywords, hintCommand) {
  const kws = (Array.isArray(keywords) ? keywords : [keywords]).filter(Boolean);
  if (kws.length === 0 && !hintCommand) return null;

  // 1. Check nearby high-res icon files inside hintCommand's install tree (fastest, crispest!)
  if (hintCommand && fs.existsSync(hintCommand)) {
    let dir = path.dirname(hintCommand);
    for (let i = 0; i < 4; i++) {
      const candidates = [
        path.join(dir, 'icon.ico'),
        path.join(dir, 'icon.png'),
        path.join(dir, 'resources', 'icon.png'),
        path.join(dir, 'resources', 'app.asar.unpacked', 'icon.ico'),
        path.join(dir, 'resources', 'app.asar.unpacked', 'assets', 'icon.png'),
        path.join(dir, 'Assets', 'Square150x150Logo.scale-400.png'),
        path.join(dir, 'Assets', 'Square150x150Logo.png'),
        path.join(dir, 'app', 'Logo.png'),
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
      // Also check app-* subdirectory (Electron Squirrel installs like Gemini)
      try {
        const subDirs = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith('app-'));
        for (const sd of subDirs) {
          const p1 = path.join(dir, sd.name, 'resources', 'app.asar.unpacked', 'assets', 'icon.png');
          const p2 = path.join(dir, sd.name, 'resources', 'app.asar.unpacked', 'icon.ico');
          if (fs.existsSync(p1)) return p1;
          if (fs.existsSync(p2)) return p2;
        }
      } catch (_e) {}
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (/\.exe$/i.test(hintCommand)) {
      const bn = path.basename(hintCommand).toLowerCase();
      if (!['node.exe', 'cmd.exe', 'powershell.exe', 'python.exe', 'opencode.exe'].includes(bn)) {
        return hintCommand;
      }
    }
  }

  if (process.platform !== 'win32') return null;

  // 2. Search Desktop, StartMenu shortcuts & UWP Appx packages via PowerShell
  const regex = kws.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const finderScript = `
param($Pattern)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
# 2a. Check UWP Appx packages (e.g. Facebook.Muse, ChatGPT, Claude)
$pkgs = Get-AppxPackage | Where-Object { $_.Name -match $Pattern } | Select-Object -First 3
foreach ($pkg in $pkgs) {
  $assets = Join-Path $pkg.InstallLocation 'Assets'
  if (Test-Path $assets) {
    $best = Get-ChildItem -LiteralPath $assets -Filter '*.png' |
      Where-Object { $_.Name -match 'targetsize-256.*unplated|scale-400|Square150x150Logo' } |
      Sort-Object Length -Descending | Select-Object -First 1
    if ($best) { Write-Output $best.FullName; exit 0 }
  }
}
# 2b. Check Desktop / StartMenu .lnk shortcuts
$roots = @("$env:USERPROFILE\\Desktop", "$env:PUBLIC\\Desktop", "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs", "$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs")
foreach ($r in $roots) {
  if (-not (Test-Path $r)) { continue }
  $lnk = Get-ChildItem -LiteralPath $r -Recurse -Filter '*.lnk' |
    Where-Object { $_.BaseName -match $Pattern } | Select-Object -First 1
  if ($lnk) {
    $sh = New-Object -ComObject WScript.Shell
    $sc = $sh.CreateShortcut($lnk.FullName)
    if ($sc.TargetPath -and (Test-Path -LiteralPath $sc.TargetPath)) {
      # Prefer icon.ico / Assets png near target exe if available
      $tDir = Split-Path -Parent $sc.TargetPath
      foreach ($cand in @(
        (Join-Path $tDir 'icon.ico'),
        (Join-Path $tDir 'icon.png'),
        (Join-Path $tDir 'resources\\icon.png'),
        (Join-Path $tDir 'resources\\app.asar.unpacked\\icon.ico'),
        (Join-Path $tDir 'Assets\\Square150x150Logo.scale-400.png')
      )) {
        if (Test-Path -LiteralPath $cand) { Write-Output $cand; exit 0 }
      }
      Write-Output $lnk.FullName
      exit 0
    }
  }
}
`;
  const tmpFind = path.join(EXTRACTED_ICONS_DIR, `_find_${process.pid}_${Date.now()}.ps1`);
  try {
    ensureDir();
    fs.writeFileSync(tmpFind, '\ufeff' + finderScript, 'utf8');
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmpFind, '-Pattern', regex],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000, windowsHide: true }
    );
    const found = out.split(/\r?\n/).map((s) => s.trim()).find((s) => s && fs.existsSync(s));
    return found || null;
  } catch (_e) {
    return null;
  } finally {
    try {
      if (fs.existsSync(tmpFind)) fs.unlinkSync(tmpFind);
    } catch (_e) {}
  }
}

/**
 * 从用户手动指定的 .exe / .lnk / .ico / .png / .svg 提取高清头像图标
 */
function extractIconFromPath(targetPath, outId) {
  ensureDir();
  if (!targetPath || !fs.existsSync(targetPath)) return null;
  const id = safeId(outId);
  const ext = path.extname(targetPath).toLowerCase();
  if (ext === '.svg') {
    const destSvg = path.join(EXTRACTED_ICONS_DIR, `${id}.svg`);
    fs.copyFileSync(targetPath, destSvg);
    return `/extracted-icons/${id}.svg`;
  }
  const destPng = path.join(EXTRACTED_ICONS_DIR, `${id}.png`);
  if (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp') {
    fs.copyFileSync(targetPath, destPng);
    return `/extracted-icons/${id}.png`;
  }
  if (ext === '.ico' && extractEmbeddedPngFromIco(targetPath, destPng)) {
    return `/extracted-icons/${id}.png`;
  }
  const ok = runPsIconExtract(targetPath, destPng);
  return ok ? `/extracted-icons/${id}.png` : null;
}

/**
 * 为检测到的本地 AI 自动提取其本机客户端原版图标，无本地客户端时退回内置 SVG 图标。
 */
function autoExtractIconForAgent(agentId, keywords, hintCommand, fallbackSvg = '/icons/custom.svg', forceRefresh = false) {
  ensureDir();
  const id = safeId(agentId);
  const cachedPng = path.join(EXTRACTED_ICONS_DIR, `${id}.png`);
  if (!forceRefresh && fs.existsSync(cachedPng) && fs.statSync(cachedPng).size > 200) {
    return `/extracted-icons/${id}.png`;
  }

  const src = findLocalIconSource(keywords, hintCommand);
  if (!src) return fallbackSvg;

  const url = extractIconFromPath(src, id);
  return url || fallbackSvg;
}

module.exports = {
  EXTRACTED_ICONS_DIR,
  extractIconFromPath,
  autoExtractIconForAgent,
};
