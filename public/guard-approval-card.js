(function () {
  'use strict';

  const { escapeHtml } = window.MarkdownLite;

  const OP_LABELS = {
    readonly: { text: '只读查看', cls: 'op-ro' },
    write: { text: '文件写入', cls: 'op-wr' },
    destructive: { text: '高危删除', cls: 'op-del' },
  };

  async function decideApproval(id, decision) {
    const res = await fetch(`/api/guard-approvals/${encodeURIComponent(id)}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '审批提交失败');
    return data;
  }

  function renderApprovalTray(trayEl, approvals, { activeConvId = '', onJumpConv = null } = {}) {
    if (!trayEl) return;
    const list = Array.isArray(approvals) ? approvals : [];
    if (list.length === 0) {
      trayEl.classList.add('hidden');
      trayEl.innerHTML = '';
      return;
    }

    trayEl.classList.remove('hidden');
    trayEl.innerHTML = list
      .map((ap) => {
        const meta = OP_LABELS[ap.opType] || OP_LABELS.write;
        const canWhitelistRo = ap.opType === 'readonly' && Boolean(ap.suggestedDir);
        const otherConv = activeConvId && ap.convId && ap.convId !== activeConvId;
        return `
          <div class="guard-approval-card" data-approval-id="${escapeHtml(ap.id)}">
            <div class="guard-approval-head">
              <span class="guard-approval-title">🛡️ 目录守卫等待确认</span>
              <span class="guard-op-badge ${meta.cls}">${meta.text}</span>
              <span class="guard-approval-agent">请求成员：${escapeHtml(ap.agentName || ap.agentId)}</span>
              ${otherConv ? `<button type="button" class="micro-btn" data-ap-jump="${escapeHtml(ap.convId)}">跳转会话</button>` : ''}
            </div>
            <div class="guard-approval-path">${escapeHtml(ap.blockedPath || '')}</div>
            ${ap.summary ? `<div class="guard-approval-summary">${escapeHtml(ap.summary)}</div>` : ''}
            <div class="guard-approval-actions">
              <button type="button" class="primary-btn btn-sm" data-ap-id="${escapeHtml(ap.id)}" data-ap-decision="allow_once">一次性放行（仅本次）</button>
              ${canWhitelistRo ? `<button type="button" class="ghost-btn btn-sm" data-ap-id="${escapeHtml(ap.id)}" data-ap-decision="allow_readonly_dir">加入只读白名单并放行</button>` : ''}
              <button type="button" class="ghost-btn btn-sm is-danger-outline" data-ap-id="${escapeHtml(ap.id)}" data-ap-decision="deny">拒绝（改走工作区）</button>
            </div>
          </div>
        `;
      })
      .join('');

    trayEl.querySelectorAll('[data-ap-jump]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (onJumpConv) onJumpConv(btn.getAttribute('data-ap-jump'));
      });
    });

    trayEl.querySelectorAll('[data-ap-decision]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-ap-id');
        const decision = btn.getAttribute('data-ap-decision');
        const card = btn.closest('.guard-approval-card');
        if (card) {
          card.querySelectorAll('button').forEach((b) => (b.disabled = true));
        }
        try {
          await decideApproval(id, decision);
        } catch (err) {
          alert(err.message);
          if (card) {
            card.querySelectorAll('button').forEach((b) => (b.disabled = false));
          }
        }
      });
    });
  }

  window.GuardApprovalCard = { renderApprovalTray };
})();
