'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.AI_HUB_DATA_DIR || path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'hub-state.json');

function resolveDefaultWorkspace() {
  if (process.env.AI_HUB_DEFAULT_WORKSPACE) return process.env.AI_HUB_DEFAULT_WORKSPACE;
  return path.join(os.homedir(), 'AIHubWorkspace');
}

const DEFAULT_WORKSPACE = resolveDefaultWorkspace();

function ensureDirs() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DEFAULT_WORKSPACE)) {
    try {
      fs.mkdirSync(DEFAULT_WORKSPACE, { recursive: true });
    } catch (_e) {}
  }
}

function inferUnifiedRoot(conversations) {
  const groupAll = conversations.find((c) => c.id === 'group-all');
  if (groupAll && groupAll.workspaceDir) return groupAll.workspaceDir;
  const firstGroup = conversations.find((c) => c.type === 'group' && c.workspaceDir);
  return (firstGroup && firstGroup.workspaceDir) || DEFAULT_WORKSPACE;
}

function buildInitialState(agents) {
  const ws = fs.existsSync(DEFAULT_WORKSPACE)
    ? DEFAULT_WORKSPACE
    : path.join(__dirname, '..', 'workspace');
  if (!fs.existsSync(ws)) fs.mkdirSync(ws, { recursive: true });

  const allIds = agents.map((a) => a.id);

  const conversations = [
    {
      id: 'group-all',
      type: 'group',
      name: '全员工作群',
      members: allIds,
      leaderId: '',
      maxHops: 3,
      groupRule: '大家各司其职：需要谁配合就在回复里 @对方名字，任务完成后直接向用户汇报。',
      workspaceDir: ws,
      updatedAt: Date.now() + 20,
      messages: [
        {
          id: 'welcome-all',
          role: 'system',
          text: '欢迎来到全员工作群！点击下方 @ 胶囊即可指定成员协作，或点 @所有人。',
          createdAt: Date.now(),
        },
      ],
    },
  ];

  for (const agent of agents) {
    conversations.push({
      id: `dm-${agent.id}`,
      type: 'dm',
      agentId: agent.id,
      name: agent.name,
      workspaceDir: ws,
      updatedAt: Date.now(),
      messages: [
        {
          id: `welcome-${agent.id}`,
          role: 'system',
          text: `这里是你和「${agent.name}」的单独对话窗口。`,
          createdAt: Date.now(),
        },
      ],
    });
  }

  return {
    version: 4,
    theme: 'light',
    unifiedRootDir: ws,
    workspaceGuardMode: 'guide',
    sendKeyMode: 'enter',
    privacyMode: false,
    personas: {},
    recommendedRolesEnabled: false,
    personaDefaultCleared: true,
    conversations,
  };
}

function normalizeMaxHops(raw, fallback = 3) {
  if (raw === 0 || raw === '0' || raw === 'unlimited' || raw === Infinity) return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  if (n === 0) return 0;
  return Math.min(Math.max(Math.round(n), 1), 100);
}

class HubStore {
  constructor(agents) {
    ensureDirs();
    this.state = this._loadOrInit(agents);
  }

