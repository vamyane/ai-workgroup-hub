'use strict';

const crypto = require('crypto');

const MAX_CHARTER_CHARS = 2000;
const MAX_DECISIONS = 50;
const MAX_TASKS = 80;
const MAX_BRIDGED_FILES = 12;

const TASK_STATUSES = new Set(['open', 'claimed', 'reviewing', 'done', 'cancelled']);
const TASK_STATUS_LABELS = {
  open: '待认领',
  claimed: '进行中',
  reviewing: '复核中',
  done: '已完成',
  cancelled: '已取消',
};

function ensureCollab(conv) {
  if (!conv) return { charter: '', decisions: [], tasks: [], bridgedFiles: [], summarizerId: '' };
  if (!conv.collab || typeof conv.collab !== 'object') {
    conv.collab = { charter: '', decisions: [], tasks: [], bridgedFiles: [], summarizerId: '' };
  }
  if (typeof conv.collab.charter !== 'string') conv.collab.charter = '';
  if (!Array.isArray(conv.collab.decisions)) conv.collab.decisions = [];
  if (!Array.isArray(conv.collab.tasks)) conv.collab.tasks = [];
  if (!Array.isArray(conv.collab.bridgedFiles)) conv.collab.bridgedFiles = [];
  if (typeof conv.collab.summarizerId !== 'string') conv.collab.summarizerId = '';
  return conv.collab;
}

function setCharter(conv, text) {
  const collab = ensureCollab(conv);
  collab.charter = String(text || '').trim().slice(0, MAX_CHARTER_CHARS);
  conv.updatedAt = Date.now();
  return collab;
}

function addDecision(conv, { text, sourceMsgId = '' } = {}) {
  const collab = ensureCollab(conv);
  const clean = String(text || '').trim().slice(0, 600);
  if (!clean) throw new Error('拍板内容不能为空');
  const dec = {
    id: `dec-${crypto.randomBytes(4).toString('hex')}`,
    text: clean,
    sourceMsgId: String(sourceMsgId || '').trim(),
    status: 'active',
    createdAt: Date.now(),
    withdrawnAt: 0,
  };
  collab.decisions.push(dec);
  if (collab.decisions.length > MAX_DECISIONS) {
    collab.decisions.splice(0, collab.decisions.length - MAX_DECISIONS);
  }
  conv.updatedAt = Date.now();
  return dec;
}

function updateDecisionStatus(conv, decId, status) {
  const collab = ensureCollab(conv);
  const dec = collab.decisions.find((d) => d.id === decId);
  if (!dec) return null;
  if (status === 'withdrawn') {
    dec.status = 'withdrawn';
    dec.withdrawnAt = Date.now();
  } else {
    dec.status = 'active';
    dec.withdrawnAt = 0;
  }
  conv.updatedAt = Date.now();
  return dec;
}

function deleteDecision(conv, decId) {
  const collab = ensureCollab(conv);
  const idx = collab.decisions.findIndex((d) => d.id === decId);
  if (idx === -1) return false;
  collab.decisions.splice(idx, 1);
  conv.updatedAt = Date.now();
  return true;
}

function createTask(conv, { title, goal = '', artifactPath = '', acceptance = '', ownerId = '', ownerName = '' } = {}) {
  const collab = ensureCollab(conv);
  const cleanTitle = String(title || '').trim().slice(0, 120);
  if (!cleanTitle) throw new Error('任务标题不能为空');
  const now = Date.now();
  const cleanOwnerId = String(ownerId || '').trim();
  const cleanOwnerName = cleanOwnerId ? String(ownerName || cleanOwnerId).trim().slice(0, 60) : '';
  const task = {
    id: `tsk-${crypto.randomBytes(4).toString('hex')}`,
    title: cleanTitle,
    goal: String(goal || '').trim().slice(0, 400),
    artifactPath: String(artifactPath || '').trim().slice(0, 260),
    acceptance: String(acceptance || '').trim().slice(0, 300),
    ownerId: cleanOwnerId,
    ownerName: cleanOwnerName,
    status: cleanOwnerId ? 'claimed' : 'open',
    createdAt: now,
    updatedAt: now,
  };
  collab.tasks.push(task);
  if (collab.tasks.length > MAX_TASKS) {
    collab.tasks.splice(0, collab.tasks.length - MAX_TASKS);
  }
  conv.updatedAt = now;
  return task;
}

