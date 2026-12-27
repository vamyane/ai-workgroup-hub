(function () {
  'use strict';

  const { escapeHtml } = window.MarkdownLite;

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

  function copyWithFeedback(btn, text, origLabel) {
    const done = () => {
      btn.textContent = '已复制 ✓';
      btn.disabled = true;
      setTimeout(() => {
        btn.textContent = origLabel;
        btn.disabled = false;
      }, 1500);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else {
      fallbackCopy(text, done);
    }
  }

  function fallbackCopy(text, cb) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } catch (_e) {}
    ta.remove();
    cb();
  }

  function maskToken(tok) {
    if (!tok) return '';
    if (tok.length <= 10) return '••••••••';
    return `${tok.slice(0, 6)}••••••••••••${tok.slice(-4)}`;
  }

  async function renderInto(container) {
    container.innerHTML = `<div class="hub-pane-head"><div><h2 class="hub-pane-title">外部总控 / MCP</h2><p class="hub-pane-desc">正在加载本机接入信息...</p></div></div>`;
    let info;
    try {
      info = await apiJson('/api/ext/info');
    } catch (err) {
      container.innerHTML = `<div class="hub-pane-head"><div><h2 class="hub-pane-title">外部总控 / MCP</h2><p class="hub-pane-desc" style="color:var(--danger)">加载失败：${escapeHtml(err.message)}</p></div></div>`;
      return;
    }

    let tokenVisible = false;

    const draw = () => {
      container.innerHTML = `
        <div class="hub-pane-head">
          <div>
            <h2 class="hub-pane-title">外部总控 / MCP</h2>
            <p class="hub-pane-desc">让 Muse 桌面端、Claude、Cursor 等外部 AI 直接指挥本工作群，统一派活并收集结果。</p>
          </div>
        </div>
        <div class="hub-pane-body">
          <div class="settings-card">
            <div class="ext-head-row">
              <div class="settings-card-title" style="margin-bottom:0">接入开关与安全密钥</div>
              <label class="ext-switch-label">
                <input type="checkbox" id="chkExtEnabled" ${info.enabled ? 'checked' : ''} />
                <span>${info.enabled ? '已开启（仅限本机 127.0.0.1）' : '已关闭'}</span>
              </label>
            </div>
            <p class="form-hint" style="margin:6px 0 10px">外部工具调用时需携带此密钥；关闭后所有外部控制请求都会被立即拒绝。</p>
            <div class="ext-copy-row">
              <code id="extTokenDisplay" class="ext-inline-code">${escapeHtml(tokenVisible ? info.token : maskToken(info.token))}</code>
              <button type="button" id="btnExtToggleTok" class="ghost-btn btn-sm">${tokenVisible ? '隐藏' : '显示'}</button>
              <button type="button" id="btnExtCopyTok" class="ghost-btn btn-sm">复制密钥</button>
              <button type="button" id="btnExtRegenTok" class="ghost-btn btn-sm">重新生成</button>
            </div>
          </div>

          <div class="settings-card">
            <div class="settings-card-title">方式一：标准 MCP 接入</div>
            <p class="form-hint" style="margin-bottom:8px">适用于支持 MCP 的桌面客户端（HTTP 地址或 Stdio 配置任选其一）。</p>
            <div class="ext-sub-label">Streamable HTTP 地址</div>
            <div class="ext-copy-row" style="margin-bottom:10px">
              <code class="ext-inline-code">${escapeHtml(info.mcpHttpUrl)}</code>
              <button type="button" id="btnExtCopyHttp" class="ghost-btn btn-sm">复制地址</button>
            </div>
            <div class="ext-head-row" style="margin-bottom:6px">
              <span class="ext-sub-label" style="margin:0">Stdio MCP 配置（JSON）</span>
              <button type="button" id="btnExtCopyStdio" class="ghost-btn btn-sm">复制配置</button>
            </div>
            <pre class="ext-code-box">${escapeHtml(info.stdioConfigJson)}</pre>
          </div>

          <div class="settings-card">
            <div class="ext-head-row" style="margin-bottom:6px">
              <div class="settings-card-title" style="margin-bottom:0">方式二：Muse 桌面端 / 电脑操控型 AI 快捷接入</div>
              <button type="button" id="btnExtCopyMuse" class="primary-btn btn-sm">一键复制发给 Muse</button>
            </div>
            <p class="form-hint" style="margin-bottom:8px">即使客户端不支持填 MCP，只要它能执行本机命令，把下面这段说明发给它，就能直接给群里 AI 派任务并验收结果。</p>
            <pre class="ext-code-box ext-code-tall">${escapeHtml(info.musePromptText)}</pre>
          </div>
        </div>
      `;

      const chk = container.querySelector('#chkExtEnabled');
      chk.addEventListener('change', async () => {
        chk.disabled = true;
        try {
          info = await apiJson('/api/ext/config', 'POST', { enabled: chk.checked });
          draw();
        } catch (err) {
          chk.checked = info.enabled;
          chk.disabled = false;
          alert(err.message);
        }
      });

      container.querySelector('#btnExtToggleTok').addEventListener('click', () => {
        tokenVisible = !tokenVisible;
        draw();
      });

      container.querySelector('#btnExtCopyTok').addEventListener('click', (e) => {
        copyWithFeedback(e.currentTarget, info.token, '复制密钥');
      });

      container.querySelector('#btnExtRegenTok').addEventListener('click', async () => {
        if (!confirm('重新生成后，之前已配置给 Muse 或其他客户端的旧密钥会立刻失效，确定继续吗？')) return;
        info = await apiJson('/api/ext/config', 'POST', { regenerateToken: true });
        tokenVisible = true;
        draw();
      });

      container.querySelector('#btnExtCopyHttp').addEventListener('click', (e) => {
        copyWithFeedback(e.currentTarget, info.mcpHttpUrl, '复制地址');
      });

      container.querySelector('#btnExtCopyStdio').addEventListener('click', (e) => {
        copyWithFeedback(e.currentTarget, info.stdioConfigJson, '复制配置');
      });

      container.querySelector('#btnExtCopyMuse').addEventListener('click', (e) => {
        copyWithFeedback(e.currentTarget, info.musePromptText, '一键复制发给 Muse');
      });
    };

    draw();
  }

  window.ExternalMcpTab = { renderInto };
})();
