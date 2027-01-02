(function () {
  'use strict';

  const { escapeHtml } = window.MarkdownLite;

  const STATUS_LABELS = {
    open: '待认领',
    claimed: '进行中',
    reviewing: '复核中',
    done: '已完成',
    cancelled: '已取消',
  };

  let isOpen = false;
  let activeTab = 'decisions'; // 'decisions' | 'tasks' | 'bridge'
  let lastConvId = null;

  async function apiJson(url, method = 'GET', body = null) {
    const opts = { method, headers: {} };
    if (body !== null) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '操作失败');
    return data;
  }

  function formatSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function renderCollabBar(hostEl, conv, { agentsMap, onPreviewPath, onConvRefresh } = {}) {
    if (!hostEl) return;
    if (!conv) {
      hostEl.classList.add('hidden');
      hostEl.innerHTML = '';
      return;
    }

    const collab = conv.collab || { charter: '', decisions: [], tasks: [], bridgedFiles: [], summarizerId: '' };
    const bridged = Array.isArray(collab.bridgedFiles) ? collab.bridgedFiles : [];
    const decisions = Array.isArray(collab.decisions) ? collab.decisions : [];
    const tasks = (Array.isArray(collab.tasks) ? collab.tasks : []).filter((t) => t && t.status !== 'cancelled');
    const isGroup = conv.type === 'group';

    if (!isGroup && bridged.length === 0) {
      hostEl.classList.add('hidden');
      hostEl.innerHTML = '';
      return;
    }

    if (lastConvId !== conv.id) {
      lastConvId = conv.id;
      if (!isGroup) activeTab = 'bridge';
      else if (activeTab === 'bridge' && bridged.length === 0) activeTab = 'decisions';
    }

    const activeDecs = decisions.filter((d) => d && d.status !== 'withdrawn');
    const latestDec = activeDecs.length > 0 ? activeDecs[activeDecs.length - 1] : null;
    const doneTasks = tasks.filter((t) => t.status === 'done').length;
    const hasCharter = Boolean(collab.charter && collab.charter.trim());

    hostEl.classList.remove('hidden');

    const stripPills = [];
    if (isGroup) {
      stripPills.push(
        `<button type="button" class="collab-pill ${activeDecs.length ? 'is-accent' : ''}" data-collab-open-tab="decisions">📌 拍板 ${activeDecs.length}</button>`
      );
      if (hasCharter) {
        stripPills.push(
          `<button type="button" class="collab-pill is-charter" data-collab-open-tab="decisions" title="已配置群公约，每次发言自动注入">📜 公约已钉</button>`
        );
      }
      stripPills.push(
        `<button type="button" class="collab-pill ${tasks.length ? 'is-accent' : ''}" data-collab-open-tab="tasks">✅ 任务 ${doneTasks}/${tasks.length}</button>`
      );
    }
    if (bridged.length > 0 || isGroup) {
      stripPills.push(
        `<button type="button" class="collab-pill ${bridged.length ? 'is-cloud' : ''}" data-collab-open-tab="bridge">☁ 云端桥接 ${bridged.length}</button>`
      );
    }

    const snippetHtml = latestDec && isGroup
      ? `<span class="collab-latest-dec" title="${escapeHtml(latestDec.text)}">${escapeHtml(latestDec.text)}</span>`
      : '';

    const stripHtml = `
      <div class="collab-strip">
        <div class="collab-strip-left">
          ${stripPills.join('')}
          ${snippetHtml}
        </div>
        <button type="button" class="collab-toggle-btn" data-collab-toggle="1">${isOpen ? '收起 ▴' : '协作板 ▾'}</button>
      </div>
    `;

    let bodyHtml = '';
    if (isOpen) {
      const tabBtns = isGroup
        ? `
          <button type="button" class="collab-tab ${activeTab === 'decisions' ? 'active' : ''}" data-collab-tab="decisions">拍板与公约</button>
          <button type="button" class="collab-tab ${activeTab === 'tasks' ? 'active' : ''}" data-collab-tab="tasks">任务卡 (${tasks.length})</button>
          <button type="button" class="collab-tab ${activeTab === 'bridge' ? 'active' : ''}" data-collab-tab="bridge">云端桥接 (${bridged.length})</button>
        `
        : `<button type="button" class="collab-tab active" data-collab-tab="bridge">云端桥接 (${bridged.length})</button>`;

      let tabContent = '';
      if (activeTab === 'decisions' && isGroup) {
        const decRows = decisions.length
          ? decisions
              .slice()
              .reverse()
              .map((d) => {
                const isWithdrawn = d.status === 'withdrawn';
                return `
                  <div class="decision-item ${isWithdrawn ? 'is-withdrawn' : ''}">
                    <div class="decision-text">
                      ${isWithdrawn ? '<span class="decision-void-tag">已作废</span>' : '<span class="decision-ok-dot"></span>'}
                      <span>${escapeHtml(d.text)}</span>
                    </div>
                    <div class="decision-actions">
                      <button type="button" class="micro-btn" data-dec-toggle="${escapeHtml(d.id)}" data-dec-next="${isWithdrawn ? 'active' : 'withdrawn'}">${isWithdrawn ? '恢复' : '撤回'}</button>
                      <button type="button" class="micro-btn is-danger" data-dec-del="${escapeHtml(d.id)}">删除</button>
                    </div>
                  </div>
                `;
              })
              .join('')
          : '<div class="collab-empty">暂无拍板结论。可在此录入，或在某条 AI 回复下方点「📌 置顶为拍板」。</div>';

        tabContent = `
          <div class="collab-section">
            <div class="collab-section-title">群公约（每次调用自动前置注入，不随轮次衰减）</div>
            <div class="collab-inline-row">
              <textarea class="collab-charter-input" id="inpCollabCharter" rows="2" placeholder="例如：1. 所有文档必须保留版本与哈希；2. 严禁泄露真实密钥；3. 统一输出简体中文。">${escapeHtml(collab.charter || '')}</textarea>
              <button type="button" class="primary-btn btn-sm" id="btnSaveCharter">保存公约</button>
            </div>
          </div>
          <div class="collab-section">
            <div class="collab-section-title">已拍板结论</div>
            <div class="collab-inline-row">
              <input type="text" class="form-input collab-flex-input" id="inpNewDecision" placeholder="新增一条最高优先级拍板结论（回车添加）" />
              <button type="button" class="primary-btn btn-sm" id="btnAddDecision">置顶拍板</button>
            </div>
            <div class="decision-list">${decRows}</div>
          </div>
        `;
      } else if (activeTab === 'tasks' && isGroup) {
        const memberOpts = (conv.members || [])
          .map((id) => {
            const ag = agentsMap && agentsMap.get(id);
            return `<option value="${escapeHtml(id)}">${escapeHtml(ag ? ag.name : id)}</option>`;
          })
          .join('');

        const taskCards = tasks.length
          ? tasks
              .map((t) => {
                const stLabel = STATUS_LABELS[t.status] || t.status;
                const ownerText = t.ownerName ? t.ownerName : '待认领';
                const statusOptions = ['open', 'claimed', 'reviewing', 'done']
                  .map((s) => `<option value="${s}" ${t.status === s ? 'selected' : ''}>${STATUS_LABELS[s]}</option>`)
                  .join('');
                const assignOptions = `<option value="">未指派</option>${(conv.members || [])
                  .map((id) => {
                    const ag = agentsMap && agentsMap.get(id);
                    const label = ag ? ag.name : id;
                    return `<option value="${escapeHtml(id)}" ${t.ownerId === id ? 'selected' : ''}>${escapeHtml(label)}</option>`;
                  })
                  .join('')}`;

                return `
                  <div class="task-card status-${escapeHtml(t.status)}">
                    <div class="task-card-top">
                      <span class="task-status-badge s-${escapeHtml(t.status)}">${escapeHtml(stLabel)}</span>
                      <span class="task-title">${escapeHtml(t.title)}</span>
                      <span class="task-owner-chip">${escapeHtml(ownerText)}</span>
                    </div>
                    ${t.artifactPath ? `<div class="task-meta">产物：<button type="button" class="task-artifact-link" data-task-preview="${escapeHtml(t.artifactPath)}">${escapeHtml(t.artifactPath)}</button></div>` : ''}
                    <div class="task-card-actions">
                      <select class="collab-mini-select" data-task-assign="${escapeHtml(t.id)}" title="指派或改派负责人">${assignOptions}</select>
                      <select class="collab-mini-select" data-task-status="${escapeHtml(t.id)}" title="切换任务状态">${statusOptions}</select>
                      <button type="button" class="micro-btn is-danger" data-task-del="${escapeHtml(t.id)}">删除</button>
                    </div>
                  </div>
                `;
              })
              .join('')
          : '<div class="collab-empty">暂无任务卡。建卡后可指定单人负责或让 AI 通过 MCP 认领，避免多人重复返工。</div>';

        tabContent = `
          <div class="collab-section">
            <div class="collab-task-form">
              <input type="text" class="form-input" id="inpTaskTitle" placeholder="任务标题（必填）" />
              <input type="text" class="form-input" id="inpTaskArtifact" placeholder="预期产物路径（可选）" />
              <select class="collab-mini-select" id="selTaskOwner">
                <option value="">留空待认领</option>
                ${memberOpts}
              </select>
              <button type="button" class="primary-btn btn-sm" id="btnAddTask">创建</button>
            </div>
            <div class="task-card-list">${taskCards}</div>
          </div>
        `;
      } else {
        const webMembers = (conv.type === 'group' ? conv.members || [] : [conv.agentId])
          .map((id) => agentsMap && agentsMap.get(id))
          .filter((a) => a && (a.mode === 'gemini-web' || a.mode === 'web-bridge'));
        const webHint = webMembers.length
          ? `将自动同步给：${webMembers.map((a) => a.name).join('、')}`
          : '当前会话暂无网页版 AI，仍可先加入清单备用。';

        const bridgeRows = bridged.length
          ? bridged
              .map(
                (f) => `
                  <div class="bridge-item">
                    <div class="bridge-info">
                      <span class="bridge-kind-tag">${f.kind === 'image' ? '图片' : f.kind === 'text' ? '正文' : '文件'}</span>
                      <button type="button" class="task-artifact-link" data-bridge-preview="${escapeHtml(f.absPath || f.relPath)}">${escapeHtml(f.relPath || f.name)}</button>
                      <span class="bridge-meta">${escapeHtml(formatSize(f.size))}${f.sha256_16 ? ` · ${escapeHtml(f.sha256_16.slice(0, 8))}` : ''}</span>
                    </div>
                    <div class="decision-actions">
                      <button type="button" class="micro-btn" data-bridge-send="${escapeHtml(f.absPath || f.relPath)}">发给云端</button>
                      <button type="button" class="micro-btn is-danger" data-bridge-del="${escapeHtml(f.id)}">移除</button>
                    </div>
                  </div>
                `
              )
              .join('')
          : '<div class="collab-empty">尚未同步任何本地文件。可在右侧预览抽屉或产物标签点击「☁ 同步云端」，让网页版 AI 直接读到最新原文或图片。</div>';

        tabContent = `
          <div class="collab-section">
            <div class="collab-section-title">本地 → 云端上下文桥接（${escapeHtml(webHint)}）</div>
            <div class="bridge-list">${bridgeRows}</div>
          </div>
        `;
      }

      bodyHtml = `
        <div class="collab-drawer">
          <div class="collab-tabs">${tabBtns}</div>
          <div class="collab-body">${tabContent}</div>
        </div>
      `;
    }

    hostEl.innerHTML = stripHtml + bodyHtml;

    const refresh = () => {
      if (onConvRefresh) onConvRefresh();
      else renderCollabBar(hostEl, conv, { agentsMap, onPreviewPath, onConvRefresh });
    };

    const toggleBtn = hostEl.querySelector('[data-collab-toggle]');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        isOpen = !isOpen;
        renderCollabBar(hostEl, conv, { agentsMap, onPreviewPath, onConvRefresh });
      });
    }

    hostEl.querySelectorAll('[data-collab-open-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = btn.getAttribute('data-collab-open-tab');
        if (isOpen && activeTab === t) {
          isOpen = false;
        } else {
          isOpen = true;
          activeTab = t;
        }
        renderCollabBar(hostEl, conv, { agentsMap, onPreviewPath, onConvRefresh });
      });
    });

    hostEl.querySelectorAll('[data-collab-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = btn.getAttribute('data-collab-tab');
        renderCollabBar(hostEl, conv, { agentsMap, onPreviewPath, onConvRefresh });
      });
    });

    const saveCharterBtn = hostEl.querySelector('#btnSaveCharter');
    if (saveCharterBtn) {
      saveCharterBtn.addEventListener('click', async () => {
        const val = hostEl.querySelector('#inpCollabCharter').value;
        saveCharterBtn.disabled = true;
        try {
          await apiJson(`/api/conversations/${encodeURIComponent(conv.id)}/collab/charter`, 'POST', { charter: val });
          refresh();
        } catch (err) {
          alert(err.message);
          saveCharterBtn.disabled = false;
        }
      });
    }

    const addDec = async () => {
      const inp = hostEl.querySelector('#inpNewDecision');
      const val = inp ? inp.value.trim() : '';
      if (!val) return;
      try {
        await apiJson(`/api/conversations/${encodeURIComponent(conv.id)}/collab/decisions`, 'POST', { text: val });
        inp.value = '';
        refresh();
      } catch (err) {
        alert(err.message);
      }
    };
    const addDecBtn = hostEl.querySelector('#btnAddDecision');
    if (addDecBtn) addDecBtn.addEventListener('click', addDec);
    const inpNewDec = hostEl.querySelector('#inpNewDecision');
    if (inpNewDec) {
      inpNewDec.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          addDec();
        }
      });
    }

    hostEl.querySelectorAll('[data-dec-toggle]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-dec-toggle');
        const next = btn.getAttribute('data-dec-next');
        try {
          await apiJson(`/api/conversations/${encodeURIComponent(conv.id)}/collab/decisions/${encodeURIComponent(id)}`, 'POST', { status: next });
          refresh();
        } catch (err) {
          alert(err.message);
        }
      });
    });

    hostEl.querySelectorAll('[data-dec-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-dec-del');
        try {
          await apiJson(`/api/conversations/${encodeURIComponent(conv.id)}/collab/decisions/${encodeURIComponent(id)}`, 'DELETE');
          refresh();
        } catch (err) {
          alert(err.message);
        }
      });
    });

    const addTaskBtn = hostEl.querySelector('#btnAddTask');
    if (addTaskBtn) {
      addTaskBtn.addEventListener('click', async () => {
        const title = hostEl.querySelector('#inpTaskTitle').value.trim();
        const artifactPath = hostEl.querySelector('#inpTaskArtifact').value.trim();
        const ownerId = hostEl.querySelector('#selTaskOwner').value;
        if (!title) return;
        const ownerAg = ownerId && agentsMap ? agentsMap.get(ownerId) : null;
        try {
          await apiJson(`/api/conversations/${encodeURIComponent(conv.id)}/collab/tasks`, 'POST', {
            title,
            artifactPath,
            ownerId,
            ownerName: ownerAg ? ownerAg.name : '',
          });
          refresh();
        } catch (err) {
          alert(err.message);
        }
      });
    }

    hostEl.querySelectorAll('[data-task-assign]').forEach((sel) => {
      sel.addEventListener('change', async () => {
        const taskId = sel.getAttribute('data-task-assign');
        const ownerId = sel.value;
        const ownerAg = ownerId && agentsMap ? agentsMap.get(ownerId) : null;
        try {
          if (ownerId) {
            await apiJson(`/api/conversations/${encodeURIComponent(conv.id)}/collab/tasks/${encodeURIComponent(taskId)}/claim`, 'POST', {
              ownerId,
              ownerName: ownerAg ? ownerAg.name : ownerId,
              force: true,
            });
          } else {
            await apiJson(`/api/conversations/${encodeURIComponent(conv.id)}/collab/tasks/${encodeURIComponent(taskId)}`, 'POST', {
              status: 'open',
              ownerId: '',
              ownerName: '',
            });
          }
          refresh();
        } catch (err) {
          alert(err.message);
        }
      });
    });

    hostEl.querySelectorAll('[data-task-status]').forEach((sel) => {
      sel.addEventListener('change', async () => {
        const taskId = sel.getAttribute('data-task-status');
        try {
          await apiJson(`/api/conversations/${encodeURIComponent(conv.id)}/collab/tasks/${encodeURIComponent(taskId)}`, 'POST', {
            status: sel.value,
          });
          refresh();
        } catch (err) {
          alert(err.message);
        }
      });
    });

    hostEl.querySelectorAll('[data-task-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const taskId = btn.getAttribute('data-task-del');
        try {
          await apiJson(`/api/conversations/${encodeURIComponent(conv.id)}/collab/tasks/${encodeURIComponent(taskId)}`, 'DELETE');
          refresh();
        } catch (err) {
          alert(err.message);
        }
      });
    });

    hostEl.querySelectorAll('[data-task-preview], [data-bridge-preview]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = btn.getAttribute('data-task-preview') || btn.getAttribute('data-bridge-preview');
        if (p && onPreviewPath) onPreviewPath(p);
      });
    });

    hostEl.querySelectorAll('[data-bridge-send]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const filePath = btn.getAttribute('data-bridge-send');
        btn.disabled = true;
        btn.textContent = '已发送';
        try {
          await apiJson(`/api/conversations/${encodeURIComponent(conv.id)}/bridge-send`, 'POST', { filePath });
          setTimeout(() => {
            btn.disabled = false;
            btn.textContent = '发给云端';
          }, 1200);
        } catch (err) {
          btn.disabled = false;
          btn.textContent = '发给云端';
          alert(err.message);
        }
      });
    });

    hostEl.querySelectorAll('[data-bridge-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fileId = btn.getAttribute('data-bridge-del');
        try {
          await apiJson(`/api/conversations/${encodeURIComponent(conv.id)}/bridge-files/${encodeURIComponent(fileId)}`, 'DELETE');
          refresh();
        } catch (err) {
          alert(err.message);
        }
      });
    });
  }

  function setOpen(nextOpen, tab) {
    isOpen = Boolean(nextOpen);
    if (tab) activeTab = tab;
  }

  window.CollabPanel = { renderCollabBar, setOpen };
})();
