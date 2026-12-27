(function () {
  'use strict';

  const LS_COLLAPSE_KEY = 'aihub_collapsed_sections';
  let activeMenu = null;

  function loadCollapsed() {
    try {
      return JSON.parse(localStorage.getItem(LS_COLLAPSE_KEY) || '{}') || {};
    } catch (_e) {
      return {};
    }
  }

  function saveCollapsed(obj) {
    try {
      localStorage.setItem(LS_COLLAPSE_KEY, JSON.stringify(obj));
    } catch (_e) {}
  }

  function closeContextMenu() {
    if (activeMenu && activeMenu.parentNode) {
      activeMenu.parentNode.removeChild(activeMenu);
    }
    activeMenu = null;
  }

  document.addEventListener('click', (e) => {
    if (activeMenu && !activeMenu.contains(e.target)) closeContextMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeContextMenu();
  });
  window.addEventListener('blur', closeContextMenu);

  function showDmContextMenu(event, { agent, conv, isDesktop, onRename, onPin, onEdit, onOpenDir, onToggleCollapse, onHide, onRemove }) {
    event.preventDefault();
    event.stopPropagation();
    closeContextMenu();

    const menu = document.createElement('div');
    menu.className = 'ctx-menu';
    const isWeb = agent.mode === 'gemini-web' || agent.mode === 'web-bridge';

    const items = [
      { label: '改名（全群同步生效）', action: onRename },
      { label: agent.pinned ? '取消置顶' : '置顶到顶部', action: onPin },
      { label: '编辑模型与配置', action: onEdit },
    ];
    if (isDesktop && !isWeb && conv && conv.workspaceDir) {
      items.push({ label: '打开本地专属目录', action: onOpenDir });
    }
    items.push({ divider: true });
    items.push({ label: '折叠 / 展开单聊列表', action: onToggleCollapse });
    items.push({ label: '暂时隐藏', action: onHide });
    items.push({ label: '移除这个 AI', danger: true, action: onRemove });

    for (const it of items) {
      if (it.divider) {
        const sep = document.createElement('div');
        sep.className = 'ctx-sep';
        menu.appendChild(sep);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ctx-item ${it.danger ? 'danger' : ''}`;
      btn.textContent = it.label;
      btn.addEventListener('click', () => {
        closeContextMenu();
        if (it.action) it.action();
      });
      menu.appendChild(btn);
    }

    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    const x = Math.min(event.clientX, window.innerWidth - rect.width - 8);
    const y = Math.min(event.clientY, window.innerHeight - rect.height - 8);
    menu.style.left = `${Math.max(8, x)}px`;
    menu.style.top = `${Math.max(8, y)}px`;
    activeMenu = menu;
  }

  function initCollapsibleSections() {
    const collapsed = loadCollapsed();
    const apply = (sectionKey, listEl, headerEl) => {
      if (!listEl || !headerEl) return;
      const isCol = Boolean(collapsed[sectionKey]);
      listEl.classList.toggle('hidden', isCol);
      const chev = headerEl.querySelector('.sec-chevron');
      if (chev) chev.textContent = isCol ? '▸' : '▾';
    };

    const gHeader = document.getElementById('groupSectionHeader');
    const gList = document.getElementById('groupList');
    const dHeader = document.getElementById('dmSectionHeader');
    const dList = document.getElementById('dmList');

    apply('groups', gList, gHeader);
    apply('dms', dList, dHeader);

    if (gHeader) {
      gHeader.addEventListener('click', () => {
        collapsed.groups = !collapsed.groups;
        saveCollapsed(collapsed);
        apply('groups', gList, gHeader);
      });
    }
    if (dHeader) {
      dHeader.addEventListener('click', () => {
        collapsed.dms = !collapsed.dms;
        saveCollapsed(collapsed);
        apply('dms', dList, dHeader);
      });
    }

    return {
      toggleDms() {
        collapsed.dms = !collapsed.dms;
        saveCollapsed(collapsed);
        apply('dms', dList, dHeader);
      },
    };
  }

  const LS_SIDEBAR_W_KEY = 'aihub_sidebar_width';

  function initSidebarResizer() {
    const resizer = document.getElementById('sidebarResizer');
    if (!resizer) return;
    const minW = 190;
    const maxW = 420;
    const defaultW = 266;

    const applyWidth = (w) => {
      const clamped = Math.max(minW, Math.min(maxW, Math.round(w)));
      document.documentElement.style.setProperty('--sidebar-width', `${clamped}px`);
      return clamped;
    };

    try {
      const saved = Number(localStorage.getItem(LS_SIDEBAR_W_KEY));
      if (saved >= minW && saved <= maxW) applyWidth(saved);
    } catch (_e) {}

    let dragging = false;
    let startX = 0;
    let startW = defaultW;

    resizer.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      startX = e.clientX;
      const sidebar = document.querySelector('.sidebar');
      startW = sidebar ? sidebar.getBoundingClientRect().width : defaultW;
      resizer.classList.add('is-dragging');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      applyWidth(startW + (e.clientX - startX));
    });

    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      resizer.classList.remove('is-dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      const sidebar = document.querySelector('.sidebar');
      if (sidebar) {
        try {
          localStorage.setItem(LS_SIDEBAR_W_KEY, String(Math.round(sidebar.getBoundingClientRect().width)));
        } catch (_e) {}
      }
    });

    resizer.addEventListener('dblclick', () => {
      applyWidth(defaultW);
      try {
        localStorage.setItem(LS_SIDEBAR_W_KEY, String(defaultW));
      } catch (_e) {}
    });
  }

  const LS_COMPOSER_H_KEY = 'aihub_composer_height';

  function initComposerResizer() {
    const resizer = document.getElementById('composerResizer');
    const input = document.getElementById('msgInput');
    if (!resizer || !input) return;

    const minH = 52;
    const defaultAutoMax = 200;
    const getMaxH = () => Math.max(220, Math.round(window.innerHeight * 0.52));

    let manualHeight = null;

    const applyManualHeight = (h) => {
      const clamped = Math.max(minH, Math.min(getMaxH(), Math.round(h)));
      manualHeight = clamped;
      document.documentElement.style.setProperty('--composer-input-h', `${clamped}px`);
      input.style.height = `${clamped}px`;
      return clamped;
    };

    const syncAutoHeight = () => {
      if (manualHeight !== null) return;
      input.style.height = 'auto';
      const next = Math.min(defaultAutoMax, Math.max(minH, input.scrollHeight));
      input.style.height = `${next}px`;
    };

    try {
      const saved = Number(localStorage.getItem(LS_COMPOSER_H_KEY));
      if (saved >= minH) {
        applyManualHeight(saved);
      } else {
        syncAutoHeight();
      }
    } catch (_e) {
      syncAutoHeight();
    }

    input.addEventListener('input', syncAutoHeight);

    let dragging = false;
    let startY = 0;
    let startH = minH;

    resizer.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      startY = e.clientY;
      startH = input.getBoundingClientRect().height || minH;
      resizer.classList.add('is-dragging');
      document.body.style.cursor = 'row-resize';
      document.body.style.userSelect = 'none';
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      applyManualHeight(startH + (startY - e.clientY));
    });

    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      resizer.classList.remove('is-dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      if (manualHeight !== null) {
        try {
          localStorage.setItem(LS_COMPOSER_H_KEY, String(manualHeight));
        } catch (_e) {}
      }
    });

    resizer.addEventListener('dblclick', () => {
      manualHeight = null;
      document.documentElement.style.removeProperty('--composer-input-h');
      input.style.height = '';
      try {
        localStorage.removeItem(LS_COMPOSER_H_KEY);
      } catch (_e) {}
      syncAutoHeight();
    });

    window.addEventListener('resize', () => {
      if (manualHeight !== null && manualHeight > getMaxH()) {
        applyManualHeight(getMaxH());
      }
    });

    return { syncAutoHeight };
  }

  window.SidebarMenu = { showDmContextMenu, closeContextMenu, initCollapsibleSections, initSidebarResizer, initComposerResizer };
})();
