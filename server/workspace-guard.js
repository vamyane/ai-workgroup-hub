'use strict';

const fs = require('fs');
const path = require('path');

const IGNORE_DIRS = new Set(['.git', 'node_modules', '.tmp', '__pycache__', '.venv', 'dist', '_history']);

function realpathSafe(targetPath) {
  let current = path.resolve(String(targetPath));
  const tail = [];
  while (true) {
    try {
      if (fs.existsSync(current)) {
        const real = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(current) : fs.realpathSync(current);
        return tail.length ? path.join(real, ...tail.reverse()) : real;
      }
    } catch (_e) {}
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(String(targetPath));
    tail.push(path.basename(current));
    current = parent;
  }
}

function normPath(p) {
  if (!p) return '';
  try {
    return realpathSafe(p).replace(/[\\/]+$/, '').toLowerCase();
  } catch (_e) {
    return String(p).toLowerCase();
  }
}

function expandEnvVars(str) {
  return String(str || '')
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, name) => {
      const val = process.env[name] || process.env[name.toUpperCase()];
      return val !== undefined ? val : m;
    })
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (m, name) => {
      const val = process.env[name] || process.env[name.toUpperCase()];
      return val !== undefined ? val : m;
    });
}

function isInsideRoot(targetPath, rootDir) {
  const t = normPath(targetPath);
  const r = normPath(rootDir);
  if (!t || !r) return false;
  return t === r || t.startsWith(r + path.sep);
}

/**
 * 如果当前对话目录位于用户指定的统一 AI 根目录下（如 C:\AIWorkspace\AgentA 位于 C:\AIWorkspace 下），
 * 则将统一根目录作为可见边界，方便跨 AI 协作读取产物。
 */
function resolveRootBoundary(convWorkspaceDir, unifiedRoot) {
  const ws = convWorkspaceDir ? path.resolve(String(convWorkspaceDir)) : '';
  const root = unifiedRoot ? path.resolve(String(unifiedRoot)) : '';
  if (root && ws && isInsideRoot(ws, root)) {
    return root;
  }
  return ws || root || process.cwd();
}

/**
 * 仅将临时目录 TEMP/TMP/TMPDIR 重定向到工作区内的 .tmp，
 * 不修改 USERPROFILE/APPDATA，确保各 AI 客户端的登录态正常读取。
 */
function buildIsolatedEnv(baseEnv, rootDir) {
  const env = { ...(baseEnv || process.env) };
  if (rootDir) {
    const tmpDir = path.join(rootDir, '.tmp');
    try {
      if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
      env.TEMP = tmpDir;
      env.TMP = tmpDir;
      env.TMPDIR = tmpDir;
    } catch (_e) {}
  }
  return env;
}

const WIN_PATH_RE = /(?:\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9._$-]+(?:[\\/][^\\/:*?"<>|\r\n'"]+)*|[A-Za-z]:[\\/](?:[^\\/:*?"<>|\r\n'"]+(?:[\\/]|$))+)/g;
const WRITE_HINT_RE = /\b(write|edit|delete|remove|unlink|mkdir|rmdir|move|rename|copy|create|save|patch|replace)\b|写入|删除|修改|移动|覆盖/i;
const DESTRUCTIVE_CMD_RE = /\b(rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|rm\s+-[a-z]*r|remove-item|del\s+(?:\/[a-z]\s+)*|erase\s+(?:\/[a-z]\s+)*|rmdir\s+\/s|rd\s+\/s|format\s+[a-z]:|reg\s+delete|unlink\b)/i;
const WRITE_CMD_RE = /(?<![.\w\\/-])(?:set-content|out-file|add-content|new-item|move-item|copy-item|rename-item|mkdir|xcopy|robocopy|certutil|reg\s+add|curl\s+.*(?:-o|--output))\b|(?<![.\w\\/-])(?:md|mv|cp|tee)(?=\s)|(?<![.\w-])(?:node|python3?|py|powershell|pwsh|cmd|bash|sh|wscript|cscript)(?:\.exe)?(?=\s|$)(?!\s+(?:-v|--version|--help|-h)\b)|(?:^|\s)>{1,2}\s*(?!&|nul\b|\/dev\/null\b)\S+/i;
const READ_ONLY_KIND_RE = /^(read|search|list|find|fetch|think|grep|glob|view)$/i;
const READ_ONLY_TITLE_RE = /\b(read|view|list|search|find|grep|glob|stat|inspect|show|get|fetch|cat|dir)\b|读取|查看|搜索|查找|浏览|列出/i;

