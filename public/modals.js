(function () {
  'use strict';

  const backdrop = document.getElementById('modalBackdrop');
  const box = document.getElementById('modalBox');
  const { escapeHtml } = window.MarkdownLite;
  const { renderAgentIcon } = window.AvatarHelper;

  function closeModal() {
    backdrop.classList.add('hidden');
    box.classList.remove('modal-wide');
    box.innerHTML = '';
  }

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !backdrop.classList.contains('hidden')) closeModal();
  });

  function openGroupModal({ mode, group, agents, defaultWorkspace, onSave, onDelete }) {
    box.classList.remove('modal-wide');
    const isEdit = mode === 'edit' && group;
    const selected = new Set(isEdit ? group.members : agents.map((a) => a.id));
    const currentLeader = isEdit ? group.leaderId || '' : '';
    const currentRule = isEdit
      ? group.groupRule || ''
      : '需要谁配合就在回复里 @对方名字；任务完成后直接向老板汇报，不要无效客套。';
    const currentName = isEdit ? group.name : '新项目工作群';
    const currentWs = isEdit ? group.workspaceDir : defaultWorkspace;

    const memberCards = agents
      .map(
        (a) => `
      <label class="member-check-card">
        <input type="checkbox" name="grpMember" value="${escapeHtml(a.id)}" ${selected.has(a.id) ? 'checked' : ''} />
        ${renderAgentIcon(a, 28)}
        <span style="font-weight:600;font-size:13.5px">${escapeHtml(a.name)}</span>
      </label>`
      )
      .join('');

    function buildLeaderOptions(checkedIds, leaderVal) {
      const opts = ['<option value="">无固定组长（按你 @谁 谁就说话）</option>'];
      for (const a of agents) {
        if (!checkedIds.includes(a.id)) continue;
        opts.push(
          `<option value="${escapeHtml(a.id)}" ${a.id === leaderVal ? 'selected' : ''}>${escapeHtml(a.name)} 当本群领导/组长</option>`
        );
      }
      return opts.join('');
    }

    box.innerHTML = `
      <div class="modal-header">
        <div class="modal-title">${isEdit ? '群成员与上下级设定' : '新建群聊'}</div>
      </div>

      <div class="modal-body">
        <div class="form-field">
          <label class="form-label" for="inpGroupName">群聊名称</label>
          <input id="inpGroupName" class="form-input" type="text" value="${escapeHtml(currentName)}" placeholder="例如：小游戏开发群 / 抖音视频制作群" />
        </div>

        <div class="form-field">
          <label class="form-label">勾选拉进群里的本地 AI（至少选 1 个）</label>
          <div class="member-grid" id="memberGrid">${memberCards}</div>
        </div>

        <div class="form-field">
          <label class="form-label" for="selGroupLeader">谁当本群领导 / 直属组长？</label>
          <select id="selGroupLeader" class="form-select">
            ${buildLeaderOptions([...selected], currentLeader)}
          </select>
          <div class="form-hint">设了组长后，你在群里不写 @ 直接发话时，默认由组长接单并分派给组员。</div>
        </div>

        <div class="form-field">
          <label class="form-label" for="inpGroupRule">群内汇报与配合规矩</label>
          <div class="preset-row">
            <button type="button" id="btnPresetOffice" class="ghost-btn btn-sm">一键填入「领导把关+职场斗嘴」设定</button>
            <button type="button" id="btnPresetStrict" class="ghost-btn btn-sm">一键填入「写代码+独立挑刺」设定</button>
          </div>
          <textarea id="inpGroupRule" class="form-textarea" rows="3">${escapeHtml(currentRule)}</textarea>
        </div>
      </div>

      <div class="modal-footer">
        ${isEdit && group.id !== 'group-all' ? '<button type="button" id="btnDeleteGroup" class="danger-btn">解散该群</button>' : '<span></span>'}
        <div class="modal-footer-right">
          <button type="button" id="btnCancelModal" class="ghost-btn">取消</button>
          <button type="button" id="btnConfirmGroup" class="primary-btn">${isEdit ? '保存群设置' : '立即建群'}</button>
        </div>
      </div>
    `;

    backdrop.classList.remove('hidden');

    const selLeader = document.getElementById('selGroupLeader');
    const inpRule = document.getElementById('inpGroupRule');

    function getCheckedIds() {
      return [...box.querySelectorAll('input[name="grpMember"]:checked')].map((el) => el.value);
    }

    box.querySelectorAll('input[name="grpMember"]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const cur = selLeader.value;
        selLeader.innerHTML = buildLeaderOptions(getCheckedIds(), cur);
      });
    });

    document.getElementById('btnPresetOffice').addEventListener('click', () => {
      const leaderId = selLeader.value || getCheckedIds()[0] || (agents[0] && agents[0].id);
      if (!selLeader.value && getCheckedIds().includes(leaderId)) selLeader.value = leaderId;
      const leaderObj = agents.find((a) => a.id === selLeader.value) || agents[0];
      if (!leaderObj) return;
      inpRule.value = `${leaderObj.name} 是本群直属领导（组长），老板是最高决策人。组员干完活要先 @${leaderObj.name} 汇报请组长审核，再由组长向老板汇报；允许大家有鲜明的职场个性（觉得组长指挥不当可以当面质疑或跟老板打小报告，但活必须干漂亮）。`;
    });

    document.getElementById('btnPresetStrict').addEventListener('click', () => {
      inpRule.value =
        '严格执行「生成-挑刺」双人配合：负责动手的 AI 改完代码或写完方案后，必须 @另一位审稿 AI 做独立挑刺检查；严禁商业互吹，确认没有改坏其他模块后再向老板交付。';
    });

    document.getElementById('btnCancelModal').addEventListener('click', closeModal);

    if (isEdit && document.getElementById('btnDeleteGroup')) {
      document.getElementById('btnDeleteGroup').addEventListener('click', () => {
        closeModal();
        if (onDelete) onDelete(group.id);
      });
    }

    document.getElementById('btnConfirmGroup').addEventListener('click', () => {
      const members = getCheckedIds();
      if (members.length < 1) {
        alert('请至少勾选 1 位 AI 成员');
        return;
      }
      const payload = {
        name: document.getElementById('inpGroupName').value.trim() || '新建工作群',
        members,
        leaderId: selLeader.value,
        groupRule: inpRule.value.trim(),
        workspaceDir: currentWs,
      };
      closeModal();
      if (onSave) onSave(payload);
    });
  }

  function openPersonaModal({ agent, currentPersona, onSave }) {
    box.classList.remove('modal-wide');
    box.innerHTML = `
      <div class="modal-header" style="display:flex;align-items:center;gap:10px">
        ${renderAgentIcon(agent, 32)}
        <div class="modal-title">设定「${escapeHtml(agent.name)}」的角色与性格</div>
      </div>
      <div class="modal-body">
        <div class="form-field">
          <label class="form-label" for="inpPersona">它的岗位职责或说话脾气（单聊和群聊均生效）</label>
          <textarea id="inpPersona" class="form-textarea" rows="5">${escapeHtml(currentPersona || agent.defaultPersona || '')}</textarea>
          <div class="form-hint">比如你可以写：“你觉得自己技术全公司第一，总爱吐槽组长不懂代码，但每次写出来的代码都很稳。”</div>
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" id="btnResetPersona" class="ghost-btn">恢复默认设定</button>
        <div class="modal-footer-right">
          <button type="button" id="btnCancelPersona" class="ghost-btn">取消</button>
          <button type="button" id="btnSavePersona" class="primary-btn">保存设定</button>
        </div>
      </div>
    `;
    backdrop.classList.remove('hidden');

    document.getElementById('btnResetPersona').addEventListener('click', () => {
      document.getElementById('inpPersona').value = agent.defaultPersona || '';
    });
    document.getElementById('btnCancelPersona').addEventListener('click', closeModal);
    document.getElementById('btnSavePersona').addEventListener('click', () => {
      const val = document.getElementById('inpPersona').value.trim();
      closeModal();
      if (onSave) onSave(agent.id, val);
    });
  }

  function openWorkspaceModal({ currentDir, unifiedRoot, onSave, onApplyUnifiedRoot }) {
    box.classList.remove('modal-wide');
    const hasNativePicker = Boolean(window.desktopBridge && window.desktopBridge.pickDirectory);
    box.innerHTML = `
      <div class="modal-header">
        <div class="modal-title">切换工作目录</div>
      </div>
      <div class="modal-body">
        <div class="form-field">
          <label class="form-label" for="inpWsDir">当前对话专属目录</label>
          <div style="display:flex;gap:8px">
            <input id="inpWsDir" class="form-input" style="flex:1" type="text" value="${escapeHtml(currentDir)}" placeholder="选择或输入本地项目文件夹路径" />
            <button type="button" id="btnBrowseWsDir" class="ghost-btn ${hasNativePicker ? '' : 'hidden'}">浏览文件夹...</button>
          </div>
          <div class="form-hint">已启用目录引导与启发式权限提醒（非系统沙箱）：AI 的临时目录会被重定向到目录内 .tmp，ACP 写操作申请越界时会按守卫模式提醒或拦截。</div>
        </div>
        <div class="form-field" style="padding-top:10px;border-top:1px solid var(--border-line)">
          <label class="form-label" for="inpUnifiedRoot">统一 AI 根目录（可选，一键分配各 AI 子文件夹）</label>
          <div style="display:flex;gap:8px">
            <input id="inpUnifiedRoot" class="form-input" style="flex:1" type="text" value="${escapeHtml(unifiedRoot || currentDir)}" placeholder="例如：C:\\AIWorkspace" />
            <button type="button" id="btnApplyUnified" class="ghost-btn">一键分配子目录</button>
          </div>
          <div class="form-hint">点击后，所有群聊共享该根目录，每个 AI 单聊自动分配「根目录\\AI名称」子文件夹，既整洁又互通。</div>
        </div>
      </div>
      <div class="modal-footer">
        <span></span>
        <div class="modal-footer-right">
          <button type="button" id="btnCancelWs" class="ghost-btn">取消</button>
          <button type="button" id="btnSaveWs" class="primary-btn">仅切换当前目录</button>
        </div>
      </div>
    `;
    backdrop.classList.remove('hidden');
    if (hasNativePicker) {
      document.getElementById('btnBrowseWsDir').addEventListener('click', async () => {
        const picked = await window.desktopBridge.pickDirectory(document.getElementById('inpWsDir').value.trim());
        if (picked) document.getElementById('inpWsDir').value = picked;
      });
    }
    document.getElementById('btnApplyUnified').addEventListener('click', () => {
      const rootDir = document.getElementById('inpUnifiedRoot').value.trim();
      if (!rootDir) return;
      closeModal();
      if (onApplyUnifiedRoot) onApplyUnifiedRoot(rootDir);
    });
    document.getElementById('btnCancelWs').addEventListener('click', closeModal);
    document.getElementById('btnSaveWs').addEventListener('click', () => {
      const dir = document.getElementById('inpWsDir').value.trim();
      if (!dir) return;
      closeModal();
      if (onSave) onSave(dir);
    });
  }

  function openGroupModelsModal({ group, agents, capsCache, fetchCaps, onChangeSetting }) {
    box.classList.add('modal-wide');
    const effLabels = {
      off: '关闭思考',
      minimal: '极简',
      low: '低',
      medium: '中',
      high: '高',
      xhigh: '超高',
      max: '拉满 (max)',
      default: '默认',
    };
    const members = (group.members || []).map((id) => agents.find((a) => a.id === id)).filter(Boolean);

    box.innerHTML = `
      <div class="modal-header">
        <div class="modal-title">「${escapeHtml(group.name)}」各 AI 模型与思考强度</div>
        <div class="form-hint" style="margin-top:4px">群聊默认自动继承各 AI 在单聊中选好的模型与思考强度；这里修改会实时同步到单聊与所有群聊。</div>
      </div>
      <div class="modal-body">
        <div class="agent-manage-list" id="groupModelsList">
          ${members
            .map(
              (a) => `
            <div class="agent-manage-row group-model-row" data-agent-id="${escapeHtml(a.id)}">
              ${renderAgentIcon(a, 34)}
              <div class="agent-manage-info" style="min-width:140px">
                <div class="agent-manage-title">
                  <span>${escapeHtml(a.name)}</span>
                  <span class="gm-sync-tag hidden" data-sync="${escapeHtml(a.id)}">已同步</span>
                </div>
                <div class="agent-manage-sub">${escapeHtml(a.quotaTag || '')}</div>
              </div>
              <div class="gm-controls">
                <select class="dm-ctrl-select gm-sel-webmode hidden" data-agent-id="${escapeHtml(a.id)}" title="网页端模式"></select>
                <select class="dm-ctrl-select gm-sel-model" data-agent-id="${escapeHtml(a.id)}" disabled>
                  <option value="">读取模型中...</option>
                </select>
                <select class="dm-ctrl-select gm-sel-effort hidden" data-agent-id="${escapeHtml(a.id)}" title="思考强度"></select>
              </div>
            </div>`
            )
            .join('')}
        </div>
      </div>
      <div class="modal-footer">
        <span></span>
        <div class="modal-footer-right">
          <button type="button" id="btnCloseGroupModels" class="primary-btn">完成</button>
        </div>
      </div>
    `;
    backdrop.classList.remove('hidden');
    document.getElementById('btnCloseGroupModels').addEventListener('click', closeModal);

    const markSynced = (agentId) => {
      const tag = box.querySelector(`[data-sync="${CSS.escape(agentId)}"]`);
      if (!tag) return;
      tag.classList.remove('hidden');
      clearTimeout(tag._t);
      tag._t = setTimeout(() => tag.classList.add('hidden'), 1800);
    };

    members.forEach(async (a) => {
      let caps = capsCache && capsCache[a.id];
      if (!caps && fetchCaps) {
        try {
          caps = await fetchCaps(a);
        } catch (_e) {
          caps = { models: [], efforts: [], error: '读取失败' };
        }
      }
      if (!caps) caps = { models: [], efforts: [] };

      const selW = box.querySelector(`.gm-sel-webmode[data-agent-id="${CSS.escape(a.id)}"]`);
      const selM = box.querySelector(`.gm-sel-model[data-agent-id="${CSS.escape(a.id)}"]`);
      const selE = box.querySelector(`.gm-sel-effort[data-agent-id="${CSS.escape(a.id)}"]`);
      if (!selM || !selE) return;

      let activeWebMode = 'chat';
      if (selW && caps.webModes && caps.webModes.length > 0) {
        activeWebMode = a.defaultWebMode || caps.currentWebMode || 'chat';
        selW.innerHTML = caps.webModes
          .map(
            (wm) =>
              `<option value="${escapeHtml(wm.id)}" ${wm.id === activeWebMode ? 'selected' : ''}>${escapeHtml(wm.name || wm.id)}</option>`
          )
          .join('');
        selW.classList.remove('hidden');
        selW.addEventListener('change', async () => {
          const val = selW.value;
          a.defaultWebMode = val;
          if (caps.mode === 'gemini-web') {
            selE.classList.toggle('hidden', val === 'task' || !(caps.efforts && caps.efforts.length > 0));
          }
          if (onChangeSetting) await onChangeSetting(a.id, { webMode: val });
          markSynced(a.id);
        });
      }

      const renderEffortDropdown = (selEl, capsObj, agObj, hide) => {
        if (capsObj && capsObj.efforts && capsObj.efforts.length > 0) {
          const validEffIds = new Set(capsObj.efforts.map((ef) => ef.id));
          const selectedEff = validEffIds.has(agObj.defaultEffort)
            ? agObj.defaultEffort
            : (capsObj.currentEffort || capsObj.efforts[0].id);
          selEl.innerHTML = capsObj.efforts
            .map(
              (ef) =>
                `<option value="${escapeHtml(ef.id)}" ${ef.id === selectedEff ? 'selected' : ''}>${escapeHtml(ef.name || effLabels[ef.id] || ef.id)}</option>`
            )
            .join('');
          selEl.value = selectedEff;
          selEl.classList.toggle('hidden', Boolean(hide));
        } else {
          selEl.innerHTML = '';
          selEl.classList.add('hidden');
        }
      };

      if (caps.models && caps.models.length > 0) {
        const validIds = new Set(caps.models.map((m) => m.id));
        const desired = a.defaultModel || '';
        const selected = validIds.has(desired) ? desired : (caps.currentModel || caps.models[0].id);
        selM.innerHTML = caps.models
          .map(
            (m) =>
              `<option value="${escapeHtml(m.id)}" ${m.id === selected ? 'selected' : ''}>${escapeHtml(m.name || m.id)}</option>`
          )
          .join('');
        selM.disabled = false;
        selM.addEventListener('change', async () => {
          const val = selM.value;
          if (val === undefined) return;
          a.defaultModel = val;
          const res = onChangeSetting ? await onChangeSetting(a.id, { model: val }) : null;
          if (res && res.agent && res.agent.defaultEffort !== undefined) {
            a.defaultEffort = res.agent.defaultEffort;
          }
          if (res && res.capabilities) {
            caps = res.capabilities;
            const hide = caps.mode === 'gemini-web' && activeWebMode === 'task';
            renderEffortDropdown(selE, caps, a, hide);
          }
          markSynced(a.id);
        });
      } else if (caps.mode === 'gemini-web') {
        selM.innerHTML = '<option value="">跟随网页当前模型</option>';
      } else if (caps.error) {
        selM.innerHTML = `<option value="">${escapeHtml(String(caps.error).slice(0, 24))}</option>`;
      } else {
        selM.innerHTML = '<option value="">默认模型</option>';
      }

      const hideThinking = caps.mode === 'gemini-web' && activeWebMode === 'task';
      renderEffortDropdown(selE, caps, a, hideThinking);
      selE.addEventListener('change', async () => {
        const val = selE.value;
        if (!val) return;
        a.defaultEffort = val;
        const res = onChangeSetting ? await onChangeSetting(a.id, { effort: val }) : null;
        if (res && res.agent && res.agent.defaultEffort !== undefined) {
          a.defaultEffort = res.agent.defaultEffort;
        }
        if (res && res.capabilities) {
          caps = res.capabilities;
          const hide = caps.mode === 'gemini-web' && activeWebMode === 'task';
          renderEffortDropdown(selE, caps, a, hide);
        }
        markSynced(a.id);
      });
    });
  }

  window.HubModals = { openGroupModal, openPersonaModal, openWorkspaceModal, openGroupModelsModal, closeModal };
})();
