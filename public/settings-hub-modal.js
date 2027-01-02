(function () {
  'use strict';

  const backdrop = document.getElementById('modalBackdrop');
  const box = document.getElementById('modalBox');
  const { escapeHtml } = window.MarkdownLite;

  const ICONS = {
    agents:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="7" r="4"/><path d="M3 21v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/><path d="M21 21v-2a4 4 0 0 0-3-3.85"/></svg>',
    mods:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/></svg>',
    browsers:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18"/><path d="M12 3a14 14 0 0 0 0 18"/></svg>',
    usage:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M18 20V10"/><path d="M12 20V4"/><path d="M6 20v-6"/></svg>',
    external:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
    general:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>',
    sponsor:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>',
    close:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  };

  const TABS = [
    { id: 'agents', label: 'AI 成员', icon: ICONS.agents },
    { id: 'mods', label: '协作模板', icon: ICONS.mods },
    { id: 'browsers', label: '浏览器', icon: ICONS.browsers },
    { id: 'usage', label: '用量与预算', icon: ICONS.usage },
    { id: 'external', label: '外部总控', icon: ICONS.external },
    { id: 'general', label: '外观与通用', icon: ICONS.general },
    { id: 'sponsor', label: '支持作者', icon: ICONS.sponsor },
  ];

  async function apiJson(url, method = 'GET', body = null) {
    const opts = { method, headers: {} };
    if (body !== null) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(url, opts);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '操作失败');
    return data;
  }

  function close() {
    backdrop.classList.add('hidden');
    box.classList.remove('modal-wide', 'modal-settings-hub');
    box.innerHTML = '';
  }

  function renderGeneralTab(container, opts) {
    const theme = (opts.getTheme && opts.getTheme()) || 'light';
    const rootDir = (opts.getUnifiedRoot && opts.getUnifiedRoot()) || '';
    const guardMode = (opts.getGuardMode && opts.getGuardMode()) === 'strict' ? 'strict' : 'guide';
    const extraRoDirs = (opts.getExtraReadOnlyDirs && opts.getExtraReadOnlyDirs()) || [];
    const sendKeyMode = (opts.getSendKeyMode && opts.getSendKeyMode()) === 'ctrl_enter' ? 'ctrl_enter' : 'enter';
    const privacyMode = Boolean(opts.getPrivacyMode && opts.getPrivacyMode());
    const hasPicker = Boolean(window.desktopBridge && window.desktopBridge.pickDirectory);

    container.innerHTML = `
      <div class="hub-pane-head">
        <div>
          <h2 class="hub-pane-title">外观与通用</h2>
          <p class="hub-pane-desc">切换界面主题、默认工作目录与初始化设置。</p>
        </div>
      </div>
      <div class="hub-pane-body">
        <div class="settings-card">
          <div class="settings-card-title">界面外观</div>
          <div class="theme-choice-grid">
            <button type="button" class="theme-choice-card ${theme === 'light' ? 'active' : ''}" data-pick-theme="light">
              <div class="theme-preview light"><span></span><span></span></div>
              <div class="theme-choice-label">浅色</div>
            </button>
            <button type="button" class="theme-choice-card ${theme === 'dark' ? 'active' : ''}" data-pick-theme="dark">
              <div class="theme-preview dark"><span></span><span></span></div>
              <div class="theme-choice-label">深色</div>
            </button>
          </div>
        </div>

        <div class="settings-card">
          <div class="settings-card-title">默认工作目录</div>
          <p class="form-hint" style="margin-bottom:8px">本机 AI 会优先在这里保存生成的文件，每个成员自动分配独立子文件夹。网页版 AI 不受影响。</p>
          <div style="display:flex;gap:8px;align-items:center">
            <input id="inpHubUnifiedRoot" class="form-input" style="flex:1" type="text" value="${escapeHtml(rootDir)}" placeholder="例如：C:\\AIWorkspace" />
            <button type="button" id="btnHubPickRoot" class="ghost-btn ${hasPicker ? '' : 'hidden'}">浏览...</button>
            <button type="button" id="btnHubSaveRoot" class="primary-btn">应用目录</button>
          </div>
          <div class="onboard-radio-row" style="margin-top:12px">
            <label class="onboard-radio">
              <input type="radio" name="hubGuardMode" value="guide" ${guardMode === 'guide' ? 'checked' : ''} />
              <span><strong>引导产出（推荐）</strong>：允许自由读取与工作，优先产出到工作目录，仅防工作区外误删</span>
            </label>
            <label class="onboard-radio">
              <input type="radio" name="hubGuardMode" value="strict" ${guardMode === 'strict' ? 'checked' : ''} />
              <span><strong>严格权限提醒（启发式）</strong>：在 ACP 权限申请阶段检查常见写操作与越界路径并提醒/拦截；不是操作系统沙箱，自治 CLI 工具仍按自身策略运行</span>
            </label>
          </div>
          <div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border-line)">
            <div style="font-size:12.5px;font-weight:600;margin-bottom:4px">额外只读白名单目录</div>
            <p class="form-hint" style="margin-bottom:8px">严格模式下仍允许 AI 只读查看这些目录（如桌面或参考仓库），但越界写入与删除依然会拦截或弹确认卡。</p>
            <div id="hubRoDirsList" class="ro-dirs-chips"></div>
            <div style="display:flex;gap:8px;align-items:center;margin-top:8px">
              <input id="inpHubRoDir" class="form-input" style="flex:1" type="text" placeholder="例如：D:\\参考仓库 或 C:\\Users\\你的名字\\Desktop" />
              <button type="button" id="btnHubPickRoDir" class="ghost-btn ${hasPicker ? '' : 'hidden'}">浏览...</button>
              <button type="button" id="btnHubAddRoDir" class="ghost-btn">添加只读目录</button>
            </div>
          </div>
        </div>

        <div class="settings-card">
          <div class="settings-card-title">发送快捷键</div>
          <div class="onboard-radio-row">
            <label class="onboard-radio">
              <input type="radio" name="hubSendKeyMode" value="enter" ${sendKeyMode === 'enter' ? 'checked' : ''} />
              <span><strong>Enter 发送，Shift + Enter 换行</strong>（默认）</span>
            </label>
            <label class="onboard-radio">
              <input type="radio" name="hubSendKeyMode" value="ctrl_enter" ${sendKeyMode === 'ctrl_enter' ? 'checked' : ''} />
              <span><strong>Ctrl + Enter 发送，Enter 直接换行</strong>（微信习惯）</span>
            </label>
          </div>
          <p class="form-hint" style="margin-top:6px">在 @ 成员弹窗展开时，Enter 键只会确认选中成员，不会误发半句话。</p>
        </div>

        <div class="settings-card">
          <div class="settings-card-title">隐私与录屏脱敏模式</div>
          <label class="onboard-radio" style="cursor:pointer">
            <input type="checkbox" id="chkHubPrivacyMode" ${privacyMode ? 'checked' : ''} />
            <span><strong>开启隐私脱敏遮罩</strong>：隐藏本地回环地址、路径、扫码登录按钮与「支持作者」页面，适合录屏与截图分享</span>
          </label>
        </div>

        <div class="settings-card">
          <div class="settings-card-title">角色分工与向导</div>
          <p class="form-hint" style="margin-bottom:10px">默认不给 AI 预设性格，完全按你的指令工作。需要时可一键套用推荐分工或重新运行扫描向导。</p>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" id="btnHubApplyRoles" class="ghost-btn btn-sm">套用推荐分工</button>
            <button type="button" id="btnHubClearRoles" class="ghost-btn btn-sm">清空为默认空白</button>
            <button type="button" id="btnHubRunWizard" class="ghost-btn btn-sm">重新运行首次向导</button>
          </div>
        </div>
      </div>
    `;

    container.querySelectorAll('[data-pick-theme]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const next = btn.getAttribute('data-pick-theme');
        if (opts.onSetTheme) await opts.onSetTheme(next);
        container.querySelectorAll('[data-pick-theme]').forEach((el) => {
          el.classList.toggle('active', el.getAttribute('data-pick-theme') === next);
        });
      });
    });

    const pickBtn = container.querySelector('#btnHubPickRoot');
    if (pickBtn && hasPicker) {
      pickBtn.addEventListener('click', async () => {
        const cur = container.querySelector('#inpHubUnifiedRoot').value.trim();
        const picked = await window.desktopBridge.pickDirectory(cur);
        if (picked) container.querySelector('#inpHubUnifiedRoot').value = picked;
      });
    }

    let roDirs = Array.isArray(extraRoDirs) ? [...extraRoDirs] : [];
    const roListEl = container.querySelector('#hubRoDirsList');
    const renderRoDirs = () => {
      if (!roListEl) return;
      if (!roDirs.length) {
        roListEl.innerHTML = '<span class="form-hint">暂未配置额外只读目录</span>';
        return;
      }
      roListEl.innerHTML = roDirs
        .map(
          (d, idx) =>
            `<span class="ro-dir-chip"><span title="${escapeHtml(d)}">${escapeHtml(d)}</span><button type="button" class="ro-dir-del" data-ro-idx="${idx}" title="移除">×</button></span>`
        )
        .join('');
      roListEl.querySelectorAll('[data-ro-idx]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const i = Number(btn.getAttribute('data-ro-idx'));
          const next = roDirs.filter((_, idx) => idx !== i);
          try {
            const res = await apiJson('/api/workspace/readonly-dirs', 'POST', { dirs: next });
            roDirs = res.extraReadOnlyDirs || next;
            renderRoDirs();
            if (opts.onChanged) await opts.onChanged();
          } catch (err) {
            alert(err.message);
          }
        });
      });
    };
    renderRoDirs();

    const pickRoBtn = container.querySelector('#btnHubPickRoDir');
    if (pickRoBtn && hasPicker) {
      pickRoBtn.addEventListener('click', async () => {
        const picked = await window.desktopBridge.pickDirectory('');
        if (picked) container.querySelector('#inpHubRoDir').value = picked;
      });
    }
    const addRoBtn = container.querySelector('#btnHubAddRoDir');
    if (addRoBtn) {
      addRoBtn.addEventListener('click', async () => {
        const inp = container.querySelector('#inpHubRoDir');
        const val = inp ? inp.value.trim() : '';
        if (!val) return;
        try {
          const res = await apiJson('/api/workspace/readonly-dirs', 'POST', { dirs: [...roDirs, val] });
          roDirs = res.extraReadOnlyDirs || [...roDirs, val];
          inp.value = '';
          renderRoDirs();
          if (opts.onChanged) await opts.onChanged();
        } catch (err) {
          alert(err.message);
        }
      });
    }

    container.querySelectorAll('input[name="hubGuardMode"]').forEach((radio) => {
      radio.addEventListener('change', async () => {
        if (!radio.checked) return;
        await apiJson('/api/workspace/guard-mode', 'POST', { mode: radio.value });
        if (opts.onChanged) await opts.onChanged();
      });
    });

    container.querySelectorAll('input[name="hubSendKeyMode"]').forEach((radio) => {
      radio.addEventListener('change', async () => {
        if (!radio.checked) return;
        if (opts.onSetPreferences) await opts.onSetPreferences({ sendKeyMode: radio.value });
      });
    });

    const chkPrivacy = container.querySelector('#chkHubPrivacyMode');
    if (chkPrivacy) {
      chkPrivacy.addEventListener('change', async () => {
        const nextPrivacy = chkPrivacy.checked;
        if (opts.onSetPreferences) await opts.onSetPreferences({ privacyMode: nextPrivacy });
        const sponsorBtn = box.querySelector('[data-hub-tab="sponsor"]');
        if (sponsorBtn) sponsorBtn.classList.toggle('hidden', nextPrivacy);
      });
    }

    container.querySelector('#btnHubSaveRoot').addEventListener('click', async (e) => {
      const val = container.querySelector('#inpHubUnifiedRoot').value.trim();
      if (!val) return;
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        await apiJson('/api/workspace/unified-root', 'POST', { rootDir: val });
        if (opts.onChanged) await opts.onChanged();
        btn.textContent = '已应用';
        setTimeout(() => {
          btn.disabled = false;
          btn.textContent = '应用目录';
        }, 1200);
      } catch (err) {
        btn.disabled = false;
        alert(err.message);
      }
    });

    container.querySelector('#btnHubApplyRoles').addEventListener('click', async (e) => {
      await apiJson('/api/personas/preset', 'POST', { action: 'apply_recommended' });
      if (opts.onChanged) await opts.onChanged();
      const b = e.currentTarget;
      b.textContent = '已套用推荐分工';
      setTimeout(() => (b.textContent = '套用推荐分工'), 1600);
    });

    container.querySelector('#btnHubClearRoles').addEventListener('click', async (e) => {
      await apiJson('/api/personas/preset', 'POST', { action: 'clear_all' });
      if (opts.onChanged) await opts.onChanged();
      const b = e.currentTarget;
      b.textContent = '已清空';
      setTimeout(() => (b.textContent = '清空为默认空白'), 1600);
    });

    container.querySelector('#btnHubRunWizard').addEventListener('click', () => {
      if (window.OnboardingModal && window.OnboardingModal.openOnboardingWizard) {
        window.OnboardingModal.openOnboardingWizard({
          defaultRoot: rootDir || 'C:\\AIWorkspace',
          allowClose: true,
          onComplete: async () => {
            if (opts.onChanged) await opts.onChanged();
          },
        });
      }
    });
  }

  function renderSponsorTab(container) {
    let sponsored = false;
    try {
      sponsored = localStorage.getItem('aihub_sponsored') === '1';
    } catch (_e) {}

    container.innerHTML = `
      <div class="hub-pane-head">
        <div>
          <h2 class="hub-pane-title">支持作者</h2>
          <p class="hub-pane-desc">AI 工作群完全免费开源，所有功能均无任何限制。</p>
        </div>
      </div>
      <div class="hub-pane-body sponsor-pane-body">
        <div class="sponsor-card" id="sponsorCard">
          <img src="/images/sponsor-wechat.jpg" alt="微信赞赏码" class="sponsor-qr" />
          <p class="sponsor-note">如果这个工具对你有帮助，欢迎微信扫码请作者喝杯咖啡。<br/>完全自愿，去 GitHub 点个 Star 或提一条建议同样是很棒的支持。</p>
          <div class="sponsor-actions">
            <button type="button" id="btnSponsorDone" class="primary-btn btn-sm sponsor-thanks-btn">${sponsored ? '感谢支持' : '我已赞赏'}</button>
            <a href="https://github.com/vamyane/ai-workgroup-hub" target="_blank" rel="noopener noreferrer" class="ghost-btn btn-sm">打开 GitHub 仓库</a>
          </div>
        </div>
      </div>
    `;

    const btn = container.querySelector('#btnSponsorDone');
    const card = container.querySelector('#sponsorCard');
    if (!btn || !card) return;

    let dismissTimer = null;
    btn.addEventListener('click', () => {
      try {
        localStorage.setItem('aihub_sponsored', '1');
      } catch (_e) {}
      btn.textContent = '感谢支持';

      const prev = card.querySelector('.sponsor-thanks-overlay');
      if (prev) prev.remove();
      card.querySelectorAll('.sponsor-particle').forEach((el) => el.remove());
      if (dismissTimer) clearTimeout(dismissTimer);

      const overlay = document.createElement('div');
      overlay.className = 'sponsor-thanks-overlay';
      overlay.innerHTML = `
        <div class="sponsor-heart-pop" aria-hidden="true">
          <svg width="34" height="34" viewBox="0 0 24 24" fill="currentColor"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
        </div>
        <div class="sponsor-thanks-title">感谢您的赞赏！</div>
        <div class="sponsor-thanks-sub">谢谢请作者喝咖啡，您的鼓励让项目能一直打磨下去。</div>
      `;
      const hideOverlay = () => {
        if (!overlay.parentNode) return;
        overlay.classList.add('is-leaving');
        setTimeout(() => overlay.remove(), 260);
      };
      overlay.addEventListener('click', hideOverlay);
      card.appendChild(overlay);

      // Gentle radial confetti/sparkle burst rendered behind overlay text
      const palette = ['#F59E0B', '#FB7185', '#38BDF8', '#34D399', '#A78BFA', '#FBBF24'];
      const count = 18;
      for (let i = 0; i < count; i++) {
        const dot = document.createElement('span');
        dot.className = 'sponsor-particle';
        const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.25;
        const dist = 78 + Math.random() * 72;
        const dx = Math.cos(angle) * dist;
        const dy = Math.sin(angle) * dist - 18;
        dot.style.setProperty('--dx', `${dx.toFixed(1)}px`);
        dot.style.setProperty('--dy', `${dy.toFixed(1)}px`);
        dot.style.setProperty('--rot', `${Math.round(Math.random() * 240 - 120)}deg`);
        dot.style.background = palette[i % palette.length];
        dot.style.animationDelay = `${(i % 5) * 28}ms`;
        overlay.appendChild(dot);
      }
      dismissTimer = setTimeout(hideOverlay, 3200);
    });
  }

  async function open(opts = {}) {
    const startTab = opts.tab || 'agents';
    let currentTab = startTab;

    box.classList.add('modal-settings-hub');
    box.classList.remove('modal-wide');
    backdrop.classList.remove('hidden');

    box.innerHTML = `
      <div class="settings-shell">
        <aside class="settings-nav">
          <div class="settings-nav-title">设置</div>
          <nav class="settings-nav-list">
            ${TABS.map(
              (t) => `<button type="button" class="settings-nav-item ${t.id === startTab ? 'active' : ''} ${t.id === 'sponsor' && opts.getPrivacyMode && opts.getPrivacyMode() ? 'hidden' : ''}" data-hub-tab="${t.id}">
                <span class="settings-nav-icon">${t.icon}</span>
                <span>${escapeHtml(t.label)}</span>
              </button>`
            ).join('')}
          </nav>
        </aside>
        <div class="settings-content-wrap">
          <button type="button" class="settings-close-btn" id="btnCloseSettingsHub" title="关闭">${ICONS.close}</button>
          <div id="settingsHubContent" class="settings-content"></div>
        </div>
      </div>
    `;

    const contentEl = box.querySelector('#settingsHubContent');
    box.querySelector('#btnCloseSettingsHub').addEventListener('click', close);

    const switchTab = async (tabId) => {
      currentTab = tabId;
      box.querySelectorAll('.settings-nav-item').forEach((el) => {
        el.classList.toggle('active', el.getAttribute('data-hub-tab') === tabId);
      });
      contentEl.innerHTML = '';

      if (tabId === 'agents' && window.AgentsModal && window.AgentsModal.renderInto) {
        await window.AgentsModal.renderInto(contentEl, {
          onChanged: opts.onChanged,
          onClose: close,
          openAddForm: Boolean(opts.openAddForm),
        });
        opts.openAddForm = false;
      } else if (tabId === 'mods' && window.ModsModal && window.ModsModal.renderInto) {
        await window.ModsModal.renderInto(contentEl, {
          agents: (opts.getAgents && opts.getAgents()) || [],
          defaultWorkspace: (opts.getDefaultWorkspace && opts.getDefaultWorkspace()) || '',
          onGroupCreated: async (conv) => {
            close();
            if (opts.onGroupCreated) await opts.onGroupCreated(conv);
          },
          onClose: close,
        });
      } else if (tabId === 'browsers' && window.BrowserSettingsModal && window.BrowserSettingsModal.renderInto) {
        await window.BrowserSettingsModal.renderInto(contentEl, {
          agents: (opts.getAgents && opts.getAgents()) || [],
          onClose: close,
        });
      } else if (tabId === 'usage' && window.UsageModal && window.UsageModal.renderInto) {
        await window.UsageModal.renderInto(contentEl, { onClose: close });
      } else if (tabId === 'external' && window.ExternalMcpTab && window.ExternalMcpTab.renderInto) {
        await window.ExternalMcpTab.renderInto(contentEl);
      } else if (tabId === 'general') {
        renderGeneralTab(contentEl, opts);
      } else if (tabId === 'sponsor') {
        renderSponsorTab(contentEl);
      }
    };

    box.querySelectorAll('.settings-nav-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.getAttribute('data-hub-tab');
        if (next !== currentTab) switchTab(next);
      });
    });

    await switchTab(startTab);
  }

  window.SettingsHub = { open, close };
})();
