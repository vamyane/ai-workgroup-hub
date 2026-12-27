(function () {
  'use strict';

  const backdrop = document.getElementById('modalBackdrop');
  const box = document.getElementById('modalBox');
  const { escapeHtml } = window.MarkdownLite;
  const { renderAgentIcon } = window.AvatarHelper;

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

  function modeBadge(a) {
    if (a.desktopOnly) return '暂不支持';
    if (a.mode === 'openai-compat') return '本地模型';
    if (a.mode === 'gemini-web' || a.mode === 'web-bridge') return '网页直连';
    return '本机应用';
  }

  async function openOnboardingWizard({ defaultRoot, allowClose = false, onComplete }) {
    box.classList.add('modal-wide');
    box.classList.remove('modal-settings-hub');
    backdrop.classList.remove('hidden');

    box.innerHTML = `
      <div class="modal-header">
        <div class="modal-title">欢迎使用 AI 工作群</div>
        <div class="form-hint" style="margin-top:4px">正在发现你电脑里已安装的 AI 工具，请稍候...</div>
      </div>
      <div class="modal-body" style="text-align:center;padding:36px 0;color:var(--text-secondary)">
        正在扫描本机 AI 应用与本地模型...
      </div>
    `;

    let scanned = [];
    try {
      const snap = await apiJson('/api/agents/scan-local');
      scanned = [...(snap.configured || []), ...(snap.discoverable || [])];
      const seen = new Set();
      scanned = scanned.filter((a) => {
        if (!a || seen.has(a.id)) return false;
        seen.add(a.id);
        return true;
      });
    } catch (_e) {
      scanned = [];
    }

    const selectable = scanned.filter((a) => !a.desktopOnly);
    const closedApps = scanned.filter((a) => a.desktopOnly);
    const hasNativePicker = Boolean(window.desktopBridge && window.desktopBridge.pickDirectory);

    const rowsHtml = selectable
      .map(
        (a, idx) => `
      <label class="onboard-row">
        <input type="checkbox" name="onbAgent" value="${idx}" ${a.enabledByDefault !== false ? 'checked' : ''} />
        ${renderAgentIcon(a, 32)}
        <div class="agent-manage-info">
          <div class="agent-manage-title">
            <span>${escapeHtml(a.name)}</span>
            <span class="proto-tag">${modeBadge(a)}</span>
          </div>
          <div class="agent-manage-sub">${escapeHtml(a.specialty || a.quotaTag || '')}</div>
        </div>
      </label>`
      )
      .join('');

    const closedHtml =
      closedApps.length > 0
        ? `<div class="form-hint" style="margin-top:8px">以下桌面应用暂未开放外部接口，无法自动接入：${closedApps.map((c) => escapeHtml(c.name)).join('、')}</div>`
        : '';

    box.innerHTML = `
      <div class="modal-header">
        <div class="modal-title">欢迎使用 AI 工作群</div>
        <div class="form-hint" style="margin-top:4px">已自动发现你电脑里的 AI 工具，勾选想要加入的成员即可开始使用。</div>
      </div>
      <div class="modal-body">
        <div class="form-field">
          <div class="form-label">选择要加入的 AI 成员（发现 ${selectable.length} 个可用）</div>
          <div class="onboard-list">${rowsHtml || '<div class="form-hint">暂未发现可用 AI，进入后可在设置中手动添加。</div>'}</div>
          ${closedHtml}
        </div>

        <div class="form-field" style="margin-top:12px;padding-top:10px;border-top:1px solid var(--border-line)">
          <label class="form-label" for="inpOnbRoot">默认工作目录（仅本机 AI 读写文件时使用）</label>
          <div style="display:flex;gap:8px">
            <input id="inpOnbRoot" class="form-input" style="flex:1" type="text" value="${escapeHtml(defaultRoot || 'C:\\AIWorkspace')}" placeholder="例如：C:\\AIWorkspace" />
            <button type="button" id="btnOnbBrowse" class="ghost-btn ${hasNativePicker ? '' : 'hidden'}">浏览...</button>
          </div>
        </div>

        <div class="form-field" style="margin-top:10px">
          <div class="form-label">初始角色设置</div>
          <div class="onboard-radio-row">
            <label class="onboard-radio">
              <input type="radio" name="onbRoleMode" value="blank" checked />
              <span><strong>保持空白（推荐）</strong>：不预设性格，完全按你的指令工作</span>
            </label>
            <label class="onboard-radio">
              <input type="radio" name="onbRoleMode" value="recommended" />
              <span><strong>使用推荐分工</strong>：让各 AI 按擅长领域优先认领任务</span>
            </label>
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <span></span>
        <div class="modal-footer-right">
          ${allowClose ? '<button type="button" id="btnOnbCancel" class="ghost-btn">取消</button>' : ''}
          <button type="button" id="btnOnbFinish" class="primary-btn">开始使用</button>
        </div>
      </div>
    `;

    if (allowClose && document.getElementById('btnOnbCancel')) {
      document.getElementById('btnOnbCancel').addEventListener('click', () => {
        backdrop.classList.add('hidden');
        box.classList.remove('modal-wide');
        box.innerHTML = '';
      });
    }
    if (hasNativePicker) {
      document.getElementById('btnOnbBrowse').addEventListener('click', async () => {
        const picked = await window.desktopBridge.pickDirectory(document.getElementById('inpOnbRoot').value.trim());
        if (picked) document.getElementById('inpOnbRoot').value = picked;
      });
    }

    document.getElementById('btnOnbFinish').addEventListener('click', async () => {
      const checkedIdxs = [...box.querySelectorAll('input[name="onbAgent"]:checked')].map((el) => Number(el.value));
      const chosen = checkedIdxs.map((i) => selectable[i]).filter(Boolean);
      if (chosen.length === 0) {
        alert('请至少勾选 1 个 AI 成员');
        return;
      }
      const rootDir = document.getElementById('inpOnbRoot').value.trim();
      const applyRecommendedRoles =
        (box.querySelector('input[name="onbRoleMode"]:checked') || {}).value === 'recommended';

      const btn = document.getElementById('btnOnbFinish');
      btn.disabled = true;
      btn.textContent = '正在准备...';
      try {
        await apiJson('/api/onboarding/complete', 'POST', {
          agents: chosen,
          unifiedRootDir: rootDir,
          applyRecommendedRoles,
        });
        backdrop.classList.add('hidden');
        box.classList.remove('modal-wide');
        box.innerHTML = '';
        if (onComplete) await onComplete();
      } catch (err) {
        btn.disabled = false;
        btn.textContent = '开始使用';
        alert(err.message);
      }
    });
  }

  window.OnboardingModal = { openOnboardingWizard };
})();
