(function () {
  'use strict';

  const { escapeHtml } = window.MarkdownLite;

  function openTopicsDrawer({ conv, onJumpMsg, onRenameTopic }) {
    let drawer = document.getElementById('topicsDrawer');
    if (!drawer) return;
    drawer.classList.remove('hidden');

    const renderList = (kw = '') => {
      const q = kw.trim().toLowerCase();
      const msgs = conv.messages || [];
      const topics = [];
      for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i];
        if (m.role === 'topic_divider') {
          let preview = '';
          for (let j = i + 1; j < msgs.length; j++) {
            if (msgs[j].role === 'topic_divider') break;
            if (msgs[j].role === 'user' && msgs[j].text) {
              preview = msgs[j].text.slice(0, 40);
              break;
            }
          }
          topics.push({ id: m.id, title: m.title || m.text || '新话题', preview, ts: m.createdAt });
        }
      }

      const matchedTopics = q
        ? topics.filter((t) => t.title.toLowerCase().includes(q) || t.preview.toLowerCase().includes(q))
        : topics;

      const matchedMsgs = q
        ? msgs.filter((m) => m.role !== 'topic_divider' && String(m.text || '').toLowerCase().includes(q)).slice(-20)
        : [];

      const topicsHtml = matchedTopics.length
        ? matchedTopics
            .map(
              (t) => `
          <div class="topic-card" data-jump-id="${escapeHtml(t.id)}">
            <div class="topic-card-top">
              <strong>${escapeHtml(t.title)}</strong>
              <div style="display:flex;gap:4px">
                <button type="button" class="ghost-btn btn-sm" data-ren-tid="${escapeHtml(t.id)}">改名</button>
                <a class="ghost-btn btn-sm" href="/api/conversations/${encodeURIComponent(conv.id)}/export-md?topicId=${encodeURIComponent(t.id)}" download style="text-decoration:none">导出</a>
              </div>
            </div>
            ${t.preview ? `<div class="form-hint">${escapeHtml(t.preview)}</div>` : ''}
          </div>`
            )
            .join('')
        : '<div class="form-hint" style="padding:8px 0">暂无话题。点输入框右上方的「+ 新话题」可开启新话题并保留历史记录。</div>';

      const hitsHtml = q
        ? `<div class="form-label" style="margin-top:12px">消息搜索结果（${matchedMsgs.length}）</div>
           <div class="topic-list">
             ${matchedMsgs
               .map(
                 (m) => `
               <div class="topic-card" data-jump-id="${escapeHtml(m.id)}">
                 <div class="form-hint"><strong>${escapeHtml(m.role === 'user' ? '我' : m.senderName || 'AI')}</strong>：${escapeHtml(String(m.text || '').slice(0, 72))}</div>
               </div>`
               )
               .join('') || '<div class="form-hint">无匹配消息</div>'}
           </div>`
        : '';

      drawer.querySelector('#topicsBody').innerHTML = `
        <div class="form-label">话题目录（${topics.length} 个话题）</div>
        <div class="topic-list">${topicsHtml}</div>
        ${hitsHtml}
      `;

      drawer.querySelectorAll('[data-jump-id]').forEach((el) => {
        el.addEventListener('click', (e) => {
          if (e.target.closest('button') || e.target.closest('a')) return;
          if (onJumpMsg) onJumpMsg(el.getAttribute('data-jump-id'));
        });
      });

      drawer.querySelectorAll('[data-ren-tid]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const tid = btn.getAttribute('data-ren-tid');
          const cur = topics.find((x) => x.id === tid);
          const next = prompt('请输入话题名称（方便以后搜索查找）：', (cur && cur.title) || '');
          if (!next || !next.trim()) return;
          if (onRenameTopic) await onRenameTopic(tid, next.trim());
          renderList(drawer.querySelector('#inpTopicSearch').value);
        });
      });
    };

    drawer.innerHTML = `
      <div class="drawer-header">
        <strong>话题目录</strong>
        <div style="display:flex;gap:6px">
          <a class="ghost-btn btn-sm" href="/api/conversations/${encodeURIComponent(conv.id)}/export-md" download style="text-decoration:none">导出全部</a>
          <button type="button" id="btnCloseDrawer" class="ghost-btn btn-sm">关闭</button>
        </div>
      </div>
      <div class="drawer-search">
        <input id="inpTopicSearch" class="form-input" type="text" placeholder="搜索话题或历史关键词..." />
      </div>
      <div id="topicsBody" class="drawer-body"></div>
    `;

    drawer.querySelector('#btnCloseDrawer').addEventListener('click', () => drawer.classList.add('hidden'));
    drawer.querySelector('#inpTopicSearch').addEventListener('input', (e) => renderList(e.target.value));
    renderList('');
  }

  window.TopicsDrawer = { openTopicsDrawer };
})();