  _loadOrInit(agents) {
    if (fs.existsSync(STATE_FILE)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        if (parsed && Array.isArray(parsed.conversations)) {
          if (!parsed.unifiedRootDir) {
            parsed.unifiedRootDir = inferUnifiedRoot(parsed.conversations);
          }
          if (parsed.sendKeyMode !== 'enter' && parsed.sendKeyMode !== 'ctrl_enter') {
            parsed.sendKeyMode = 'enter';
          }
          if (typeof parsed.privacyMode !== 'boolean') {
            parsed.privacyMode = false;
          }
          if (!Array.isArray(parsed.extraReadOnlyDirs)) {
            parsed.extraReadOnlyDirs = [];
          } else {
            parsed.extraReadOnlyDirs = parsed.extraReadOnlyDirs
              .map((d) => String(d || '').trim())
              .filter(Boolean);
          }
          // One-time migration: default personas stay blank unless user explicitly applies recommended roles
          if (!parsed.personaDefaultCleared) {
            parsed.personas = {};
            parsed.recommendedRolesEnabled = false;
            parsed.personaDefaultCleared = true;
          }
          // Normalize stale 'streaming' messages left behind by an unclean exit
          let normalized = false;
          for (const c of parsed.conversations) {
            if (c && c.type === 'group' && (!c.collab || typeof c.collab !== 'object')) {
              c.collab = { charter: '', decisions: [], tasks: [], bridgedFiles: [], summarizerId: '' };
            }
            if (!Array.isArray(c.messages)) continue;
            for (const m of c.messages) {
              if (m && m.status === 'streaming') {
                m.status = 'stopped';
                if (!m.text) m.text = '[上次运行未正常结束，已自动标记为停止]';
                normalized = true;
              }
            }
          }
          const syncedDirty = this.syncWithAgents(agents, parsed);
          if (normalized || syncedDirty) this.save(parsed);
          return parsed;
        }
      } catch (err) {
        console.error('[store] hub-state.json 损坏，已备份:', err && err.message ? err.message : err);
        try {
          fs.copyFileSync(STATE_FILE, `${STATE_FILE}.corrupt-${Date.now()}`);
        } catch (_e) {}
      }
    }
    const initial = buildInitialState(agents);
    this.save(initial);
    return initial;
  }

  syncWithAgents(enabledAgents, targetState = this.state) {
    if (!targetState.personas) targetState.personas = {};
    const enabledIds = new Set(enabledAgents.map((a) => a.id));
    const rootDir = targetState.unifiedRootDir || DEFAULT_WORKSPACE;
    let dirty = false;

    for (const agent of enabledAgents) {
      let dm = targetState.conversations.find((c) => c.type === 'dm' && c.agentId === agent.id);
      if (!dm) {
        const folderName = agent.name.replace(/[\\/:*?"<>|]/g, '_');
        const suggestedDir = path.join(rootDir, folderName);
        targetState.conversations.push({
          id: `dm-${agent.id}`,
          type: 'dm',
          agentId: agent.id,
          name: agent.name,
          workspaceDir: fs.existsSync(suggestedDir) ? suggestedDir : rootDir,
          updatedAt: Date.now(),
          messages: [
            {
              id: `welcome-${agent.id}`,
              role: 'system',
              text: `这里是你和「${agent.name}」的单独对话窗口（${agent.quotaTag}）。`,
              createdAt: Date.now(),
            },
          ],
        });
        dirty = true;
      } else {
        if (dm.name !== agent.name) { dm.name = agent.name; dirty = true; }
        if (dm.hidden) { dm.hidden = false; dirty = true; }
      }
    }

    // Preserve disabled agents' DM history & custom group membership instead of deleting them
    for (const c of targetState.conversations) {
      if (c.type === 'dm') {
        const nextHidden = !enabledIds.has(c.agentId);
        if (Boolean(c.hidden) !== nextHidden) { c.hidden = nextHidden; dirty = true; }
      } else if (c.type === 'group' && Array.isArray(c.members)) {
        if (c.id === 'group-all') {
          const prevLen = c.members.length;
          for (const id of enabledIds) {
            if (!c.members.includes(id)) c.members.push(id);
          }
          c.members = c.members.filter((id) => enabledIds.has(id));
          if (c.members.length !== prevLen) dirty = true;
        }
        if (c.leaderId && !enabledIds.has(c.leaderId)) { c.leaderId = ''; dirty = true; }
      }
    }

    if (targetState === this.state) this.save();
    return dirty;
  }

  save(stateObj = this.state) {
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(stateObj, null, 2), 'utf8');
    fs.renameSync(tmp, STATE_FILE);
  }

  getPublicSnapshot() {
    return {
      theme: this.state.theme || 'light',
      unifiedRootDir: this.state.unifiedRootDir || DEFAULT_WORKSPACE,
      workspaceGuardMode: this.state.workspaceGuardMode === 'strict' ? 'strict' : 'guide',
      extraReadOnlyDirs: Array.isArray(this.state.extraReadOnlyDirs) ? this.state.extraReadOnlyDirs : [],
      sendKeyMode: this.state.sendKeyMode === 'ctrl_enter' ? 'ctrl_enter' : 'enter',
      privacyMode: Boolean(this.state.privacyMode),
      personas: this.state.personas || {},
      recommendedRolesEnabled: Boolean(this.state.recommendedRolesEnabled),
      conversations: (this.state.conversations || []).filter((c) => !(c.type === 'dm' && c.hidden)),
      defaultWorkspace: this.state.unifiedRootDir || DEFAULT_WORKSPACE,
    };
  }

  setExtraReadOnlyDirs(dirs) {
    const seen = new Set();
    const out = [];
    for (const raw of Array.isArray(dirs) ? dirs : []) {
      const clean = String(raw || '').trim().replace(/[\\/]+$/, '');
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
    }
    this.state.extraReadOnlyDirs = out.slice(0, 30);
    this.save();
    return this.state.extraReadOnlyDirs;
  }

  addExtraReadOnlyDir(dir) {
    const cur = Array.isArray(this.state.extraReadOnlyDirs) ? this.state.extraReadOnlyDirs : [];
    return this.setExtraReadOnlyDirs([...cur, dir]);
  }

  setPreferences({ sendKeyMode, privacyMode } = {}) {
    if (sendKeyMode !== undefined) {
      this.state.sendKeyMode = sendKeyMode === 'ctrl_enter' ? 'ctrl_enter' : 'enter';
    }
    if (privacyMode !== undefined) {
      this.state.privacyMode = Boolean(privacyMode);
    }
    this.save();
    return {
      sendKeyMode: this.state.sendKeyMode === 'ctrl_enter' ? 'ctrl_enter' : 'enter',
      privacyMode: Boolean(this.state.privacyMode),
    };
  }

  setWorkspaceGuardMode(mode) {
    this.state.workspaceGuardMode = mode === 'strict' ? 'strict' : 'guide';
    this.save();
    return this.state.workspaceGuardMode;
  }

  setUnifiedRoot(rootDir, enabledAgents) {
    const clean = String(rootDir || '').trim();
    if (!clean) throw new Error('统一根目录不能为空');
    if (!fs.existsSync(clean)) fs.mkdirSync(clean, { recursive: true });
    this.state.unifiedRootDir = clean;

    for (const c of this.state.conversations) {
      if (c.type === 'group') {
        c.workspaceDir = clean;
      } else if (c.type === 'dm') {
        const ag = enabledAgents.find((a) => a.id === c.agentId);
        const safeName = ((ag && ag.name) || c.name || c.agentId).replace(/[\\/:*?"<>|]/g, '_');
        const sub = path.join(clean, safeName);
        if (!fs.existsSync(sub)) fs.mkdirSync(sub, { recursive: true });
        c.workspaceDir = sub;
      }
    }
    this.save();
    return this.getPublicSnapshot();
  }

  setTheme(theme) {
    this.state.theme = theme === 'dark' ? 'dark' : 'light';
    this.save();
  }

  setPersona(agentId, text) {
    if (!this.state.personas) this.state.personas = {};
    this.state.personas[agentId] = String(text || '').trim();
    this.save();
  }

  applyRecommendedPersonas(presetsMap, enabledAgents = []) {
    const next = {};
    for (const ag of enabledAgents) {
      if (presetsMap[ag.id]) next[ag.id] = presetsMap[ag.id];
    }
    this.state.personas = next;
    this.state.recommendedRolesEnabled = true;
    this.save();
    return this.getPublicSnapshot();
  }

  clearAllPersonas() {
    this.state.personas = {};
    this.state.recommendedRolesEnabled = false;
    this.save();
    return this.getPublicSnapshot();
  }

  getConversation(convId) {
    return this.state.conversations.find((c) => c.id === convId) || null;
  }

  createGroup({ name, members, leaderId, groupRule, maxHops, parallelMode, workspaceDir }) {
    const cleanMembers = Array.isArray(members) && members.length > 0 ? members : [];
    const fallbackWs = this.state.unifiedRootDir || DEFAULT_WORKSPACE;
    const ws = workspaceDir && fs.existsSync(workspaceDir) ? workspaceDir : fallbackWs;
    const conv = {
      id: `group-${crypto.randomBytes(4).toString('hex')}`,
      type: 'group',
      name: String(name || '新建工作群').trim() || '新建工作群',
      members: cleanMembers,
      leaderId: cleanMembers.includes(leaderId) ? leaderId : '',
      maxHops: normalizeMaxHops(maxHops, 3),
      parallelMode: Boolean(parallelMode),
      groupRule: String(groupRule || '').trim(),
      collab: { charter: '', decisions: [], tasks: [], bridgedFiles: [], summarizerId: '' },
      workspaceDir: ws,
      updatedAt: Date.now(),
      messages: [
        {
          id: `sys-${crypto.randomBytes(4).toString('hex')}`,
          role: 'system',
          text: `群聊「${String(name || '新建工作群').trim()}」已创建（共 ${cleanMembers.length} 位 AI 成员）。`,
          createdAt: Date.now(),
        },
      ],
    };
    this.state.conversations.unshift(conv);
    this.save();
    return conv;
  }

  updateGroup(convId, patch) {
    const conv = this.getConversation(convId);
    if (!conv || conv.type !== 'group') return null;
    if (patch.name !== undefined) conv.name = String(patch.name).trim() || conv.name;
    if (Array.isArray(patch.members) && patch.members.length > 0) {
      conv.members = patch.members;
      if (conv.leaderId && !conv.members.includes(conv.leaderId)) conv.leaderId = '';
    }
    if (patch.leaderId !== undefined) {
      conv.leaderId = conv.members.includes(patch.leaderId) ? patch.leaderId : '';
    }
    if (patch.groupRule !== undefined) conv.groupRule = String(patch.groupRule).trim();
    if (patch.maxHops !== undefined) {
      conv.maxHops = normalizeMaxHops(patch.maxHops, conv.maxHops === 0 ? 0 : (conv.maxHops || 3));
    }
    if (patch.parallelMode !== undefined) {
      conv.parallelMode = Boolean(patch.parallelMode);
    }
    if (patch.workspaceDir !== undefined && String(patch.workspaceDir).trim()) {
      conv.workspaceDir = String(patch.workspaceDir).trim();
    }
    conv.updatedAt = Date.now();
    this.save();
    return conv;
  }

  deleteGroup(convId) {
    if (convId === 'group-all') return false;
    const idx = this.state.conversations.findIndex((c) => c.id === convId && c.type === 'group');
    if (idx === -1) return false;
    this.state.conversations.splice(idx, 1);
    this.save();
    return true;
  }

  setWorkspace(convId, workspaceDir) {
    const conv = this.getConversation(convId);
    if (!conv) return null;
    const dir = String(workspaceDir || '').trim();
    if (!dir) return null;
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    conv.workspaceDir = dir;
    this.save();
    return conv;
  }

  clearMessages(convId) {
    const conv = this.getConversation(convId);
    if (!conv) return null;
    conv.messages = [
      {
        id: `sys-${crypto.randomBytes(4).toString('hex')}`,
        role: 'system',
        text: '聊天记录已清空，下次发消息将开启全新上下文（本地文件夹里的文件未受影响）。',
        createdAt: Date.now(),
      },
    ];
    conv.updatedAt = Date.now();
    this.save();
    return conv;
  }

  insertTopicDivider(convId, title = '') {
    const conv = this.getConversation(convId);
    if (!conv) return null;
    const existingCount = (conv.messages || []).filter((m) => m.role === 'topic_divider').length;
    const label = String(title || '').trim() || `新话题 #${existingCount + 1}`;
    const divider = {
      id: `topic-${crypto.randomBytes(4).toString('hex')}`,
      role: 'topic_divider',
      title: label,
      text: label,
      status: 'done',
      createdAt: Date.now(),
    };
    conv.messages.push(divider);
    conv.updatedAt = Date.now();
    this.save();
    return divider;
  }

  renameTopicDivider(convId, topicId, title) {
    const conv = this.getConversation(convId);
    if (!conv) return null;
    const t = conv.messages.find((m) => m.id === topicId && m.role === 'topic_divider');
    if (!t) return null;
    const label = String(title || '').trim();
    if (!label) return null;
    t.title = label;
    t.text = label;
    this.save();
    return t;
  }

  exportConversationMarkdown(convId, topicId = '') {
    const conv = this.getConversation(convId);
    if (!conv) return null;
    let msgs = conv.messages || [];
    let heading = conv.name || conv.id;
    if (topicId) {
      const startIdx = msgs.findIndex((m) => m.id === topicId && m.role === 'topic_divider');
      if (startIdx !== -1) {
        heading = `${conv.name} · ${msgs[startIdx].title || '话题'}`;
        let endIdx = msgs.length;
        for (let i = startIdx + 1; i < msgs.length; i++) {
          if (msgs[i].role === 'topic_divider') { endIdx = i; break; }
        }
        msgs = msgs.slice(startIdx, endIdx);
      }
    }
    const lines = [`# ${heading}`, '', `> 导出时间：${new Date().toLocaleString('zh-CN')}`, ''];
    for (const m of msgs) {
      if (m.role === 'topic_divider') {
        lines.push(`\n---\n\n## 话题：${m.title || m.text}\n`);
      } else if (m.role === 'system') {
        lines.push(`*${m.text}*\n`);
      } else {
        const speaker = m.role === 'user' ? '我' : m.senderName || m.agentId || 'AI';
        lines.push(`### ${speaker}\n\n${m.text || ''}\n`);
      }
    }
    return { filename: `${heading.replace(/[\\/:*?"<>|]/g, '_')}.md`, content: lines.join('\n') };
  }

  appendMessage(convId, msg) {
    const conv = this.getConversation(convId);
    if (!conv) return null;
    const full = {
      id: msg.id || `msg-${crypto.randomBytes(5).toString('hex')}`,
      role: msg.role,
      agentId: msg.agentId || null,
      senderName: msg.senderName || null,
      text: msg.text || '',
      status: msg.status || 'done',
      toolHint: msg.toolHint || '',
      touchedFiles: Array.isArray(msg.touchedFiles) ? msg.touchedFiles : [],
      artifacts: Array.isArray(msg.artifacts) ? msg.artifacts : [],
      savedImages: Array.isArray(msg.savedImages) ? msg.savedImages : [],
      attachments: Array.isArray(msg.attachments) ? msg.attachments : [],
      execSummary: msg.execSummary || '',
      viaMcp: Boolean(msg.viaMcp),
      createdAt: msg.createdAt || Date.now(),
    };
    conv.messages.push(full);
    conv.updatedAt = Date.now();
    this.save();
    return full;
  }

  updateMessage(convId, msgId, patch, persist = true) {
    const conv = this.getConversation(convId);
    if (!conv) return null;
    const target = conv.messages.find((m) => m.id === msgId);
    if (!target) return null;
    Object.assign(target, patch);
    conv.updatedAt = Date.now();
    if (persist) this.save();
    return target;
  }
}

module.exports = { HubStore, normalizeMaxHops, DEFAULT_WORKSPACE };
