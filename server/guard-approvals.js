'use strict';

const crypto = require('crypto');

const VALID_DECISIONS = new Set(['allow_once', 'allow_readonly_dir', 'deny']);

class GuardApprovalManager {
  constructor({ onPending = null, onResolved = null, defaultTimeoutMs = 90000 } = {}) {
    this.onPending = onPending;
    this.onResolved = onResolved;
    this.defaultTimeoutMs = Number(defaultTimeoutMs) > 0 ? Number(defaultTimeoutMs) : 90000;
    this.pending = new Map(); // id -> { info, resolve, timer }
  }

  requestApproval({
    convId,
    agentId,
    agentName,
    blockedPath,
    suggestedDir = '',
    opType = 'write',
    summary = '',
    timeoutMs = 0,
  }) {
    const id = `apr-${crypto.randomBytes(4).toString('hex')}`;
    const now = Date.now();
    const waitMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.defaultTimeoutMs;
    const info = {
      id,
      convId: String(convId || ''),
      agentId: String(agentId || ''),
      agentName: String(agentName || agentId || 'AI'),
      blockedPath: String(blockedPath || ''),
      suggestedDir: String(suggestedDir || ''),
      opType: opType === 'readonly' || opType === 'destructive' ? opType : 'write',
      summary: String(summary || '').slice(0, 180),
      createdAt: now,
      expiresAt: now + waitMs,
    };

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._finish(id, 'timeout');
      }, waitMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, { info, resolve, timer });
      if (typeof this.onPending === 'function') {
        try {
          this.onPending(info);
        } catch (_e) {}
      }
    });
  }

  _finish(id, decision) {
    const entry = this.pending.get(id);
    if (!entry) return null;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    if (typeof this.onResolved === 'function') {
      try {
        this.onResolved({ id, decision, info: entry.info });
      } catch (_e) {}
    }
    entry.resolve({ decision, info: entry.info });
    return { ok: true, decision, info: entry.info };
  }

  decide(approvalId, decision) {
    if (!VALID_DECISIONS.has(decision)) {
      return { ok: false, status: 400, error: '无效的审批动作' };
    }
    const entry = this.pending.get(approvalId);
    if (!entry) return { ok: false, status: 404, error: '该审批已过期或已处理' };
    if (decision === 'allow_readonly_dir' && entry.info.opType !== 'readonly') {
      return { ok: false, status: 400, error: '仅只读操作允许加入只读目录白名单' };
    }
    return this._finish(approvalId, decision);
  }

  cancelForAgent(convId, agentId) {
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.info.convId === convId && entry.info.agentId === agentId) {
        this._finish(id, 'cancelled');
      }
    }
  }

  cancelForConv(convId) {
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.info.convId === convId) {
        this._finish(id, 'cancelled');
      }
    }
  }

  dispose() {
    for (const id of [...this.pending.keys()]) {
      this._finish(id, 'cancelled');
    }
  }

  listPending(convId = null) {
    const out = [];
    for (const entry of this.pending.values()) {
      if (!convId || entry.info.convId === convId) {
        out.push({ ...entry.info });
      }
    }
    return out;
  }
}

module.exports = { GuardApprovalManager };
