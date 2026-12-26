(function () {
  'use strict';

  const backdrop = document.getElementById('modalBackdrop');
  const box = document.getElementById('modalBox');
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

  function closeModal() {
    backdrop.classList.add('hidden');
    box.classList.remove('modal-wide', 'modal-settings-hub');
    box.innerHTML = '';
  }

  async function renderInto(container, { onClose } = {}) {
    container.innerHTML = `
      <div class="hub-pane-head">
        <div>
          <h2 class="hub-pane-title">用量与预算</h2>
          <p class="hub-pane-desc">按量付费的 API 会统计 Token 与估算费用；会员和网页版仅记录调用次数。</p>
        </div>
      </div>
      <div class="hub-pane-body"><div class="form-hint" style="padding:24px 0;text-align:center">正在加载...</div></div>
    `;

    const s = await apiJson('/api/usage/summary');
    const today = s.today || {};
    const budgets = s.budgets || {};

    const rowsHtml = (s.byAgent || [])
      .map(
        (r) => `
      <tr>
        <td><strong>${escapeHtml(r.agentName)}</strong></td>
        <td><span class="proto-tag ${r.kind === 'api' ? '' : 'muted'}">${r.kind === 'api' ? '按量 API' : '会员 / 网页'}</span></td>
        <td>${r.calls} 次</td>
        <td>${r.kind === 'api' ? `${(r.inputTokens + r.outputTokens).toLocaleString()} tok` : `${r.chars.toLocaleString()} 字`}</td>
        <td>${r.kind === 'api' ? `¥${Number(r.costCny).toFixed(4)}` : '—'}</td>
      </tr>`
      )
      .join('');

    container.innerHTML = `
      <div class="hub-pane-head">
        <div>
          <h2 class="hub-pane-title">用量与预算</h2>
          <p class="hub-pane-desc">按量付费的 API 会统计 Token 与估算费用；会员和网页版仅记录调用次数。</p>
        </div>
      </div>
      <div class="hub-pane-body">
        <div class="usage-cards">
          <div class="usage-card">
            <div class="usage-card-label">今日 API 费用估算</div>
            <div class="usage-card-val">¥${Number(today.costCny || 0).toFixed(4)}</div>
            <div class="form-hint">输入 ${(today.inputTokens || 0).toLocaleString()} / 输出 ${(today.outputTokens || 0).toLocaleString()} tok · 近 7 天 ¥${Number(s.weekCostCny || 0).toFixed(4)}</div>
          </div>
          <div class="usage-card">
            <div class="usage-card-label">今日会员 / 网页调用</div>
            <div class="usage-card-val">${today.quotaCalls || 0} 次</div>
            <div class="form-hint">累计输出 ${(today.quotaChars || 0).toLocaleString()} 字</div>
          </div>
        </div>

        <div class="settings-card">
          <div class="settings-card-title">API 每日预算上限</div>
          <div class="two-col-row">
            <div class="form-field">
              <label class="form-label" for="inpDailyBudget">全局每日上限（元，0 为不限制）</label>
              <input id="inpDailyBudget" class="form-input" type="number" step="0.5" min="0" value="${escapeHtml(String(budgets.dailyBudgetCny || 0))}" />
            </div>
            <div class="form-field">
              <label class="form-label" for="inpGroupBudget">单个群每日上限（元，0 为不限制）</label>
              <input id="inpGroupBudget" class="form-input" type="number" step="0.5" min="0" value="${escapeHtml(String(budgets.perGroupBudgetCny || 0))}" />
            </div>
          </div>
          <div style="margin-top:10px;display:flex;justify-content:flex-end">
            <button type="button" id="btnSaveBudget" class="primary-btn btn-sm">保存预算设置</button>
          </div>
        </div>

        <div class="form-field">
          <div class="form-label">各成员累计用量</div>
          <div class="usage-table-wrap">
            <table class="usage-table">
              <thead><tr><th>AI 成员</th><th>类型</th><th>次数</th><th>用量</th><th>估算费用</th></tr></thead>
              <tbody>${rowsHtml || '<tr><td colspan="5" style="text-align:center;color:var(--text-secondary)">暂无调用记录</td></tr>'}</tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    container.querySelector('#btnSaveBudget').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      await apiJson('/api/usage/budget', 'POST', {
        dailyBudgetCny: Number(container.querySelector('#inpDailyBudget').value) || 0,
        perGroupBudgetCny: Number(container.querySelector('#inpGroupBudget').value) || 0,
      });
      btn.textContent = '已保存';
      setTimeout(() => {
        btn.disabled = false;
        btn.textContent = '保存预算设置';
      }, 1200);
      if (onClose && container === box) onClose();
    });
  }

  async function openUsageModal() {
    box.classList.add('modal-wide');
    backdrop.classList.remove('hidden');
    await renderInto(box, { onClose: closeModal });
  }

  window.UsageModal = { openUsageModal, renderInto };
})();
