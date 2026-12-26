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

  async function renderInto(container, { agents, defaultWorkspace, onGroupCreated, onClose } = {}) {
    container.innerHTML = `
      <div class="hub-pane-head">
        <div>
          <h2 class="hub-pane-title">团队协作模板</h2>
          <p class="hub-pane-desc">挑选角色模板并分配你的 AI 成员，一键组建协作群聊。</p>
        </div>
      </div>
      <div class="hub-pane-body"><div class="form-hint" style="padding:24px 0;text-align:center">正在加载...</div></div>
    `;
    const data = await apiJson('/api/mods');
    renderGallery(container, data.mods || [], agents, defaultWorkspace, onGroupCreated, onClose);
  }

  function renderGallery(container, mods, agents, defaultWorkspace, onGroupCreated, onClose) {
    const cardsHtml = mods
      .map(
        (m, idx) => `
      <div class="agent-manage-row" style="align-items:flex-start">
        <div class="agent-manage-info">
          <div class="agent-manage-title">
            <span>${escapeHtml(m.name)}</span>
            <span class="proto-tag ${m.builtin ? '' : 'muted'}">${m.builtin ? '内置' : '自定义'}</span>
            ${m.parallelMode ? '<span class="proto-tag">并行回答</span>' : ''}
            <span class="proto-tag muted">${(m.slots || []).length} 个岗位</span>
          </div>
          <div class="agent-manage-sub">${escapeHtml(m.description || '')}</div>
        </div>
        <div class="agent-manage-btns">
          <button type="button" class="primary-btn btn-sm" data-use-mod="${idx}">使用模板</button>
          <button type="button" class="ghost-btn btn-sm" data-exp-mod="${idx}">导出</button>
          ${!m.builtin ? `<button type="button" class="danger-btn btn-sm" data-del-mod="${escapeHtml(m.id)}">删除</button>` : ''}
        </div>
      </div>`
      )
      .join('');

    container.innerHTML = `
      <div class="hub-pane-head">
        <div>
          <h2 class="hub-pane-title">团队协作模板</h2>
          <p class="hub-pane-desc">挑选角色模板并分配你的 AI 成员，一键组建协作群聊；支持导入和分享模板文件。</p>
        </div>
      </div>
      <div class="hub-pane-body">
        <div class="agent-manage-list">${cardsHtml}</div>
        <div class="settings-card" style="margin-top:8px">
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <button type="button" id="btnImportModFile" class="ghost-btn btn-sm">导入模板文件</button>
            <input id="inpModFile" type="file" accept=".json,.hubmod.json" class="hidden" />
            <button type="button" id="btnShowModSpec" class="ghost-btn btn-sm">模板格式说明</button>
          </div>
          <pre id="modSpecBox" class="hidden" style="margin-top:8px;padding:10px;border-radius:7px;background:var(--bg-code);font-size:11.5px;overflow:auto;max-height:140px">${escapeHtml(JSON.stringify({ schemaVersion: 1, name: '我的协作流程', description: '可分享给他人直接使用', parallelMode: false, maxHops: 3, slots: [{ key: 'lead', title: '项目组长', isLeader: true, duty: '统筹验收' }, { key: 'worker', title: '执行成员', isLeader: false, duty: '完成任务' }], groupRuleTemplate: '{{worker}} 完成后 @{{lead}} 验收。' }, null, 2))}</pre>
        </div>
      </div>
    `;

    container.querySelector('#btnShowModSpec').addEventListener('click', () => {
      container.querySelector('#modSpecBox').classList.toggle('hidden');
    });
    container.querySelector('#btnImportModFile').addEventListener('click', () => {
      container.querySelector('#inpModFile').click();
    });
    container.querySelector('#inpModFile').addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      try {
        const raw = JSON.parse(await f.text());
        const res = await apiJson('/api/mods/import', 'POST', { mod: raw });
        renderGallery(container, res.mods || [], agents, defaultWorkspace, onGroupCreated, onClose);
      } catch (err) {
        alert(`导入失败：${err.message}`);
      }
    });

    container.querySelectorAll('[data-use-mod]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mod = mods[Number(btn.getAttribute('data-use-mod'))];
        renderSlotFiller(container, mod, mods, agents, defaultWorkspace, onGroupCreated, onClose);
      });
    });

    container.querySelectorAll('[data-exp-mod]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mod = mods[Number(btn.getAttribute('data-exp-mod'))];
        const clean = {
          schemaVersion: 1,
          name: mod.name,
          description: mod.description,
          parallelMode: Boolean(mod.parallelMode),
          maxHops: mod.maxHops || 3,
          slots: mod.slots,
          groupRuleTemplate: mod.groupRuleTemplate,
        };
        const blob = new Blob([JSON.stringify(clean, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `${mod.id || 'workflow'}.hubmod.json`;
        a.click();
      });
    });

    container.querySelectorAll('[data-del-mod]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await apiJson(`/api/mods/${encodeURIComponent(btn.getAttribute('data-del-mod'))}`, 'DELETE');
        renderGallery(container, res.mods || [], agents, defaultWorkspace, onGroupCreated, onClose);
      });
    });
  }

  function renderSlotFiller(container, mod, allMods, agents, defaultWorkspace, onGroupCreated, onClose) {
    let slots = JSON.parse(JSON.stringify(mod.slots || []));
    const mapping = { ...(mod.recommendedMapping || {}) };

    const redraw = () => {
      const slotRows = slots
        .map(
          (s, idx) => `
        <div class="agent-manage-row" data-slot-idx="${idx}">
          <div style="flex:1;display:flex;flex-direction:column;gap:4px">
            <div style="display:flex;gap:6px;align-items:center">
              <input class="form-input slot-title-inp" data-idx="${idx}" style="width:120px;padding:5px 8px" value="${escapeHtml(s.title)}" placeholder="岗位名称" />
              <label style="font-size:12px;display:inline-flex;align-items:center;gap:4px;white-space:nowrap">
                <input type="checkbox" class="slot-leader-chk" data-idx="${idx}" ${s.isLeader ? 'checked' : ''} /> 组长
              </label>
              <input class="form-input slot-duty-inp" data-idx="${idx}" style="flex:1;padding:5px 8px" value="${escapeHtml(s.duty || '')}" placeholder="职责说明" />
            </div>
          </div>
          <select class="dm-ctrl-select slot-agent-sel" data-key="${escapeHtml(s.key)}">
            <option value="">（留空）</option>
            ${(agents || [])
              .map(
                (a) =>
                  `<option value="${escapeHtml(a.id)}" ${mapping[s.key] === a.id ? 'selected' : ''}>${escapeHtml(a.name)}</option>`
              )
              .join('')}
          </select>
          <button type="button" class="danger-btn btn-sm slot-del-btn" data-idx="${idx}">删</button>
        </div>`
        )
        .join('');

      container.innerHTML = `
        <div class="hub-pane-head">
          <div>
            <h2 class="hub-pane-title">使用模板 · ${escapeHtml(mod.name)}</h2>
            <p class="hub-pane-desc">为每个岗位指定你的 AI 成员，创建后即可直接开始协作。</p>
          </div>
        </div>
        <div class="hub-pane-body">
          <div class="two-col-row">
            <div class="form-field">
              <label class="form-label" for="inpModGrpName">群聊名称</label>
              <input id="inpModGrpName" class="form-input" value="${escapeHtml(mod.name)}" />
            </div>
            <div class="form-field" style="justify-content:flex-end;display:flex;flex-direction:column">
              <label style="display:inline-flex;align-items:center;gap:6px;font-size:13px;cursor:pointer">
                <input type="checkbox" id="chkModParallel" ${mod.parallelMode ? 'checked' : ''} />
                开启并行回答（全员同时思考）
              </label>
            </div>
          </div>
          <div class="form-field">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <div class="form-label">分配岗位成员</div>
              <button type="button" id="btnAddSlot" class="ghost-btn btn-sm">+ 添加岗位</button>
            </div>
            <div class="agent-manage-list">${slotRows}</div>
          </div>
          <div class="form-field">
            <label class="form-label" for="inpModRule">群协作规则（可用 {{岗位key}} 引用对应成员）</label>
            <textarea id="inpModRule" class="form-textarea" rows="2">${escapeHtml(mod.groupRuleTemplate || '')}</textarea>
          </div>
          <div style="display:flex;justify-content:space-between;margin-top:6px">
            <button type="button" id="btnBackMods" class="ghost-btn">返回模板列表</button>
            <button type="button" id="btnCreateFromMod" class="primary-btn">创建群聊</button>
          </div>
        </div>
      `;

      const syncSlots = () => {
        container.querySelectorAll('.slot-title-inp').forEach((el) => {
          slots[Number(el.getAttribute('data-idx'))].title = el.value.trim();
        });
        container.querySelectorAll('.slot-duty-inp').forEach((el) => {
          slots[Number(el.getAttribute('data-idx'))].duty = el.value.trim();
        });
        container.querySelectorAll('.slot-leader-chk').forEach((el) => {
          slots[Number(el.getAttribute('data-idx'))].isLeader = el.checked;
        });
        container.querySelectorAll('.slot-agent-sel').forEach((el) => {
          mapping[el.getAttribute('data-key')] = el.value;
        });
      };

      container.querySelector('#btnBackMods').addEventListener('click', () => {
        renderGallery(container, allMods, agents, defaultWorkspace, onGroupCreated, onClose);
      });
      container.querySelector('#btnAddSlot').addEventListener('click', () => {
        syncSlots();
        const k = `custom${slots.length + 1}`;
        slots.push({ key: k, title: '新岗位', isLeader: false, duty: '' });
        redraw();
      });
      container.querySelectorAll('.slot-del-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          syncSlots();
          slots.splice(Number(btn.getAttribute('data-idx')), 1);
          redraw();
        });
      });
      container.querySelector('#btnCreateFromMod').addEventListener('click', async () => {
        syncSlots();
        try {
          const res = await apiJson('/api/mods/create-group', 'POST', {
            modId: mod.id,
            mod,
            name: container.querySelector('#inpModGrpName').value.trim() || mod.name,
            slots,
            slotAssignments: mapping,
            groupRule: container.querySelector('#inpModRule').value.trim(),
            parallelMode: container.querySelector('#chkModParallel').checked,
            workspaceDir: defaultWorkspace,
          });
          if (onClose) onClose();
          else closeModal();
          if (onGroupCreated) await onGroupCreated(res.conversation);
        } catch (err) {
          alert(err.message);
        }
      });
    };

    redraw();
  }

  async function openModsModal(opts) {
    box.classList.add('modal-wide');
    backdrop.classList.remove('hidden');
    await renderInto(box, { ...opts, onClose: closeModal });
  }

  window.ModsModal = { openModsModal, renderInto };
})();
