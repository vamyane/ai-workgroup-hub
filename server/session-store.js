'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Persistent cross-restart session store for DSH, ACP, and group delivery cursors.
 * Stored atomically under <dataDir>/session-store.json (gitignored).
 */
class SessionStore {
  constructor(dataDir) {
    this.dataDir = dataDir || process.env.AI_HUB_DATA_DIR || path.join(__dirname, '..', 'data');
    this.filePath = path.join(this.dataDir, 'session-store.json');
    this.data = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && typeof parsed.entries === 'object' && parsed.entries !== null) {
          return { version: 1, entries: { ...parsed.entries } };
        }
      }
    } catch (_e) {}
    return { version: 1, entries: {} };
  }

  _save() {
    try {
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
      }
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (_e) {}
  }

  _key(convId, agentId) {
    return `${convId}::${agentId}`;
  }

  get(convId, agentId) {
    if (!convId || !agentId) return null;
    const entry = this.data.entries[this._key(convId, agentId)];
    return entry ? { ...entry } : null;
  }

  setSession(convId, agentId, { sessionId, cwd } = {}) {
    if (!convId || !agentId) return null;
    const key = this._key(convId, agentId);
    const prev = this.data.entries[key] || {
      sessionId: '',
      cwd: '',
      primed: false,
      lastSeenMsgId: '',
      updatedAt: 0,
    };
    const next = {
      ...prev,
      sessionId: sessionId !== undefined ? String(sessionId || '') : prev.sessionId,
      cwd: cwd !== undefined ? String(cwd || '') : prev.cwd,
      updatedAt: Date.now(),
    };
    this.data.entries[key] = next;
    this._save();
    return { ...next };
  }

  markDelivered(convId, agentId, { primed, lastSeenMsgId } = {}) {
    if (!convId || !agentId) return null;
    const key = this._key(convId, agentId);
    const prev = this.data.entries[key] || {
      sessionId: '',
      cwd: '',
      primed: false,
      lastSeenMsgId: '',
      updatedAt: 0,
    };
    const next = {
      ...prev,
      primed: primed !== undefined ? Boolean(primed) : prev.primed,
      lastSeenMsgId: lastSeenMsgId !== undefined ? String(lastSeenMsgId || '') : prev.lastSeenMsgId,
      updatedAt: Date.now(),
    };
    this.data.entries[key] = next;
    this._save();
    return { ...next };
  }

  clearEntry(convId, agentId) {
    if (!convId || !agentId) return;
    const key = this._key(convId, agentId);
    if (key in this.data.entries) {
      delete this.data.entries[key];
      this._save();
    }
  }

  clearSessionId(convId, agentId) {
    if (!convId || !agentId) return;
    const key = this._key(convId, agentId);
    if (key in this.data.entries) {
      this.data.entries[key] = {
        ...this.data.entries[key],
        sessionId: '',
        primed: false,
        updatedAt: Date.now(),
      };
      this._save();
    }
  }

  clearConversation(convId) {
    if (!convId) return;
    const prefix = `${convId}::`;
    let changed = false;
    for (const key of Object.keys(this.data.entries)) {
      if (key.startsWith(prefix)) {
        delete this.data.entries[key];
        changed = true;
      }
    }
    if (changed) this._save();
  }

  clearAgent(agentId) {
    if (!agentId) return;
    const suffix = `::${agentId}`;
    let changed = false;
    for (const key of Object.keys(this.data.entries)) {
      if (key.endsWith(suffix)) {
        delete this.data.entries[key];
        changed = true;
      }
    }
    if (changed) this._save();
  }

  clearAllPrimed() {
    let changed = false;
    for (const key of Object.keys(this.data.entries)) {
      this.data.entries[key] = {
        ...this.data.entries[key],
        primed: false,
        lastSeenMsgId: '',
        updatedAt: Date.now(),
      };
      changed = true;
    }
    if (changed) this._save();
  }
}

module.exports = { SessionStore };
