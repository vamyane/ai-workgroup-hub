'use strict';

const fs = require('fs');
const path = require('path');

const IGNORE_DIRS = new Set(['.git', 'node_modules', '.tmp', '__pycache__', '.venv', 'dist']);

function normPath(p) {
  if (!p) return '';
  try {
    return path.resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase();
  } catch (_e) {
    return String(p).toLowerCase();
  }
}

function isInsideRoot(targetPath, rootDir) {
  const t = normPath(targetPath);
  const r = normPath(rootDir);
  if (!t || !r) return true;
  return t === r || t.startsWith(r + path.sep);
}

/**
 * 如果当前对话目录位于用户指定的统一 AI 根目录下（如 D:\AI\豆包 位于 D:\AI 下），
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

const WIN_PATH_RE = /[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n'"]+(?:\\|$))+/g;
const WRITE_HINT_RE = /\b(write|edit|delete|remove|unlink|mkdir|rmdir|move|rename|copy|create|save|patch|replace|shell|bash|powershell|cmd)\b|写|删|改|移动|创建|覆盖/i;

function extractCandidatePaths(obj, out = []) {
  if (!obj) return out;
  if (typeof obj === 'string') {
    const matches = obj.match(WIN_PATH_RE);
    if (matches) {
      for (const m of matches) {
        const cleaned = m.replace(/[.,;)\]}>]+$/, '').trim();
        if (cleaned.length >= 4 && !out.includes(cleaned)) out.push(cleaned);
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
        if (typeof v === 'string' && /^[A-Za-z]:\\/.test(v)) out.push(v);
        else extractCandidatePaths(v, out);
      } else {
        extractCandidatePaths(v, out);
      }
    }
  }
  return out;
}

const READ_ONLY_KIND_RE = /^(read|search|list|find|fetch|think|grep|glob|view)$/i;
const READ_ONLY_TITLE_RE = /\b(read|view|list|search|find|grep|glob|stat|inspect|show|get|fetch|cat|dir)\b|读取|查看|搜索|查找|浏览|列出/i;

/**
 * 在 ACP session/request_permission 阶段拦截指向允许根目录之外的写/删/命令修改路径。
 * 只读查询操作（read/search/list/find 等）始终放行，避免误拦导致 AI 静默中断。
 */
function checkPermissionPayload(params, allowedRoot) {
  if (!params || !allowedRoot) return { allowed: true };
  const toolCall = params.toolCall || {};
  const kind = String(toolCall.kind || '').trim();
  const title = String(toolCall.title || '').trim();
  const label = `${kind} ${title}`;

  // Explicitly allow pure read-only operations
  if (READ_ONLY_KIND_RE.test(kind)) return { allowed: true };
  const isWriteLike = WRITE_HINT_RE.test(label);
  if (!isWriteLike && READ_ONLY_TITLE_RE.test(title)) return { allowed: true };
  if (!isWriteLike) return { allowed: true };

  const candidates = extractCandidatePaths([toolCall.locations, toolCall.rawInput, toolCall.title]);
  // Allow system binaries and user-home read-only caches if not in explicit locations
  const explicitPaths = [];
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (loc && typeof loc.path === 'string') explicitPaths.push(loc.path);
    }
  }
  if (toolCall.rawInput && typeof toolCall.rawInput === 'object') {
    for (const key of ['path', 'file_path', 'filePath', 'target_file', 'destination', 'output']) {
      const val = toolCall.rawInput[key];
      if (typeof val === 'string' && /^[A-Za-z]:\\/.test(val)) explicitPaths.push(val);
    }
  }

  const checkList = explicitPaths.length > 0 ? explicitPaths : candidates;
  const sysIgnore = [
    process.env.WINDIR || 'C:\\Windows',
    'C:\\Program Files',
    'C:\\Program Files (x86)',
  ].map(normPath);

  for (const p of checkList) {
    if (!/^[A-Za-z]:\\/.test(p)) continue;
    const np = normPath(p);
    if (sysIgnore.some((s) => s && (np === s || np.startsWith(s + path.sep)))) continue;
    if (!isInsideRoot(p, allowedRoot)) {
      return { allowed: false, blockedPath: p };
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
  resolveRootBoundary,
  buildIsolatedEnv,
  checkPermissionPayload,
  snapshotDirMtimes,
  diffSnapshots,
};
