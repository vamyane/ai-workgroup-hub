(function () {
  'use strict';

  const { escapeHtml } = window.MarkdownLite;
  let activeMenu = null;
  let boundClose = null;

  function close() {
    if (activeMenu) {
      activeMenu.remove();
      activeMenu = null;
    }
    if (boundClose) {
      document.removeEventListener('mousedown', boundClose, true);
      document.removeEventListener('keydown', boundClose, true);
      boundClose = null;
    }
  }

  function shorten(p) {
    if (!p) return '未设置';
    if (p.length <= 28) return p;
    const parts = p.split(/[\\/]/);
    if (parts.length <= 2) return p;
    return `${parts[0]}\\...\\${parts[parts.length - 1]}`;
  }

  function toggle(anchorEl, opts) {
    if (activeMenu) {
      close();
      return;
    }
    const {
      conv,
      isWebOnly,
      isDesktop,
      onChangeWorkspace,
      onOpenFolder,
      onGroupModels,
      onGroupSettings,
      onClearChat,
    } = opts;
    if (!conv || !anchorEl) return;

    const menu = document.createElement('div');
    menu.className = 'header-popover';

    const dirSection = isWebOnly
      ? `<div class="popover-note">网页版 AI 生成的图片会自动保存到当前对话目录。</div>`
      : `
        <div class="popover-section-label">工作目录</div>
        <div class="popover-dir-path" title="${escapeHtml(conv.workspaceDir || '')}">${escapeHtml(shorten(conv.workspaceDir))}</div>
        <button type="button" class="popover-item" data-act="workspace">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>
          <span>切换工作目录</span>
        </button>
        ${
          isDesktop
            ? `<button type="button" class="popover-item" data-act="openFolder">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
                <span>在文件夹中打开</span>
              </button>`
            : ''
        }
      `;

    const groupSection =
      conv.type === 'group'
        ? `
        <div class="popover-sep"></div>
        <button type="button" class="popover-item" data-act="groupModels">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M12 3v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6 2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/></svg>
          <span>调整各 AI 模型</span>
        </button>
        <button type="button" class="popover-item" data-act="groupSettings">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="9" cy="7" r="4"/><path d="M3 21v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2"/><path d="M16 11h6m-3-3v6"/></svg>
          <span>群成员与上下级</span>
        </button>`
        : '';

    menu.innerHTML = `
      ${dirSection}
      ${groupSection}
      <div class="popover-sep"></div>
      <button type="button" class="popover-item danger" data-act="clear">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6m4-6v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
        <span class="popover-item-col">
          <span>清空聊天记录</span>
          <small>仅清除消息，不会删除本地文件</small>
        </span>
      </button>
    `;

    document.body.appendChild(menu);
    const rect = anchorEl.getBoundingClientRect();
    const mw = menu.offsetWidth || 228;
    const left = Math.max(8, Math.min(window.innerWidth - mw - 10, rect.right - mw));
    menu.style.top = `${rect.bottom + 6}px`;
    menu.style.left = `${left}px`;
    activeMenu = menu;

    menu.querySelectorAll('[data-act]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const act = btn.getAttribute('data-act');
        close();
        if (act === 'workspace' && onChangeWorkspace) onChangeWorkspace();
        else if (act === 'openFolder' && onOpenFolder) onOpenFolder();
        else if (act === 'groupModels' && onGroupModels) onGroupModels();
        else if (act === 'groupSettings' && onGroupSettings) onGroupSettings();
        else if (act === 'clear' && onClearChat) onClearChat();
      });
    });

    boundClose = (e) => {
      if (e.type === 'keydown') {
        if (e.key === 'Escape') close();
        return;
      }
      if (!menu.contains(e.target) && !anchorEl.contains(e.target)) {
        close();
      }
    };
    setTimeout(() => {
      document.addEventListener('mousedown', boundClose, true);
      document.addEventListener('keydown', boundClose, true);
    }, 0);
  }

  window.ChatHeaderMenu = { toggle, close };
})();
