'use strict';

const fs = require('fs');
const path = require('path');
const { resolveRootBoundary, snapshotDirMtimes, diffSnapshots } = require('./workspace-guard');
const { normalizeMaxHops } = require('./store');
const { formatFileBytes } = require('./artifact-tracker');
const {
  ensureCollab,
  claimTask,
  updateTask,
  addBridgedFile,
  buildCollabInjectionBlock,
  TASK_STATUS_LABELS,
} = require('./collab-board');
const { resolveBridgeFile, buildBridgedContextForWeb } = require('./context-bridge');

const MAX_QUEUE_PER_AGENT = 5;

function formatTimeHms(ts) {
  try {
    const d = new Date(ts || Date.now());
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch (_e) {
    return '';
  }
}

function isInsideDirPath(filePath, dirPath) {
  try {
    const resolvedDir = path.resolve(dirPath);
    const resolvedFile = path.resolve(filePath);
    const rel = path.relative(resolvedDir, resolvedFile);
    return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch (_e) {
    return false;
  }
}

function sanitizeIncomingAttachments(conv, unifiedRootDir, rawAtts) {
  const list = Array.isArray(rawAtts) ? rawAtts : [];
  if (!list.length) return [];
  const baseDir = (conv && conv.workspaceDir) || unifiedRootDir || '';
  if (!baseDir) {
    return list.map(({ absPath, ...rest }) => rest);
  }
  const attDir = path.join(baseDir, '.attachments');
  let realAttDir = path.resolve(attDir);
  try {
    if (fs.existsSync(attDir)) realAttDir = fs.realpathSync(attDir);
  } catch (_e) {}

  return list
    .map((att) => {
      if (!att || typeof att !== 'object') return null;
      if (!att.absPath) return { ...att };
      const candidate = path.resolve(String(att.absPath));
      let ok = isInsideDirPath(candidate, attDir);
      if (ok && fs.existsSync(candidate)) {
        try {
          const realFile = fs.realpathSync(candidate);
          ok = isInsideDirPath(realFile, realAttDir);
        } catch (_e) {
          ok = false;
        }
      }
      if (!ok) {
        const { absPath, ...rest } = att;
        return rest;
      }
      return { ...att, absPath: candidate };
    })
    .filter(Boolean);
}

class GroupRouter {
  constructor({ agents, store, pool, usageLedger, sessionStore, artifactTracker, broadcast }) {
    this.agents = agents;
    this.agentsMap = new Map(agents.map((a) => [a.id, a]));
    this.store = store;
    this.pool = pool;
    this.usageLedger = usageLedger || null;
    this.sessionStore = sessionStore || null;
    this.artifactTracker = artifactTracker || null;
    this.broadcast = broadcast;
    this.convRuns = new Map(); // convId -> Set<runState>
    this.agentSlots = new Map(); // `${convId}::${agentId}` -> { busy, runState, turnToken, queue }
    this.activeBubbles = new Map(); // `${convId}::${agentId}` -> bubbleId
    this._runSeq = 0;
    this.primedSessions = new Set();
    this.lastSeenMsgIds = new Map(); // `${convId}::${agentId}` -> Set of seen message ids
    this.mcpPostedThisTurn = new Map(); // `${convId}::${agentId}` -> [{ id, text }]
  }

  _getCurrentTopicMessages(conv, excludeIds = null) {
    const msgs = conv.messages || [];
    let startIdx = 0;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i] && msgs[i].role === 'topic_divider') {
        startIdx = i + 1;
        break;
      }
    }
    return msgs.slice(startIdx).filter((m) => {
      if (!m || m.role === 'system' || m.role === 'topic_divider') return false;
      if (m.status === 'streaming' || m.status === 'error') return false;
      if (!m.text || !m.text.trim()) return false;
      if (excludeIds && excludeIds.has(m.id)) return false;
      return true;
    });
  }

  _markSeen(conv, agentId, msgIds = null) {
    const key = `${conv.id}::${agentId}`;
    let set = this.lastSeenMsgIds.get(key);
    if (!set) {
      set = new Set();
      this.lastSeenMsgIds.set(key, set);
    }
    let lastId = '';
    if (Array.isArray(msgIds)) {
      for (const id of msgIds) {
        if (id) {
          set.add(id);
          lastId = id;
        }
      }
    } else {
      for (const m of conv.messages || []) {
        if (m && m.id && m.status !== 'streaming' && m.status !== 'error') {
          set.add(m.id);
          lastId = m.id;
        }
      }
    }
    if (this.sessionStore && typeof this.sessionStore.markDelivered === 'function') {
      const prev = this.sessionStore.get(conv.id, agentId);
      const effectiveLastId = lastId || (prev && prev.lastSeenMsgId) || '';
      this.sessionStore.markDelivered(conv.id, agentId, {
        primed: true,
        lastSeenMsgId: effectiveLastId,
      });
    }
  }

  _getUnseenMessages(conv, agentId, hasPriorContext = true, excludeIds = null) {
    const key = `${conv.id}::${agentId}`;
    const valid = this._getCurrentTopicMessages(conv, excludeIds);
    if (!hasPriorContext) return valid.slice(-12);

    const seen = this.lastSeenMsgIds.get(key);
    if (seen && seen.size > 0) {
      return valid.filter((m) => !seen.has(m.id));
    }

    const saved =
      this.sessionStore && typeof this.sessionStore.get === 'function'
        ? this.sessionStore.get(conv.id, agentId)
        : null;
    if (saved && saved.lastSeenMsgId) {
      const idx = valid.findIndex((m) => m.id === saved.lastSeenMsgId);
      if (idx !== -1) return valid.slice(idx + 1);
      return valid.slice(-6);
    }
    return valid.slice(-10);
  }

  _buildOpenAiHistory(conv, isGroup, agent, excludeIds = null) {
    const valid = this._getCurrentTopicMessages(conv, excludeIds);
    // Exclude the latest triggering user message; openai-runner appends current userContent + attachments
    const lastIdx = valid.length - 1;
    const prior = lastIdx >= 0 && valid[lastIdx].role === 'user' ? valid.slice(0, lastIdx) : valid;
    const slice = prior.slice(-14);
    const out = [];
    let totalChars = 0;
    for (let i = slice.length - 1; i >= 0; i--) {
      const m = slice[i];
      const text = String(m.text || '').trim().slice(0, 2000);
      if (!text) continue;
      if (totalChars + text.length > 14000 && out.length > 0) break;
      totalChars += text.length;
      if (isGroup) {
        const isSelf = m.role === 'agent' && m.agentId === agent.id;
        const speaker = m.role === 'user' ? '用户' : m.senderName || m.agentId || 'AI';
        out.unshift({ role: isSelf ? 'assistant' : 'user', content: isSelf ? text : `${speaker}：${text}` });
      } else {
        out.unshift({ role: m.role === 'user' ? 'user' : 'assistant', content: text });
      }
    }
    return out;
  }

  listGroupMembersForMcp(convId) {
    const conv = this.store.getConversation(convId);
    if (!conv || conv.type !== 'group') throw new Error('群聊不存在');
    const members = (conv.members || []).map((id) => {
      const a = this.agentsMap.get(id);
      return {
        id,
        name: a ? a.name : id,
        isLeader: conv.leaderId === id,
      };
    });
    const leader = conv.leaderId ? this.agentsMap.get(conv.leaderId) : null;
    return {
      convId: conv.id,
      name: conv.name,
      leaderName: leader ? leader.name : '',
      workspaceDir: conv.workspaceDir || '',
      members,
    };
  }

  readGroupMessagesForMcp(convId, limit = 15) {
    const conv = this.store.getConversation(convId);
    if (!conv || conv.type !== 'group') throw new Error('群聊不存在');
    const collab = ensureCollab(conv);
    const lim = Math.max(1, Math.min(50, Number(limit) || 15));
    const list = (conv.messages || [])
      .filter((m) => m.role !== 'system' && m.role !== 'topic_divider' && m.text && m.text.trim())
      .slice(-lim)
      .map((m) => ({
        id: m.id,
        sender: m.role === 'user' ? '用户' : m.senderName || m.agentId || 'AI',
        text: m.text,
        createdAt: m.createdAt,
        timeStr: formatTimeHms(m.createdAt),
        artifacts: Array.isArray(m.artifacts) ? m.artifacts : [],
      }));
    const busyMembers = [...this.getBusyAgents(convId)].map((id) => {
      const a = this.agentsMap.get(id);
      return a ? a.name : id;
    });
    const latestArtifacts = this.artifactTracker
      ? this.artifactTracker.getLatestArtifacts(convId, 10)
      : [];
    return {
      convId: conv.id,
      charter: collab.charter || '',
      decisions: (collab.decisions || []).slice(-15),
      tasks: (collab.tasks || []).filter((t) => t && t.status !== 'cancelled').slice(-15),
      messages: list,
      busyMembers,
      latestArtifacts,
    };
  }

  listTasksForMcp(convId) {
    const conv = this.store.getConversation(convId);
    if (!conv || conv.type !== 'group') throw new Error('群聊不存在');
    const collab = ensureCollab(conv);
    return {
      convId: conv.id,
      tasks: (collab.tasks || []).filter((t) => t && t.status !== 'cancelled'),
    };
  }

  claimTaskForMcp({ convId, agentId, taskId }) {
    const conv = this.store.getConversation(convId);
    if (!conv || conv.type !== 'group') throw new Error('群聊不存在');
    const agent = this.agentsMap.get(agentId);
    if (!agent) throw new Error('未知 AI 成员');
    const res = claimTask(conv, taskId, { ownerId: agent.id, ownerName: agent.name });
    if (res.ok) {
      this.store.save();
      this.broadcast('conv_updated', { conversation: conv });
      const notice = this.store.appendMessage(conv.id, {
        role: 'system',
        text: `📌 【${agent.name}】认领了任务：${res.task.title}`,
        status: 'done',
      });
      if (notice) this.broadcast('message_added', { convId: conv.id, message: notice });
    }
    return res;
  }

  updateTaskForMcp({ convId, agentId, taskId, status, artifactPath, note }) {
    const conv = this.store.getConversation(convId);
    if (!conv || conv.type !== 'group') throw new Error('群聊不存在');
    const agent = this.agentsMap.get(agentId);
    if (!agent) throw new Error('未知 AI 成员');
    const tasks = conv.collab && Array.isArray(conv.collab.tasks) ? conv.collab.tasks : [];
    const existing = tasks.find((t) => t && t.id === taskId);
    if (!existing) throw new Error('未找到该任务卡');
    if (existing.ownerId && existing.ownerId !== agent.id) {
      return {
        ok: false,
        error: `该任务当前由「${existing.ownerName || existing.ownerId}」认领，仅认领人可更新状态`,
        task: existing,
      };
    }
    const patch = { status };
    if (artifactPath !== undefined) patch.artifactPath = artifactPath;
    if (!existing.ownerId && (status === 'claimed' || status === 'reviewing' || status === 'done')) {
      patch.ownerId = agent.id;
      patch.ownerName = agent.name;
    }
    const task = updateTask(conv, taskId, patch);
    if (!task) throw new Error('未找到该任务卡');
    this.store.save();
    this.broadcast('conv_updated', { conversation: conv });
    const label = TASK_STATUS_LABELS[task.status] || task.status;
    const notice = this.store.appendMessage(conv.id, {
      role: 'system',
      text: `📋 【${agent.name}】将任务「${task.title}」更新为「${label}」${note ? `：${String(note).slice(0, 100)}` : ''}`,
      status: 'done',
    });
    if (notice) this.broadcast('message_added', { convId: conv.id, message: notice });
    return { ok: true, task };
  }

  handleMcpPost({ convId, agentId, text, kind = 'final' }) {
    const conv = this.store.getConversation(convId);
    if (!conv || conv.type !== 'group') throw new Error('群聊不存在');
    const agent = this.agentsMap.get(agentId);
    if (!agent) throw new Error('未知 AI 成员');
    const clean = String(text || '').trim();
    if (!clean) throw new Error('消息内容不能为空');

    const mcpKey = `${convId}::${agent.id}`;
    if (kind === 'progress') {
      const activeBubbleId = this.activeBubbles.get(mcpKey);
      if (activeBubbleId) {
        const hint = clean.slice(0, 120);
        const updated = this.store.updateMessage(convId, activeBubbleId, { toolHint: hint }, false);
        if (updated) {
          this.broadcast('message_updated', { convId, msgId: activeBubbleId, patch: { toolHint: hint } });
        }
      }
      return { ok: true, kind: 'progress' };
    }

    const msg = this.store.appendMessage(convId, {
      role: 'agent',
      agentId: agent.id,
      senderName: agent.name,
      text: clean,
      status: 'done',
      viaMcp: true,
    });
    this.broadcast('message_added', { convId, message: msg });
    this._markSeen(conv, agent.id, [msg.id]);
    const prevList = this.mcpPostedThisTurn.get(mcpKey);
    const list = Array.isArray(prevList) ? prevList : [];
    list.push({ id: msg.id, text: clean });
    this.mcpPostedThisTurn.set(mcpKey, list);
    return { ok: true, kind: 'final', messageId: msg.id };
  }

  updateAgents(agents) {
    this.agents = agents;
    this.agentsMap = new Map(agents.map((a) => [a.id, a]));
  }

  _getSlot(convId, agentId) {
    const key = `${convId}::${agentId}`;
    let slot = this.agentSlots.get(key);
    if (!slot) {
      slot = { busy: false, runState: null, turnToken: null, queue: [] };
      this.agentSlots.set(key, slot);
    }
    return slot;
  }

  _registerRun(convId, runState) {
    let set = this.convRuns.get(convId);
    if (!set) {
      set = new Set();
      this.convRuns.set(convId, set);
    }
    set.add(runState);
    this._broadcastConvState(convId);
  }

  _unregisterRun(convId, runState) {
    const set = this.convRuns.get(convId);
    if (set) {
      set.delete(runState);
      if (set.size === 0) this.convRuns.delete(convId);
    }
    this._broadcastConvState(convId);
  }

  _broadcastConvState(convId) {
    this.broadcast('conv_state', { convId, running: this.isRunning(convId) });
  }

  syncActiveMaxHops(convId) {
    const set = this.convRuns.get(convId);
    if (!set || set.size === 0) return;
    let changed = false;
    for (const runState of set) {
      if (runState && typeof runState.refreshMaxHops === 'function') {
        const prev = runState.maxHops;
        runState.refreshMaxHops();
        if (runState.maxHops !== prev) changed = true;
      }
    }
    if (changed) this._broadcastConvState(convId);
  }

  getBusyAgents(convId) {
    const busy = new Set();
    const prefix = `${convId}::`;
    for (const [key, slot] of this.agentSlots.entries()) {
      if (key.startsWith(prefix) && slot && slot.busy) {
        busy.add(key.slice(prefix.length));
      }
    }
    return busy;
  }

  resolveTargetAgents(conv, userText) {
    const members = Array.isArray(conv && conv.members) ? conv.members : [];
    const mentionAll = this.isMentionAll(userText);
    let queue = mentionAll ? [...members] : this.extractMentions(userText, members);
    if (queue.length === 0 && conv && conv.leaderId && members.includes(conv.leaderId)) {
      queue = [conv.leaderId];
    }
    return { mentionAll, queue };
  }

  isRunning(convId) {
    const prefix = `${convId}::`;
    const activeAgentIds = [];
    const queuedAgentIds = [];
    const queuedCounts = {};
    let queuedCount = 0;
    for (const [key, slot] of this.agentSlots.entries()) {
      if (!key.startsWith(prefix) || !slot) continue;
      const agentId = key.slice(prefix.length);
      if (slot.busy) activeAgentIds.push(agentId);
      if (Array.isArray(slot.queue) && slot.queue.length > 0) {
        queuedAgentIds.push(agentId);
        queuedCounts[agentId] = slot.queue.length;
        queuedCount += slot.queue.length;
      }
    }
    const runs = this.convRuns.get(convId);
    if (activeAgentIds.length === 0 && queuedCount === 0 && (!runs || runs.size === 0)) {
      return null;
    }
    let primaryRun = null;
    if (runs && runs.size > 0) {
      for (const r of runs) {
        if (r && r.activeAgents && r.activeAgents.size > 0) {
          primaryRun = r;
          break;
        }
      }
      if (!primaryRun) primaryRun = runs.values().next().value || null;
    }
    return {
      activeAgentIds,
      queuedAgentIds,
      queuedCounts,
      activeCount: activeAgentIds.length,
      queuedCount,
      runCount: runs ? runs.size : 0,
      currentAgentId: activeAgentIds[0] || queuedAgentIds[0] || (primaryRun && primaryRun.currentAgentId) || '',
      hop: primaryRun ? Math.max(1, primaryRun.hop) : 1,
      maxHops: primaryRun ? primaryRun.maxHops : 1,
      parallel: activeAgentIds.length > 1,
    };
  }

  async _acquireAgentSlot(convId, agentId, runState, { isAutoRelay = false } = {}) {
    if (runState.cancelled) return null;
    const slot = this._getSlot(convId, agentId);
    if (!slot.busy) {
      const turnToken = { cancelled: false };
      slot.busy = true;
      slot.runState = runState;
      slot.turnToken = turnToken;
      runState.activeAgents.add(agentId);
      this._broadcastConvState(convId);
      return turnToken;
    }
    if (isAutoRelay && slot.queue.some((w) => w && w.isAutoRelay)) {
      return { coalesced: true };
    }
    if (slot.queue.length >= MAX_QUEUE_PER_AGENT) {
      return { overflow: true };
    }
    return new Promise((resolve) => {
      const wake = (granted) => {
        if (!granted || runState.cancelled) {
          resolve(null);
          return;
        }
        const turnToken = { cancelled: false };
        slot.busy = true;
        slot.runState = runState;
        slot.turnToken = turnToken;
        runState.activeAgents.add(agentId);
        this._broadcastConvState(convId);
        resolve(turnToken);
      };
      slot.queue.push({ runState, wake, isAutoRelay: Boolean(isAutoRelay) });
      this._broadcastConvState(convId);
    });
  }

  _releaseAgentSlot(convId, agentId, runState, turnToken) {
    if (runState && runState.activeAgents) {
      runState.activeAgents.delete(agentId);
    }
    const key = `${convId}::${agentId}`;
    const slot = this.agentSlots.get(key);
    if (!slot) {
      this._broadcastConvState(convId);
      return;
    }
    if (slot.turnToken !== turnToken) {
      return;
    }
    slot.busy = false;
    slot.runState = null;
    slot.turnToken = null;
    while (!slot.busy && slot.queue.length > 0) {
      const next = slot.queue.shift();
      if (!next || !next.runState || next.runState.cancelled) {
        if (next) next.wake(false);
        continue;
      }
      next.wake(true);
      return;
    }
    if (!slot.busy && slot.queue.length === 0) {
      this.agentSlots.delete(key);
    }
    this._broadcastConvState(convId);
  }

  _cancelAllRunsAndSlots(convId) {
    const runs = this.convRuns.get(convId);
    if (runs) {
      for (const state of runs) {
        if (state) state.cancelled = true;
      }
      this.convRuns.delete(convId);
    }
    const prefix = `${convId}::`;
    for (const [key, slot] of [...this.agentSlots.entries()]) {
      if (!key.startsWith(prefix)) continue;
      if (slot) {
        const queued = Array.isArray(slot.queue) ? slot.queue.splice(0) : [];
        for (const w of queued) {
          if (w && typeof w.wake === 'function') w.wake(false);
        }
        if (slot.turnToken) slot.turnToken.cancelled = true;
      }
      this.agentSlots.delete(key);
    }
  }

  stopAgent(convId, agentId) {
    const key = `${convId}::${agentId}`;
    const slot = this.agentSlots.get(key);
    if (slot) {
      const queued = Array.isArray(slot.queue) ? slot.queue.splice(0) : [];
      for (const w of queued) {
        if (w && typeof w.wake === 'function') w.wake(false);
      }
      if (slot.busy && slot.turnToken) {
        slot.turnToken.cancelled = true;
      }
      this.agentSlots.delete(key);
    }
    if (typeof this.pool.abortAgentTurn === 'function') {
      this.pool.abortAgentTurn(convId, agentId);
    }
    const runs = this.convRuns.get(convId);
    if (runs) {
      for (const r of runs) {
        if (r && r.activeAgents) r.activeAgents.delete(agentId);
      }
    }
    this._broadcastConvState(convId);
  }

  stopConversation(convId) {
    this._cancelAllRunsAndSlots(convId);
    if (typeof this.pool.abortConversationTurns === 'function') {
      this.pool.abortConversationTurns(convId);
    } else {
      this.pool.resetConversationSessions(convId);
    }
    this.broadcast('conv_state', { convId, running: null });
  }

  resetConversation(convId) {
    this._cancelAllRunsAndSlots(convId);
    this.pool.resetConversationSessions(convId);
    this.broadcast('conv_state', { convId, running: null });
    for (const key of [...this.primedSessions]) {
      if (key.startsWith(`${convId}::`)) this.primedSessions.delete(key);
    }
    for (const key of [...this.lastSeenMsgIds.keys()]) {
      if (key.startsWith(`${convId}::`)) this.lastSeenMsgIds.delete(key);
    }
    if (this.sessionStore && typeof this.sessionStore.clearConversation === 'function') {
      this.sessionStore.clearConversation(convId);
    }
  }

  resetAgentPrimed(agentId) {
    for (const key of [...this.primedSessions]) {
      if (key.endsWith(`::${agentId}`)) this.primedSessions.delete(key);
    }
    for (const key of [...this.lastSeenMsgIds.keys()]) {
      if (key.endsWith(`::${agentId}`)) this.lastSeenMsgIds.delete(key);
    }
  }

  resetAllPrimed() {
    this.primedSessions.clear();
    this.lastSeenMsgIds.clear();
    if (this.sessionStore && typeof this.sessionStore.clearAllPrimed === 'function') {
      this.sessionStore.clearAllPrimed();
    }
  }

  extractMentions(text, allowedIds, excludeId = null) {
    if (!text) return [];
    const found = [];
    const candidates = [];
    for (const id of allowedIds) {
      if (id === excludeId) continue;
      const ag = this.agentsMap.get(id);
      if (!ag) continue;
      for (const alias of [ag.name, ...(ag.aliases || [])]) {
        candidates.push({ id, alias });
      }
    }
    candidates.sort((a, b) => b.alias.length - a.alias.length);

    const stripped = String(text)
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`[^`\n]+`/g, ' ');
    const lower = stripped.toLowerCase();
    const hits = [];
    for (const c of candidates) {
      const token = `@${c.alias.toLowerCase()}`;
      const endsWithAsciiWord = /[a-z0-9_]$/i.test(token);
      let from = 0;
      while (from <= lower.length - token.length) {
        const idx = lower.indexOf(token, from);
        if (idx === -1) break;
        const nextChar = lower[idx + token.length] || '';
        const boundaryOk = !endsWithAsciiWord || !/[a-z0-9_]/i.test(nextChar);
        if (boundaryOk) {
          hits.push({ id: c.id, idx });
          break;
        }
        from = idx + 1;
      }
    }
    hits.sort((a, b) => a.idx - b.idx);
    for (const h of hits) {
      if (!found.includes(h.id)) found.push(h.id);
    }
    return found;
  }

  async handleUserMessage(convId, rawText, attachments = [], opts = {}) {
    const conv = this.store.getConversation(convId);
    if (!conv) throw new Error('会话不存在');
    const text = String(rawText || '').trim();
    const attList = sanitizeIncomingAttachments(conv, this.store.state.unifiedRootDir, attachments);
    if (!text && attList.length === 0) return;

    const userMsg = this.store.appendMessage(convId, {
      role: 'user',
      senderName: (opts && opts.senderName && String(opts.senderName).trim()) || '我',
      text: text || (attList.length ? '（已发送附件）' : ''),
      attachments: attList.map(({ name, relPath, mime, isImage }) => ({ name, relPath, mime, isImage })),
      status: 'done',
    });
    this.broadcast('message_added', { convId, message: userMsg });

    if (conv.type === 'dm') {
      await this._runDmTurn(conv, text, attList, opts);
    } else {
      await this._runGroupFlow(conv, text, attList, opts);
    }
  }

  async _runDmTurn(conv, userText, attachments = [], opts = {}) {
    const agent = this.agentsMap.get(conv.agentId);
    if (!agent) return;

    if (this.usageLedger && !opts.bypassBudget) {
      const check = this.usageLedger.checkBudget(conv.id);
      if (!check.allowed) {
        const warn = this.store.appendMessage(conv.id, {
          role: 'system',
          text: `⚠️ 预算已达上限：${check.reason}。可在顶栏「设置 → 用量与预算」调整上限后继续。`,
          status: 'done',
        });
        this.broadcast('message_added', { convId: conv.id, message: warn });
        return;
      }
    }

    const runState = {
      id: ++this._runSeq,
      cancelled: false,
      currentAgentId: agent.id,
      hop: 1,
      maxHops: 1,
      activeAgents: new Set(),
    };
    this._registerRun(conv.id, runState);

    try {
      const allowedRoot = resolveRootBoundary(conv.workspaceDir, this.store.state.unifiedRootDir);
      const persona = (this.store.state.personas && this.store.state.personas[agent.id]) || '';
      const isWebAgent = agent.mode === 'gemini-web' || agent.mode === 'web-bridge';
      const baseUserPrompt = userText || '请查看我发送的附件并回复。';

      const localAttNote =
        !isWebAgent && attachments.length
          ? `\n\n【用户随消息发送的本地附件】\n${attachments.map((a) => `- ${a.name}（路径：${a.absPath}）`).join('\n')}`
          : '';

      const saved =
        this.sessionStore && typeof this.sessionStore.get === 'function'
          ? this.sessionStore.get(conv.id, agent.id)
          : null;
      const primeKey = `${conv.id}::${agent.id}`;
      const alreadyPrimedFlag = this.primedSessions.has(primeKey) || Boolean(saved && saved.primed);

      const promptBuilder = (hasPriorContext, excludeIds) => {
        if (hasPriorContext && alreadyPrimedFlag) {
          return `${baseUserPrompt}${localAttNote}`;
        }
        // Fresh / unresumed session: inject persona/workspace + compact recap of current topic
        const topicMsgs = this._getCurrentTopicMessages(conv, excludeIds);
        const lastIdx = topicMsgs.length - 1;
        const priorMsgs = lastIdx >= 0 && topicMsgs[lastIdx].role === 'user' ? topicMsgs.slice(0, lastIdx) : topicMsgs;
        const recapLines = [];
        let recapChars = 0;
        for (let i = priorMsgs.length - 1; i >= Math.max(0, priorMsgs.length - 8); i--) {
          const m = priorMsgs[i];
          const speaker = m.role === 'user' ? '用户' : m.senderName || agent.name;
          const snippet = String(m.text || '').trim().slice(0, 800);
          if (!snippet) continue;
          if (recapChars + snippet.length > 6000 && recapLines.length > 0) break;
          recapChars += snippet.length;
          recapLines.unshift(`${speaker}：${snippet}`);
        }
        const recapBlock = recapLines.length ? `[本话题此前对话记录]\n${recapLines.join('\n')}` : '';

        const parts = [];
        if (isWebAgent) {
          if (persona) parts.push(`【你的角色分工】\n${persona}`);
          if (agent.renamedFrom && agent.renamedFrom !== agent.name) {
            parts.push(`（后续请以「${agent.name}」这个称呼交流。）`);
          }
          if (recapBlock) parts.push(recapBlock);
          parts.push(baseUserPrompt);
          return parts.join('\n\n');
        }
        if (persona) parts.push(`【你的角色分工】\n${persona}`);
        parts.push(`【当前称呼】你的名字是「${agent.name}」。`);
        parts.push(
          `默认产出目录：${conv.workspaceDir}（生成的文档、代码、素材请优先保存在此目录；需要参考电脑上已有项目时可自由读取）。`
        );
        if (recapBlock) parts.push(recapBlock);
        return `${parts.join('\n\n')}\n\n${baseUserPrompt}${localAttNote}`;
      };

      const openaiHistory =
        agent.mode === 'openai-compat' ? this._buildOpenAiHistory(conv, false, agent) : null;

      await this._executeAgentBubble(conv, agent, null, runState, allowedRoot, attachments, {
        promptBuilder,
        openaiHistory,
      });
    } finally {
      this._unregisterRun(conv.id, runState);
    }
  }

  isMentionAll(text) {
    if (!text) return false;
    return (
      text.includes('@所有人') ||
      text.includes('@全体成员') ||
      /(?:^|\s)@all(?=\s|$|[，。！？,.!?：:])/i.test(text)
    );
  }

  _extractRelayTargets(text, conv, excludeAgentId, allowMentionAllFallback = false) {
    if (!text || !conv || !Array.isArray(conv.members)) return [];
    const specific = this.extractMentions(text, conv.members, excludeAgentId);
    if (specific.length > 0) return specific;
    if (allowMentionAllFallback && this.isMentionAll(text)) {
      return conv.members.filter((id) => id !== excludeAgentId);
    }
    return [];
  }

  getRelayTargetsForMessage(convId, msgId) {
    const conv = this.store.getConversation(convId);
    if (!conv || conv.type !== 'group') throw new Error('群聊不存在');
    const msg = (conv.messages || []).find((m) => m.id === msgId);
    if (!msg || msg.role !== 'agent') throw new Error('未找到对应的 AI 消息');
    const targets = this._extractRelayTargets(msg.text, conv, msg.agentId, true);
    return { conv, msg, targets };
  }

  async triggerMessageRelay(convId, msgId, opts = {}) {
    const { conv, msg, targets } = this.getRelayTargetsForMessage(convId, msgId);
    if (!targets.length) throw new Error('这条消息里没有可唤醒的其他群成员');

    const targetNames = targets.map((id) => {
      const a = this.agentsMap.get(id);
      return a ? a.name : id;
    });
    const notice = this.store.appendMessage(conv.id, {
      role: 'system',
      text: `已根据「${msg.senderName || msg.agentId}」的点名，唤醒 ${targetNames.join('、')} 接力响应。`,
      status: 'done',
    });
    this.broadcast('message_added', { convId: conv.id, message: notice });

    const treatAsBroadcast = targets.length >= Math.max(conv.members.length - 1, 3);
    await this._executeGroupLoop({
      conv,
      initialQueue: targets,
      mentionAll: treatAsBroadcast,
      attachments: [],
      bypassBudget: Boolean(opts.bypassBudget),
      relayContextMsg: msg,
    });
  }

  async _runGroupFlow(conv, userText, attachments = [], opts = {}) {
    const { mentionAll, queue } = this.resolveTargetAgents(conv, userText);

    if (queue.length === 0) {
      const sysMsg = this.store.appendMessage(conv.id, {
        role: 'system',
        text: '提示：群聊中请点下方 @ 胶囊指定成员（或 @所有人），也可点聊天右上角「··· → 群成员与上下级」设一位默认接单的组长。',
        status: 'done',
      });
      this.broadcast('message_added', { convId: conv.id, message: sysMsg });
      return;
    }

    await this._executeGroupLoop({
      conv,
      initialQueue: queue,
      mentionAll,
      attachments,
      bypassBudget: Boolean(opts.bypassBudget),
      relayContextMsg: null,
    });
  }

  async _executeGroupLoop({
    conv,
    initialQueue,
    mentionAll = false,
    attachments = [],
    bypassBudget = false,
    relayContextMsg = null,
    disableConvergence = false,
    forceMaxHops = null,
    forceIncludeMsg = null,
    customHint = '',
  }) {
    if (this.usageLedger && !bypassBudget) {
      const check = this.usageLedger.checkBudget(conv.id);
      if (!check.allowed) {
        const warn = this.store.appendMessage(conv.id, {
          role: 'system',
          text: `⚠️ 预算已达上限：${check.reason}。可在顶栏「设置 → 用量与预算」调整上限后继续。`,
          status: 'done',
        });
        this.broadcast('message_added', { convId: conv.id, message: warn });
        return;
      }
    }

    const allowedRoot = resolveRootBoundary(conv.workspaceDir, this.store.state.unifiedRootDir);
    const getLiveParallelMaxRounds = () =>
      mentionAll
        ? 1
        : forceMaxHops !== null
        ? normalizeMaxHops(forceMaxHops, 1)
        : normalizeMaxHops(conv.maxHops, 3);
    const getLiveSerialMaxHops = () => {
      const mr =
        forceMaxHops !== null
          ? normalizeMaxHops(forceMaxHops, 1)
          : normalizeMaxHops(conv.maxHops, 3);
      return mr === 0 ? 0 : mentionAll ? Math.max(mr, conv.members.length) : mr;
    };

    // Convergence gatekeeper (收口模式): wait for reviewers to finish, then wake single summarizer once
    const rawSummarizerId = conv.collab && conv.collab.summarizerId ? String(conv.collab.summarizerId).trim() : '';
    const summarizerValid =
      !disableConvergence &&
      rawSummarizerId &&
      Array.isArray(conv.members) &&
      conv.members.includes(rawSummarizerId) &&
      this.agentsMap.has(rawSummarizerId) &&
      initialQueue.some((id) => id !== rawSummarizerId);

    const runState = {
      id: ++this._runSeq,
      cancelled: false,
      currentAgentId: initialQueue[0],
      hop: 0,
      maxHops: conv.parallelMode ? getLiveParallelMaxRounds() : getLiveSerialMaxHops(),
      refreshMaxHops: null,
      activeAgents: new Set(),
    };
    this._registerRun(conv.id, runState);

    try {
      if (summarizerValid) {
        const reviewers = initialQueue.filter((id) => id !== rawSummarizerId);
        const sumAgent = this.agentsMap.get(rawSummarizerId);
        runState.maxHops = reviewers.length + 1;
        runState.refreshMaxHops = null;
        let okNames = [];

        if (conv.parallelMode) {
          runState.hop = 1;
          runState.currentAgentId = reviewers[0];
          this._broadcastConvState(conv.id);
          const results = await Promise.all(
            reviewers.map(async (agentId) => {
              const ag = this.agentsMap.get(agentId);
              if (!ag) return { agentId, ok: false };
              const promptBuilder = (hasPriorContext, excludeIds, onDeliveredSnap, bridgedText) =>
                this._buildGroupPrompt(
                  conv,
                  ag,
                  allowedRoot,
                  attachments,
                  hasPriorContext,
                  excludeIds,
                  onDeliveredSnap,
                  relayContextMsg,
                  { bridgedText, forceIncludeMsg, customHint }
                );
              const openaiHistory =
                ag.mode === 'openai-compat' ? this._buildOpenAiHistory(conv, true, ag) : null;
              const res = await this._executeAgentBubble(conv, ag, null, runState, allowedRoot, attachments, {
                promptBuilder,
                openaiHistory,
              });
              return { agentId, name: ag.name, ok: Boolean(res && res.replyText && !/^调用本地|^\[已手动停止\]/.test(res.replyText)) };
            })
          );
          okNames = results.filter((r) => r.ok).map((r) => r.name);
        } else {
          for (const agentId of reviewers) {
            if (runState.cancelled) break;
            const ag = this.agentsMap.get(agentId);
            if (!ag) continue;
            runState.hop += 1;
            runState.currentAgentId = ag.id;
            this._broadcastConvState(conv.id);
            const promptBuilder = (hasPriorContext, excludeIds, onDeliveredSnap, bridgedText) =>
              this._buildGroupPrompt(
                conv,
                ag,
                allowedRoot,
                attachments,
                hasPriorContext,
                excludeIds,
                onDeliveredSnap,
                relayContextMsg,
                { bridgedText, forceIncludeMsg, customHint }
              );
            const openaiHistory =
              ag.mode === 'openai-compat' ? this._buildOpenAiHistory(conv, true, ag) : null;
            const res = await this._executeAgentBubble(conv, ag, null, runState, allowedRoot, attachments, {
              promptBuilder,
              openaiHistory,
            });
            if (res && res.replyText && !/^调用本地|^\[已手动停止\]/.test(res.replyText)) {
              okNames.push(ag.name);
            }
          }
        }

        if (!runState.cancelled && okNames.length > 0 && sumAgent) {
          const gateMsg = this.store.appendMessage(conv.id, {
            role: 'system',
            text: `📋 会签已完成（成功 ${okNames.length}/${reviewers.length} 位：${okNames.join('、')}），正在唤醒唯一收口人【${sumAgent.name}】汇总唯一终稿…`,
            status: 'done',
          });
          if (gateMsg) this.broadcast('message_added', { convId: conv.id, message: gateMsg });

          runState.hop += 1;
          runState.currentAgentId = sumAgent.id;
          this._broadcastConvState(conv.id);

          const convergenceNote = `【收口任务】你是本轮唯一收口人。以上已完成评审的成员有：${okNames.join('、')}。请整合所有有效观点、保留分歧与待拍板项，输出**唯一一份**简洁结论表与下一步建议；**不要再 @ 其他评审成员重复返工**。`;
          const promptBuilder = (hasPriorContext, excludeIds, onDeliveredSnap, bridgedText) =>
            this._buildGroupPrompt(
              conv,
              sumAgent,
              allowedRoot,
              [],
              hasPriorContext,
              excludeIds,
              onDeliveredSnap,
              null,
              { bridgedText, convergenceNote }
            );
          const openaiHistory =
            sumAgent.mode === 'openai-compat' ? this._buildOpenAiHistory(conv, true, sumAgent) : null;
          await this._executeAgentBubble(conv, sumAgent, null, runState, allowedRoot, [], {
            promptBuilder,
            openaiHistory,
          });
        }
        return;
      }

      if (conv.parallelMode) {
        let wave = [...initialQueue];
        let round = 0;
        runState.refreshMaxHops = () => {
          runState.maxHops = getLiveParallelMaxRounds();
        };
        runState.refreshMaxHops();

        while (wave.length > 0 && !runState.cancelled) {
          const runMaxRounds = getLiveParallelMaxRounds();
          runState.maxHops = runMaxRounds;
          if (runMaxRounds > 0 && round >= runMaxRounds) {
            const limitMsg = this.store.appendMessage(conv.id, {
              role: 'system',
              text: `已自动配合接力 ${runMaxRounds} 轮，自动暂停等你拍板（可点击消息下方「唤醒被 @ 成员接力」继续，或在底部调整「自动接力轮数」）。`,
              status: 'done',
            });
            this.broadcast('message_added', { convId: conv.id, message: limitMsg });
            break;
          }
          if (round >= 1 && this.usageLedger && !bypassBudget) {
            const check = this.usageLedger.checkBudget(conv.id);
            if (!check.allowed) {
              const warn = this.store.appendMessage(conv.id, {
                role: 'system',
                text: `⚠️ 预算已达上限：${check.reason}。已自动暂停接力，可在顶栏「设置 → 用量与预算」调整上限后继续。`,
                status: 'done',
              });
              this.broadcast('message_added', { convId: conv.id, message: warn });
              break;
            }
          }

          round += 1;
          runState.hop = round;
          runState.currentAgentId = wave[0];
          this._broadcastConvState(conv.id);

          const roundRelayCtx = round === 1 ? relayContextMsg : null;
          const roundAtts = round === 1 ? attachments : [];
          const results = await Promise.all(
            wave.map(async (agentId) => {
              const ag = this.agentsMap.get(agentId);
              if (!ag) return { agentId, mentionSourceText: '', finishedAt: Date.now() };
              const promptBuilder = (hasPriorContext, excludeIds, onDeliveredSnap, bridgedText) =>
                this._buildGroupPrompt(
                  conv,
                  ag,
                  allowedRoot,
                  roundAtts,
                  hasPriorContext,
                  excludeIds,
                  onDeliveredSnap,
                  roundRelayCtx,
                  { bridgedText, forceIncludeMsg: round === 1 ? forceIncludeMsg : null, customHint: round === 1 ? customHint : '' }
                );
              const openaiHistory =
                ag.mode === 'openai-compat' ? this._buildOpenAiHistory(conv, true, ag) : null;
              const res = await this._executeAgentBubble(conv, ag, null, runState, allowedRoot, roundAtts, {
                promptBuilder,
                openaiHistory,
                isAutoRelay: round > 1,
              });
              return { agentId, mentionSourceText: (res && res.mentionSourceText) || '', finishedAt: Date.now() };
            })
          );

          if (runState.cancelled || mentionAll || forceMaxHops === 1) break;

          const waveFinishedMap = new Map(results.map((r) => [r.agentId, r.finishedAt]));
          const nextWave = [];
          for (const r of results) {
            if (!r.mentionSourceText) continue;
            const downstream = this._extractRelayTargets(r.mentionSourceText, conv, r.agentId, false);
            for (const targetId of downstream) {
              // Same-wave causal dedupe: if target was in this wave and finished AFTER r spoke, skip auto re-trigger
              if (waveFinishedMap.has(targetId) && waveFinishedMap.get(targetId) >= r.finishedAt) {
                continue;
              }
              if (!nextWave.includes(targetId)) nextWave.push(targetId);
            }
          }
          wave = nextWave;
        }
        return;
      }

      const queue = [...initialQueue];
      const initialSet = new Set(initialQueue);
      runState.refreshMaxHops = () => {
        runState.maxHops = getLiveSerialMaxHops();
      };
      runState.refreshMaxHops();
      while (queue.length > 0 && !runState.cancelled) {
        const liveMaxHops = getLiveSerialMaxHops();
        runState.maxHops = liveMaxHops;
        if (liveMaxHops > 0 && runState.hop >= liveMaxHops) {
          const limitMsg = this.store.appendMessage(conv.id, {
            role: 'system',
            text: `已自动配合接力 ${liveMaxHops} 轮，自动暂停等你拍板（如需继续可直接 @对应成员、点消息下方接力按钮，或在底部调整「自动接力轮数」）。`,
            status: 'done',
          });
          this.broadcast('message_added', { convId: conv.id, message: limitMsg });
          break;
        }
        if (runState.hop >= 1 && this.usageLedger && !bypassBudget) {
          const check = this.usageLedger.checkBudget(conv.id);
          if (!check.allowed) {
            const warn = this.store.appendMessage(conv.id, {
              role: 'system',
              text: `⚠️ 预算已达上限：${check.reason}。已自动暂停接力，可在顶栏「设置 → 用量与预算」调整上限后继续。`,
              status: 'done',
            });
            this.broadcast('message_added', { convId: conv.id, message: warn });
            break;
          }
        }

        const nextAgentId = queue.shift();
        const agent = this.agentsMap.get(nextAgentId);
        if (!agent) continue;

        runState.hop += 1;
        runState.currentAgentId = agent.id;
        this._broadcastConvState(conv.id);

        const useRelayCtx = relayContextMsg && initialSet.has(agent.id) ? relayContextMsg : null;
        const useAtts = initialSet.has(agent.id) ? attachments : [];
        const promptBuilder = (hasPriorContext, excludeIds, onDeliveredSnap, bridgedText) =>
          this._buildGroupPrompt(
            conv,
            agent,
            allowedRoot,
            useAtts,
            hasPriorContext,
            excludeIds,
            onDeliveredSnap,
            useRelayCtx,
            {
              bridgedText,
              forceIncludeMsg: initialSet.has(agent.id) ? forceIncludeMsg : null,
              customHint: initialSet.has(agent.id) ? customHint : '',
            }
          );
        const openaiHistory =
          agent.mode === 'openai-compat' ? this._buildOpenAiHistory(conv, true, agent) : null;
        const res = await this._executeAgentBubble(conv, agent, null, runState, allowedRoot, useAtts, {
          promptBuilder,
          openaiHistory,
          isAutoRelay: !initialSet.has(agent.id),
        });

        if (runState.cancelled || forceMaxHops === 1) break;

        const mentionText = (res && res.mentionSourceText) || '';
        if (mentionText && !mentionAll) {
          const downstream = this._extractRelayTargets(mentionText, conv, agent.id, false);
          for (const targetId of downstream) {
            if (!queue.includes(targetId)) queue.push(targetId);
          }
        }
      }
    } finally {
      this._unregisterRun(conv.id, runState);
    }
  }

  _buildGroupPrompt(
    conv,
    agent,
    allowedRoot,
    attachments = [],
    hasPriorContext = false,
    excludeIds = null,
    onDeliveredSnap = null,
    relayContextMsg = null,
    extraOpts = {}
  ) {
    const primeKey = `${conv.id}::${agent.id}`;
    const saved =
      this.sessionStore && typeof this.sessionStore.get === 'function'
        ? this.sessionStore.get(conv.id, agent.id)
        : null;
    const isPrimed = Boolean(hasPriorContext && (this.primedSessions.has(primeKey) || (saved && saved.primed)));
    const isWebAgent = agent.mode === 'gemini-web' || agent.mode === 'web-bridge';
    const hasMcp = Boolean(agent.mode === 'acp' && this.pool && typeof this.pool.hasMcpBridge === 'function' && this.pool.hasMcpBridge());
    const bridgedText = extraOpts && extraOpts.bridgedText ? String(extraOpts.bridgedText) : '';
    const convergenceNote = extraOpts && extraOpts.convergenceNote ? String(extraOpts.convergenceNote) : '';
    const forceIncludeMsg = extraOpts && extraOpts.forceIncludeMsg ? extraOpts.forceIncludeMsg : null;
    const customHint = extraOpts && extraOpts.customHint ? String(extraOpts.customHint) : '';

    // Always inject charter / decisions / withdrawn rules / task cards even on primed turns!
    const collabBlock = buildCollabInjectionBlock(conv, { isWebAgent });

    const capBudgetText = (raw, limit) => {
      const s = String(raw || '').trim();
      if (!s) return '';
      return s.length > limit ? `${s.slice(0, limit)}…（已按预算截断）` : s;
    };
    const unseen = this._getUnseenMessages(conv, agent.id, isPrimed, excludeIds);
    const latestLimit = isWebAgent ? 4000 : 8000;
    const earlierItemLimit = isWebAgent ? 450 : 1500;
    const earlierTotalLimit = isWebAgent ? 3000 : 14000;
    const transcriptCeiling = isWebAgent ? 8000 : 24000;
    let lines;
    if (unseen.length > 1) {
      const latest = unseen[unseen.length - 1];
      const earlier = unseen.slice(0, -1);
      const compactEarlier = [];
      let earlierChars = 0;
      const minIdx = isWebAgent ? Math.max(0, earlier.length - 8) : 0;
      for (let i = earlier.length - 1; i >= minIdx; i--) {
        const m = earlier[i];
        const speaker = m.role === 'user' ? '用户' : m.senderName || m.agentId;
        const snippet = capBudgetText(m.text, earlierItemLimit);
        if (!snippet) continue;
        if (earlierChars + snippet.length > earlierTotalLimit && compactEarlier.length > 0) break;
        earlierChars += snippet.length;
        compactEarlier.unshift(`${speaker}：${snippet}`);
      }
      const latestSpeaker = latest.role === 'user' ? '用户' : latest.senderName || latest.agentId;
      const latestText = capBudgetText(latest.text, latestLimit);
      lines = [...compactEarlier, `${latestSpeaker}：${latestText}`];
    } else {
      lines = unseen.map((m) => {
        const speaker = m.role === 'user' ? '用户' : m.senderName || m.agentId;
        return `${speaker}：${capBudgetText(m.text, latestLimit)}`;
      });
    }
    if (forceIncludeMsg && forceIncludeMsg.text && !unseen.some((m) => m.id === forceIncludeMsg.id)) {
      const fSpeaker = forceIncludeMsg.role === 'user' ? '用户' : forceIncludeMsg.senderName || forceIncludeMsg.agentId || '用户';
      lines.push(`（以下是本次单独重试的原请求）\n${fSpeaker}：${capBudgetText(forceIncludeMsg.text, latestLimit)}`);
    }
    if (relayContextMsg && relayContextMsg.text) {
      const relaySpeaker = relayContextMsg.senderName || relayContextMsg.agentId || '同事';
      const alreadyIncluded = unseen.some((m) => m.id === relayContextMsg.id);
      if (!alreadyIncluded) {
        lines.push(`请接力响应「${relaySpeaker}」的点名：\n${relaySpeaker}：${capBudgetText(relayContextMsg.text, latestLimit)}`);
      } else {
        lines.push(`（以上包含「${relaySpeaker}」对你的点名，请直接接力回应。）`);
      }
    }
    if (customHint) lines.push(customHint);
    if (convergenceNote) lines.push(convergenceNote);
    const transcriptRaw = lines.join('\n');
    const transcript =
      transcriptRaw.length > transcriptCeiling
        ? `${transcriptRaw.slice(0, transcriptCeiling)}…（已按预算截断）`
        : transcriptRaw;

    const attHint =
      !isWebAgent && attachments && attachments.length
        ? `\n附件：${attachments.map((a) => `${a.name} (${a.absPath})`).join('、')}`
        : '';

    // Snapshot delivered message IDs; commit them ONLY after runTurn succeeds
    if (typeof onDeliveredSnap === 'function') {
      onDeliveredSnap(unseen.map((m) => m.id).filter(Boolean));
    }
    this.mcpPostedThisTurn.delete(primeKey);

    const persistentSections = [];
    if (collabBlock) persistentSections.push(collabBlock);
    if (isWebAgent && bridgedText) persistentSections.push(bridgedText);
    const persistentPrefix = persistentSections.length > 0 ? `${persistentSections.join('\n\n')}\n\n` : '';

    // Subsequent turns with live/resumed session: send persistent collab constraints + clean incremental lines
    if (isPrimed) {
      return `${persistentPrefix}${transcript || '请继续跟进。'}${attHint}`;
    }

    const memberNames = conv.members
      .map((id) => {
        const a = this.agentsMap.get(id);
        if (!a) return null;
        return conv.leaderId === id ? `${a.name}(组长)` : a.name;
      })
      .filter(Boolean)
      .join('、');

    const persona = (this.store.state.personas && this.store.state.personas[agent.id]) || '';
    const headerLines = [
      `[群聊：${conv.name}｜你是 ${agent.name}｜成员：${memberNames}]`,
      '协作规则：只有需要同事立刻执行下一步时才写 @成员名；纯引用观点或宣布结束请直接写名字不带 @；若被自动接力唤醒后发现任务已完成无需重复干活，直接回复 [NO_ACTION] 即可静默跳过。',
    ];
    if (conv.groupRule && conv.groupRule.trim() && !/需要谁配合就在回复里/.test(conv.groupRule)) {
      headerLines.push(`群规：${conv.groupRule.trim()}`);
    }
    if (persona) {
      headerLines.push(`分工：${persona.trim()}`);
    }
    if (!isWebAgent) {
      headerLines.push(`默认产出目录：${conv.workspaceDir}（生成的文档、代码、素材请优先保存在此目录；可自由读取电脑上已有项目作为参考）。`);
      if (hasMcp) {
        headerLines.push('已接入 workgroup-chat MCP，可直接调用工具读写群消息及认领/更新任务卡。');
      }
    }

    return `${headerLines.join('\n')}\n\n${persistentPrefix}${transcript}${attHint}`;
  }

  async retryAgentMessage(convId, msgId, opts = {}) {
    const conv = this.store.getConversation(convId);
    if (!conv) throw new Error('会话不存在');
    const msgs = conv.messages || [];
    const idx = msgs.findIndex((m) => m.id === msgId);
    if (idx === -1) throw new Error('未找到该消息');
    const targetMsg = msgs[idx];
    if (targetMsg.role !== 'agent' || !targetMsg.agentId) throw new Error('仅支持重试 AI 成员消息');
    const agent = this.agentsMap.get(targetMsg.agentId);
    if (!agent) throw new Error('该成员当前未启用');

    // Find nearest triggering user/non-system message before targetMsg in current topic
    let triggerMsg = null;
    for (let i = idx - 1; i >= 0; i--) {
      const m = msgs[i];
      if (!m) continue;
      if (m.role === 'topic_divider') break;
      if (m.role === 'user') {
        triggerMsg = m;
        break;
      }
      if (!triggerMsg && m.role === 'agent' && m.agentId !== targetMsg.agentId && m.text) {
        triggerMsg = m;
      }
    }
    const rawAtts = triggerMsg && Array.isArray(triggerMsg.attachments) ? triggerMsg.attachments : [];
    const attList = sanitizeIncomingAttachments(conv, this.store.state.unifiedRootDir, rawAtts);

    const notice = this.store.appendMessage(conv.id, {
      role: 'system',
      text: `↻ 正在单独重试【${agent.name}】…（不会重跑其他成员）`,
      status: 'done',
    });
    if (notice) this.broadcast('message_added', { convId: conv.id, message: notice });

    if (conv.type === 'dm') {
      await this._runDmTurn(conv, (triggerMsg && triggerMsg.text) || '请重试上一轮任务并回复。', attList, {
        bypassBudget: Boolean(opts.bypassBudget),
      });
      return;
    }
    await this._executeGroupLoop({
      conv,
      initialQueue: [agent.id],
      mentionAll: false,
      attachments: attList,
      bypassBudget: Boolean(opts.bypassBudget),
      disableConvergence: true,
      forceMaxHops: 1,
      forceIncludeMsg: triggerMsg,
      customHint: `（用户点击了「仅重试 ${agent.name}」，请重新完成上述请求。）`,
    });
  }

  async sendBridgedFilesToWebAgents(convId, { filePath = '', agentIds = null, note = '', bypassBudget = false } = {}) {
    const conv = this.store.getConversation(convId);
    if (!conv) throw new Error('会话不存在');

    if (filePath) {
      const resolved = resolveBridgeFile(conv, filePath, {
        unifiedRootDir: this.store.state.unifiedRootDir,
        dataDir: this.store.dataDir || (this.store && this.store.DATA_DIR) || '',
      });
      if (!resolved) throw new Error('文件不存在或不在允许的工作目录边界内');
      addBridgedFile(conv, resolved);
      this.store.save();
      this.broadcast('conv_updated', { conversation: conv });
    }

    const candidates = conv.type === 'group' ? conv.members || [] : [conv.agentId];
    const requested = Array.isArray(agentIds) && agentIds.length > 0 ? new Set(agentIds) : null;
    const targets = candidates.filter((id) => {
      if (requested && !requested.has(id)) return false;
      const ag = this.agentsMap.get(id);
      return Boolean(ag && (ag.mode === 'gemini-web' || ag.mode === 'web-bridge'));
    });

    if (targets.length === 0) {
      return { ok: true, triggered: [], message: '已加入本群云端桥接清单，后续云端成员发言时会自动带上。' };
    }

    const targetNames = targets.map((id) => this.agentsMap.get(id).name).join('、');
    const sys = this.store.appendMessage(conv.id, {
      role: 'system',
      text: `☁️ 已将本地文件同步给云端成员：${targetNames}${note ? `（${note}）` : ''}`,
      status: 'done',
    });
    if (sys) this.broadcast('message_added', { convId: conv.id, message: sys });

    const customHint = note
      ? `请结合上述同步给你的本地文件，处理用户说明：${note}`
      : '请查收上述已同步的本地文件内容，并结合群聊上下文给出评审或建议。';

    if (conv.type === 'dm') {
      await this._runDmTurn(conv, customHint, [], { bypassBudget: Boolean(bypassBudget) });
    } else {
      await this._executeGroupLoop({
        conv,
        initialQueue: targets,
        mentionAll: false,
        attachments: [],
        bypassBudget: Boolean(bypassBudget),
        disableConvergence: true,
        forceMaxHops: 1,
        customHint,
      });
    }
    return { ok: true, triggered: targets };
  }

  async _executeAgentBubble(conv, agent, promptText, runState, allowedRoot, attachments = [], opts = {}) {
    const turnToken = await this._acquireAgentSlot(conv.id, agent.id, runState, { isAutoRelay: Boolean(opts.isAutoRelay) });
    if (!turnToken || turnToken.coalesced) return { replyText: '', mentionSourceText: '' };
    if (turnToken.overflow) {
      try {
        const warn = this.store.appendMessage(conv.id, {
          role: 'system',
          text: `「${agent.name}」当前排队任务较多（上限 ${MAX_QUEUE_PER_AGENT} 条），请等待片刻或停止后再发。`,
          status: 'done',
        });
        if (warn) this.broadcast('message_added', { convId: conv.id, message: warn });
      } catch (_e) {}
      return { replyText: '', mentionSourceText: '' };
    }
    const isCancelled = () => Boolean(runState.cancelled || turnToken.cancelled);

    try {
      let bubble;
      try {
        bubble = this.store.appendMessage(conv.id, {
          role: 'agent',
          agentId: agent.id,
          senderName: agent.name,
          text: '',
          status: 'streaming',
          toolHint: '正在连接本地引擎...',
          touchedFiles: [],
        });
      } catch (appendErr) {
        console.error('[group-router] 写入消息气泡失败:', appendErr && appendErr.message ? appendErr.message : appendErr);
        return { replyText: '', mentionSourceText: '' };
      }
      if (!bubble) return { replyText: '', mentionSourceText: '' };
      const bubbleKey = `${conv.id}::${agent.id}`;
      this.activeBubbles.set(bubbleKey, bubble.id);
      this.broadcast('message_added', { convId: conv.id, message: bubble });

      let beforeSnap = new Map();
      let preTurnSnapshots = null;
      try {
        beforeSnap = snapshotDirMtimes(allowedRoot);
        if (this.artifactTracker && typeof this.artifactTracker.capturePreTurnSnapshots === 'function') {
          preTurnSnapshots = this.artifactTracker.capturePreTurnSnapshots(allowedRoot, beforeSnap);
        }
      } catch (_e) {}
      const blockedPaths = [];
      let lastBroadcast = 0;
      let deliveredIdsSnap = [];
      const excludeIds = new Set([bubble.id]);
      const isWebAgent = agent.mode === 'gemini-web' || agent.mode === 'web-bridge';
      let effectiveAttachments = Array.isArray(attachments) ? [...attachments] : [];
      let bridgedText = '';
      if (isWebAgent && conv.collab && Array.isArray(conv.collab.bridgedFiles) && conv.collab.bridgedFiles.length > 0) {
        try {
          const bridged = buildBridgedContextForWeb(conv, {
            unifiedRootDir: this.store.state.unifiedRootDir,
            dataDir: (this.pool && this.pool.dataDir) || '',
          });
          bridgedText = bridged.textBlock || '';
          const seenAtt = new Set(effectiveAttachments.map((a) => String(a.absPath || a.relPath || '').toLowerCase()));
          for (const ba of bridged.attachments || []) {
            const k = String(ba.absPath || ba.relPath || '').toLowerCase();
            if (k && !seenAtt.has(k)) {
              seenAtt.add(k);
              effectiveAttachments.push(ba);
            }
          }
        } catch (_e) {}
      }

      const wrappedPromptBuilder =
        typeof opts.promptBuilder === 'function'
          ? (hasPriorContext) =>
              opts.promptBuilder(
                hasPriorContext,
                excludeIds,
                (ids) => {
                  deliveredIdsSnap = Array.isArray(ids) ? ids : [];
                },
                bridgedText
              )
          : null;

      try {
        const result = await this.pool.runTurn({
          convId: conv.id,
          isGroup: conv.type === 'group',
          agentId: agent.id,
          cwd: conv.workspaceDir,
          allowedRoot,
          promptText,
          promptBuilder: wrappedPromptBuilder,
          openaiHistory: opts.openaiHistory || null,
          attachments: effectiveAttachments,
          onChunk: (_delta, fullText) => {
            if (isCancelled()) return;
            this.store.updateMessage(conv.id, bubble.id, { text: fullText, toolHint: '' }, false);
            const now = Date.now();
            if (now - lastBroadcast > 60) {
              lastBroadcast = now;
              this.broadcast('message_updated', {
                convId: conv.id,
                msgId: bubble.id,
                patch: { text: fullText, toolHint: '', status: 'streaming' },
              });
            }
          },
          onTool: (title) => {
            if (isCancelled()) return;
            const hint = `正在操作: ${title}`;
            this.store.updateMessage(conv.id, bubble.id, { toolHint: hint }, false);
            this.broadcast('message_updated', {
              convId: conv.id,
              msgId: bubble.id,
              patch: { toolHint: hint },
            });
          },
          onBlocked: (blockedPath) => {
            try {
              if (blockedPath && !blockedPaths.includes(blockedPath)) blockedPaths.push(blockedPath);
              const warnMsg = this.store.appendMessage(conv.id, {
                role: 'system',
                text: `🛡️ 目录守卫已拦截【${agent.name}】的高危越界操作：${blockedPath}（可在「设置 → 外观与通用」调整守卫模式）`,
                status: 'done',
              });
              if (warnMsg) this.broadcast('message_added', { convId: conv.id, message: warnMsg });
            } catch (_e) {}
          },
        });

        if (isCancelled()) {
          const cur = conv.messages.find((m) => m.id === bubble.id);
          const stoppedText = cur && cur.text ? `${cur.text}\n\n[已手动停止]` : '[已手动停止]';
          const updated = this.store.updateMessage(
            conv.id,
            bubble.id,
            { text: stoppedText, status: 'stopped', toolHint: '' },
            true
          );
          if (updated) this.broadcast('message_updated', { convId: conv.id, msgId: bubble.id, patch: updated });
          return { replyText: '', mentionSourceText: '' };
        }

        let diffFiles = [];
        try {
          const afterSnap = snapshotDirMtimes(allowedRoot);
          diffFiles = diffSnapshots(beforeSnap, afterSnap, 6);
        } catch (_e) {}
        const savedImages = result && Array.isArray(result.savedImages) ? result.savedImages : [];
        const extraTouched = result && Array.isArray(result.touchedFiles) ? result.touchedFiles : [];
        const touchedFiles = [...new Set([...extraTouched, ...diffFiles])].slice(0, 8);
        const mcpRaw = this.mcpPostedThisTurn.get(`${conv.id}::${agent.id}`);
        const mcpItems = (Array.isArray(mcpRaw) ? mcpRaw : mcpRaw ? [mcpRaw] : []).map((it) =>
          typeof it === 'string' ? { id: '', text: it } : it
        );
        this.mcpPostedThisTurn.delete(`${conv.id}::${agent.id}`);
        const mcpAllText = mcpItems.map((it) => it.text).join('\n');
        const mcpLastObj = mcpItems.length > 0 ? mcpItems[mcpItems.length - 1] : null;
        const mcpLast = mcpLastObj ? mcpLastObj.text : '';
        const rawFinal = (result && result.text && result.text.trim()) || '';

        // [NO_ACTION] silent skip: remove placeholder bubble & emit no relay
        if (!mcpLastObj && /^\[NO_ACTION\]$/i.test(rawFinal)) {
          const idx = conv.messages.findIndex((m) => m.id === bubble.id);
          if (idx !== -1) conv.messages.splice(idx, 1);
          if (typeof this.store.save === 'function') this.store.save();
          else if (typeof this.store._save === 'function') this.store._save();
          this.primedSessions.add(`${conv.id}::${agent.id}`);
          if (conv.type === 'group') {
            this._markSeen(conv, agent.id, [...deliveredIdsSnap]);
          }
          this.broadcast('conv_updated', { conversation: conv });
          return { replyText: '', mentionSourceText: '' };
        }

        // Artifact version tracking (sha256_16 + _history archive + superseded update cards)
        let recordedArtifacts = [];
        let updatedArtifactEvents = [];
        if (diffFiles.length > 0 && this.artifactTracker && typeof this.artifactTracker.recordChangedFiles === 'function') {
          try {
            const artRes = this.artifactTracker.recordChangedFiles(conv.id, allowedRoot, diffFiles, agent, preTurnSnapshots);
            recordedArtifacts = artRes.recorded || [];
            updatedArtifactEvents = artRes.updatedEvents || [];
          } catch (_e) {}
        }

        const markSupersededAndBroadcastUpdates = () => {
          if (!updatedArtifactEvents.length) return;
          for (const art of updatedArtifactEvents) {
            for (const m of conv.messages || []) {
              if (!Array.isArray(m.artifacts)) continue;
              for (const oldA of m.artifacts) {
                if (oldA && oldA.relPath && oldA.relPath.toLowerCase() === art.relPath.toLowerCase() && oldA.sha256_16 !== art.sha256_16) {
                  oldA.supersededBy = art.sha256_16;
                }
              }
            }
            const cardMsg = this.store.appendMessage(conv.id, {
              role: 'system',
              text: `📦 产物已更新：${art.relPath}（v${art.version} · ${art.prevSha256_16} → ${art.sha256_16} · ${formatFileBytes(art.size)} · 由 ${agent.name} 更新）`,
              status: 'done',
            });
            if (cardMsg) this.broadcast('message_added', { convId: conv.id, message: cardMsg });
          }
        };

        const finalText =
          rawFinal ||
          (mcpLast
            ? '（已通过群聊工具发言）'
            : blockedPaths.length > 0
            ? `操作被目录守卫拦截（路径：${blockedPaths.slice(0, 2).join('、')}），因此未完成回复。`
            : '（已完成操作，无额外文本输出）');
        const mentionSourceText = [mcpAllText, rawFinal].filter(Boolean).join('\n');
        this.primedSessions.add(`${conv.id}::${agent.id}`);
        if (conv.type === 'group') {
          this._markSeen(conv, agent.id, [...deliveredIdsSnap, bubble.id]);
        } else if (this.sessionStore && typeof this.sessionStore.markDelivered === 'function') {
          this.sessionStore.markDelivered(conv.id, agent.id, { primed: true, lastSeenMsgId: bubble.id });
        }
        if (this.usageLedger) {
          this.usageLedger.recordUsage({
            agentId: agent.id,
            agentName: agent.name,
            convId: conv.id,
            mode: agent.mode,
            model: agent.defaultModel || agent.mode,
            usage: result && result.usage,
            chars: finalText.length,
          });
          this.broadcast('usage_updated', this.usageLedger.getSummary());
        }
        // P0-10: When agent posted a final MCP message, avoid emitting a duplicate top-level bubble;
        // fold any trailing non-identical rawFinal into collapsible execSummary on that MCP message.
        if (mcpLastObj) {
          const idx = conv.messages.findIndex((m) => m.id === bubble.id);
          if (idx !== -1) conv.messages.splice(idx, 1);
          if (mcpLastObj.id) {
            const patch = {};
            if (rawFinal && rawFinal !== mcpLast) patch.execSummary = rawFinal;
            if (touchedFiles.length) patch.touchedFiles = touchedFiles;
            if (recordedArtifacts.length) patch.artifacts = recordedArtifacts;
            if (Object.keys(patch).length > 0) {
              this.store.updateMessage(conv.id, mcpLastObj.id, patch, false);
            }
          }
          markSupersededAndBroadcastUpdates();
          if (typeof this.store.save === 'function') this.store.save();
          else if (typeof this.store._save === 'function') this.store._save();
          this.broadcast('conv_updated', { conversation: conv });
          return { replyText: mcpLast, mentionSourceText };
        }
        markSupersededAndBroadcastUpdates();
        const updated = this.store.updateMessage(
          conv.id,
          bubble.id,
          { text: finalText, status: 'done', toolHint: '', touchedFiles, artifacts: recordedArtifacts, savedImages },
          true
        );
        if (updated) this.broadcast('message_updated', { convId: conv.id, msgId: bubble.id, patch: updated });
        return { replyText: finalText, mentionSourceText };
      } catch (err) {
        const status = isCancelled() ? 'stopped' : 'error';
        const cur = conv.messages.find((m) => m.id === bubble.id);
        let friendlyErr = err.message || '';
        if (/Authentication required/i.test(friendlyErr)) {
          friendlyErr = `${agent.name} CLI 尚未完成登录授权（桌面端与 CLI 登录态隔离）。请在终端运行一次对应登录命令完成授权（如 WorkBuddy 运行 codebuddy 后输入 /login），然后再发消息。`;
        }
        const hasPartial = Boolean(cur && cur.text && cur.text.trim());
        const errMsg = isCancelled()
          ? hasPartial
            ? `${cur.text}\n\n[已手动停止]`
            : '[已手动停止]'
          : hasPartial
          ? `${cur.text}\n\n⚠️ ${agent.name} 中途出错：${friendlyErr}`
          : `调用本地 ${agent.name} 出错：${friendlyErr}`;
        const updated = this.store.updateMessage(
          conv.id,
          bubble.id,
          { text: errMsg, status, toolHint: '' },
          true
        );
        if (updated) this.broadcast('message_updated', { convId: conv.id, msgId: bubble.id, patch: updated });
        return { replyText: '', mentionSourceText: '' };
      }
    } finally {
      this.activeBubbles.delete(`${conv.id}::${agent.id}`);
      this._releaseAgentSlot(conv.id, agent.id, runState, turnToken);
    }
  }
}

module.exports = { GroupRouter };
