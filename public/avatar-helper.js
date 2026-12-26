(function () {
  'use strict';

  const { escapeHtml } = window.MarkdownLite;

  function renderAgentIcon(agent, size = 40) {
    if (!agent) {
      return `<span class="ai-icon-frame" style="width:${size}px;height:${size}px"><img src="/icons/custom.svg" alt="AI" /></span>`;
    }
    const radius = Math.max(5, Math.round(size * 0.24));
    if (agent.icon) {
      return `<span class="ai-icon-frame" style="width:${size}px;height:${size}px;border-radius:${radius}px"><img src="${escapeHtml(agent.icon)}" alt="${escapeHtml(agent.name)}" loading="eager" /></span>`;
    }
    return `<span class="avatar-fallback" style="width:${size}px;height:${size}px;border-radius:${radius}px;background:${escapeHtml(agent.color || '#2563EB')}">${escapeHtml(agent.badge || agent.name.slice(0, 1))}</span>`;
  }

  /**
   * 仿微信/飞书群聊的 2x2 真实图标拼图头像，一眼看清群里是哪几个 AI
   */
  function renderGroupCollage(memberIds, agentsMap, size = 40) {
    const members = (memberIds || [])
      .map((id) => agentsMap.get(id))
      .filter(Boolean)
      .slice(0, 4);
    if (members.length === 0) {
      return `<span class="group-collage count-1" style="width:${size}px;height:${size}px"><img src="/icons/app-icon.png" alt="群" /></span>`;
    }
    const imgs = members
      .map((m) => `<img src="${escapeHtml(m.icon || '/icons/custom.svg')}" alt="${escapeHtml(m.name)}" />`)
      .join('');
    return `<span class="group-collage count-${members.length}" style="width:${size}px;height:${size}px">${imgs}</span>`;
  }

  window.AvatarHelper = { renderAgentIcon, renderGroupCollage };
})();