function claimTask(conv, taskId, { ownerId, ownerName, force = false } = {}) {
  const collab = ensureCollab(conv);
  const task = collab.tasks.find((t) => t.id === taskId);
  if (!task) return { ok: false, error: '未找到该任务卡', task: null };
  const cleanOwnerId = String(ownerId || '').trim();
  if (!cleanOwnerId) return { ok: false, error: '认领人不能为空', task };
  const cleanOwnerName = String(ownerName || cleanOwnerId).trim().slice(0, 60);

  if (
    !force &&
    task.ownerId &&
    task.ownerId !== cleanOwnerId &&
    (task.status === 'claimed' || task.status === 'reviewing')
  ) {
    return {
      ok: false,
      error: `该任务已被「${task.ownerName || task.ownerId}」认领，请勿重复作业；如需复核请切换状态或请群主改派。`,
      task,
    };
  }
  task.ownerId = cleanOwnerId;
  task.ownerName = cleanOwnerName;
  task.status = 'claimed';
  task.updatedAt = Date.now();
  conv.updatedAt = task.updatedAt;
  return { ok: true, task };
}

function updateTask(conv, taskId, patch = {}) {
  const collab = ensureCollab(conv);
  const task = collab.tasks.find((t) => t.id === taskId);
  if (!task) return null;
  if (patch.title !== undefined) {
    const t = String(patch.title || '').trim().slice(0, 120);
    if (t) task.title = t;
  }
  if (patch.goal !== undefined) task.goal = String(patch.goal || '').trim().slice(0, 400);
  if (patch.artifactPath !== undefined) task.artifactPath = String(patch.artifactPath || '').trim().slice(0, 260);
  if (patch.acceptance !== undefined) task.acceptance = String(patch.acceptance || '').trim().slice(0, 300);
  if (patch.ownerId !== undefined) {
    task.ownerId = String(patch.ownerId || '').trim();
    task.ownerName = task.ownerId ? String(patch.ownerName || task.ownerId).trim().slice(0, 60) : '';
  } else if (patch.ownerName !== undefined && task.ownerId) {
    task.ownerName = String(patch.ownerName || '').trim().slice(0, 60);
  }
  if (patch.status !== undefined && TASK_STATUSES.has(patch.status)) {
    task.status = patch.status;
    if (patch.status === 'open') {
      task.ownerId = '';
      task.ownerName = '';
    }
  }
  task.updatedAt = Date.now();
  conv.updatedAt = task.updatedAt;
  return task;
}

function deleteTask(conv, taskId) {
  const collab = ensureCollab(conv);
  const idx = collab.tasks.findIndex((t) => t.id === taskId);
  if (idx === -1) return false;
  collab.tasks.splice(idx, 1);
  conv.updatedAt = Date.now();
  return true;
}

function setSummarizer(conv, agentId) {
  const collab = ensureCollab(conv);
  const clean = String(agentId || '').trim();
  if (clean && Array.isArray(conv.members) && !conv.members.includes(clean)) {
    collab.summarizerId = '';
  } else {
    collab.summarizerId = clean;
  }
  conv.updatedAt = Date.now();
  return collab.summarizerId;
}

function addBridgedFile(conv, entry) {
  const collab = ensureCollab(conv);
  if (!entry || (!entry.absPath && !entry.relPath)) throw new Error('无效的桥接文件');
  const normAbs = String(entry.absPath || '').toLowerCase();
  const normRel = String(entry.relPath || '').replace(/\\/g, '/').toLowerCase();
  const existing = collab.bridgedFiles.find(
    (f) =>
      (normAbs && String(f.absPath || '').toLowerCase() === normAbs) ||
      (normRel && String(f.relPath || '').replace(/\\/g, '/').toLowerCase() === normRel)
  );
  const now = Date.now();
  if (existing) {
    existing.relPath = entry.relPath || existing.relPath;
    existing.absPath = entry.absPath || existing.absPath;
    existing.name = entry.name || existing.name;
    existing.kind = entry.kind || existing.kind;
    existing.sha256_16 = entry.sha256_16 || existing.sha256_16;
    existing.size = entry.size !== undefined ? entry.size : existing.size;
    existing.addedAt = now;
    conv.updatedAt = now;
    return existing;
  }
  const item = {
    id: `brg-${crypto.randomBytes(4).toString('hex')}`,
    relPath: entry.relPath || entry.name || '',
    absPath: entry.absPath || '',
    name: entry.name || entry.relPath || '',
    kind: entry.kind || 'text',
    sha256_16: entry.sha256_16 || '',
    size: Number(entry.size) || 0,
    addedAt: now,
  };
  collab.bridgedFiles.push(item);
  if (collab.bridgedFiles.length > MAX_BRIDGED_FILES) {
    collab.bridgedFiles.splice(0, collab.bridgedFiles.length - MAX_BRIDGED_FILES);
  }
  conv.updatedAt = now;
  return item;
}

function removeBridgedFile(conv, fileId) {
  const collab = ensureCollab(conv);
  const idx = collab.bridgedFiles.findIndex((f) => f.id === fileId);
  if (idx === -1) return false;
  collab.bridgedFiles.splice(idx, 1);
  conv.updatedAt = Date.now();
  return true;
}

