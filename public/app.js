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
    defaultWorkspace: '',
    activeConvId: null,
    running: {},
    theme: 'light',
    capsCache: {},
    activeAgents: {},
    agentHealth: {},
  };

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
    messageStream: document.getElementById('messageStream'),
    mentionBar: document.getElementById('mentionBar'),
    mentionPills: document.getElementById('mentionPills'),
    parallelToggleWrap: document.getElementById('parallelToggleWrap'),
    chkParallelMode: document.getElementById('chkParallelMode'),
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
  };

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
      els.dmControlBar.classList.add('hidden');
      const mentionAllBtn = `<button type="button" class="mention-pill mention-all-pill" data-mention="所有人">@所有人</button>`;
      const memberBtns = conv.members
        .map((id) => {
          const a = state.agentsMap.get(id);
          if (!a) return '';
          const isLeader = conv.leaderId === id;
          return `<button type="button" class="mention-pill" data-mention="${escapeHtml(a.name)}">
            <img class="pill-icon" src="${escapeHtml(a.icon || '/icons/custom.svg')}" alt="${escapeHtml(a.name)}" />
            @${escapeHtml(a.name)}${isLeader ? ' · 组长' : ''}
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
        ? `输入消息交由 @${leader.name} 统筹分配，或点上方 @ 指定成员`
        : '输入消息，可 @ 指定成员协作，Enter 发送';
    } else {
      const agent = state.agentsMap.get(conv.agentId);
      els.headerAvatar.innerHTML = renderAgentIcon(agent, 36);
      els.chatTitle.textContent = agent ? agent.name : conv.name;
      els.chatLeaderTag.classList.add('hidden');
      els.chatSubtitle.textContent = agent ? agent.specialty || agent.quotaTag || '' : '';
      els.mentionBar.classList.add('hidden');
      if (els.parallelToggleWrap) els.parallelToggleWrap.classList.add('hidden');
      els.dmControlBar.classList.remove('hidden');
      loadDmCapabilities(agent, conv.workspaceDir);
      els.msgInput.placeholder = `给 ${agent ? agent.name : 'AI'} 发消息（Enter 发送，Shift+Enter 换行）`;
    }

    renderRunningBanner();
  }

  function renderRunningBanner() {
    const conv = activeConv();
    if (!conv) return;
    const run = state.running[conv.id];
    if (!run) {
      els.runningBanner.classList.add('hidden');
      els.btnSend.disabled = false;
      return;
    }
    const ag = state.agentsMap.get(run.currentAgentId);
    const agName = ag ? ag.name : run.currentAgentId;
    els.runningText.textContent =
      conv.type === 'group'
        ? `正在调用本地【${agName}】处理中...（自动配合第 ${run.hop}/${run.maxHops} 棒）`
        : `正在调用本地【${agName}】处理中...`;
    els.runningBanner.classList.remove('hidden');
    els.btnSend.disabled = true;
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

    const touchedHtml =
      Array.isArray(msg.touchedFiles) && msg.touchedFiles.length > 0
        ? `<div class="touched-files-row"><span>本次改动:</span>${msg.touchedFiles.map((f) => `<span class="file-chip">${escapeHtml(f)}</span>`).join('')}</div>`
        : '';

    const savedImgsHtml =
      Array.isArray(msg.savedImages) && msg.savedImages.length > 0
        ? `<div class="saved-imgs-row">${msg.savedImages
            .map((im) => {
              const rel = typeof im === 'string' ? im : im.relPath;
              const imgUrl = `/api/workspace-image?convId=${encodeURIComponent(conv.id)}&file=${encodeURIComponent(rel)}`;
              return `<a href="${imgUrl}" target="_blank" class="saved-img-link" title="已自动下载至 ${escapeHtml(rel)}"><img class="chat-saved-img" src="${imgUrl}" alt="${escapeHtml(rel)}" /></a>`;
            })
            .join('')}</div>`
        : '';

    const userAttsHtml =
      Array.isArray(msg.attachments) && msg.attachments.length > 0
        ? `<div class="saved-imgs-row">${msg.attachments
            .map((att) => {
              if (att.isImage && att.relPath) {
                const imgUrl = `/api/workspace-image?convId=${encodeURIComponent(conv.id)}&file=${encodeURIComponent(att.relPath)}`;
                return `<a href="${imgUrl}" target="_blank" class="saved-img-link"><img class="chat-saved-img" src="${imgUrl}" alt="${escapeHtml(att.name)}" /></a>`;
              }
              return `<span class="file-chip">📎 ${escapeHtml(att.name || att.relPath || '附件')}</span>`;
            })
            .join('')}</div>`
        : '';

    const needsWbLogin =
      msg.status === 'error' &&
      msg.agentId === 'workbuddy' &&
      /扫码登录|尚未登录|Authentication required/.test(msg.text || '');
    const wbLoginHtml = needsWbLogin
      ? `<div style="margin-top:8px"><button type="button" class="primary-btn btn-sm wb-login-inline-btn">一键微信扫码登录 WorkBuddy</button></div>`
      : '';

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
        ${wbLoginHtml}
        ${relayHtml}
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
    const wbBtn = row.querySelector('.wb-login-inline-btn');
    if (wbBtn) {
      wbBtn.addEventListener('click', async () => {
        wbBtn.disabled = true;
        wbBtn.textContent = '已唤起浏览器，请用微信扫码确认...';
        try {
          const res = await api('/api/agents/workbuddy/authenticate', 'POST', { methodId: 'internal' });
          wbBtn.textContent = res.message || '登录成功！请重新发送消息';
        } catch (err) {
          wbBtn.disabled = false;
          wbBtn.textContent = `重试微信扫码登录（${String(err.message || '').slice(0, 32)}）`;
        }
      });
    }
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
      ? `<div class="at-popup-item" data-name="所有人"><div class="avatar-fallback" style="width:24px;height:24px;border-radius:6px;background:var(--accent);font-size:12px">全</div><span>@所有人</span></div>`
      : '';
    els.atPopup.innerHTML =
      allItemHtml +
      candidates
        .map(
          (a) => `<div class="at-popup-item" data-name="${escapeHtml(a.name)}">
        ${renderAgentIcon(a, 24)}
        <span>@${escapeHtml(a.name)}</span>
      </div>`
        )
        .join('');
    els.atPopup.classList.remove('hidden');

    els.atPopup.querySelectorAll('.at-popup-item').forEach((item) => {
      item.addEventListener('click', () => insertMention(item.getAttribute('data-name')));
    });
  });

  async function sendCurrentMessage() {
    const conv = activeConv();
    if (!conv) return;
    const text = els.msgInput.value.trim();
    const pendingAtts = attachmentsCtrl.getPending();
    if (!text && pendingAtts.length === 0) return;
    if (state.running[conv.id]) return;

    els.msgInput.value = '';
    els.msgInput.dispatchEvent(new Event('input'));
    attachmentsCtrl.clear();
    els.atPopup.classList.add('hidden');
    try {
      await api(`/api/conversations/${encodeURIComponent(conv.id)}/messages`, 'POST', { text, attachments: pendingAtts });
    } catch (err) {
      alert(err.message);
    }
  }

  els.btnSend.addEventListener('click', sendCurrentMessage);
  els.msgInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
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
        getDefaultWorkspace: () => (activeConv() && activeConv().workspaceDir) || state.defaultWorkspace,
        onSetTheme: async (next) => {
          applyTheme(next);
          await api('/api/theme', 'POST', { theme: next });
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
              await api(`/api/agents/${encodeURIComponent(agentId)}/settings`, 'POST', patch);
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
    await api(`/api/agents/${encodeURIComponent(conv.agentId)}/settings`, 'POST', { model });
  });

  els.selLiveEffort.addEventListener('change', async () => {
    const conv = activeConv();
    if (!conv || conv.type !== 'dm') return;
    const effort = els.selLiveEffort.value;
    if (!effort) return;
    const ag = state.agentsMap.get(conv.agentId);
    if (ag) ag.defaultEffort = effort;
    await api(`/api/agents/${encodeURIComponent(conv.agentId)}/settings`, 'POST', { effort });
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
  };

  async function refreshBootstrap() {
    const boot = await api('/api/bootstrap');
    state.agents = boot.agents || [];
    state.agentsMap = new Map(state.agents.map((a) => [a.id, a]));
    state.personas = boot.personas || {};
    state.conversations = boot.conversations || [];
    state.unifiedRootDir = boot.unifiedRootDir || '';
    state.workspaceGuardMode = boot.workspaceGuardMode === 'strict' ? 'strict' : 'guide';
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
    const tokenParam = window.__HUB_UI_TOKEN__ ? `?uiToken=${encodeURIComponent(window.__HUB_UI_TOKEN__)}` : '';
    const es = new EventSource(`/api/events${tokenParam}`);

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