const SAFE_WRAPPER_RE = /^(?:(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+(?:-\w+\s+)*(?:-command|-c)\s+|cmd(?:\.exe)?\s+\/c\s+)/i;
const SAFE_RO_BODY_RE = /^(?:dir|ls|type|cat|get-childitem|gci|get-content|gc|get-item|gi|test-path|select-string|sls|resolve-path|where(?:\.exe)?|findstr(?:\.exe)?)(?:\s|$)/i;
const UNSAFE_SHELL_META_RE = /[;&|`]|>\s*\S|\$\(|<\s*\S|(?<![.\w\\/-])(?:set-content|out-file|add-content|new-item|remove-item|move-item|copy-item|rename-item|clear-content|invoke-expression|iex|invoke-webrequest|iwr|invoke-restmethod|irm|start-process|saps|curl|wget|certutil|reg\s+(?:add|delete)|del|erase|rm|rmdir|rd|mkdir|md|format|node|python3?|py|bash|sh|wscript|cscript)(?=\s|$)/i;

/**
 * 仅放行包裹在 powershell/pwsh/cmd /c 里的「单条纯只读查看命令」，
 * 且严禁重定向、管道/分号拼接、子表达式与任何脚本解释器。
 */
function isSafeReadOnlyWrapperCommand(cmdText) {
  const s = String(cmdText || '').trim();
  if (!s) return false;
  if (!SAFE_WRAPPER_RE.test(s)) return false;
  const innerRaw = s.replace(SAFE_WRAPPER_RE, '').trim();
  const inner = innerRaw.replace(/^["']|["']$/g, '').trim();
  if (!inner) return false;
  if (UNSAFE_SHELL_META_RE.test(inner)) return false;
  return SAFE_RO_BODY_RE.test(inner);
}

function classifyShellCommand(text) {
  const s = String(text || '');
  if (!s.trim()) return 'readonly';
  if (DESTRUCTIVE_CMD_RE.test(s)) return 'destructive';
  if (WRITE_CMD_RE.test(s)) return 'write';
  return 'readonly';
}

function extractCandidatePaths(obj, out = []) {
  if (!obj) return out;
  if (typeof obj === 'string') {
    const expanded = expandEnvVars(obj).replace(/^\\\\\?\\/, '');
    const unescaped = expanded.replace(/\\"/g, '"').replace(/\\'/g, "'").replace(/\\\\/g, '\\');
    for (const sample of [expanded, unescaped]) {
      const matches = sample.match(WIN_PATH_RE);
      if (matches) {
        for (const m of matches) {
          const cleaned = m.replace(/[.,;)\]}>]+$/, '').trim();
          if (cleaned.length >= 4 && !out.includes(cleaned)) out.push(cleaned);
        }
      }
    }
    return out;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) extractCandidatePaths(item, out);
    return out;
  }
  if (typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'path' || k === 'filePath' || k === 'cwd' || k === 'target' || k === 'destination' || k === 'locations') {
        if (typeof v === 'string' && /^(?:[A-Za-z]:[\\/]|\\\\)/.test(expandEnvVars(v))) {
          const clean = expandEnvVars(v).replace(/^\\\\\?\\/, '');
          if (!out.includes(clean)) out.push(clean);
        } else extractCandidatePaths(v, out);
      } else {
        extractCandidatePaths(v, out);
      }
    }
  }
  return out;
}

/**
 * 在 ACP session/request_permission 阶段按用户所选守卫模式做边界保护。
 * - 'guide'（默认推荐）：引导产出到工作目录，允许自由读取与执行正常命令，仅拦截工作区外及根目录本身的破坏性删除。
 * - 'strict'：允许任意只读文件与只读命令，拦截工作区外的文件写入、修改与删除（extraReadOnlyDirs 仅对只读访问生效）。
 */
function checkPermissionPayload(params, allowedRoot, guardMode = 'guide', cwd = '', extraReadOnlyDirs = []) {
  if (!params || !allowedRoot) return { allowed: true };
  const mode = guardMode === 'strict' ? 'strict' : 'guide';
  const baseCwd = cwd && String(cwd).trim() ? path.resolve(String(cwd)) : path.resolve(String(allowedRoot));
  const toolCall = params.toolCall || {};
  const kind = String(toolCall.kind || '').trim();
  const title = String(toolCall.title || '').trim();
  const label = `${kind} ${title}`;
  const rawInput = toolCall.rawInput;
  const cmdText =
    rawInput && typeof rawInput === 'object'
      ? [rawInput.command, rawInput.CommandLine, rawInput.cmd, rawInput.script, title].filter(Boolean).join(' ')
      : title;

  const cmdClass = classifyShellCommand(cmdText);
  const isSafeWrapperRo = isSafeReadOnlyWrapperCommand(
    rawInput && typeof rawInput === 'object'
      ? (rawInput.command || rawInput.CommandLine || rawInput.cmd || title || '')
      : title
  );
  const isDeleteTool = /\b(delete|remove|unlink|rmdir)\b|删除/i.test(label);
  const isWriteTool = WRITE_HINT_RE.test(label);
  const opType =
    cmdClass === 'destructive' || isDeleteTool
      ? 'destructive'
      : (cmdClass === 'write' && !isSafeWrapperRo) || isWriteTool
      ? 'write'
      : 'readonly';

  // In 'guide' mode: let AIs work freely! Only act as safety net against destructive deletes outside workspace.
  if (mode === 'guide') {
    if (opType !== 'destructive') return { allowed: true };
  }

  const roDirs = Array.isArray(extraReadOnlyDirs)
    ? extraReadOnlyDirs.map((d) => String(d || '').trim()).filter(Boolean)
    : [];
  const summary = String(title || cmdText || '').trim().slice(0, 160);

  const candidates = extractCandidatePaths([toolCall.locations, toolCall.rawInput, toolCall.title]);
  const explicitPaths = [];
  const REL_PARENT_RE = /(?:\.\.[\\/])+[^\s"'<>|;,)]*|(?:^|[\s"'=])(\.\.)(?=$|[\s"'/\\;,)])/g;
  const pushRelResolved = (str) => {
    const s = String(str || '');
    let m;
    while ((m = REL_PARENT_RE.exec(s)) !== null) {
      const rel = (m[1] || m[0]).trim();
      if (!rel) continue;
      const abs = path.resolve(baseCwd, rel);
      if (!explicitPaths.includes(abs)) explicitPaths.push(abs);
    }
    REL_PARENT_RE.lastIndex = 0;
  };
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (loc && typeof loc.path === 'string') {
        const exp = expandEnvVars(loc.path).replace(/^\\\\\?\\/, '');
        if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(exp)) explicitPaths.push(exp);
        else if (exp.includes('..')) explicitPaths.push(path.resolve(baseCwd, exp));
      }
    }
  }
  if (toolCall.rawInput && typeof toolCall.rawInput === 'object') {
    for (const key of ['path', 'file_path', 'filePath', 'target_file', 'destination', 'output']) {
      const val = toolCall.rawInput[key];
      if (typeof val === 'string') {
        const exp = expandEnvVars(val).replace(/^\\\\\?\\/, '');
        if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(exp)) explicitPaths.push(exp);
        else if (exp.includes('..')) explicitPaths.push(path.resolve(baseCwd, exp));
      }
    }
  }
  pushRelResolved(cmdText);

  // Union explicit paths + extracted command candidates so decoy locations cannot hide external targets
  const checkList = [...new Set([...explicitPaths, ...candidates])];
  const rootNorm = normPath(allowedRoot);

  for (const p of checkList) {
    if (!/^(?:[A-Za-z]:[\\/]|\\\\)/.test(p)) continue;
    const suggestedDir = path.extname(p) ? path.dirname(p) : p;
    // Block deleting the workspace root itself
    if (opType === 'destructive' && normPath(p) === rootNorm) {
      return { allowed: false, blockedPath: p, opType, summary, suggestedDir };
    }
    if (!isInsideRoot(p, allowedRoot)) {
      if (opType === 'readonly' && roDirs.some((d) => isInsideRoot(p, d))) {
        continue;
      }
      return { allowed: false, blockedPath: p, opType, summary, suggestedDir };
    }
  }
  return { allowed: true };
}

/**
 * 轻量目录变更快照，用于汇报本轮 AI 实际新增/修改了哪些文件。
 */
function snapshotDirMtimes(rootDir, maxDepth = 3, maxEntries = 600) {
  const map = new Map();
  if (!rootDir || !fs.existsSync(rootDir)) return map;
  let count = 0;

  function walk(dir, depth) {
    if (depth > maxDepth || count >= maxEntries) return;
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_e) {
      return;
    }
    for (const it of items) {
      if (count >= maxEntries) break;
      if (IGNORE_DIRS.has(it.name)) continue;
      const full = path.join(dir, it.name);
      if (it.isDirectory()) {
        walk(full, depth + 1);
      } else if (it.isFile()) {
        try {
          const st = fs.statSync(full);
          const rel = path.relative(rootDir, full);
          map.set(rel, `${st.mtimeMs}:${st.size}`);
          count += 1;
        } catch (_e) {}
      }
    }
  }

  walk(rootDir, 0);
  return map;
}

function diffSnapshots(before, after, limit = 6) {
  const changed = [];
  for (const [rel, sig] of after.entries()) {
    if (before.get(rel) !== sig) {
      changed.push(rel);
      if (changed.length >= limit) break;
    }
  }
  return changed;
}

module.exports = {
  isInsideRoot,
  realpathSafe,
  resolveRootBoundary,
  buildIsolatedEnv,
  isSafeReadOnlyWrapperCommand,
  classifyShellCommand,
  checkPermissionPayload,
  snapshotDirMtimes,
  diffSnapshots,
};
