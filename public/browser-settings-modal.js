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

  function closeModal() {
    backdrop.classList.add('hidden');
    box.classList.remove('modal-wide', 'modal-settings-hub');
    box.innerHTML = '';
  }

  async function renderInto(container, { agents, onClose } = {}) {
    container.innerHTML = `
      <div class="hub-pane-head">
        <div>
          <h2 class="hub-pane-title">浏览器设置</h2>
          <p class="hub-pane-desc">为网页版 AI 选择使用的浏览器，并控制窗口是否显示。需要登录时会自动弹出窗口。</p>
        </div>
      </div>
      <div class="hub-pane-body"><div class="form-hint" style="padding:24px 0;text-align:center">正在加载...</div></div>
    `;

    const data = await apiJson('/api/browsers');
    const browsers = data.browsers || [];
    const settings = data.settings || { defaultBrowserId: 'auto', defaultWindowMode: 'show', overrides: {} };
    const webAgents = (agents || []).filter((a) => a.mode === 'gemini-web' || a.mode === 'web-bridge');

    const browserOpts = (selected) =>
      `<option value="auto" ${selected === 'auto' ? 'selected' : ''}>跟随系统默认浏览器</option>` +
      browsers
        .map(
          (b) =>
            `<option value="${escapeHtml(b.id)}" ${selected === b.id ? 'selected' : ''}>${escapeHtml(b.name)}${b.isDefault ? '（默认）' : ''}</option>`
        )
        .join('');

    const overrideBrowserOpts = (selected) =>
      `<option value="inherit" ${selected === 'inherit' ? 'selected' : ''}>跟随全局设置</option>` +
      browsers
        .map((b) => `<option value="${escapeHtml(b.id)}" ${selected === b.id ? 'selected' : ''}>${escapeHtml(b.name)}</option>`)
        .join('');

    const rowsHtml = webAgents
      .map((a) => {
        const ov = (settings.overrides && settings.overrides[a.id]) || {};
        const bid = ov.browserId || 'inherit';
        const wm = ov.windowMode || 'inherit';
        return `
        <div class="agent-manage-row" data-br-agent="${escapeHtml(a.id)}">
          ${renderAgentIcon(a, 34)}
          <div class="agent-manage-info">
            <div class="agent-manage-title"><span>${escapeHtml(a.name)}</span></div>
            <div class="agent-manage-sub">${escapeHtml(a.webUrl || 'https://gemini.google.com/app')}</div>
          </div>
          <div class="gm-controls">
            <select class="dm-ctrl-select br-ov-browser" data-aid="${escapeHtml(a.id)}">${overrideBrowserOpts(bid)}</select>
            <select class="dm-ctrl-select br-ov-mode" data-aid="${escapeHtml(a.id)}">
              <option value="inherit" ${wm === 'inherit' ? 'selected' : ''}>跟随全局</option>
              <option value="show" ${wm === 'show' ? 'selected' : ''}>显示窗口</option>
              <option value="hide" ${wm === 'hide' ? 'selected' : ''}>后台隐藏</option>
            </select>
            <button type="button" class="ghost-btn btn-sm br-btn-show" data-aid="${escapeHtml(a.id)}" title="立即显示该 AI 的浏览器窗口">显示</button>
            <button type="button" class="ghost-btn btn-sm br-btn-hide" data-aid="${escapeHtml(a.id)}" title="立即隐藏该 AI 的浏览器窗口">隐藏</button>
          </div>
        </div>`;
      })
      .join('');

    container.innerHTML = `
      <div class="hub-pane-head">
        <div>
          <h2 class="hub-pane-title">浏览器设置</h2>
          <p class="hub-pane-desc">为网页版 AI 选择使用的浏览器，并控制窗口是否显示。需要登录时会自动弹出窗口。</p>
        </div>
      </div>
      <div class="hub-pane-body">
        <div class="settings-card">
          <div class="two-col-row">
            <div class="form-field">
              <label class="form-label" for="selGlobalBrowser">默认浏览器</label>
              <select id="selGlobalBrowser" class="form-select">${browserOpts(settings.defaultBrowserId || 'auto')}</select>
            </div>
            <div class="form-field">
              <label class="form-label" for="selGlobalWinMode">窗口启动方式</label>
              <select id="selGlobalWinMode" class="form-select">
                <option value="show" ${settings.defaultWindowMode !== 'hide' ? 'selected' : ''}>显示窗口（方便查看）</option>
                <option value="hide" ${settings.defaultWindowMode === 'hide' ? 'selected' : ''}>后台隐藏运行</option>
              </select>
            </div>
          </div>
        </div>

        <div class="form-field">
          <div class="form-label">单个成员设置</div>
          <div class="agent-manage-list">${rowsHtml || '<div class="form-hint">当前没有已启用的网页版 AI。</div>'}</div>
        </div>

        <div style="display:flex;justify-content:flex-end;margin-top:6px">
          <button type="button" id="btnSaveBr" class="primary-btn">保存设置</button>
        </div>
      </div>
    `;

    container.querySelectorAll('.br-btn-show').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await apiJson('/api/browsers/visibility', 'POST', { agentId: btn.getAttribute('data-aid'), show: true });
      });
    });
    container.querySelectorAll('.br-btn-hide').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await apiJson('/api/browsers/visibility', 'POST', { agentId: btn.getAttribute('data-aid'), show: false });
      });
    });
    container.querySelector('#btnSaveBr').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const overrides = {};
      webAgents.forEach((a) => {
        const bSel = container.querySelector(`.br-ov-browser[data-aid="${CSS.escape(a.id)}"]`);
        const mSel = container.querySelector(`.br-ov-mode[data-aid="${CSS.escape(a.id)}"]`);
        overrides[a.id] = {
          browserId: bSel ? bSel.value : 'inherit',
          windowMode: mSel ? mSel.value : 'inherit',
        };
      });
      btn.disabled = true;
      await apiJson('/api/browsers/settings', 'POST', {
        defaultBrowserId: container.querySelector('#selGlobalBrowser').value,
        defaultWindowMode: container.querySelector('#selGlobalWinMode').value,
        overrides,
      });
      btn.textContent = '已保存';
      setTimeout(() => {
        btn.disabled = false;
        btn.textContent = '保存设置';
      }, 1200);
      if (onClose && container === box) onClose();
    });
  }

  async function openBrowserSettingsModal({ agents }) {
    box.classList.add('modal-wide');
    backdrop.classList.remove('hidden');
    await renderInto(box, { agents, onClose: closeModal });
  }

  window.BrowserSettingsModal = { openBrowserSettingsModal, renderInto };
})();
