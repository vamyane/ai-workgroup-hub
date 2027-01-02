(function () {
  'use strict';

  const { escapeHtml, renderMessageHtml } = window.MarkdownLite;
  const { renderAgentIcon, renderGroupCollage } = window.AvatarHelper;
  const { openGroupModal, openWorkspaceModal, openGroupModelsModal } = window.HubModals;
  const { openAgentsManagerModal } = window.AgentsModal;
  const { showDmContextMenu, initCollapsibleSections, initSidebarResizer, initComposerResizer } = window.SidebarMenu;
  const { openOnboardingWizard } = window.OnboardingModal;
  const { initAttachments } = window.AttachmentsUI;
  const { renderGlobalActiveBar, wrapAvatarWithStatus } = window.StatusIndicators;
  const { openBrowserSettingsModal } = window.BrowserSettingsModal;
  const { openUsageModal } = window.UsageModal;
  const { openTopicsDrawer } = window.TopicsDrawer;
  const { openModsModal } = window.ModsModal;
  const SettingsHub = window.SettingsHub;
  const ChatHeaderMenu = window.ChatHeaderMenu;

  if (window.desktopBridge) {
    document.documentElement.classList.add('is-desktop');
    if (window.desktopBridge.hasMica) {
      document.documentElement.classList.add('is-win11-mica');
    }
  }

  const state = {
    agents: [],
    agentsMap: new Map(),
    personas: {},
    conversations: [],
    unifiedRootDir: '',
    workspaceGuardMode: 'guide',
    extraReadOnlyDirs: [],
    sendKeyMode: 'enter',
    privacyMode: false,
    defaultWorkspace: '',
    activeConvId: null,
    running: {},
    theme: 'light',
    capsCache: {},
    activeAgents: {},
    agentHealth: {},
    pendingApprovals: [],
  };
  let isSendingMsg = false;
  let atSelectedIdx = 0;

  const els = {
    globalActiveBar: document.getElementById('globalActiveBar'),
    btnSettingsHub: document.getElementById('btnSettingsHub'),
    btnTopics: document.getElementById('btnTopics'),
    btnChatMenu: document.getElementById('btnChatMenu'),
    groupList: document.getElementById('groupList'),
    dmList: document.getElementById('dmList'),
    btnThemeToggle: document.getElementById('btnThemeToggle'),
    themeIconMoon: document.getElementById('themeIconMoon'),
    themeIconSun: document.getElementById('themeIconSun'),
    btnNewGroup: document.getElementById('btnNewGroup'),
    headerAvatar: document.getElementById('headerAvatar'),
    chatTitle: document.getElementById('chatTitle'),
    chatLeaderTag: document.getElementById('chatLeaderTag'),
    chatSubtitle: document.getElementById('chatSubtitle'),
    runningBanner: document.getElementById('runningBanner'),
    runningText: document.getElementById('runningText'),
    btnStopRun: document.getElementById('btnStopRun'),
    collabBarHost: document.getElementById('collabBarHost'),
    guardApprovalTray: document.getElementById('guardApprovalTray'),
    messageStream: document.getElementById('messageStream'),
    mentionBar: document.getElementById('mentionBar'),
    mentionPills: document.getElementById('mentionPills'),
    parallelToggleWrap: document.getElementById('parallelToggleWrap'),
    chkParallelMode: document.getElementById('chkParallelMode'),
    relayRoundsWrap: document.getElementById('relayRoundsWrap'),
    selGroupMaxHops: document.getElementById('selGroupMaxHops'),
    summarizerWrap: document.getElementById('summarizerWrap'),
    selGroupSummarizer: document.getElementById('selGroupSummarizer'),
    dmControlBar: document.getElementById('dmControlBar'),
    webModeCtrlWrap: document.getElementById('webModeCtrlWrap'),
    selLiveWebMode: document.getElementById('selLiveWebMode'),
    selLiveModel: document.getElementById('selLiveModel'),
    selLiveEffort: document.getElementById('selLiveEffort'),
    lblLiveEffort: document.getElementById('lblLiveEffort'),
    effortCtrlWrap: document.getElementById('effortCtrlWrap'),
    composerArea: document.getElementById('composerArea'),
    attachmentBar: document.getElementById('attachmentBar'),
    btnAddAttachment: document.getElementById('btnAddAttachment'),
    chatFileInput: document.getElementById('chatFileInput'),
    btnNewTopic: document.getElementById('btnNewTopic'),
    atPopup: document.getElementById('atPopup'),
    msgInput: document.getElementById('msgInput'),
    btnSend: document.getElementById('btnSend'),
    privacyBadge: document.getElementById('privacyBadge'),
  };

  function getSendHintText() {
    return state.sendKeyMode === 'ctrl_enter'
      ? 'Ctrl+Enter 发送，Enter 换行'
      : 'Enter 发送，Shift+Enter 换行';
  }

  function applyPreferences({ sendKeyMode, privacyMode } = {}) {
    if (sendKeyMode !== undefined) {
      state.sendKeyMode = sendKeyMode === 'ctrl_enter' ? 'ctrl_enter' : 'enter';
    }
    if (privacyMode !== undefined) {
      state.privacyMode = Boolean(privacyMode);
    }
    document.documentElement.classList.toggle('is-privacy-mode', state.privacyMode);
    if (els.privacyBadge) els.privacyBadge.classList.toggle('hidden', !state.privacyMode);
    if (els.btnSend) {
      els.btnSend.title = state.sendKeyMode === 'ctrl_enter' ? '发送 (Ctrl+Enter)' : '发送 (Enter)';
    }
    const conv = activeConv();
    if (conv && els.msgInput) {
      if (conv.type === 'group') {
        const leader = conv.leaderId ? state.agentsMap.get(conv.leaderId) : null;
        els.msgInput.placeholder = leader
          ? `输入消息交由 @${leader.name} 统筹分配，或点上方 @ 指定成员（${getSendHintText()}）`
          : `输入消息，可 @ 指定成员协作（${getSendHintText()}）`;
      } else {
        const agent = state.agentsMap.get(conv.agentId);
        els.msgInput.placeholder = `给 ${agent ? agent.name : 'AI'} 发消息（${getSendHintText()}）`;
      }
    }
  }

  const attachmentsCtrl = initAttachments({
    inputEl: els.msgInput,
    dropEl: els.composerArea,
    barEl: els.attachmentBar,
    addBtnEl: els.btnAddAttachment,
    fileInputEl: els.chatFileInput,
    getConvId: () => state.activeConvId,
  });

  async function api(url, method = 'GET', body = null) {
    const opts = { method, headers: {} };
    if (body !== null) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(url, opts);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '请求失败');
    return data;
  }

  function applyTheme(theme) {
    state.theme = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', state.theme);
    if (els.themeIconMoon && els.themeIconSun) {
      els.themeIconMoon.classList.toggle('hidden', state.theme === 'dark');
      els.themeIconSun.classList.toggle('hidden', state.theme !== 'dark');
    }
    if (els.btnThemeToggle) {
      els.btnThemeToggle.title = state.theme === 'dark' ? '切换为浅色外观' : '切换为深色外观';
    }
    if (window.desktopBridge && window.desktopBridge.setNativeTheme) {
      window.desktopBridge.setNativeTheme(state.theme);
    }
  }

  function activeConv() {
    return state.conversations.find((c) => c.id === state.activeConvId) || null;
  }

  function shortenPath(p) {
    if (!p) return '未设置';
    if (p.length <= 24) return p;
    const parts = p.split(/[\\/]/);
    if (parts.length <= 2) return p;
    return `${parts[0]}\\...\\${parts[parts.length - 1]}`;
  }

  function renderSidebar() {
    const groups = state.conversations.filter((c) => c.type === 'group');
    const dms = state.conversations
      .filter((c) => c.type === 'dm')
      .sort((a, b) => {
        const pa = state.agentsMap.get(a.agentId)?.pinned ? 1 : 0;
        const pb = state.agentsMap.get(b.agentId)?.pinned ? 1 : 0;
        return pb - pa;
      });

    els.groupList.innerHTML = groups
      .map((g) => {
        const isActive = g.id === state.activeConvId;
        const last = g.messages && g.messages.length ? g.messages[g.messages.length - 1] : null;
        const preview = last
          ? `${last.senderName ? last.senderName + ': ' : ''}${String(last.text || '').replace(/\s+/g, ' ').slice(0, 26)}`
          : '点击进入群聊';
        const leader = g.leaderId ? state.agentsMap.get(g.leaderId) : null;
        const isBusy = Boolean(state.running[g.id]);
        return `
        <div class="conv-item ${isActive ? 'active' : ''}" data-conv-id="${escapeHtml(g.id)}">
          ${renderGroupCollage(g.members, state.agentsMap, 40)}
          <div class="conv-meta">
            <div class="conv-name-row">
              <span class="conv-name">${escapeHtml(g.name)}</span>
              <span class="conv-badge-mini">${isBusy ? '执行中' : leader ? '组长:' + escapeHtml(leader.name) : g.members.length + '人'}</span>
            </div>
            <div class="conv-preview">${escapeHtml(preview)}</div>
          </div>
        </div>`;
      })
      .join('');

    els.dmList.innerHTML = dms
      .map((d) => {
        const agent = state.agentsMap.get(d.agentId);
        if (!agent) return '';
        const isActive = d.id === state.activeConvId;
        const last = d.messages && d.messages.length ? d.messages[d.messages.length - 1] : null;
        const preview =
          last && last.role !== 'system'
            ? String(last.text || '').replace(/\s+/g, ' ').slice(0, 26)
            : agent.specialty;
        const isBusy = Boolean(state.running[d.id]);
        const isWorking = Boolean(state.activeAgents && state.activeAgents[agent.id]);
        const health = (state.agentHealth && state.agentHealth[agent.id]) || 'ready';
        return `
        <div class="conv-item dm-conv-item ${isActive ? 'active' : ''}" data-conv-id="${escapeHtml(d.id)}" data-agent-id="${escapeHtml(agent.id)}">
          ${wrapAvatarWithStatus(agent, 40, { isWorking, health })}
          <div class="conv-meta">
            <div class="conv-name-row">
              <span class="conv-name">${agent.pinned ? '<span class="pin-badge">置顶</span>' : ''}${escapeHtml(agent.name)}</span>
              ${isWorking || isBusy ? '<span class="conv-badge-mini working-pill">干活中<span class="wave-bars"><i></i><i></i><i></i></span></span>' : ''}
            </div>
            <div class="conv-preview">${escapeHtml(preview)}</div>
          </div>
        </div>`;
      })
      .join('');

    document.querySelectorAll('.conv-item').forEach((el) => {
      el.addEventListener('click', () => {
        selectConversation(el.getAttribute('data-conv-id'));
      });
    });

    document.querySelectorAll('.dm-conv-item').forEach((el) => {
      el.addEventListener('contextmenu', (e) => {
        const agentId = el.getAttribute('data-agent-id');
        const convId = el.getAttribute('data-conv-id');
        const agent = state.agentsMap.get(agentId);
        const conv = state.conversations.find((c) => c.id === convId);
        if (!agent) return;
        showDmContextMenu(e, {
          agent,
          conv,
          isDesktop: Boolean(window.desktopBridge && window.desktopBridge.openFolder),
          onRename: async () => {
            const next = prompt(`请输入「${agent.name}」的新名字（改名后全群称呼同步生效）：`, agent.name);
            if (!next || !next.trim() || next.trim() === agent.name) return;
            await api(`/api/agents/${encodeURIComponent(agent.id)}/rename`, 'POST', { name: next.trim() });
          },
          onPin: async () => {
            await api(`/api/agents/${encodeURIComponent(agent.id)}/pin`, 'POST');
          },
          onEdit: () => {
            openAgentsManagerModal({
              onChanged: async () => {
                await refreshBootstrap();
              },
            });
          },
          onOpenDir: () => {
            if (conv && window.desktopBridge && window.desktopBridge.openFolder) {
              window.desktopBridge.openFolder(conv.workspaceDir);
            }
          },
          onToggleCollapse: () => {
            if (window._sidebarSections) window._sidebarSections.toggleDms();
          },
          onHide: async () => {
            await api(`/api/agents/${encodeURIComponent(agent.id)}/enabled`, 'POST', { enabled: false });
            await refreshBootstrap();
          },
          onRemove: async () => {
            if (!confirm(`确定移除「${agent.name}」吗？\n移除后随时可在「设置 → AI 成员 → 重新扫描」加回。`)) return;
            try {
              await api(`/api/agents/${encodeURIComponent(agent.id)}`, 'DELETE');
              await refreshBootstrap();
            } catch (err) {
              alert(err.message);
            }
          },
        });
      });
    });
  }

  function syncGroupMaxHopsSelect(conv) {
    if (!els.selGroupMaxHops || !conv) return;
    const presets = [3, 5, 10, 20, 0];
    const current = conv.maxHops === 0 ? 0 : (Number(conv.maxHops) || 3);
    const opts = presets.includes(current)
      ? presets
      : [...presets.slice(0, -1), current, 0].sort((a, b) => {
          if (a === 0) return 1;
          if (b === 0) return -1;
          return a - b;
        });
    els.selGroupMaxHops.innerHTML = opts
      .map((n) => `<option value="${n}" ${n === current ? 'selected' : ''}>${n === 0 ? '无限' : String(n)}</option>`)
      .join('');
    els.selGroupMaxHops.value = String(current);
  }

  function renderCollabSection() {
    const conv = activeConv();
    if (window.CollabPanel && window.CollabPanel.renderCollabBar) {
      window.CollabPanel.renderCollabBar(els.collabBarHost, conv, {
        agentsMap: state.agentsMap,
        onPreviewPath: (filePath) => {
          if (window.PreviewDrawer && window.PreviewDrawer.openPreviewDrawer) {
            window.PreviewDrawer.openPreviewDrawer({ convId: conv ? conv.id : '', filePath });
          }
        },
        onConvRefresh: () => renderCollabSection(),
      });
    }
  }

  function renderGuardApprovals() {
    if (window.GuardApprovalCard && window.GuardApprovalCard.renderApprovalTray) {
      window.GuardApprovalCard.renderApprovalTray(els.guardApprovalTray, state.pendingApprovals, {
        activeConvId: state.activeConvId || '',
        onJumpConv: (cid) => {
          if (cid && state.conversations.some((c) => c.id === cid)) selectConversation(cid);
        },
      });
    }
  }

  function syncGroupSummarizerSelect(conv) {
    if (!els.selGroupSummarizer || !conv || conv.type !== 'group') return;
    const current = (conv.collab && conv.collab.summarizerId) || '';
    const opts = [
      '<option value="">不限</option>',
      ...(conv.members || []).map((id) => {
        const a = state.agentsMap.get(id);
        return `<option value="${escapeHtml(id)}">${escapeHtml(a ? a.name : id)}</option>`;
      }),
    ];
    els.selGroupSummarizer.innerHTML = opts.join('');
    els.selGroupSummarizer.value = current && (conv.members || []).includes(current) ? current : '';
  }

  function renderHeaderAndComposer() {
    const conv = activeConv();
    if (!conv) return;

    if (conv.type === 'group') {
      els.headerAvatar.innerHTML = renderGroupCollage(conv.members, state.agentsMap, 36);
      els.chatTitle.textContent = `${conv.name}（${conv.members.length}）`;
      const leader = conv.leaderId ? state.agentsMap.get(conv.leaderId) : null;
      if (leader) {
        els.chatLeaderTag.textContent = `组长: ${leader.name}`;
        els.chatLeaderTag.classList.remove('hidden');
      } else {
        els.chatLeaderTag.classList.add('hidden');
      }
      const memberNames = conv.members
        .map((id) => state.agentsMap.get(id)?.name)
        .filter(Boolean)
        .join('、');
      els.chatSubtitle.textContent = memberNames;

      els.mentionBar.classList.remove('hidden');
      if (els.parallelToggleWrap) els.parallelToggleWrap.classList.remove('hidden');
      if (els.relayRoundsWrap) els.relayRoundsWrap.classList.remove('hidden');
      if (els.summarizerWrap) els.summarizerWrap.classList.remove('hidden');
      syncGroupMaxHopsSelect(conv);
      syncGroupSummarizerSelect(conv);
      els.dmControlBar.classList.add('hidden');
      const mentionAllBtn = `<button type="button" class="mention-pill mention-all-pill" data-mention="所有人">@所有人</button>`;
      const memberBtns = conv.members
        .map((id) => {
          const a = state.agentsMap.get(id);
          if (!a) return '';
          const isLeader = conv.leaderId === id;
          const h = (state.agentHealth && state.agentHealth[id]) || 'unchecked';
          const hCls = h === 'ready' ? 'ok' : h === 'needs_auth' ? 'warn' : h === 'offline' ? 'off' : 'idle';
          return `<button type="button" class="mention-pill" data-mention="${escapeHtml(a.name)}" data-agent-id="${escapeHtml(a.id)}">
            <img class="pill-icon" src="${escapeHtml(a.icon || '/icons/custom.svg')}" alt="${escapeHtml(a.name)}" />
            @${escapeHtml(a.name)}${isLeader ? ' · 组长' : ''}
            <span class="pill-health-dot ${hCls}"></span>
          </button>`;
        })
        .join('');
      els.mentionPills.innerHTML = mentionAllBtn + memberBtns;
      if (els.chkParallelMode) {
        els.chkParallelMode.checked = Boolean(conv.parallelMode);
      }

      els.mentionPills.querySelectorAll('.mention-pill').forEach((btn) => {
        btn.addEventListener('click', () => {
          insertMention(btn.getAttribute('data-mention'));
        });
      });

      els.msgInput.placeholder = leader
        ? `输入消息交由 @${leader.name} 统筹分配，或点上方 @ 指定成员（${getSendHintText()}）`
        : `输入消息，可 @ 指定成员协作（${getSendHintText()}）`;
    } else {
      const agent = state.agentsMap.get(conv.agentId);
      els.headerAvatar.innerHTML = renderAgentIcon(agent, 36);
      els.chatTitle.textContent = agent ? agent.name : conv.name;
      els.chatLeaderTag.classList.add('hidden');
      els.chatSubtitle.textContent = agent ? agent.specialty || agent.quotaTag || '' : '';
      els.mentionBar.classList.add('hidden');
      if (els.parallelToggleWrap) els.parallelToggleWrap.classList.add('hidden');
      if (els.relayRoundsWrap) els.relayRoundsWrap.classList.add('hidden');
      if (els.summarizerWrap) els.summarizerWrap.classList.add('hidden');
      els.dmControlBar.classList.remove('hidden');
      loadDmCapabilities(agent, conv.workspaceDir);
      els.msgInput.placeholder = `给 ${agent ? agent.name : 'AI'} 发消息（${getSendHintText()}）`;
    }

    renderCollabSection();
    renderGuardApprovals();
    renderRunningBanner();
  }

  function updateMentionBusyStates(conv, run) {
    if (!conv || conv.type !== 'group' || !els.mentionPills) return;
    const busySet = new Set(Array.isArray(run && run.activeAgentIds) ? run.activeAgentIds : []);
    if (run && !busySet.size && run.currentAgentId) busySet.add(run.currentAgentId);
    for (const [id, info] of Object.entries(state.activeAgents || {})) {
      if (info && info.convId === conv.id) busySet.add(id);
    }
    const queuedCounts = (run && run.queuedCounts) || {};
    els.mentionPills.querySelectorAll('.mention-pill[data-agent-id]').forEach((btn) => {
      const id = btn.getAttribute('data-agent-id');
      const isBusy = busySet.has(id);
      const qCount = Number(queuedCounts[id] || 0);
      btn.classList.toggle('is-busy', isBusy);
      btn.classList.toggle('is-queued', !isBusy && qCount > 0);
      if (isBusy) {
        btn.title = qCount > 0 ? `正在干活（已排队 ${qCount} 条），@它将在完成后继续排队` : '正在干活，@它将在完成后排队执行';
      } else if (qCount > 0) {
        btn.title = `已排队 ${qCount} 条任务`;
      } else {
        btn.title = '空闲，@它可立即响应';
      }
    });
  }

  function renderRunningBanner() {
    const conv = activeConv();
    if (!conv) return;
    const run = state.running[conv.id];
    els.btnSend.disabled = isSendingMsg;
    updateMentionBusyStates(conv, run);
    if (!run) {
      els.runningBanner.classList.add('hidden');
      els.btnStopRun.textContent = '停止';
      return;
    }
    const activeIds =
      Array.isArray(run.activeAgentIds) && run.activeAgentIds.length > 0
        ? run.activeAgentIds
        : run.currentAgentId
        ? [run.currentAgentId]
        : [];
    const queuedCounts = run.queuedCounts || {};
    const queuedEntries = Object.entries(queuedCounts).filter(([, c]) => Number(c) > 0);

    if (activeIds.length <= 1 && queuedEntries.length === 0) {
      const agId = activeIds[0] || run.currentAgentId;
      const ag = state.agentsMap.get(agId);
      const agName = ag ? ag.name : agId || 'AI';
      const hopLabel =
        run.maxHops === 0
          ? `第 ${run.hop || 1} 轮（无限）`
          : `第 ${run.hop || 1}/${run.maxHops || 1} 轮`;
      els.runningText.textContent =
        conv.type === 'group'
          ? `正在处理：${agName}（${hopLabel}）· 仍可直接 @空闲成员 发消息`
          : `正在调用【${agName}】处理中... · 追发消息将自动排队`;
      els.btnStopRun.textContent = '停止';
    } else {
      const activeChips = activeIds
        .map((id) => {
          const ag = state.agentsMap.get(id);
          const name = ag ? ag.name : id;
          return `<span class="running-chip"><span class="running-chip-dot"></span><span>${escapeHtml(name)}</span><button type="button" class="running-chip-stop" data-stop-agent="${escapeHtml(id)}" title="仅停止 ${escapeHtml(name)}">×</button></span>`;
        })
        .join('');
      const queuedChips = queuedEntries
        .map(([id, cnt]) => {
          const ag = state.agentsMap.get(id);
          const name = ag ? ag.name : id;
          return `<span class="running-chip is-queued"><span>排队: ${escapeHtml(name)}${cnt > 1 ? ` ×${cnt}` : ''}</span><button type="button" class="running-chip-stop" data-stop-agent="${escapeHtml(id)}" title="取消 ${escapeHtml(name)} 的排队任务">×</button></span>`;
        })
        .join('');
      els.runningText.innerHTML = `<span class="running-prefix">进行中</span>${activeChips}${queuedChips}`;
      els.runningText.querySelectorAll('.running-chip-stop').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const agentId = btn.getAttribute('data-stop-agent');
          if (!agentId) return;
          btn.disabled = true;
          try {
            await api(`/api/conversations/${encodeURIComponent(conv.id)}/stop`, 'POST', { agentId });
          } catch (err) {
            btn.disabled = false;
            alert(err.message);
          }
        });
      });
      els.btnStopRun.textContent = '全部停止';
    }
    els.runningBanner.classList.remove('hidden');
  }

  function extractRelayTargetsForBubble(conv, msg) {
    if (!conv || conv.type !== 'group' || !msg || msg.role !== 'agent' || msg.status !== 'done' || !msg.text) {
      return [];
    }
    const members = Array.isArray(conv.members) ? conv.members : [];
    const candidates = [];
    for (const id of members) {
      if (id === msg.agentId) continue;
      const ag = state.agentsMap.get(id);
      if (!ag) continue;
      for (const alias of [ag.name, ...(ag.aliases || [])]) {
        if (alias) candidates.push({ id, name: ag.name, alias });
      }
    }
    candidates.sort((a, b) => b.alias.length - a.alias.length);
    const lower = msg.text.toLowerCase();
    const hits = [];
    for (const c of candidates) {
      const idx = lower.indexOf(`@${c.alias.toLowerCase()}`);
      if (idx !== -1) hits.push({ id: c.id, name: c.name, idx });
    }
    hits.sort((a, b) => a.idx - b.idx);
    const found = [];
    for (const h of hits) {
      if (!found.some((x) => x.id === h.id)) found.push({ id: h.id, name: h.name });
    }
    if (found.length > 0) return found;
    if (
      msg.text.includes('@所有人') ||
      msg.text.includes('@全体成员') ||
      /(?:^|\s)@all(?=\s|$|[，。！？,.!?：:])/i.test(msg.text)
    ) {
      return members
        .filter((id) => id !== msg.agentId)
        .map((id) => {
          const ag = state.agentsMap.get(id);
          return { id, name: ag ? ag.name : id };
        });
    }
    return [];
  }

  function buildMessageElement(conv, msg) {
    const allNames = [...state.agents.flatMap((a) => [a.name, ...(a.aliases || [])]), '所有人', '全体成员'];
    if (msg.role === 'topic_divider') {
      const div = document.createElement('div');
      div.className = 'topic-divider';
      div.dataset.msgId = msg.id;
      div.innerHTML = `<span class="topic-divider-line"></span><span class="topic-divider-label" title="点击可修改话题名称">话题：${escapeHtml(msg.title || msg.text || '新话题')}</span><span class="topic-divider-line"></span>`;
      div.querySelector('.topic-divider-label').addEventListener('click', async () => {
        const next = prompt('修改话题名称：', msg.title || msg.text || '');
        if (!next || !next.trim()) return;
        await api(`/api/conversations/${encodeURIComponent(conv.id)}/topics/${encodeURIComponent(msg.id)}/rename`, 'POST', { title: next.trim() });
      });
      return div;
    }
    if (msg.role === 'system') {
      const div = document.createElement('div');
      div.className = 'sys-msg';
      div.dataset.msgId = msg.id;
      div.textContent = msg.text;
      return div;
    }

    const row = document.createElement('div');
    row.className = `msg-row ${msg.role === 'user' ? 'user' : 'agent'}`;
    row.dataset.msgId = msg.id;

    const agent = msg.agentId ? state.agentsMap.get(msg.agentId) : null;
    const isLeader = conv.type === 'group' && msg.agentId && conv.leaderId === msg.agentId;

    const avatarHtml =
      msg.role === 'user'
        ? '<div class="user-avatar-chip">我</div>'
        : renderAgentIcon(agent || { name: msg.senderName || 'AI', icon: '/icons/custom.svg' }, 36);

    const displayHtml = msg.text
      ? renderMessageHtml(msg.text, allNames)
      : '<p style="color:var(--text-secondary)">正在思考...</p>';

    const artifactsList = Array.isArray(msg.artifacts) ? msg.artifacts : [];
    const touchedHtml =
      artifactsList.length > 0
        ? `<div class="touched-files-row"><span>产物:</span>${artifactsList
            .map((a) => {
              const sup = Boolean(a.supersededBy);
              const approved = a.status === 'approved';
              const label = `${a.relPath || a.name}`;
              const targetPath = a.absPath || a.relPath || '';
              return `<span class="artifact-chip-group">
                <button type="button" class="file-chip is-clickable ${sup ? 'is-superseded' : ''} ${approved ? 'is-approved' : ''}" data-preview-path="${escapeHtml(targetPath)}" title="${sup ? '已有更新版本，点击仍可查看' : '点击在应用内预览'}"><span>${escapeHtml(label)}</span>${a.version ? `<span class="artifact-ver">v${a.version}</span>` : ''}${a.sha256_16 ? `<span class="artifact-hash">${escapeHtml(a.sha256_16.slice(0, 8))}</span>` : ''}${approved ? '<span class="artifact-approved">已批准</span>' : ''}${sup ? '<span class="artifact-sup">已替代</span>' : ''}</button>
                ${!sup && !approved ? `<button type="button" class="artifact-micro-btn" data-approve-rel="${escapeHtml(a.relPath || a.name)}" data-approve-hash="${escapeHtml(a.sha256_16 || '')}" title="批准此版本为定稿">✓</button>` : ''}
                ${!sup ? `<button type="button" class="artifact-micro-btn" data-bridge-path="${escapeHtml(targetPath)}" title="同步给当前会话网页版 AI">☁</button>` : ''}
              </span>`;
            })
            .join('')}</div>`
        : Array.isArray(msg.touchedFiles) && msg.touchedFiles.length > 0
        ? `<div class="touched-files-row"><span>本次改动:</span>${msg.touchedFiles
            .map((f) => `<button type="button" class="file-chip is-clickable" data-preview-path="${escapeHtml(f)}" title="点击在应用内预览">${escapeHtml(f)}</button>`)
            .join('')}</div>`
        : '';

    const execSummaryHtml = msg.execSummary
      ? `<details class="exec-summary-details"><summary>查看执行摘要</summary><div class="exec-summary-body">${renderMessageHtml(msg.execSummary, allNames)}</div></details>`
      : '';

    const savedImgsHtml =
      Array.isArray(msg.savedImages) && msg.savedImages.length > 0
        ? `<div class="saved-imgs-row">${msg.savedImages
            .map((im) => {
              const rel = typeof im === 'string' ? im : im.relPath;
              const rawImgUrl = `/api/workspace-image?convId=${encodeURIComponent(conv.id)}&file=${encodeURIComponent(rel)}`;
              const imgUrl = typeof window.withHubUiToken === 'function' ? window.withHubUiToken(rawImgUrl) : rawImgUrl;
              return `<a href="${imgUrl}" target="_blank" class="saved-img-link" title="已自动下载至 ${escapeHtml(rel)}"><img class="chat-saved-img" src="${imgUrl}" alt="${escapeHtml(rel)}" /></a>`;
            })
            .join('')}</div>`
        : '';

    const userAttsHtml =
      Array.isArray(msg.attachments) && msg.attachments.length > 0
        ? `<div class="saved-imgs-row">${msg.attachments
            .map((att) => {
              if (att.isImage && att.relPath) {
                const rawImgUrl = `/api/workspace-image?convId=${encodeURIComponent(conv.id)}&file=${encodeURIComponent(att.relPath)}`;
                const imgUrl = typeof window.withHubUiToken === 'function' ? window.withHubUiToken(rawImgUrl) : rawImgUrl;
                return `<a href="${imgUrl}" target="_blank" class="saved-img-link"><img class="chat-saved-img" src="${imgUrl}" alt="${escapeHtml(att.name)}" /></a>`;
              }
              return `<span class="file-chip">📎 ${escapeHtml(att.name || att.relPath || '附件')}</span>`;
            })
            .join('')}</div>`
        : '';

    const isTimeoutMsg = /响应超时|疑似卡死|已达.*上限|无活跃计算/.test(msg.text || '');
    const isAuthIssue =
      msg.role === 'agent' &&
      msg.status === 'error' &&
      ((!isTimeoutMsg && /登录|扫码|Cookie|过期|Authentication|401|403|未授权|Sign in/i.test(msg.text || '')) ||
        (msg.agentId && state.agentHealth && state.agentHealth[msg.agentId] === 'needs_auth'));

    const actionBtns = [];
    if (msg.role === 'agent' && msg.agentId && (msg.status === 'error' || msg.status === 'stopped')) {
      actionBtns.push(
        `<button type="button" class="msg-action-btn is-retry-primary" data-retry-msg="${escapeHtml(msg.id)}" title="只重跑这一个成员，不会重跑其他已完成的成员">↻ 仅重试此成员</button>`
      );
    } else if (msg.role === 'agent' && msg.agentId && msg.status === 'done') {
      actionBtns.push(
        `<button type="button" class="msg-action-btn" data-retry-msg="${escapeHtml(msg.id)}" title="仅重新生成该成员本轮回复">↻ 重试</button>`
      );
    }
    if (isAuthIssue && msg.agentId) {
      actionBtns.push(
        `<button type="button" class="msg-action-btn is-auth-btn" data-reauth-agent="${escapeHtml(msg.agentId)}">🔑 刷新登录</button>`
      );
    }
    if (conv.type === 'group' && msg.role === 'agent' && msg.status === 'done' && (msg.text || '').trim()) {
      actionBtns.push(
        `<button type="button" class="msg-action-btn" data-pin-decision="${escapeHtml(msg.id)}" title="将本条要点置顶为最高优先级拍板结论">📌 置顶为拍板</button>`
      );
    }
    const msgActionsHtml = actionBtns.length > 0 ? `<div class="msg-actions-row">${actionBtns.join('')}</div>` : '';

    const relayTargets = extractRelayTargetsForBubble(conv, msg);
    const relayPreview =
      relayTargets.length <= 3
        ? relayTargets.map((t) => t.name).join('、')
        : `${relayTargets.slice(0, 3).map((t) => t.name).join('、')} 等 ${relayTargets.length} 人`;
    const relayHtml =
      relayTargets.length > 0
        ? `<div class="msg-relay-row"><button type="button" class="msg-relay-btn" title="唤醒本条消息中 @ 的成员继续接力"><span class="msg-relay-icon">▶</span><span>唤醒被 @ 成员接力（${escapeHtml(relayPreview)}）</span></button></div>`
        : '';

    row.innerHTML = `
      ${avatarHtml}
      <div class="msg-body-wrap">
        <div class="msg-sender-line">
          <span>${escapeHtml(msg.role === 'user' ? msg.senderName || '我' : msg.senderName || (agent && agent.name) || 'AI')}</span>
          ${isLeader ? '<span class="sender-leader-badge">组长</span>' : ''}
        </div>
        <div class="msg-bubble ${msg.status === 'error' ? 'error' : ''}">${displayHtml}</div>
        ${userAttsHtml}
        ${savedImgsHtml}
        ${msgActionsHtml}
        ${relayHtml}
        ${execSummaryHtml}
        ${touchedHtml}
        <div class="tool-hint ${msg.toolHint ? '' : 'hidden'}">${escapeHtml(msg.toolHint || '')}</div>
      </div>
    `;
    const relayBtn = row.querySelector('.msg-relay-btn');
    if (relayBtn) {
      relayBtn.addEventListener('click', async () => {
        relayBtn.disabled = true;
        relayBtn.classList.remove('error');
        const labelSpan = relayBtn.querySelector('span:last-child');
        const origLabel = labelSpan ? labelSpan.textContent : '';
        if (labelSpan) labelSpan.textContent = '已唤醒接力…';
        try {
          await api(`/api/conversations/${encodeURIComponent(conv.id)}/relay`, 'POST', { msgId: msg.id });
          setTimeout(() => {
            relayBtn.disabled = false;
            if (labelSpan) labelSpan.textContent = origLabel;
          }, 1500);
        } catch (err) {
          relayBtn.disabled = false;
          relayBtn.classList.add('error');
          if (labelSpan) labelSpan.textContent = String(err.message || '唤醒失败').slice(0, 28);
          setTimeout(() => {
            relayBtn.classList.remove('error');
            if (labelSpan) labelSpan.textContent = origLabel;
          }, 3000);
        }
      });
    }
    const retryBtn = row.querySelector('[data-retry-msg]');
    if (retryBtn) {
      retryBtn.addEventListener('click', async () => {
        retryBtn.disabled = true;
        const orig = retryBtn.textContent;
        retryBtn.textContent = '重试中…';
        try {
          await api(`/api/conversations/${encodeURIComponent(conv.id)}/messages/${encodeURIComponent(msg.id)}/retry`, 'POST', {});
        } catch (err) {
          alert(err.message);
        } finally {
          setTimeout(() => {
            retryBtn.disabled = false;
            retryBtn.textContent = orig;
          }, 1200);
        }
      });
    }
    const reauthBtn = row.querySelector('[data-reauth-agent]');
    if (reauthBtn) {
      reauthBtn.addEventListener('click', async () => {
        const aid = reauthBtn.getAttribute('data-reauth-agent');
        reauthBtn.disabled = true;
        const orig = reauthBtn.textContent;
        reauthBtn.textContent = '正在唤起登录…';
        try {
          const res = await api(`/api/agents/${encodeURIComponent(aid)}/reauth`, 'POST', {});
          reauthBtn.textContent = res.message ? String(res.message).slice(0, 26) : '已唤起登录';
          if (res.kind === 'settings') {
            openSettingsHub('agents');
          }
        } catch (err) {
          reauthBtn.disabled = false;
          reauthBtn.textContent = `重试登录（${String(err.message || '').slice(0, 24)}）`;
        } finally {
          setTimeout(() => {
            if (reauthBtn.textContent !== orig) {
              reauthBtn.disabled = false;
            }
          }, 4000);
        }
      });
    }
    const pinDecBtn = row.querySelector('[data-pin-decision]');
    if (pinDecBtn) {
      pinDecBtn.addEventListener('click', async () => {
        const defaultLine = String(msg.text || '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l && !/^#/.test(l)) || String(msg.text || '').slice(0, 80);
        const text = prompt('确认要置顶为最高优先级拍板结论的内容：', defaultLine.slice(0, 180));
        if (!text || !text.trim()) return;
        try {
          await api(`/api/conversations/${encodeURIComponent(conv.id)}/collab/decisions`, 'POST', {
            text: text.trim(),
            sourceMsgId: msg.id,
          });
        } catch (err) {
          alert(err.message);
        }
      });
    }
    row.querySelectorAll('[data-approve-rel]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await api(`/api/conversations/${encodeURIComponent(conv.id)}/artifacts/approve`, 'POST', {
            relPath: btn.getAttribute('data-approve-rel'),
            sha256_16: btn.getAttribute('data-approve-hash'),
          });
        } catch (err) {
          btn.disabled = false;
          alert(err.message);
        }
      });
    });
    row.querySelectorAll('[data-bridge-path]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        const orig = btn.textContent;
        btn.textContent = '✓';
        try {
          await api(`/api/conversations/${encodeURIComponent(conv.id)}/bridge-files`, 'POST', {
            filePath: btn.getAttribute('data-bridge-path'),
          });
        } catch (err) {
          alert(err.message);
        } finally {
          setTimeout(() => {
            btn.disabled = false;
            btn.textContent = orig;
          }, 1200);
        }
      });
    });
    return row;
  }

  function renderMessages(scrollToBottom = true) {
    const conv = activeConv();
    els.messageStream.innerHTML = '';
    if (!conv) return;
    const frag = document.createDocumentFragment();
    for (const m of conv.messages || []) {
      frag.appendChild(buildMessageElement(conv, m));
    }
    els.messageStream.appendChild(frag);
    if (scrollToBottom) {
      els.messageStream.scrollTop = els.messageStream.scrollHeight;
    }
  }

  function selectConversation(convId) {
    state.activeConvId = convId;
    els.atPopup.classList.add('hidden');
    renderSidebar();
    renderHeaderAndComposer();
    renderMessages(true);
    els.msgInput.focus();
  }

  function insertMention(name) {
    const input = els.msgInput;
    const start = input.selectionStart || 0;
    const end = input.selectionEnd || 0;
    const val = input.value;
    const before = val.slice(0, start).replace(/@[\w\u4e00-\u9fa5-]*$/, '');
    const after = val.slice(end);
    const token = `@${name} `;
    input.value = before + token + after;
    const pos = (before + token).length;
    input.setSelectionRange(pos, pos);
    els.atPopup.classList.add('hidden');
    input.focus();
  }

  els.msgInput.addEventListener('input', () => {
    const conv = activeConv();
    if (!conv || conv.type !== 'group') {
      els.atPopup.classList.add('hidden');
      return;
    }
    const pos = els.msgInput.selectionStart || 0;
    const before = els.msgInput.value.slice(0, pos);
    const match = before.match(/@([\w\u4e00-\u9fa5-]*)$/);
    if (!match) {
      els.atPopup.classList.add('hidden');
      return;
    }
    const kw = match[1].toLowerCase();
    const candidates = conv.members
      .map((id) => state.agentsMap.get(id))
      .filter((a) => a && (a.name.toLowerCase().includes(kw) || (a.aliases || []).some((al) => al.toLowerCase().includes(kw))));
    const showAllItem = !kw || '所有人'.includes(kw) || 'all'.includes(kw);

    if (!showAllItem && candidates.length === 0) {
      els.atPopup.classList.add('hidden');
      return;
    }

    const allItemHtml = showAllItem
      ? `<div class="at-popup-item is-active" data-name="所有人"><div class="avatar-fallback" style="width:24px;height:24px;border-radius:6px;background:var(--accent);font-size:12px">全</div><span>@所有人</span></div>`
      : '';
    els.atPopup.innerHTML =
      allItemHtml +
      candidates
        .map(
          (a, idx) => `<div class="at-popup-item ${!showAllItem && idx === 0 ? 'is-active' : ''}" data-name="${escapeHtml(a.name)}">
        ${renderAgentIcon(a, 24)}
        <span>@${escapeHtml(a.name)}</span>
      </div>`
        )
        .join('');
    atSelectedIdx = 0;
    els.atPopup.classList.remove('hidden');

    els.atPopup.querySelectorAll('.at-popup-item').forEach((item) => {
      item.addEventListener('click', () => insertMention(item.getAttribute('data-name')));
    });
  });

  if (els.messageStream) {
    els.messageStream.addEventListener('click', (e) => {
      const target = e.target.closest('[data-preview-path]');
      if (!target) return;
      const filePath = target.getAttribute('data-preview-path');
      const conv = activeConv();
      if (filePath && window.PreviewDrawer && window.PreviewDrawer.openPreviewDrawer) {
        window.PreviewDrawer.openPreviewDrawer({ convId: conv ? conv.id : '', filePath });
      }
    });
  }

  async function sendCurrentMessage() {
    const conv = activeConv();
    if (!conv || isSendingMsg) return;
    const text = els.msgInput.value.trim();
    const pendingAtts = attachmentsCtrl.getPending();
    if (!text && pendingAtts.length === 0) return;

    const payloadAtts = pendingAtts.map(({ previewUrl, ...rest }) => rest);
    isSendingMsg = true;
    els.btnSend.disabled = true;
    els.msgInput.value = '';
    els.msgInput.dispatchEvent(new Event('input'));
    attachmentsCtrl.clear();
    els.atPopup.classList.add('hidden');
    try {
      await api(`/api/conversations/${encodeURIComponent(conv.id)}/messages`, 'POST', { text, attachments: payloadAtts });
    } catch (err) {
      if (!els.msgInput.value.trim()) els.msgInput.value = text;
      alert(err.message);
    } finally {
      isSendingMsg = false;
      els.btnSend.disabled = false;
    }
  }

  els.btnSend.addEventListener('click', sendCurrentMessage);
  els.msgInput.addEventListener('keydown', (e) => {
    // Guard against IME composition confirm (Chinese/Japanese input method Enter)
    if (e.isComposing || e.keyCode === 229) return;

    // When @mention popup is open, Enter/Tab ONLY selects the highlighted member — never sends!
    if (els.atPopup && !els.atPopup.classList.contains('hidden')) {
      const items = [...els.atPopup.querySelectorAll('.at-popup-item')];
      if (e.key === 'ArrowDown' && items.length) {
        e.preventDefault();
        atSelectedIdx = (atSelectedIdx + 1) % items.length;
        items.forEach((el, i) => el.classList.toggle('is-active', i === atSelectedIdx));
        return;
      }
      if (e.key === 'ArrowUp' && items.length) {
        e.preventDefault();
        atSelectedIdx = (atSelectedIdx - 1 + items.length) % items.length;
        items.forEach((el, i) => el.classList.toggle('is-active', i === atSelectedIdx));
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && items.length) {
        e.preventDefault();
        const picked = items[atSelectedIdx] || items[0];
        if (picked) insertMention(picked.getAttribute('data-name'));
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        els.atPopup.classList.add('hidden');
        return;
      }
    }

    if (state.sendKeyMode === 'ctrl_enter') {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        sendCurrentMessage();
      }
    } else if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      sendCurrentMessage();
    }
  });

  function openSettingsHub(tab = 'agents', extra = {}) {
    if (SettingsHub && SettingsHub.open) {
      SettingsHub.open({
        tab,
        openAddForm: Boolean(extra.openAddForm),
        getAgents: () => state.agents,
        getTheme: () => state.theme,
        getUnifiedRoot: () => state.unifiedRootDir,
        getGuardMode: () => state.workspaceGuardMode || 'guide',
        getExtraReadOnlyDirs: () => state.extraReadOnlyDirs || [],
        getSendKeyMode: () => state.sendKeyMode || 'enter',
        getPrivacyMode: () => Boolean(state.privacyMode),
        getDefaultWorkspace: () => (activeConv() && activeConv().workspaceDir) || state.defaultWorkspace,
        onSetTheme: async (next) => {
          applyTheme(next);
          await api('/api/theme', 'POST', { theme: next });
        },
        onSetPreferences: async (patch) => {
          const saved = await api('/api/preferences', 'POST', patch);
          applyPreferences(saved);
        },
        onChanged: async () => {
          await refreshBootstrap();
        },
        onGroupCreated: async (conv) => {
          if (conv && !state.conversations.some((c) => c.id === conv.id)) {
            state.conversations.unshift(conv);
          }
          if (conv) selectConversation(conv.id);
        },
      });
    }
  }

  if (els.btnSettingsHub) {
    els.btnSettingsHub.addEventListener('click', () => openSettingsHub('agents'));
  }
  if (els.btnTopics) {
    els.btnTopics.addEventListener('click', () => {
      const conv = activeConv();
      if (!conv) return;
      const drawer = document.getElementById('topicsDrawer');
      if (drawer && !drawer.classList.contains('hidden')) {
        drawer.classList.add('hidden');
        return;
      }
      openTopicsDrawer({
        conv,
        onJumpMsg: (msgId) => {
          const el = els.messageStream.querySelector(`[data-msg-id="${CSS.escape(msgId)}"]`);
          if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            el.classList.add('msg-flash');
            setTimeout(() => el.classList.remove('msg-flash'), 1400);
          }
        },
        onRenameTopic: async (tid, title) => {
          await api(`/api/conversations/${encodeURIComponent(conv.id)}/topics/${encodeURIComponent(tid)}/rename`, 'POST', { title });
        },
      });
    });
  }
  if (els.chkParallelMode) {
    els.chkParallelMode.addEventListener('change', async () => {
      const conv = activeConv();
      if (!conv || conv.type !== 'group') return;
      conv.parallelMode = els.chkParallelMode.checked;
      await api(`/api/groups/${encodeURIComponent(conv.id)}/parallel`, 'POST', { parallelMode: conv.parallelMode });
    });
  }
  if (els.selGroupMaxHops) {
    els.selGroupMaxHops.addEventListener('change', async () => {
      const conv = activeConv();
      if (!conv || conv.type !== 'group') return;
      const val = Number(els.selGroupMaxHops.value);
      conv.maxHops = Number.isFinite(val) ? val : 3;
      await api(`/api/groups/${encodeURIComponent(conv.id)}/max-hops`, 'POST', { maxHops: conv.maxHops });
    });
  }
  if (els.selGroupSummarizer) {
    els.selGroupSummarizer.addEventListener('change', async () => {
      const conv = activeConv();
      if (!conv || conv.type !== 'group') return;
      const summarizerId = els.selGroupSummarizer.value || '';
      if (!conv.collab) conv.collab = { charter: '', decisions: [], tasks: [], bridgedFiles: [], summarizerId: '' };
      conv.collab.summarizerId = summarizerId;
      await api(`/api/groups/${encodeURIComponent(conv.id)}/summarizer`, 'POST', { summarizerId });
    });
  }
  if (els.btnNewTopic) {
    els.btnNewTopic.addEventListener('click', async () => {
      const conv = activeConv();
      if (!conv) return;
      const title = prompt('给新话题起个名字（可留空自动编号，历史记录仍完整保留）：', '');
      if (title === null) return;
      await api(`/api/conversations/${encodeURIComponent(conv.id)}/new-topic`, 'POST', { title: title.trim() });
    });
  }

  if (els.btnChatMenu && ChatHeaderMenu) {
    els.btnChatMenu.addEventListener('click', () => {
      const conv = activeConv();
      if (!conv) return;
      const agent = conv.type === 'dm' ? state.agentsMap.get(conv.agentId) : null;
      const isWebOnly = Boolean(agent && (agent.mode === 'gemini-web' || agent.mode === 'web-bridge'));
      ChatHeaderMenu.toggle(els.btnChatMenu, {
        conv,
        isWebOnly,
        isDesktop: Boolean(window.desktopBridge && window.desktopBridge.openFolder),
        onChangeWorkspace: () => {
          openWorkspaceModal({
            currentDir: conv.workspaceDir,
            unifiedRoot: state.unifiedRootDir,
            onSave: async (workspaceDir) => {
              await api(`/api/conversations/${encodeURIComponent(conv.id)}/workspace`, 'POST', { workspaceDir });
            },
            onApplyUnifiedRoot: async (rootDir) => {
              await api('/api/workspace/unified-root', 'POST', { rootDir });
            },
          });
        },
        onOpenFolder: () => {
          if (window.desktopBridge && window.desktopBridge.openFolder) {
            window.desktopBridge.openFolder(conv.workspaceDir);
          }
        },
        onGroupModels: () => {
          openGroupModelsModal({
            group: conv,
            agents: state.agents,
            capsCache: state.capsCache,
            fetchCaps: async (ag) => {
              const caps = await api(
                `/api/agents/${encodeURIComponent(ag.id)}/capabilities?cwd=${encodeURIComponent(conv.workspaceDir || '')}`
              );
              if (caps && !caps.error) state.capsCache[ag.id] = caps;
              return caps;
            },
            onChangeSetting: async (agentId, patch) => {
              const ag = state.agentsMap.get(agentId);
              if (ag) {
                if (patch.model !== undefined) ag.defaultModel = patch.model;
                if (patch.effort !== undefined) ag.defaultEffort = patch.effort;
                if (patch.webMode !== undefined) ag.defaultWebMode = patch.webMode;
              }
              const res = await api(`/api/agents/${encodeURIComponent(agentId)}/settings`, 'POST', {
                ...patch,
                cwd: conv.workspaceDir,
              });
              if (res && res.agent && ag) {
                if (res.agent.defaultModel !== undefined) ag.defaultModel = res.agent.defaultModel;
                if (res.agent.defaultEffort !== undefined) ag.defaultEffort = res.agent.defaultEffort;
              }
              if (res && res.capabilities && !res.capabilities.error) {
                state.capsCache[agentId] = res.capabilities;
              }
              return res;
            },
          });
        },
        onGroupSettings: () => {
          openGroupModal({
            mode: 'edit',
            group: conv,
            agents: state.agents,
            defaultWorkspace: conv.workspaceDir,
            onSave: async (payload) => {
              await api(`/api/groups/${encodeURIComponent(conv.id)}`, 'PUT', payload);
            },
            onDelete: async (convId) => {
              await api(`/api/groups/${encodeURIComponent(convId)}`, 'DELETE');
            },
          });
        },
        onClearChat: async () => {
          const ok = confirm(
            `确定清空「${conv.name}」的聊天记录吗？\n\n仅清除当前窗口的消息，不会删除本地文件夹中的任何文件。`
          );
          if (!ok) return;
          await api(`/api/conversations/${encodeURIComponent(conv.id)}/clear`, 'POST');
        },
      });
    });
  }

  els.btnThemeToggle.addEventListener('click', async () => {
    const next = state.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    await api('/api/theme', 'POST', { theme: next });
  });

  els.btnNewGroup.addEventListener('click', () => {
    const cur = activeConv();
    openGroupModal({
      mode: 'create',
      agents: state.agents,
      defaultWorkspace: (cur && cur.workspaceDir) || state.defaultWorkspace,
      onSave: async (payload) => {
        const res = await api('/api/groups', 'POST', payload);
        if (res.conversation) {
          if (!state.conversations.some((c) => c.id === res.conversation.id)) {
            state.conversations.unshift(res.conversation);
          }
          selectConversation(res.conversation.id);
        }
      },
    });
  });

  async function loadDmCapabilities(agent, cwd) {
    if (!agent) return;
    els.selLiveModel.innerHTML = '<option value="">加载中...</option>';
    els.selLiveModel.disabled = true;
    els.effortCtrlWrap.classList.add('hidden');
    if (els.webModeCtrlWrap) els.webModeCtrlWrap.classList.add('hidden');

    let caps = state.capsCache[agent.id];
    if (!caps) {
      try {
        caps = await api(`/api/agents/${encodeURIComponent(agent.id)}/capabilities?cwd=${encodeURIComponent(cwd || '')}`);
        const shouldCache = caps && !caps.error && (caps.mode !== 'gemini-web' || (caps.models && caps.models.length > 1));
        if (shouldCache) state.capsCache[agent.id] = caps;
      } catch (_e) {
        caps = { models: [], efforts: [], error: '无法读取' };
      }
    }

    const cur = activeConv();
    if (!cur || cur.type !== 'dm' || cur.agentId !== agent.id) return;

    // Web Mode selector (Chat vs Task — Gemini Web only)
    let activeWebMode = 'chat';
    if (caps.webModes && caps.webModes.length > 0 && els.webModeCtrlWrap && els.selLiveWebMode) {
      activeWebMode = agent.defaultWebMode || caps.currentWebMode || 'chat';
      els.selLiveWebMode.innerHTML = caps.webModes
        .map((wm) => `<option value="${escapeHtml(wm.id)}" ${wm.id === activeWebMode ? 'selected' : ''}>${escapeHtml(wm.name || wm.id)}</option>`)
        .join('');
      els.webModeCtrlWrap.classList.remove('hidden');
    }

    if (caps.models && caps.models.length > 0) {
      const validIds = new Set(caps.models.map((m) => m.id));
      const desired = agent.defaultModel || '';
      const selected = validIds.has(desired) ? desired : (caps.currentModel || caps.models[0].id);
      els.selLiveModel.innerHTML = caps.models
        .map((m) => `<option value="${escapeHtml(m.id)}" ${m.id === selected ? 'selected' : ''}>${escapeHtml(m.name || m.id)}</option>`)
        .join('');
      els.selLiveModel.disabled = false;
    } else if (caps.mode === 'gemini-web') {
      els.selLiveModel.innerHTML = '<option value="">跟随网页端</option>';
    } else if (caps.error) {
      els.selLiveModel.innerHTML = `<option value="">${escapeHtml(caps.error.slice(0, 22))}</option>`;
    } else {
      els.selLiveModel.innerHTML = '<option value="">默认模型</option>';
    }

    // Hide Thinking selector when Gemini Web is in Task mode (unsupported on web UI)
    const hideThinking = caps.mode === 'gemini-web' && activeWebMode === 'task';
    if (!hideThinking && caps.efforts && caps.efforts.length > 0) {
      if (els.lblLiveEffort) els.lblLiveEffort.textContent = '思考';
      const effLabels = { off: '关闭', minimal: '极简', low: '低', medium: '中', high: '高', xhigh: '超高', max: '拉满', default: '默认' };
      const validEffIds = new Set(caps.efforts.map((ef) => ef.id));
      const selectedEff = validEffIds.has(agent.defaultEffort) ? agent.defaultEffort : (caps.currentEffort || caps.efforts[0].id);
      els.selLiveEffort.innerHTML = caps.efforts
        .map((ef) => `<option value="${escapeHtml(ef.id)}" ${ef.id === selectedEff ? 'selected' : ''}>${escapeHtml(ef.name || effLabels[ef.id] || ef.id)}</option>`)
        .join('');
      els.effortCtrlWrap.classList.remove('hidden');
    } else {
      els.effortCtrlWrap.classList.add('hidden');
    }
  }

  if (els.selLiveWebMode) {
    els.selLiveWebMode.addEventListener('change', async () => {
      const conv = activeConv();
      if (!conv || conv.type !== 'dm') return;
      const webMode = els.selLiveWebMode.value;
      const ag = state.agentsMap.get(conv.agentId);
      if (ag) ag.defaultWebMode = webMode;
      // Show/hide Thinking selector immediately based on Chat vs Task mode
      const caps = state.capsCache[conv.agentId];
      if (caps && caps.mode === 'gemini-web') {
        if (webMode === 'task') {
          els.effortCtrlWrap.classList.add('hidden');
        } else if (caps.efforts && caps.efforts.length > 0) {
          els.effortCtrlWrap.classList.remove('hidden');
        }
      }
      await api(`/api/agents/${encodeURIComponent(conv.agentId)}/settings`, 'POST', { webMode });
    });
  }

  els.selLiveModel.addEventListener('change', async () => {
    const conv = activeConv();
    if (!conv || conv.type !== 'dm') return;
    const model = els.selLiveModel.value;
    const ag = state.agentsMap.get(conv.agentId);
    if (ag) ag.defaultModel = model;
    const res = await api(`/api/agents/${encodeURIComponent(conv.agentId)}/settings`, 'POST', {
      model,
      cwd: conv.workspaceDir,
    });
    if (res && res.agent && ag && res.agent.defaultEffort !== undefined) {
      ag.defaultEffort = res.agent.defaultEffort;
    }
    if (res && res.capabilities && !res.capabilities.error) {
      state.capsCache[conv.agentId] = res.capabilities;
      if (ag) await loadDmCapabilities(ag, conv.workspaceDir);
    }
  });

  els.selLiveEffort.addEventListener('change', async () => {
    const conv = activeConv();
    if (!conv || conv.type !== 'dm') return;
    const effort = els.selLiveEffort.value;
    if (!effort) return;
    const ag = state.agentsMap.get(conv.agentId);
    if (ag) ag.defaultEffort = effort;
    const res = await api(`/api/agents/${encodeURIComponent(conv.agentId)}/settings`, 'POST', {
      effort,
      cwd: conv.workspaceDir,
    });
    if (res && res.agent && ag && res.agent.defaultEffort !== undefined) {
      ag.defaultEffort = res.agent.defaultEffort;
    }
    if (res && res.capabilities && !res.capabilities.error) {
      state.capsCache[conv.agentId] = res.capabilities;
      if (ag) await loadDmCapabilities(ag, conv.workspaceDir);
    }
  });

  els.btnStopRun.addEventListener('click', async () => {
    const conv = activeConv();
    if (!conv) return;
    await api(`/api/conversations/${encodeURIComponent(conv.id)}/stop`, 'POST');
  });

  function jumpToAgentOrConv(convId, agentId) {
    if (convId && state.conversations.some((c) => c.id === convId)) {
      selectConversation(convId);
      return;
    }
    if (agentId) {
      const dm = state.conversations.find((c) => c.type === 'dm' && c.agentId === agentId);
      if (dm) selectConversation(dm.id);
    }
  }

  function refreshTopbarDock() {
    renderGlobalActiveBar(els.globalActiveBar, state.activeAgents, state.agentsMap, jumpToAgentOrConv, state.agentHealth);
  }

  window.__aiHubTestHooks = {
    openSettingsHub,
    openChatMenu: () => els.btnChatMenu && els.btnChatMenu.click(),
    setMockActive: (agentId, convId) => {
      if (Array.isArray(agentId)) {
        const map = {};
        for (const id of agentId) map[id] = { convId: convId || state.activeConvId || '' };
        state.activeAgents = map;
      } else {
        state.activeAgents = agentId ? { [agentId]: { convId: convId || state.activeConvId || '' } } : {};
      }
      refreshTopbarDock();
      renderSidebar();
    },
    setMockRunning: (convId, runningObj) => {
      if (!convId) return;
      if (runningObj) state.running[convId] = runningObj;
      else delete state.running[convId];
      renderSidebar();
      renderRunningBanner();
    },
    openPreview: (filePath) => {
      const conv = activeConv();
      if (window.PreviewDrawer && window.PreviewDrawer.openPreviewDrawer) {
        return window.PreviewDrawer.openPreviewDrawer({ convId: conv ? conv.id : '', filePath });
      }
    },
    setMockPrivacy: (enabled) => applyPreferences({ privacyMode: Boolean(enabled) }),
  };

  async function refreshBootstrap() {
    const boot = await api('/api/bootstrap');
    state.agents = boot.agents || [];
    state.agentsMap = new Map(state.agents.map((a) => [a.id, a]));
    state.personas = boot.personas || {};
    state.conversations = boot.conversations || [];
    state.unifiedRootDir = boot.unifiedRootDir || '';
    state.workspaceGuardMode = boot.workspaceGuardMode === 'strict' ? 'strict' : 'guide';
    state.extraReadOnlyDirs = Array.isArray(boot.extraReadOnlyDirs) ? boot.extraReadOnlyDirs : [];
    state.pendingApprovals = Array.isArray(boot.pendingApprovals) ? boot.pendingApprovals : [];
    applyPreferences({ sendKeyMode: boot.sendKeyMode, privacyMode: boot.privacyMode });
    state.defaultWorkspace = boot.defaultWorkspace || '';
    state.running = boot.running || {};
    state.activeAgents = (boot.status && boot.status.activeAgents) || {};
    state.agentHealth = (boot.status && boot.status.health) || {};
    refreshTopbarDock();
    if (!state.conversations.some((c) => c.id === state.activeConvId)) {
      state.activeConvId = state.conversations[0]?.id || null;
    }
    renderSidebar();
    renderHeaderAndComposer();
    renderMessages(false);
    return boot;
  }

  function connectEvents() {
    const es =
      typeof window.createHubEventSource === 'function'
        ? window.createHubEventSource()
        : new EventSource('/api/events');

    const safeJson = (raw) => {
      try {
        return JSON.parse(raw);
      } catch (_e) {
        return null;
      }
    };

    es.addEventListener('agents_changed', (e) => {
      const payload = safeJson(e.data);
      if (!payload) return;
      state.agents = payload.agents || [];
      state.agentsMap = new Map(state.agents.map((a) => [a.id, a]));
      state.personas = payload.personas || state.personas;
      state.conversations = payload.conversations || state.conversations;
      if (payload.unifiedRootDir !== undefined) state.unifiedRootDir = payload.unifiedRootDir;
      if (payload.workspaceGuardMode !== undefined) state.workspaceGuardMode = payload.workspaceGuardMode;
      if (Array.isArray(payload.extraReadOnlyDirs)) state.extraReadOnlyDirs = payload.extraReadOnlyDirs;
      if (!state.conversations.some((c) => c.id === state.activeConvId)) {
        state.activeConvId = state.conversations[0]?.id || null;
      }
      refreshTopbarDock();
      renderSidebar();
      renderHeaderAndComposer();
      renderMessages(false);
    });

    es.addEventListener('message_added', (e) => {
      const data = safeJson(e.data);
      if (!data || !data.message) return;
      const { convId, message } = data;
      const conv = state.conversations.find((c) => c.id === convId);
      if (!conv) return;
      if (!conv.messages.some((m) => m.id === message.id)) {
        conv.messages.push(message);
      }
      renderSidebar();
      if (convId === state.activeConvId) {
        els.messageStream.appendChild(buildMessageElement(conv, message));
        els.messageStream.scrollTop = els.messageStream.scrollHeight;
      }
    });

    es.addEventListener('message_updated', (e) => {
      const data = safeJson(e.data);
      if (!data || !data.patch) return;
      const { convId, msgId, patch } = data;
      const conv = state.conversations.find((c) => c.id === convId);
      if (!conv) return;
      const msg = conv.messages.find((m) => m.id === msgId);
      if (!msg) return;
      Object.assign(msg, patch);

      if (patch.status === 'done' || patch.status === 'error' || patch.status === 'stopped') {
        renderSidebar();
      }

      if (convId === state.activeConvId) {
        const existingEl = els.messageStream.querySelector(`[data-msg-id="${CSS.escape(msgId)}"]`);
        if (existingEl) {
          const nearBottom =
            els.messageStream.scrollHeight - els.messageStream.scrollTop - els.messageStream.clientHeight < 120;
          const replacement = buildMessageElement(conv, msg);
          existingEl.replaceWith(replacement);
          if (nearBottom) {
            els.messageStream.scrollTop = els.messageStream.scrollHeight;
          }
        }
      }
    });

    es.addEventListener('agent_activity', (e) => {
      const payload = safeJson(e.data);
      if (!payload) return;
      state.activeAgents = payload.activeAgents || {};
      state.agentHealth = payload.health || {};
      refreshTopbarDock();
      renderSidebar();
      const cur = activeConv();
      if (cur && cur.type === 'group') {
        els.mentionPills.querySelectorAll('.mention-pill[data-agent-id]').forEach((btn) => {
          const aid = btn.getAttribute('data-agent-id');
          const dot = btn.querySelector('.pill-health-dot');
          if (!dot) return;
          const h = (state.agentHealth && state.agentHealth[aid]) || 'unchecked';
          dot.className = `pill-health-dot ${h === 'ready' ? 'ok' : h === 'needs_auth' ? 'warn' : h === 'offline' ? 'off' : 'idle'}`;
        });
        renderRunningBanner();
      }
    });

    es.addEventListener('conv_state', (e) => {
      const data = safeJson(e.data);
      if (!data) return;
      const { convId, running } = data;
      if (running) state.running[convId] = running;
      else delete state.running[convId];
      renderSidebar();
      if (convId === state.activeConvId) renderRunningBanner();
    });

    es.addEventListener('conv_updated', (e) => {
      const data = safeJson(e.data);
      if (!data || !data.conversation) return;
      const { conversation } = data;
      const idx = state.conversations.findIndex((c) => c.id === conversation.id);
      if (idx === -1) state.conversations.unshift(conversation);
      else state.conversations[idx] = conversation;
      renderSidebar();
      if (conversation.id === state.activeConvId) {
        renderHeaderAndComposer();
        renderMessages(true);
      }
    });

    es.addEventListener('preferences_changed', (e) => {
      const payload = safeJson(e.data);
      if (payload) applyPreferences(payload);
    });

    es.addEventListener('guard_approval_pending', (e) => {
      const info = safeJson(e.data);
      if (!info || !info.id) return;
      if (!state.pendingApprovals.some((a) => a.id === info.id)) {
        state.pendingApprovals.push(info);
      }
      renderGuardApprovals();
    });

    es.addEventListener('guard_approval_resolved', (e) => {
      const data = safeJson(e.data);
      if (!data || !data.id) return;
      state.pendingApprovals = state.pendingApprovals.filter((a) => a.id !== data.id);
      renderGuardApprovals();
    });

    es.addEventListener('conv_deleted', (e) => {
      const data = safeJson(e.data);
      if (!data) return;
      const { convId } = data;
      state.conversations = state.conversations.filter((c) => c.id !== convId);
      if (state.activeConvId === convId) {
        state.activeConvId = state.conversations[0]?.id || null;
      }
      refreshTopbarDock();
      renderSidebar();
      renderHeaderAndComposer();
      renderMessages(true);
    });
  }

  async function init() {
    window._sidebarSections = initCollapsibleSections();
    if (initSidebarResizer) initSidebarResizer();
    if (initComposerResizer) initComposerResizer();
    const boot = await refreshBootstrap();
    applyTheme(boot.theme || 'light');
    if (state.conversations.length > 0) {
      selectConversation(state.conversations[0].id);
    }
    connectEvents();
    let lastFocusHealthCheck = 0;
    window.addEventListener('focus', () => {
      const now = Date.now();
      if (now - lastFocusHealthCheck < 15000) return;
      lastFocusHealthCheck = now;
      api('/api/agents/health-check', 'POST', {}).catch(() => {});
    });
    if (boot.onboardingDone === false && openOnboardingWizard) {
      openOnboardingWizard({
        defaultRoot: boot.unifiedRootDir || boot.defaultWorkspace || 'C:\\AIWorkspace',
        allowClose: false,
        onComplete: async () => {
          await refreshBootstrap();
          if (state.conversations.length > 0 && !state.activeConvId) {
            selectConversation(state.conversations[0].id);
          }
        },
      });
    }
  }

  init().catch((err) => {
    document.body.innerHTML = `<div style="padding:32px;color:#D92D20;font-weight:700">启动失败：${escapeHtml(err.message)}</div>`;
  });
})();
