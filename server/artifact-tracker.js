'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TEXT_ARCHIVE_EXTS = new Set([
  '.md', '.txt', '.json', '.html', '.htm', '.js', '.mjs', '.cjs',
  '.ts', '.py', '.css', '.yml', '.yaml', '.csv', '.xml', '.toml', '.log',
]);
const MAX_HASH_BYTES = 150 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024;

function computeFileSha256_16(absPath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(absPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const read = fs.readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      hash.update(buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex').slice(0, 16);
}

function formatFileBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function normalizeRelKey(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
}

function shouldSkipRelPath(relPath) {
  const norm = normalizeRelKey(relPath);
  if (!norm) return true;
  const parts = norm.split('/');
  return parts.some((p) => p === '_history' || p === '.tmp' || p === '.attachments' || p === 'node_modules' || p === '.git');
}

class ArtifactTracker {
  constructor(dataDir) {
    this.dataDir = dataDir || process.env.AI_HUB_DATA_DIR || path.join(__dirname, '..', 'data');
    this.manifestFile = path.join(this.dataDir, 'artifacts-manifest.json');
    this.data = this._load();
    this._lastContentCache = new Map(); // `${convId}::${key}` -> { sha256_16, buf }
  }

  _load() {
    try {
      if (fs.existsSync(this.manifestFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.manifestFile, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.byConv) {
          return parsed;
        }
      }
    } catch (_e) {}
    return { version: 1, byConv: {} };
  }

  _save() {
    try {
      if (!fs.existsSync(this.dataDir)) fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.manifestFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.manifestFile);
    } catch (err) {
      console.error('[artifact-tracker] save failed:', err && err.message ? err.message : err);
    }
  }

  _setCachedContent(cacheKey, sha256_16, buf) {
    if (!cacheKey || !sha256_16 || !Buffer.isBuffer(buf) || buf.length > MAX_ARCHIVE_BYTES) return;
    if (this._lastContentCache.has(cacheKey)) this._lastContentCache.delete(cacheKey);
    this._lastContentCache.set(cacheKey, { sha256_16, buf });
    while (this._lastContentCache.size > 24) {
      const oldest = this._lastContentCache.keys().next().value;
      this._lastContentCache.delete(oldest);
    }
  }

  capturePreTurnSnapshots(allowedRoot, beforeSnap) {
    const out = new Map();
    if (!allowedRoot || !beforeSnap || typeof beforeSnap.keys !== 'function') return out;
    const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
    let total = 0;
    for (const rawRel of beforeSnap.keys()) {
      const relClean = String(rawRel || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
      if (!relClean || shouldSkipRelPath(relClean)) continue;
      const ext = path.extname(relClean).toLowerCase();
      if (!TEXT_ARCHIVE_EXTS.has(ext)) continue;
      const absPath = path.resolve(allowedRoot, relClean);
      try {
        const st = fs.statSync(absPath);
        if (!st.isFile() || st.size > MAX_ARCHIVE_BYTES || total + st.size > MAX_TOTAL_BYTES) continue;
        const buf = fs.readFileSync(absPath);
        const sha256_16 = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
        total += buf.length;
        out.set(normalizeRelKey(relClean), { relPath: relClean, buf, sha256_16, size: st.size });
      } catch (_e) {}
    }
    return out;
  }

  _writeHistoryBuffer(allowedRoot, relPath, version, sha256_16, buf) {
    try {
      if (!Buffer.isBuffer(buf) || buf.length > MAX_ARCHIVE_BYTES || !sha256_16) return '';
      const ext = path.extname(relPath).toLowerCase();
      if (!TEXT_ARCHIVE_EXTS.has(ext)) return '';
      const baseName = path.basename(relPath, ext).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_').slice(0, 48);
      const historyDir = path.join(allowedRoot, '_history');
      if (!fs.existsSync(historyDir)) fs.mkdirSync(historyDir, { recursive: true });
      const archivePath = path.join(historyDir, `${baseName}_v${version}_${sha256_16}${ext}`);
      if (!fs.existsSync(archivePath)) {
        fs.writeFileSync(archivePath, buf);
      }
      return archivePath;
    } catch (_e) {
      return '';
    }
  }

  recordChangedFiles(convId, allowedRoot, relPaths, agent, preTurnSnapshots = null) {
    const recorded = [];
    const updatedEvents = [];
    if (!convId || !allowedRoot || !Array.isArray(relPaths) || relPaths.length === 0) {
      return { recorded, updatedEvents };
    }

    if (!this.data.byConv[convId]) this.data.byConv[convId] = {};
    const bucket = this.data.byConv[convId];
    let dirty = false;

    for (const rawRel of relPaths) {
      const relClean = String(rawRel || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
      if (!relClean || shouldSkipRelPath(relClean)) continue;
      const absPath = path.resolve(allowedRoot, relClean);
      let stat;
      try {
        if (!fs.existsSync(absPath)) continue;
        stat = fs.statSync(absPath);
        if (!stat.isFile() || stat.size > MAX_HASH_BYTES) continue;
      } catch (_e) {
        continue;
      }

      const ext = path.extname(relClean).toLowerCase();
      let newBuf = null;
      let sha256_16 = '';
      try {
        if (TEXT_ARCHIVE_EXTS.has(ext) && stat.size <= MAX_ARCHIVE_BYTES) {
          newBuf = fs.readFileSync(absPath);
          sha256_16 = crypto.createHash('sha256').update(newBuf).digest('hex').slice(0, 16);
        } else {
          sha256_16 = computeFileSha256_16(absPath);
        }
      } catch (_e) {
        continue;
      }

      const key = normalizeRelKey(relClean);
      const cacheKey = `${convId}::${key}`;
      const prev = bucket[key] || null;
      const preSnap = preTurnSnapshots && typeof preTurnSnapshots.get === 'function' ? preTurnSnapshots.get(key) : null;
      const now = Date.now();
      const agentId = (agent && agent.id) || '';
      const agentName = (agent && agent.name) || agentId || 'AI';

      if (prev && prev.sha256_16 === sha256_16 && prev.size === stat.size) {
        if (newBuf) this._setCachedContent(cacheKey, sha256_16, newBuf);
        recorded.push({
          relPath: prev.relPath,
          absPath,
          name: path.basename(prev.relPath),
          size: stat.size,
          sha256_16,
          version: prev.version,
          prevSha256_16: '',
          status: prev.status === 'approved' ? 'approved' : 'ready',
          approvedAt: Number(prev.approvedAt) || 0,
          updated: false,
          agentId: prev.agentId || agentId,
          agentName: prev.agentName || agentName,
          updatedAt: prev.updatedAt || now,
        });
        continue;
      }

      let version = 1;
      let prevSha256_16 = '';
      let isUpdate = false;
      let history = [];

      if (!prev && preSnap && preSnap.sha256_16 && preSnap.sha256_16 !== sha256_16) {
        // Case 2: Overwrote a pre-existing untracked file — archive the OLD bytes as v1
        const oldArchive = this._writeHistoryBuffer(allowedRoot, relClean, 1, preSnap.sha256_16, preSnap.buf);
        version = 2;
        prevSha256_16 = preSnap.sha256_16;
        isUpdate = true;
        history = [
          { version: 1, sha256_16: preSnap.sha256_16, size: preSnap.size, updatedAt: now, archivePath: oldArchive },
          { version: 2, sha256_16, size: stat.size, updatedAt: now, archivePath: '' },
        ];
      } else if (prev) {
        // Case 3: Overwrote a tracked file — archive ONLY the superseded old version
        history = Array.isArray(prev.history) ? prev.history.map((h) => ({ ...h })) : [];
        let oldBuf = null;
        if (preSnap && preSnap.sha256_16 === prev.sha256_16) {
          oldBuf = preSnap.buf;
        } else {
          const cached = this._lastContentCache.get(cacheKey);
          if (cached && cached.sha256_16 === prev.sha256_16) oldBuf = cached.buf;
        }
        if (oldBuf) {
          const oldArchive = this._writeHistoryBuffer(allowedRoot, relClean, prev.version, prev.sha256_16, oldBuf);
          const lastHist = history.find((h) => h.version === prev.version && h.sha256_16 === prev.sha256_16);
          if (lastHist && oldArchive) lastHist.archivePath = oldArchive;
        }
        version = (Number(prev.version) || 1) + 1;
        prevSha256_16 = prev.sha256_16 || '';
        isUpdate = true;
        history.push({ version, sha256_16, size: stat.size, updatedAt: now, archivePath: '' });
      } else {
        // Case 1: Brand-new file — live file is v1; do NOT duplicate it into _history
        version = 1;
        prevSha256_16 = '';
        isUpdate = false;
        history = [{ version: 1, sha256_16, size: stat.size, updatedAt: now, archivePath: '' }];
      }

      if (history.length > 20) history.splice(0, history.length - 20);
      if (newBuf) this._setCachedContent(cacheKey, sha256_16, newBuf);

      bucket[key] = {
        relPath: relClean,
        absPath,
        name: path.basename(relClean),
        size: stat.size,
        sha256_16,
        version,
        status: 'ready',
        approvedAt: 0,
        agentId,
        agentName,
        updatedAt: now,
        history,
      };
      dirty = true;

      const entry = {
        relPath: relClean,
        absPath,
        name: path.basename(relClean),
        size: stat.size,
        sha256_16,
        version,
        prevSha256_16,
        status: 'ready',
        approvedAt: 0,
        updated: isUpdate,
        agentId,
        agentName,
        updatedAt: now,
      };
      recorded.push(entry);
      if (isUpdate) updatedEvents.push(entry);
    }

    if (dirty) this._save();
    return { recorded, updatedEvents };
  }

  getLatestArtifact(convId, relPath) {
    const bucket = this.data.byConv[convId];
    if (!bucket || typeof bucket !== 'object') return null;
    const key = normalizeRelKey(relPath);
    const entry = bucket[key] || Object.values(bucket).find((v) => v && v.absPath && normalizeRelKey(v.absPath) === key);
    if (!entry) return null;
    const { history, ...rest } = entry;
    return rest;
  }

  approveArtifact(convId, relPath, sha256_16 = '') {
    const bucket = this.data.byConv[convId];
    if (!bucket || typeof bucket !== 'object') return null;
    const key = normalizeRelKey(relPath);
    const entry = bucket[key] || Object.values(bucket).find((v) => v && v.absPath && normalizeRelKey(v.absPath) === key);
    if (!entry) return null;
    // Strict latest-only hash check: historical hashes MUST NOT approve the current version
    if (sha256_16) {
      const targetHash = String(sha256_16).trim().toLowerCase();
      if (String(entry.sha256_16 || '').toLowerCase() !== targetHash) return null;
    }
    if (entry.absPath) {
      if (!fs.existsSync(entry.absPath)) return null;
      let liveHash = '';
      try {
        liveHash = computeFileSha256_16(entry.absPath);
      } catch (_e) {
        return null;
      }
      if (!liveHash || liveHash.toLowerCase() !== String(entry.sha256_16 || '').toLowerCase()) {
        return null;
      }
    }
    entry.status = 'approved';
    entry.approvedAt = Date.now();
    this._save();
    const { history, ...rest } = entry;
    return rest;
  }

  getLatestArtifacts(convId, limit = 10) {
    const bucket = this.data.byConv[convId];
    if (!bucket || typeof bucket !== 'object') return [];
    const lim = Math.max(1, Math.min(50, Number(limit) || 10));
    return Object.values(bucket)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, lim)
      .map(({ history, ...rest }) => rest);
  }
}

module.exports = { ArtifactTracker, computeFileSha256_16, formatFileBytes };
