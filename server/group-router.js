'use strict';

const { resolveRootBoundary, snapshotDirMtimes, diffSnapshots } = require('./workspace-guard');

class GroupRouter {
  constructor({ agents, store, pool, usageLedger, sessionStore, broadcast }) {
    this.agents = agents;
    this.agentsMap = new Map(agents.map((a) => [a.id, a]));
    this.store = store;
    this.pool = pool;
    this.usageLedger = usageLedger || null;
    this.sessionStore = sessionStore || null;
    this.broadcast = broadcast;
    this.runningConvs = new Map();
    this.primedSessions = new Set();
    this.lastSeenMsgIds = new Map(); // `${convId}::${agentId}` -> Set of seen message ids
    this.mcpPostedThisTurn = new Map(); // `${convId}::${agentId}` -> last text posted via MCP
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
    const lim = Math.max(1, Math.min(50, Number(limit) || 15));
    const list = (conv.messages || [])
      .filter((m) => m.role !== 'system' && m.role !== 'topic_divider' && m.text && m.text.trim())
      .slice(-lim)
      .map((m) => ({
        id: m.id,
        sender: m.role === 'user' ? '用户' : m.senderName || m.agentId || 'AI',
        text: m.text,
        createdAt: m.createdAt,
      }));
    return { convId: conv.id, messages: list };
  }

  handleMcpPost({ convId, agentId, text }) {
    const conv = this.store.getConversation(convId);
    if (!conv || conv.type !== 'group') throw new Error('群聊不存在');
    const agent = this.agentsMap.get(agentId);
    if (!agent) throw new Error('未知 AI 成员');
    const clean = String(text || '').trim();
    if (!clean) throw new Error('消息内容不能为空');

    const msg = this.store.appendMessage(convId, {
      role: 'agent',
      agentId: agent.id,
      senderName: agent.name,
      text: clean,
      status: 'done',
      viaMcp: true,
    });
    this.broadcast('message_added', { convId, message: msg });
    this._markSeen(conv, agent.id);
    const mcpKey = `${convId}::${agent.id}`;
    const prevList = this.mcpPostedThisTurn.get(mcpKey);
    const list = Array.isArray(prevList) ? prevList : [];
    list.push(clean);
    this.mcpPostedThisTurn.set(mcpKey, list);
    return { ok: true, messageId: msg.id };
  }

  updateAgents(agents) {
    this.agents = agents;
    this.agentsMap = new Map(agents.map((a) => [a.id, a]));
  }

  isRunning(convId) {
    return this.runningConvs.get(convId) || null;
  }

  stopConversation(convId) {
    const state = this.runningConvs.get(convId);
    if (state) state.cancelled = true;
    if (typeof this.pool.abortConversationTurns === 'function') {
      this.pool.abortConversationTurns(convId);
    } else {
      this.pool.resetConversationSessions(convId);
    }
    this.runningConvs.delete(convId);
    this.broadcast('conv_state', { convId, running: null });
  }

