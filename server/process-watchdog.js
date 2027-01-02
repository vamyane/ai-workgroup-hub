'use strict';

const { spawn } = require('child_process');

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function sampleProcessTree(rootPid) {
  const pid = Number(rootPid);
  if (!Number.isInteger(pid) || pid <= 0) {
    return Promise.resolve({ alive: false, totalCpuMs: 0, descendants: [], probeFailed: false });
  }
  if (process.platform !== 'win32') {
    return Promise.resolve({
      alive: isPidAlive(pid),
      totalCpuMs: 0,
      descendants: [],
      probeFailed: true,
    });
  }

  const psScript = `
$root = ${pid};
$procs = @(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId, ParentProcessId, Name, KernelModeTime, UserModeTime);
$byId = @{};
$children = @{};
foreach ($p in $procs) {
  $id = [int]$p.ProcessId;
  $ppid = [int]$p.ParentProcessId;
  $byId[$id] = $p;
  if (-not $children.ContainsKey($ppid)) { $children[$ppid] = New-Object System.Collections.Generic.List[int] };
  $children[$ppid].Add($id);
};
if (-not $byId.ContainsKey($root)) {
  Write-Output '{"alive":false,"totalCpuMs":0,"descendants":[]}';
  exit 0;
};
$queue = New-Object System.Collections.Generic.Queue[int];
$seen = New-Object System.Collections.Generic.HashSet[int];
$queue.Enqueue($root);
[void]$seen.Add($root);
$totalCpuMs = 0.0;
$desc = New-Object System.Collections.Generic.List[string];
while ($queue.Count -gt 0) {
  $cur = $queue.Dequeue();
  $p = $byId[$cur];
  $k = if ($p.KernelModeTime) { [double]$p.KernelModeTime } else { 0.0 };
  $u = if ($p.UserModeTime) { [double]$p.UserModeTime } else { 0.0 };
  $totalCpuMs += ($k + $u) / 10000.0;
  if ($cur -ne $root -and $p.Name -and $p.Name -notmatch '^conhost\\.exe$') {
    if (-not $desc.Contains([string]$p.Name) -and $desc.Count -lt 6) {
      $desc.Add([string]$p.Name);
    };
  };
  if ($children.ContainsKey($cur)) {
    foreach ($cid in $children[$cur]) {
      if ($seen.Add($cid)) { $queue.Enqueue($cid) };
    };
  };
};
$obj = [pscustomobject]@{
  alive = $true;
  totalCpuMs = [math]::Round($totalCpuMs, 2);
  descendants = @($desc);
};
Write-Output ($obj | ConvertTo-Json -Compress);
`.trim();

  return new Promise((resolve) => {
    let done = false;
    let out = '';
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(res);
    };

    let proc;
    try {
      proc = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
      );
    } catch (_e) {
      finish({ alive: isPidAlive(pid), totalCpuMs: 0, descendants: [], probeFailed: true });
      return;
    }

    const timer = setTimeout(() => {
      try { proc.kill(); } catch (_e) {}
      finish({ alive: isPidAlive(pid), totalCpuMs: 0, descendants: [], probeFailed: true });
    }, 4500);
    if (timer && typeof timer.unref === 'function') timer.unref();

    proc.on('error', () => {
      finish({ alive: isPidAlive(pid), totalCpuMs: 0, descendants: [], probeFailed: true });
    });
    if (proc.stdout) {
      proc.stdout.on('data', (chunk) => {
        out += chunk.toString('utf8');
        if (out.length > 64 * 1024) out = out.slice(-64 * 1024);
      });
    }
    proc.on('exit', (code) => {
      if (code !== 0) {
        finish({ alive: isPidAlive(pid), totalCpuMs: 0, descendants: [], probeFailed: true });
        return;
      }
      const line = out.trim().split(/\r?\n/).filter(Boolean).pop() || '';
      try {
        const parsed = JSON.parse(line);
        const desc = Array.isArray(parsed.descendants)
          ? parsed.descendants.filter(Boolean).slice(0, 6)
          : parsed.descendants
          ? [String(parsed.descendants)]
          : [];
        finish({
          alive: Boolean(parsed.alive),
          totalCpuMs: Number(parsed.totalCpuMs) || 0,
          descendants: desc,
          probeFailed: false,
        });
      } catch (_e) {
        finish({ alive: isPidAlive(pid), totalCpuMs: 0, descendants: [], probeFailed: true });
      }
    });
  });
}

async function checkProcessTreeAliveAndBusy(
  rootPid,
  { sampleDelayMs = 2000, minDeltaCpuMs = 150 } = {}
) {
  const s1 = await sampleProcessTree(rootPid);
  if (!s1.alive) {
    return { alive: false, busy: false, deltaCpuMs: 0, descendants: [], reason: 'exited' };
  }
  if (s1.probeFailed) {
    return {
      alive: true,
      busy: false,
      deltaCpuMs: 0,
      descendants: [],
      reason: process.platform === 'win32' ? 'probe_failed' : 'unsupported_platform',
    };
  }
  await sleep(Math.max(200, Number(sampleDelayMs) || 2000));
  const s2 = await sampleProcessTree(rootPid);
  if (!s2.alive) {
    return { alive: false, busy: false, deltaCpuMs: 0, descendants: [], reason: 'exited' };
  }
  if (s2.probeFailed) {
    return { alive: true, busy: false, deltaCpuMs: 0, descendants: s1.descendants || [], reason: 'probe_failed' };
  }
  const deltaCpuMs = Math.max(0, Math.round(s2.totalCpuMs - s1.totalCpuMs));
  const busy = deltaCpuMs >= (Number(minDeltaCpuMs) || 150);
  return {
    alive: true,
    busy,
    deltaCpuMs,
    descendants: s2.descendants || [],
    reason: busy ? 'active_cpu' : 'idle_cpu',
  };
}

module.exports = {
  isPidAlive,
  sampleProcessTree,
  checkProcessTreeAliveAndBusy,
};
