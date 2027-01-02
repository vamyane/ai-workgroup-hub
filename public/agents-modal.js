(function () {
  'use strict';

  const backdrop = document.getElementById('modalBackdrop');
  const box = document.getElementById('modalBox');
  const { escapeHtml } = window.MarkdownLite;
  const { renderAgentIcon } = window.AvatarHelper;

  let lastSnap = null;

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

  function modeLabel(mode) {
    if (mode === 'openai-compat') return 'API / 本地模型';
    if (mode === 'gemini-web' || mode === 'web-bridge') return '网页版';
    return '本机应用';
  }

  function friendlySub(a) {
    if (a.mode === 'openai-compat') {
      return `${a.defaultModel || '自动选模型'} · ${a.baseUrl || a.command || ''}`;
    }
    if (a.mode === 'gemini-web') return '复用浏览器登录的 Gemini 网页版';
    if (a.mode === 'web-bridge') return `复用浏览器登录 · ${a.webUrl || ''}`;
    return a.specialty || a.quotaTag || '本机应用直连';
  }

  async function renderInto(container, { onChanged, openAddForm = false } = {}) {
    // Instant open from in-memory snapshot if available; fetch cached backend snapshot (<5ms)
    if (lastSnap) {
      if (openAddForm) renderEditForm(container, null, lastSnap, onChanged);
      else renderListView(container, lastSnap, onChanged);
    } else {
      container.innerHTML = `
        <div class="hub-pane-head">
          <div>
            <h2 class="hub-pane-title">AI 成员</h2>
            <p class="hub-pane-desc">管理已加入工作群的成员，或接入新的云端 API、网页版与本机应用。</p>
          </div>
        </div>
        <div class="hub-pane-body"><div class="form-hint" style="padding:24px 0;text-align:center">正在加载...</div></div>
      `;
    }

    const snap = await apiJson('/api/agents/manage');
    lastSnap = snap;
    if (openAddForm) renderEditForm(container, null, snap, onChanged);
    else renderListView(container, snap, onChanged);
  }

  async function openAgentsManagerModal({ onChanged, openAddForm = false } = {}) {
    if (window.SettingsHub && window.SettingsHub.open) {
      return window.SettingsHub.open({ tab: 'agents', onChanged, openAddForm });
    }
    box.classList.add('modal-wide');
    backdrop.classList.remove('hidden');
    await renderInto(box, { onChanged, openAddForm });
  }

  function renderListView(container, snap, onChanged) {
    lastSnap = snap;
    const configuredHtml = (snap.configured || [])
      .map(
        (a) => `
        <div class="agent-manage-row ${a.enabled === false ? 'is-disabled' : ''}">
          ${renderAgentIcon(a, 36)}
          <div class="agent-manage-info">
            <div class="agent-manage-title">
              <span>${escapeHtml(a.name)}</span>
              <span class="proto-tag">${modeLabel(a.mode)}</span>
              ${a.enabled === false ? '<span class="proto-tag muted">已隐藏</span>' : ''}
            </div>
            <div class="agent-manage-sub privacy-sensitive" title="${escapeHtml(a.webUrl || a.baseUrl || a.command || '')}">${escapeHtml(friendlySub(a))}</div>
          </div>
          <div class="agent-manage-btns">
            ${a.supportsQrAuth ? `<button type="button" class="primary-btn btn-sm" data-auth-id="${escapeHtml(a.id)}" title="扫码登录">扫码登录</button>` : ''}
            <button type="button" class="ghost-btn btn-sm" data-clone-id="${escapeHtml(a.id)}" title="复制一份分身">克隆</button>
            <button type="button" class="ghost-btn btn-sm" data-toggle-id="${escapeHtml(a.id)}">${a.enabled === false ? '启用' : '隐藏'}</button>
            <button type="button" class="ghost-btn btn-sm" data-edit-id="${escapeHtml(a.id)}">编辑</button>
            <button type="button" class="danger-btn btn-sm" data-del-id="${escapeHtml(a.id)}">移除</button>
          </div>
        </div>`
      )
      .join('');

    const discoverHtml =
      snap.discoverable && snap.discoverable.length > 0
        ? `
      <div class="form-field" style="margin-top:8px">
        <div class="form-label">本机发现的其他 AI</div>
        <div class="agent-manage-list">
          ${snap.discoverable
            .map(
              (d, idx) => `
            <div class="agent-manage-row discover-row">
              ${renderAgentIcon(d, 34)}
              <div class="agent-manage-info">
                <div class="agent-manage-title">
                  <span>${escapeHtml(d.name)}</span>
                  <span class="proto-tag ${d.desktopOnly ? 'muted' : ''}">${d.desktopOnly ? '暂不支持' : modeLabel(d.mode)}</span>
                </div>
                <div class="agent-manage-sub">${escapeHtml(d.unsupportedReason || d.specialty || '')}</div>
              </div>
              ${d.desktopOnly ? '<span class="proto-tag muted" style="flex-shrink:0">未开放接口</span>' : `<button type="button" class="primary-btn btn-sm" data-quick-add="${idx}">添加</button>`}
            </div>`
            )
            .join('')}
        </div>
      </div>`
        : '';

    container.innerHTML = `
      <div class="hub-pane-head">
        <div>
          <h2 class="hub-pane-title">AI 成员</h2>
          <p class="hub-pane-desc">已加入 ${(snap.configured || []).length} 位成员，可随时添加、隐藏或重新扫描本机 AI。</p>
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0;align-items:center">
          <button type="button" id="btnRescanLocal" class="ghost-btn btn-sm">重新扫描</button>
          <button type="button" id="btnAddCustomAgent" class="primary-btn btn-sm">+ 添加 AI</button>
        </div>
      </div>
      <div class="hub-pane-body">
        <div class="agent-manage-list">${configuredHtml}</div>
        ${discoverHtml}
      </div>
    `;

    container.querySelector('#btnRescanLocal').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = '扫描中...';
      try {
        const fresh = await apiJson('/api/agents/scan-local');
        lastSnap = fresh;
        renderListView(container, fresh, onChanged);
      } catch (err) {
        btn.disabled = false;
        btn.textContent = '重新扫描';
        alert(err.message);
      }
    });

    // Zero network call — opens add form instantaneously!
    container.querySelector('#btnAddCustomAgent').addEventListener('click', () => {
      renderEditForm(container, null, snap, onChanged);
    });

    container.querySelectorAll('[data-clone-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-clone-id');
        const target = snap.configured.find((x) => x.id === id);
        if (!target) return;
        const res = await apiJson(`/api/agents/${encodeURIComponent(id)}/clone`, 'POST', {
          name: `${target.name}分身`,
        });
        if (onChanged) await onChanged();
        renderListView(container, res.manage, onChanged);
      });
    });

    container.querySelectorAll('[data-toggle-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-toggle-id');
        const target = snap.configured.find((x) => x.id === id);
        if (!target) return;
        const res = await apiJson('/api/agents/save', 'POST', {
          ...target,
          enabled: target.enabled === false,
        });
        if (onChanged) await onChanged();
        renderListView(container, res.manage, onChanged);
      });
    });

    container.querySelectorAll('[data-edit-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-edit-id');
        const target = snap.configured.find((x) => x.id === id);
        if (target) renderEditForm(container, target, snap, onChanged);
      });
    });

    container.querySelectorAll('[data-auth-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-auth-id');
        btn.disabled = true;
        btn.textContent = '唤起扫码...';
        try {
          const res = await apiJson(`/api/agents/${encodeURIComponent(id)}/authenticate`, 'POST', {
            methodId: 'internal',
          });
          btn.textContent = '已登录';
          alert(res.message || '登录成功');
        } catch (err) {
          btn.disabled = false;
          btn.textContent = '扫码登录';
          alert(err.message);
        }
      });
    });

    container.querySelectorAll('[data-del-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-del-id');
        const target = snap.configured.find((x) => x.id === id);
        if (!target) return;
        if (!confirm(`确定移除「${target.name}」吗？\n之后随时可点「重新扫描」加回。`)) return;
        try {
          const res = await apiJson(`/api/agents/${encodeURIComponent(id)}`, 'DELETE');
          if (onChanged) await onChanged();
          renderListView(container, res.manage, onChanged);
        } catch (err) {
          alert(err.message);
        }
      });
    });

    container.querySelectorAll('[data-quick-add]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const idx = Number(btn.getAttribute('data-quick-add'));
        const item = snap.discoverable[idx];
        if (!item) return;
        const res = await apiJson('/api/agents/save', 'POST', {
          ...item,
          enabled: true,
          isCustom: true,
        });
        if (onChanged) await onChanged();
        renderListView(container, res.manage, onChanged);
      });
    });
  }

  function renderEditForm(container, agent, snap, onChanged) {
    const isEdit = Boolean(agent);
    const iconGallery = (snap && snap.iconGallery) || [];
    let selectedIcon = (agent && agent.icon) || '/icons/custom.svg';

    // Friendly 3-way tab mapping
    const rawMode = (agent && agent.mode) || 'openai-compat';
    let currentTab = 'api';
    if (rawMode === 'web-bridge' || rawMode === 'gemini-web') currentTab = 'web';
    else if (rawMode === 'acp' || rawMode === 'cli-oneshot' || rawMode === 'dsh-headless') currentTab = 'local';

    let selectedCliMode = rawMode === 'cli-oneshot' ? 'cli-oneshot' : 'acp';
    let isGeminiWeb = rawMode === 'gemini-web';

    const envLines =
      agent && agent.env
        ? Object.entries(agent.env)
            .map(([k, v]) => `${k}=${v}`)
            .join('\n')
        : '';

    const galleryHtml = iconGallery
      .map(
        (g) => `
        <button type="button" class="icon-pick-item ${g.url === selectedIcon ? 'selected' : ''}" data-icon-url="${escapeHtml(g.url)}" title="${escapeHtml(g.label)}">
          <img src="${escapeHtml(g.url)}" alt="${escapeHtml(g.label)}" />
        </button>`
      )
      .join('');

    container.innerHTML = `
      <div class="hub-pane-head">
        <div>
          <h2 class="hub-pane-title">${isEdit ? `编辑「${escapeHtml(agent.name)}」` : '添加 AI 成员'}</h2>
          <p class="hub-pane-desc">${isEdit ? '修改名称、图标或连接方式。' : '选一种最顺手的方式接入，新手推荐直接填 API Key 或选网页版。'}</p>
        </div>
        <button type="button" id="btnBackList" class="ghost-btn btn-sm">返回列表</button>
      </div>
      <div class="hub-pane-body">
        <div class="mode-seg-tabs" id="modeSegTabs">
          <button type="button" class="mode-seg-btn ${currentTab === 'api' ? 'active' : ''}" data-tab="api">
            <strong>云端 API / 本地模型</strong>
            <span>DeepSeek、OpenAI、Ollama 等</span>
          </button>
          <button type="button" class="mode-seg-btn ${currentTab === 'web' ? 'active' : ''}" data-tab="web">
            <strong>网页版 AI</strong>
            <span>免填 Key，直接复用浏览器登录</span>
          </button>
          <button type="button" class="mode-seg-btn ${currentTab === 'local' ? 'active' : ''}" data-tab="local">
            <strong>本机程序</strong>
            <span>接入已安装的桌面 AI 工具</span>
          </button>
        </div>

        <div class="two-col-row">
          <div class="form-field">
            <label class="form-label" for="inpAgName">显示名称</label>
            <input id="inpAgName" class="form-input" type="text" value="${escapeHtml((agent && agent.name) || '')}" placeholder="例如：小助手 / Kimi / Ollama" />
          </div>
          <div class="form-field">
            <label class="form-label" for="inpAgSpec">一句话备注（选填）</label>
            <input id="inpAgSpec" class="form-input" type="text" value="${escapeHtml((agent && agent.specialty) || '')}" placeholder="例如：擅长写文案和翻译" />
          </div>
        </div>

        <!-- 方式 1：云端 API / 本地模型 -->
        <div id="panelApi" class="form-section ${currentTab === 'api' ? '' : 'hidden'}">
          <div class="form-field">
            <div class="form-label">快捷预设</div>
            <div class="preset-pill-row">
              <button type="button" class="preset-pill" data-preset-url="https://api.deepseek.com/v1" data-preset-name="DeepSeek API">DeepSeek</button>
              <button type="button" class="preset-pill" data-preset-url="https://api.openai.com/v1" data-preset-name="OpenAI">OpenAI</button>
              <button type="button" class="preset-pill" data-preset-url="https://openrouter.ai/api/v1" data-preset-name="OpenRouter">OpenRouter</button>
              <button type="button" class="preset-pill" data-preset-url="https://api.siliconflow.cn/v1" data-preset-name="硅基流动">硅基流动</button>
              <button type="button" class="preset-pill" data-preset-url="https://dashscope.aliyuncs.com/compatible-mode/v1" data-preset-name="阿里云百炼">阿里云百炼</button>
              <button type="button" class="preset-pill" data-preset-url="https://open.bigmodel.cn/api/paas/v4" data-preset-name="智谱 GLM">智谱 GLM</button>
              <button type="button" class="preset-pill" data-preset-url="http://127.0.0.1:11434/v1" data-preset-name="Ollama 本地">Ollama 本地</button>
              <button type="button" class="preset-pill" data-preset-url="http://127.0.0.1:1234/v1" data-preset-name="LM Studio">LM Studio</button>
            </div>
          </div>

          <div class="form-field">
            <label class="form-label" for="inpBaseUrl">接口地址</label>
            <div style="display:flex;gap:8px">
              <input id="inpBaseUrl" class="form-input" style="flex:1" type="text" value="${escapeHtml((agent && agent.baseUrl) || 'https://api.deepseek.com/v1')}" />
              <button type="button" id="btnFetchFavicon" class="ghost-btn btn-sm" title="自动获取网站图标">获取图标</button>
              <button type="button" id="btnFetchLocalModels" class="ghost-btn btn-sm">读取模型</button>
            </div>
          </div>

          <div class="two-col-row">
            <div class="form-field">
              <label class="form-label" for="inpOaiKey">API Key（本地模型可留空）</label>
              <input id="inpOaiKey" class="form-input" type="password" value="${escapeHtml((agent && agent.apiKeyMasked) || '')}" placeholder="sk-..." />
              <div class="form-hint">仅加密保存在你的电脑本地，不会上传。</div>
            </div>
            <div class="form-field">
              <label class="form-label" for="inpOaiModel">默认模型</label>
              <input id="inpOaiModel" class="form-input" list="oaiModelDatalist" type="text" value="${escapeHtml((agent && agent.defaultModel) || '')}" placeholder="例如：deepseek-chat / gpt-4o-mini" />
              <datalist id="oaiModelDatalist"></datalist>
            </div>
          </div>
        </div>

        <!-- 方式 2：网页版 AI -->
        <div id="panelWeb" class="form-section ${currentTab === 'web' ? '' : 'hidden'}">
          <div class="form-field">
            <div class="form-label">常用站点</div>
            <div class="preset-pill-row">
              <button type="button" class="preset-pill" data-web-url="https://muse.ai" data-web-name="Muse" data-web-site="muse">Muse</button>
              <button type="button" class="preset-pill" data-web-url="https://www.qianwen.com" data-web-name="千问" data-web-site="qianwen">通义千问</button>
              <button type="button" class="preset-pill" data-web-url="https://kimi.moonshot.cn" data-web-name="Kimi" data-web-site="kimi">Kimi</button>
              <button type="button" class="preset-pill" data-web-url="https://yuanbao.tencent.com" data-web-name="元宝" data-web-site="yuanbao">腾讯元宝</button>
              <button type="button" class="preset-pill" data-web-url="https://chatgpt.com" data-web-name="ChatGPT" data-web-site="chatgpt">ChatGPT</button>
              <button type="button" class="preset-pill" data-web-url="https://claude.ai" data-web-name="Claude" data-web-site="claude">Claude</button>
              <button type="button" class="preset-pill" data-web-url="https://gemini.google.com/app" data-web-name="Gemini" data-web-site="gemini">Gemini</button>
            </div>
          </div>
          <div class="form-field">
            <label class="form-label" for="inpWebUrl">网站地址</label>
            <input id="inpWebUrl" class="form-input" type="text" value="${escapeHtml((agent && agent.webUrl) || (isGeminiWeb ? 'https://gemini.google.com/app' : 'https://www.qianwen.com'))}" placeholder="https://..." />
            <div class="form-hint">首次发消息时会自动打开浏览器，登录一次账号后即可在工作群里直接使用。</div>
          </div>
        </div>

        <!-- 方式 3：本机程序（技术参数折叠在高级选项里） -->
        <div id="panelLocal" class="form-section ${currentTab === 'local' ? '' : 'hidden'}">
          <div class="form-field">
            <label class="form-label" for="inpAgCmd">程序路径</label>
            <div style="display:flex;gap:8px">
              <input id="inpAgCmd" class="form-input" style="flex:1" type="text" value="${escapeHtml((agent && agent.command) || '')}" placeholder="点击右侧选择 .exe 程序" />
              <button type="button" id="btnBrowseExe" class="ghost-btn ${window.desktopBridge ? '' : 'hidden'}">选择文件...</button>
            </div>
            <div class="form-hint">选中程序后会自动提取它的原版图标。</div>
          </div>

          <details class="advanced-details">
            <summary>高级选项（开发者配置）</summary>
            <div class="advanced-inner">
              <div class="two-col-row">
                <div class="form-field">
                  <label class="form-label" for="selAgMode">调用协议</label>
                  <select id="selAgMode" class="form-select">
                    <option value="acp" ${selectedCliMode === 'acp' ? 'selected' : ''}>ACP 流式协议</option>
                    <option value="cli-oneshot" ${selectedCliMode === 'cli-oneshot' ? 'selected' : ''}>CLI 单次命令</option>
                  </select>
                </div>
                <div class="form-field">
                  <label class="form-label" for="inpAgArgs">启动参数（空格分隔）</label>
                  <input id="inpAgArgs" class="form-input" type="text" value="${escapeHtml(agent && Array.isArray(agent.args) ? agent.args.join(' ') : '')}" placeholder="例如：--acp 或 -p" />
                </div>
              </div>
              <div class="form-field" style="margin-top:8px">
                <label class="form-label" for="inpAgEnv">环境变量（每行一个 KEY=VALUE）</label>
                <textarea id="inpAgEnv" class="form-textarea" rows="2" placeholder="通常留空即可">${escapeHtml(envLines)}</textarea>
              </div>
            </div>
          </details>
        </div>

        <div class="form-field">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
            <label class="form-label">头像图标</label>
            <div style="display:flex;gap:6px">
              <button type="button" id="btnExtractAppIcon" class="ghost-btn btn-sm ${window.desktopBridge && window.desktopBridge.pickAppForIcon ? '' : 'hidden'}">从软件读取</button>
              <button type="button" id="btnUploadLocalIcon" class="ghost-btn btn-sm">上传图片</button>
              <input id="fileIconInput" type="file" accept=".png,.ico,.svg,.jpg,.webp" class="hidden" />
            </div>
          </div>
          <div class="icon-gallery-bar" id="iconGalleryBar">${galleryHtml}</div>
        </div>

        <div id="testResultBox" class="test-result-box hidden"></div>

        <div style="display:flex;justify-content:space-between;align-items:center;padding-top:8px;border-top:1px solid var(--border-line)">
          <button type="button" id="btnTestConn" class="ghost-btn">测试连接</button>
          <button type="button" id="btnSaveAgent" class="primary-btn">保存成员</button>
        </div>
      </div>
    `;

    let webSiteValue = (agent && agent.webSite) || '';

    const syncTabUI = (tab) => {
      currentTab = tab;
      container.querySelectorAll('#modeSegTabs .mode-seg-btn').forEach((b) => {
        b.classList.toggle('active', b.getAttribute('data-tab') === tab);
      });
      container.querySelector('#panelApi').classList.toggle('hidden', tab !== 'api');
      container.querySelector('#panelWeb').classList.toggle('hidden', tab !== 'web');
      container.querySelector('#panelLocal').classList.toggle('hidden', tab !== 'local');
    };

    container.querySelectorAll('#modeSegTabs .mode-seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => syncTabUI(btn.getAttribute('data-tab')));
    });

    container.querySelectorAll('[data-preset-url]').forEach((btn) => {
      btn.addEventListener('click', () => {
        container.querySelector('#inpBaseUrl').value = btn.getAttribute('data-preset-url');
        const nm = container.querySelector('#inpAgName');
        if (nm && !nm.value.trim()) nm.value = btn.getAttribute('data-preset-name') || '';
      });
    });

    container.querySelectorAll('[data-web-url]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const site = btn.getAttribute('data-web-site');
        webSiteValue = site;
        isGeminiWeb = site === 'gemini';
        container.querySelector('#inpWebUrl').value = btn.getAttribute('data-web-url');
        const nm = container.querySelector('#inpAgName');
        if (nm && !nm.value.trim()) nm.value = btn.getAttribute('data-web-name') || '';
      });
    });

    const galleryBar = container.querySelector('#iconGalleryBar');
    function updateIconSelection(newUrl) {
      selectedIcon = newUrl;
      let matched = false;
      galleryBar.querySelectorAll('.icon-pick-item').forEach((el) => {
        const isMatch = el.getAttribute('data-icon-url') === newUrl;
        el.classList.toggle('selected', isMatch);
        if (isMatch) matched = true;
      });
      if (!matched) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'icon-pick-item selected';
        btn.setAttribute('data-icon-url', newUrl);
        btn.innerHTML = `<img src="${escapeHtml(newUrl)}" alt="自定义" />`;
        btn.addEventListener('click', () => updateIconSelection(newUrl));
        galleryBar.prepend(btn);
      }
    }
    if (selectedIcon) updateIconSelection(selectedIcon);
    galleryBar.querySelectorAll('.icon-pick-item').forEach((el) => {
      el.addEventListener('click', () => updateIconSelection(el.getAttribute('data-icon-url')));
    });

    container.querySelector('#btnFetchFavicon').addEventListener('click', async () => {
      const url = container.querySelector('#inpBaseUrl').value.trim();
      const boxEl = container.querySelector('#testResultBox');
      const res = await apiJson('/api/agents/fetch-favicon', 'POST', { baseUrl: url, agentId: agent ? agent.id : 'api' });
      if (res.ok && res.iconUrl) {
        updateIconSelection(res.iconUrl);
        boxEl.className = 'test-result-box ok';
        boxEl.textContent = '已自动获取网站图标';
      } else {
        boxEl.className = 'test-result-box fail';
        boxEl.textContent = '未能获取到网站图标，可直接上传或选下方预设图标。';
      }
    });

    container.querySelector('#btnFetchLocalModels').addEventListener('click', async () => {
      const url = container.querySelector('#inpBaseUrl').value.trim();
      const key = container.querySelector('#inpOaiKey').value.trim();
      const boxEl = container.querySelector('#testResultBox');
      boxEl.className = 'test-result-box';
      boxEl.textContent = '正在读取可用模型...';
      const res = await apiJson('/api/openai/models', 'POST', { baseUrl: url, apiKey: key, agentId: agent ? agent.id : '' });
      const dl = container.querySelector('#oaiModelDatalist');
      dl.innerHTML = (res.models || []).map((m) => `<option value="${escapeHtml(m.id)}"></option>`).join('');
      if (res.models && res.models.length > 0) {
        if (!container.querySelector('#inpOaiModel').value.trim()) {
          container.querySelector('#inpOaiModel').value = res.models[0].id;
        }
        boxEl.className = 'test-result-box ok';
        boxEl.textContent = `已找到 ${res.models.length} 个模型：${res.models.slice(0, 4).map((m) => m.id).join('、')}`;
      } else {
        boxEl.className = 'test-result-box fail';
        boxEl.textContent = '未读取到模型，请检查地址、API Key 或确认本地模型服务已开启。';
      }
    });

    if (window.desktopBridge && window.desktopBridge.pickAppForIcon) {
      container.querySelector('#btnExtractAppIcon').addEventListener('click', async () => {
        const picked = await window.desktopBridge.pickAppForIcon();
        if (!picked) return;
        try {
          const res = await apiJson('/api/agents/extract-icon', 'POST', {
            filePath: picked,
            agentId: agent ? agent.id : undefined,
          });
          if (res.iconUrl) updateIconSelection(res.iconUrl);
        } catch (err) {
          alert(err.message);
        }
      });
    }

    container.querySelector('#btnUploadLocalIcon').addEventListener('click', async () => {
      if (window.desktopBridge && window.desktopBridge.pickIconFile) {
        const picked = await window.desktopBridge.pickIconFile();
        if (picked) {
          const res = await apiJson('/api/agents/icon', 'POST', { filePath: picked });
          if (res.iconUrl) updateIconSelection(res.iconUrl);
        }
        return;
      }
      container.querySelector('#fileIconInput').click();
    });

    container.querySelector('#fileIconInput').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        const res = await apiJson('/api/agents/icon', 'POST', { data: reader.result });
        if (res.iconUrl) updateIconSelection(res.iconUrl);
      };
      reader.readAsDataURL(file);
    });

    if (window.desktopBridge && window.desktopBridge.pickExecutable) {
      container.querySelector('#btnBrowseExe').addEventListener('click', async () => {
        const exePath = await window.desktopBridge.pickExecutable();
        if (!exePath) return;
        container.querySelector('#inpAgCmd').value = exePath;
        if (/\.exe$/i.test(exePath)) {
          try {
            const res = await apiJson('/api/agents/extract-icon', 'POST', { filePath: exePath });
            if (res.iconUrl) updateIconSelection(res.iconUrl);
          } catch (_e) {}
        }
      });
    }

    function collectPayload() {
      let mode = 'openai-compat';
      if (currentTab === 'web') mode = isGeminiWeb ? 'gemini-web' : 'web-bridge';
      else if (currentTab === 'local') {
        mode = (agent && agent.mode === 'dsh-headless') ? 'dsh-headless' : container.querySelector('#selAgMode').value;
      }

      const envObj = {};
      const envRaw = (container.querySelector('#inpAgEnv')?.value || '').trim();
      if (envRaw) {
        for (const line of envRaw.split(/\r?\n/)) {
          const eq = line.indexOf('=');
          if (eq > 0) envObj[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
        }
      }
      const argsList = (container.querySelector('#inpAgArgs')?.value || '').trim().split(/\s+/).filter(Boolean);
      const webUrl = container.querySelector('#inpWebUrl').value.trim();
      const baseUrl = container.querySelector('#inpBaseUrl').value.trim();
      const cmd = container.querySelector('#inpAgCmd').value.trim();

      return {
        id: agent ? agent.id : undefined,
        name: container.querySelector('#inpAgName').value.trim(),
        mode,
        icon: selectedIcon,
        command: mode === 'openai-compat' ? baseUrl : mode === 'web-bridge' || mode === 'gemini-web' ? 'web-bridge' : cmd,
        baseUrl: mode === 'openai-compat' ? baseUrl : '',
        webSite: mode === 'web-bridge' ? webSiteValue : '',
        webUrl: mode === 'web-bridge' || mode === 'gemini-web' ? webUrl : '',
        apiKey: mode === 'openai-compat' ? container.querySelector('#inpOaiKey').value.trim() : '',
        defaultModel: mode === 'openai-compat' ? container.querySelector('#inpOaiModel').value.trim() : agent?.defaultModel || '',
        defaultEffort: agent?.defaultEffort || '',
        args: mode === 'acp' || mode === 'cli-oneshot' ? argsList : [],
        specialty: (container.querySelector('#inpAgSpec').value || '').trim() || undefined,
        env: envObj,
        enabled: agent ? agent.enabled !== false : true,
        isCustom: agent ? agent.isCustom : true,
        defaultPersona: agent ? agent.defaultPersona : undefined,
      };
    }

    container.querySelector('#btnTestConn').addEventListener('click', async () => {
      const boxEl = container.querySelector('#testResultBox');
      boxEl.className = 'test-result-box';
      boxEl.textContent = '正在测试连接...';
      try {
        const res = await apiJson('/api/agents/test', 'POST', collectPayload());
        boxEl.className = `test-result-box ${res.ok ? 'ok' : 'fail'}`;
        boxEl.textContent = res.detail;
      } catch (err) {
        boxEl.className = 'test-result-box fail';
        boxEl.textContent = err.message;
      }
    });

    // Zero network call — returns to list instantaneously!
    container.querySelector('#btnBackList').addEventListener('click', () => {
      if (lastSnap) renderListView(container, lastSnap, onChanged);
    });

    container.querySelector('#btnSaveAgent').addEventListener('click', async () => {
      try {
        const res = await apiJson('/api/agents/save', 'POST', collectPayload());
        lastSnap = res.manage;
        if (onChanged) await onChanged();
        renderListView(container, res.manage, onChanged);
      } catch (err) {
        alert(err.message);
      }
    });
  }

  window.AgentsModal = { openAgentsManagerModal, renderInto };
})();