  resetConversation(convId) {
    const state = this.runningConvs.get(convId);
    if (state) state.cancelled = true;
    this.pool.resetConversationSessions(convId);
    this.runningConvs.delete(convId);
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

    const lower = text.toLowerCase();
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
    const attList = Array.isArray(attachments) ? attachments : [];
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

    const runState = { cancelled: false, currentAgentId: agent.id, hop: 1, maxHops: 1 };
    this.runningConvs.set(conv.id, runState);
    this.broadcast('conv_state', { convId: conv.id, running: runState });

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
      if (this.runningConvs.get(conv.id) === runState) {
        this.runningConvs.delete(conv.id);
        this.broadcast('conv_state', { convId: conv.id, running: null });
      }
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
    const mentionAll = this.isMentionAll(userText);
    let queue = mentionAll
      ? [...conv.members]
      : this.extractMentions(userText, conv.members);

    if (queue.length === 0) {
      if (conv.leaderId && conv.members.includes(conv.leaderId)) {
        queue = [conv.leaderId];
      } else {
        const sysMsg = this.store.appendMessage(conv.id, {
          role: 'system',
          text: '提示：群聊中请点下方 @ 胶囊指定成员（或 @所有人），也可点聊天右上角「··· → 群成员与上下级」设一位默认接单的组长。',
          status: 'done',
        });
        this.broadcast('message_added', { convId: conv.id, message: sysMsg });
        return;
      }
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
    const maxRounds = Math.min(Math.max(Number(conv.maxHops) || 3, 1), 6);
    const maxHops = mentionAll ? Math.max(maxRounds, conv.members.length) : maxRounds;
    const runState = { cancelled: false, currentAgentId: initialQueue[0], hop: 0, maxHops };
    this.runningConvs.set(conv.id, runState);

    try {
      if (conv.parallelMode) {
        let wave = [...initialQueue];
        let round = 0;
        const runMaxRounds = mentionAll ? 1 : maxRounds;
        runState.maxHops = runMaxRounds;

        while (wave.length > 0 && !runState.cancelled) {
          if (round >= runMaxRounds) {
            const limitMsg = this.store.appendMessage(conv.id, {
              role: 'system',
              text: `已自动配合接力 ${runMaxRounds} 轮，自动暂停等你拍板（可点击消息下方「唤醒被 @ 成员接力」继续）。`,
              status: 'done',
            });
            this.broadcast('message_added', { convId: conv.id, message: limitMsg });
            break;
          }

          round += 1;
          runState.hop = round;
          runState.currentAgentId = wave[0];
          this.broadcast('conv_state', { convId: conv.id, running: { ...runState, parallel: wave.length > 1 } });

          const roundRelayCtx = round === 1 ? relayContextMsg : null;
          const roundAtts = round === 1 ? attachments : [];
          const results = await Promise.all(
            wave.map(async (agentId) => {
              const ag = this.agentsMap.get(agentId);
              if (!ag) return { agentId, mentionSourceText: '' };
              const promptBuilder = (hasPriorContext, excludeIds, onDeliveredSnap) =>
                this._buildGroupPrompt(
                  conv,
                  ag,
                  allowedRoot,
                  roundAtts,
                  hasPriorContext,
                  excludeIds,
                  onDeliveredSnap,
                  roundRelayCtx
                );
              const openaiHistory =
                ag.mode === 'openai-compat' ? this._buildOpenAiHistory(conv, true, ag) : null;
              const res = await this._executeAgentBubble(conv, ag, null, runState, allowedRoot, roundAtts, {
                promptBuilder,
                openaiHistory,
              });
              return { agentId, mentionSourceText: (res && res.mentionSourceText) || '' };
            })
          );

          if (runState.cancelled || mentionAll) break;

          const nextWave = [];
          for (const r of results) {
            if (!r.mentionSourceText) continue;
            const downstream = this._extractRelayTargets(r.mentionSourceText, conv, r.agentId, false);
            for (const targetId of downstream) {
              if (!nextWave.includes(targetId)) nextWave.push(targetId);
            }
          }
          wave = nextWave;
        }
        return;
      }

      const queue = [...initialQueue];
      const initialSet = new Set(initialQueue);
      while (queue.length > 0 && !runState.cancelled) {
        if (runState.hop >= maxHops) {
          const limitMsg = this.store.appendMessage(conv.id, {
            role: 'system',
            text: `已自动配合接力 ${maxHops} 棒，自动暂停等你拍板（防止后台无限互聊消耗额度；如需继续可直接 @对应成员或点消息下方接力按钮）。`,
            status: 'done',
          });
          this.broadcast('message_added', { convId: conv.id, message: limitMsg });
          break;
        }

        const nextAgentId = queue.shift();
        const agent = this.agentsMap.get(nextAgentId);
        if (!agent) continue;

        runState.hop += 1;
        runState.currentAgentId = agent.id;
        this.broadcast('conv_state', { convId: conv.id, running: { ...runState } });

        const useRelayCtx = relayContextMsg && initialSet.has(agent.id) ? relayContextMsg : null;
        const promptBuilder = (hasPriorContext, excludeIds, onDeliveredSnap) =>
          this._buildGroupPrompt(
            conv,
            agent,
            allowedRoot,
            attachments,
            hasPriorContext,
            excludeIds,
            onDeliveredSnap,
            useRelayCtx
          );
        const openaiHistory =
          agent.mode === 'openai-compat' ? this._buildOpenAiHistory(conv, true, agent) : null;
        const res = await this._executeAgentBubble(conv, agent, null, runState, allowedRoot, attachments, {
          promptBuilder,
          openaiHistory,
        });

        if (runState.cancelled) break;

        const mentionText = (res && res.mentionSourceText) || '';
        if (mentionText && !mentionAll) {
          const downstream = this._extractRelayTargets(mentionText, conv, agent.id, false);
          for (const targetId of downstream) {
            if (!queue.includes(targetId)) queue.push(targetId);
          }
        }
      }
    } finally {
      if (this.runningConvs.get(conv.id) === runState) {
        this.runningConvs.delete(conv.id);
        this.broadcast('conv_state', { convId: conv.id, running: null });
      }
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
    relayContextMsg = null
  ) {
    const primeKey = `${conv.id}::${agent.id}`;
    const saved =
      this.sessionStore && typeof this.sessionStore.get === 'function'
        ? this.sessionStore.get(conv.id, agent.id)
        : null;
    const isPrimed = Boolean(hasPriorContext && (this.primedSessions.has(primeKey) || (saved && saved.primed)));
    const isWebAgent = agent.mode === 'gemini-web' || agent.mode === 'web-bridge';
    const hasMcp = Boolean(agent.mode === 'acp' && this.pool && typeof this.pool.hasMcpBridge === 'function' && this.pool.hasMcpBridge());

    const unseen = this._getUnseenMessages(conv, agent.id, isPrimed, excludeIds);
    const lines = unseen.map((m) => {
      const speaker = m.role === 'user' ? '用户' : m.senderName || m.agentId;
      return `${speaker}：${m.text}`;
    });
    if (relayContextMsg && relayContextMsg.text) {
      const relaySpeaker = relayContextMsg.senderName || relayContextMsg.agentId || '同事';
      const alreadyIncluded = unseen.some((m) => m.id === relayContextMsg.id);
      if (!alreadyIncluded) {
        lines.push(`请接力响应「${relaySpeaker}」的点名：\n${relaySpeaker}：${relayContextMsg.text}`);
      } else {
        lines.push(`（以上包含「${relaySpeaker}」对你的点名，请直接接力回应。）`);
      }
    }
    const transcript = lines.join('\n');

    const attHint =
      !isWebAgent && attachments && attachments.length
        ? `\n附件：${attachments.map((a) => `${a.name} (${a.absPath})`).join('、')}`
        : '';

    // Snapshot delivered message IDs; commit them ONLY after runTurn succeeds
    if (typeof onDeliveredSnap === 'function') {
      onDeliveredSnap(unseen.map((m) => m.id).filter(Boolean));
    }
    this.mcpPostedThisTurn.delete(primeKey);

    // Subsequent turns with live/resumed session: ONLY send clean incremental chat lines!
    if (isPrimed) {
      return `${transcript || '请继续跟进。'}${attHint}`;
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
    const headerLines = [`[群聊：${conv.name}｜你是 ${agent.name}｜成员：${memberNames}｜需指派或请人接力时直接写 @成员名]`];
    if (conv.groupRule && conv.groupRule.trim() && !/需要谁配合就在回复里/.test(conv.groupRule)) {
      headerLines.push(`群规：${conv.groupRule.trim()}`);
    }
    if (persona) {
      headerLines.push(`分工：${persona.trim()}`);
    }
    if (!isWebAgent) {
      headerLines.push(`默认产出目录：${conv.workspaceDir}（生成的文档、代码、素材请优先保存在此目录；可自由读取电脑上已有项目作为参考）。`);
      if (hasMcp) {
        headerLines.push('已接入 workgroup-chat MCP，可直接调用工具读写群消息。');
      }
    }

    return `${headerLines.join('\n')}\n\n${transcript}${attHint}`;
  }

  async _executeAgentBubble(conv, agent, promptText, runState, allowedRoot, attachments = [], opts = {}) {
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
    this.broadcast('message_added', { convId: conv.id, message: bubble });

    let beforeSnap = new Map();
    try {
      beforeSnap = snapshotDirMtimes(allowedRoot);
    } catch (_e) {}
    const blockedPaths = [];
    let lastBroadcast = 0;
    let deliveredIdsSnap = [];
    const excludeIds = new Set([bubble.id]);
    const wrappedPromptBuilder =
      typeof opts.promptBuilder === 'function'
        ? (hasPriorContext) =>
            opts.promptBuilder(hasPriorContext, excludeIds, (ids) => {
              deliveredIdsSnap = Array.isArray(ids) ? ids : [];
            })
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
        attachments,
        onChunk: (_delta, fullText) => {
          if (runState.cancelled) return;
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
          if (runState.cancelled) return;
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

      if (runState.cancelled) {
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
      const mcpList = Array.isArray(mcpRaw) ? mcpRaw : mcpRaw ? [mcpRaw] : [];
      this.mcpPostedThisTurn.delete(`${conv.id}::${agent.id}`);
      const mcpAllText = mcpList.join('\n');
      const mcpLast = mcpList.length > 0 ? mcpList[mcpList.length - 1] : '';
      const rawFinal = (result && result.text && result.text.trim()) || '';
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
      // If agent already posted the exact text via MCP tool, avoid echoing a duplicate bubble
      if (mcpLast && (!rawFinal || rawFinal === mcpLast)) {
        const idx = conv.messages.findIndex((m) => m.id === bubble.id);
        if (idx !== -1) conv.messages.splice(idx, 1);
        if (typeof this.store.save === 'function') this.store.save();
        else if (typeof this.store._save === 'function') this.store._save();
        this.broadcast('conv_updated', { conversation: conv });
        return { replyText: mcpLast, mentionSourceText };
      }
      const updated = this.store.updateMessage(
        conv.id,
        bubble.id,
        { text: finalText, status: 'done', toolHint: '', touchedFiles, savedImages },
        true
      );
      if (updated) this.broadcast('message_updated', { convId: conv.id, msgId: bubble.id, patch: updated });
      return { replyText: finalText, mentionSourceText };
    } catch (err) {
      const status = runState.cancelled ? 'stopped' : 'error';
      const cur = conv.messages.find((m) => m.id === bubble.id);
      let friendlyErr = err.message || '';
      if (/Authentication required/i.test(friendlyErr)) {
        friendlyErr = `${agent.name} CLI 尚未完成登录授权（桌面端与 CLI 登录态隔离）。请在终端运行一次对应登录命令完成授权（如 WorkBuddy 运行 codebuddy 后输入 /login），然后再发消息。`;
      }
      const hasPartial = Boolean(cur && cur.text && cur.text.trim());
      const errMsg = runState.cancelled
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
  }
}

module.exports = { GroupRouter };
