'use strict';

const fs = require('fs');
const path = require('path');
const { realpathSafe } = require('./workspace-guard');
const { computeFileSha256_16, formatFileBytes } = require('./artifact-tracker');

const TEXT_EXTS = new Set([
  '.md', '.markdown', '.txt', '.json', '.js', '.mjs', '.cjs',
  '.ts', '.py', '.html', '.htm', '.css', '.yml', '.yaml',
  '.csv', '.xml', '.toml', '.log',
]);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const MAX_BINARY_BYTES = 50 * 1024 * 1024;
const MAX_TEXT_READ_BYTES = 2 * 1024 * 1024;

const BRIDGE_MIME = {
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

function isPathWithin(targetPath, baseDir) {
  if (!targetPath || !baseDir) return false;
  const t = path.resolve(String(targetPath)).replace(/[\\/]+$/, '').toLowerCase();
  const b = path.resolve(String(baseDir)).replace(/[\\/]+$/, '').toLowerCase();
  return Boolean(t && b && (t === b || t.startsWith(b + path.sep)));
}

function classifyBridgeKind(ext) {
  const e = String(ext || '').toLowerCase();
  if (TEXT_EXTS.has(e)) return 'text';
  if (IMAGE_EXTS.has(e)) return 'image';
  return 'binary';
}

const SENSITIVE_BASENAME_RE = /^(\.env(\..*)?|agents-config\.json|external-api\.json|hub-state\.json|sessions\.json|usage-ledger\.json|browser-config\.json|artifacts-manifest\.json|workflow-mods\.json|id_rsa(\.pub)?|id_ed25519(\.pub)?|\.npmrc|\.netrc)$/i;
const SENSITIVE_EXTS = new Set(['.pem', '.key', '.pfx', '.p12']);

function isSensitiveFilePath(absPath) {
  const base = path.basename(String(absPath || ''));
  if (SENSITIVE_BASENAME_RE.test(base)) return true;
  const ext = path.extname(base).toLowerCase();
  return SENSITIVE_EXTS.has(ext);
}

function resolveBridgeFile(conv, rawPath, { unifiedRootDir = '', dataDir = '' } = {}) {
  const input = String(rawPath || '').trim();
  if (!input) return null;
  const wsDir = (conv && conv.workspaceDir) || unifiedRootDir;
  if (!wsDir && !unifiedRootDir) return null;

  const baseDir = wsDir ? realpathSafe(wsDir) : '';
  const rootDir = unifiedRootDir ? realpathSafe(unifiedRootDir) : '';
  const realDataDir = dataDir ? realpathSafe(dataDir) : '';

  const candidate = path.isAbsolute(input)
    ? input
    : path.resolve(baseDir || rootDir, input);
  const absPath = realpathSafe(candidate);

  if ((realDataDir && isPathWithin(absPath, realDataDir)) || isSensitiveFilePath(absPath)) {
    return null;
  }

  const allowed =
    (baseDir && isPathWithin(absPath, baseDir)) ||
    (rootDir && isPathWithin(absPath, rootDir));
  if (!allowed) return null;

  let stat;
  try {
    if (!fs.existsSync(absPath)) return null;
    stat = fs.statSync(absPath);
    if (!stat.isFile()) return null;
  } catch (_e) {
    return null;
  }

  const ext = path.extname(absPath).toLowerCase();
  const kind = classifyBridgeKind(ext);
  if (stat.size > MAX_BINARY_BYTES) return null;

  let sha256_16 = '';
  try {
    sha256_16 = computeFileSha256_16(absPath);
  } catch (_e) {
    sha256_16 = '';
  }

  const relPath = baseDir && isPathWithin(absPath, baseDir)
    ? path.relative(baseDir, absPath).replace(/\\/g, '/')
    : rootDir && isPathWithin(absPath, rootDir)
    ? path.relative(rootDir, absPath).replace(/\\/g, '/')
    : path.basename(absPath);

  return {
    relPath,
    absPath,
    name: path.basename(absPath),
    ext,
    kind,
    mime: BRIDGE_MIME[ext] || 'application/octet-stream',
    isImage: kind === 'image',
    size: stat.size,
    sha256_16,
  };
}

function readBridgedTextFile(absPath, maxChars = 20000) {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > MAX_TEXT_READ_BYTES) {
      const fd = fs.openSync(absPath, 'r');
      try {
        const readLen = Math.min(stat.size, 64 * 1024);
        const buf = Buffer.allocUnsafe(readLen);
        const n = fs.readSync(fd, buf, 0, readLen, 0);
        const partial = buf.subarray(0, n).toString('utf8');
        return `${partial.slice(0, maxChars)}\n\n...(文件过大，仅截取前部内容)...`;
      } finally {
        fs.closeSync(fd);
      }
    }
    const text = fs.readFileSync(absPath, 'utf8');
    if (text.length <= maxChars) return text;
    const headLen = Math.floor(maxChars * 0.7);
    const tailLen = Math.floor(maxChars * 0.25);
    return `${text.slice(0, headLen)}\n\n...(中间已按预算截断)...\n\n${text.slice(text.length - tailLen)}`;
  } catch (_e) {
    return '';
  }
}

function buildBridgedContextForWeb(conv, { unifiedRootDir = '', dataDir = '', maxTotalChars = 18000 } = {}) {
  const bridgedList = conv && conv.collab && Array.isArray(conv.collab.bridgedFiles)
    ? conv.collab.bridgedFiles
    : [];
  if (bridgedList.length === 0) {
    return { textBlock: '', attachments: [], includedFiles: [] };
  }

  const textSections = [];
  const attachments = [];
  const includedFiles = [];
  const seenAbs = new Set();
  let remaining = maxTotalChars;

  for (const item of bridgedList) {
    if (!item) continue;
    const resolved = resolveBridgeFile(conv, item.absPath || item.relPath, { unifiedRootDir, dataDir });
    if (!resolved) continue;
    const absKey = resolved.absPath.toLowerCase();
    if (seenAbs.has(absKey)) continue;
    seenAbs.add(absKey);
    includedFiles.push(resolved);

    if (resolved.kind === 'text') {
      if (remaining <= 200) continue;
      const perFileBudget = Math.min(remaining, 10000);
      const body = readBridgedTextFile(resolved.absPath, perFileBudget);
      if (!body) continue;
      const header = `--- 文件: ${resolved.relPath} (sha256:${resolved.sha256_16 || 'unknown'} · ${formatFileBytes(resolved.size)}) ---`;
      const section = `${header}\n${body}`;
      textSections.push(section);
      remaining -= section.length;
    } else {
      attachments.push({
        name: resolved.name,
        relPath: resolved.relPath,
        absPath: resolved.absPath,
        mime: resolved.mime,
        isImage: resolved.isImage,
      });
    }
  }

  const textBlock = textSections.length > 0
    ? `【已同步给云端成员的本地文件正文】\n${textSections.join('\n\n')}`
    : '';
  return { textBlock, attachments, includedFiles };
}

module.exports = {
  classifyBridgeKind,
  isSensitiveFilePath,
  resolveBridgeFile,
  readBridgedTextFile,
  buildBridgedContextForWeb,
};
