(function () {
  'use strict';

  const { escapeHtml } = window.MarkdownLite;
  const { renderAgentIcon } = window.AvatarHelper;

  function renderGlobalActiveBar(barEl, activeAgents, agentsMap, onJumpConv, agentHealthMap) {
    if (!barEl) return;
    const allAgents = Array.from(agentsMap.values());
    if (allAgents.length === 0) {
      barEl.classList.add('hidden');
      barEl.innerHTML = '';
      return;
    }

    const activeMap = activeAgents || {};
    const healthMap = agentHealthMap || {};
    const anyWorking = Object.keys(activeMap).some((id) => agentsMap.has(id));

    barEl.classList.remove('hidden');
    barEl.classList.toggle('is-idle', !anyWorking);

    const dockHtml = allAgents
      .map((ag) => {
        const info = activeMap[ag.id];
        const isWorking = Boolean(info);
        const health = healthMap[ag.id] || 'unchecked';
        const dotClass = isWorking
          ? 'dock-dot working'
          : health === 'needs_auth'
          ? 'dock-dot warn'
          : health === 'offline'
          ? 'dock-dot off'
          : health === 'unchecked'
          ? 'dock-dot idle'
          : 'dock-dot ok';
        const statusText = isWorking
          ? '正在处理（点击跳转）'
          : health === 'needs_auth'
          ? '待登录（点击打开）'
          : health === 'offline'
          ? '暂未连接（点击打开）'
          : health === 'unchecked'
          ? '待首次调用（点击对话）'
          : '已就绪（点击对话）';
        const targetConvId = (info && info.convId) || '';
        return `<button type="button" class="dock-avatar-btn ${isWorking ? 'is-working' : ''}" data-agent-id="${escapeHtml(ag.id)}" data-jump-conv="${escapeHtml(targetConvId)}" title="${escapeHtml(ag.name)} · ${statusText}">
          <span class="avatar-ring-wrap mini ${isWorking ? 'is-working-ring' : ''}">
            ${renderAgentIcon(ag, 22)}
          </span>
          <span class="${dotClass}"></span>
        </button>`;
      })
      .join('');

    barEl.innerHTML = `<div class="topbar-avatar-dock">${dockHtml}</div>`;

    barEl.querySelectorAll('.dock-avatar-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cid = btn.getAttribute('data-jump-conv');
        const aid = btn.getAttribute('data-agent-id');
        if (onJumpConv) onJumpConv(cid, aid);
      });
    });
  }

  function wrapAvatarWithStatus(agent, size, { isWorking = false, health = 'unchecked' } = {}) {
    const dotClass =
      health === 'needs_auth'
        ? 'status-dot warn'
        : health === 'offline'
        ? 'status-dot off'
        : health === 'unchecked'
        ? 'status-dot idle'
        : 'status-dot ok';
    const dotTitle =
      health === 'needs_auth'
        ? '需要登录'
        : health === 'offline'
        ? '暂未连接'
        : health === 'unchecked'
        ? '未运行'
        : '已就绪';
    return `<span class="avatar-ring-wrap ${isWorking ? 'is-working-ring' : ''}" style="width:${size}px;height:${size}px">
      ${renderAgentIcon(agent, size)}
      <span class="${dotClass}" title="${dotTitle}"></span>
    </span>`;
  }

  window.StatusIndicators = { renderGlobalActiveBar, wrapAvatarWithStatus };
})();