function buildCollabInjectionBlock(conv, { isWebAgent = false } = {}) {
  if (!conv || !conv.collab) return '';
  const collab = conv.collab;
  const maxChars = isWebAgent ? 1500 : 2400;
  const rawSections = [];

  if (collab.charter && collab.charter.trim()) {
    rawSections.push({
      key: 'charter',
      header: '【群公约（始终生效）】',
      body: collab.charter.trim(),
    });
  }

  const decisions = Array.isArray(collab.decisions) ? collab.decisions : [];
  const activeDecs = decisions.filter((d) => d && d.status !== 'withdrawn' && d.text);
  const withdrawnDecs = decisions
    .filter((d) => d && d.status === 'withdrawn' && d.text)
    .sort((a, b) => (b.withdrawnAt || 0) - (a.withdrawnAt || 0))
    .slice(0, 5);

  if (activeDecs.length > 0 || withdrawnDecs.length > 0) {
    const lines = [];
    for (const d of activeDecs.slice(-15)) {
      lines.push(`- ${d.text}`);
    }
    for (const d of withdrawnDecs) {
      lines.push(`- [已撤回/作废] ${d.text}`);
    }
    rawSections.push({
      key: 'decisions',
      header: '【已拍板结论（必须遵守）】',
      body: lines.join('\n'),
    });
  }

  const tasks = (Array.isArray(collab.tasks) ? collab.tasks : []).filter(
    (t) => t && t.status !== 'cancelled' && t.status !== 'done' && t.title
  );
  if (tasks.length > 0) {
    const tLines = tasks.slice(-12).map((t) => {
      const label = TASK_STATUS_LABELS[t.status] || t.status;
      const parts = [`- [#${t.id}][${label}] ${t.title}`];
      if (t.ownerName || t.ownerId) parts.push(`负责人: ${t.ownerName || t.ownerId}`);
      if (t.artifactPath) parts.push(`产物: ${t.artifactPath}`);
      return parts.join(' | ');
    });
    rawSections.push({
      key: 'tasks',
      header: '【当前任务卡】',
      body: tLines.join('\n'),
    });
  }

  const present = rawSections.filter((s) => s.body && s.body.trim());
  if (present.length === 0) return '';

  const joined = present.map((s) => `${s.header}\n${s.body}`).join('\n\n');
  if (joined.length <= maxChars) return joined;

  // Over-budget path: per-section quota so a long charter never wipes out pinned decisions or active tasks
  const overhead =
    present.reduce((sum, s) => sum + s.header.length + 1, 0) + (present.length - 1) * 2;
  const availableBody = Math.max(120, maxChars - overhead);
  const priorityOrder = ['decisions', 'charter', 'tasks'];
  const baseQuota = isWebAgent
    ? { decisions: 580, charter: 460, tasks: 340 }
    : { decisions: 950, charter: 780, tasks: 550 };

  const byKey = new Map(present.map((s) => [s.key, s]));
  const alloc = {};
  let used = 0;
  for (const key of priorityOrder) {
    const sec = byKey.get(key);
    if (!sec) continue;
    alloc[key] = Math.min(sec.body.length, baseQuota[key]);
    used += alloc[key];
  }
  let remaining = availableBody - used;
  if (remaining > 0) {
    let progressed = true;
    while (remaining > 0 && progressed) {
      progressed = false;
      for (const key of priorityOrder) {
        const sec = byKey.get(key);
        if (!sec) continue;
        const need = sec.body.length - alloc[key];
        if (need > 0 && remaining > 0) {
          const add = Math.min(remaining, need);
          alloc[key] += add;
          remaining -= add;
          progressed = true;
        }
      }
    }
  } else if (remaining < 0) {
    for (const key of ['tasks', 'charter', 'decisions']) {
      const sec = byKey.get(key);
      if (!sec || remaining >= 0) continue;
      const canTrim = Math.max(0, alloc[key] - 80);
      const trim = Math.min(canTrim, -remaining);
      alloc[key] -= trim;
      remaining += trim;
    }
  }

  return present
    .map((s) => {
      const limit = alloc[s.key];
      const body =
        s.body.length > limit
          ? `${s.body.slice(0, Math.max(1, limit - 12))}\n…（已按分段预算截断）`
          : s.body;
      return `${s.header}\n${body}`;
    })
    .join('\n\n');
}

module.exports = {
  TASK_STATUS_LABELS,
  ensureCollab,
  setCharter,
  addDecision,
  updateDecisionStatus,
  deleteDecision,
  createTask,
  claimTask,
  updateTask,
  deleteTask,
  setSummarizer,
  addBridgedFile,
  removeBridgedFile,
  buildCollabInjectionBlock,
};
