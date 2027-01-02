(function () {
  'use strict';

  const { escapeHtml, renderMarkdownDocument } = window.MarkdownLite;

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function withToken(url) {
    return typeof window.withHubUiToken === 'function' ? window.withHubUiToken(url) : url;
  }

  function closePreviewDrawer() {
    const drawer = document.getElementById('previewDrawer');
    if (!drawer) return;
    drawer.classList.add('hidden');
    drawer.innerHTML = '';
  }

  async function openPreviewDrawer({ convId, filePath }) {
    const drawer = document.getElementById('previewDrawer');
    if (!drawer || !filePath) return;

    const topicsDrawer = document.getElementById('topicsDrawer');
    if (topicsDrawer) topicsDrawer.classList.add('hidden');

    drawer.classList.remove('hidden');
    drawer.innerHTML = `
      <div class="preview-header">
        <div class="preview-title-wrap">
          <div class="preview-title">正在读取文件...</div>
          <div class="preview-meta">${escapeHtml(filePath)}</div>
        </div>
        <button type="button" class="icon-ghost-btn" id="btnClosePreview" title="关闭预览">×</button>
      </div>
      <div class="preview-body"><p class="preview-loading">加载中...</p></div>
    `;
    drawer.querySelector('#btnClosePreview').addEventListener('click', closePreviewDrawer);

    try {
      const res = await fetch(
        `/api/workspace-file-info?convId=${encodeURIComponent(convId || '')}&path=${encodeURIComponent(filePath)}`
      );
      const info = await res.json();
      if (!res.ok) throw new Error(info.error || '无法读取文件');

      const hasReveal = Boolean(window.desktopBridge && window.desktopBridge.revealInFolder);
      const hasExtOpen = Boolean(window.desktopBridge && window.desktopBridge.openFileExternal);

      let bodyHtml = '';
      let outlineHtml = '';
      if (info.kind === 'markdown') {
        const rendered = renderMarkdownDocument(info.content || '');
        if (rendered.headings && rendered.headings.length >= 2) {
          outlineHtml = `<div class="preview-outline">
            <span class="preview-outline-label">大纲</span>
            <div class="preview-outline-items">${rendered.headings
              .slice(0, 24)
              .map(
                (h) => `<button type="button" class="preview-outline-btn lvl-${Math.min(h.level, 3)}" data-heading-id="${escapeHtml(h.id)}" title="${escapeHtml(h.text)}">${escapeHtml(h.text)}</button>`
              )
              .join('')}</div>
          </div>`;
        }
        bodyHtml = `<article class="preview-md-body">${rendered.html || '<p class="preview-loading">（空文档）</p>'}</article>`;
      } else if (info.kind === 'text') {
        bodyHtml = `<pre class="preview-code-body"><code>${escapeHtml(info.content || '')}</code></pre>`;
      } else if (info.kind === 'image') {
        bodyHtml = `<div class="preview-media-wrap"><img class="preview-image" src="${escapeHtml(withToken(info.streamUrl))}" alt="${escapeHtml(info.name)}" /></div>`;
      } else if (info.kind === 'video') {
        bodyHtml = `<div class="preview-media-wrap"><video class="preview-video" controls preload="metadata" src="${escapeHtml(withToken(info.streamUrl))}"></video></div>`;
      } else if (info.kind === 'html') {
        bodyHtml = `<iframe class="preview-html-frame" sandbox="" srcdoc="${escapeHtml(info.content || '')}" title="${escapeHtml(info.name)}"></iframe>`;
      } else {
        bodyHtml = `<div class="preview-binary-card">
          <div class="preview-binary-name">${escapeHtml(info.name)}</div>
          <div class="preview-binary-meta">${formatBytes(info.size)}${info.sha256_16 ? ` · sha256:${escapeHtml(info.sha256_16)}` : ''}</div>
          <div class="preview-binary-hint">该文件类型为二进制，可在下方按钮用系统默认程序打开或在文件夹中定位。</div>
        </div>`;
      }

      if (info.truncated) {
        bodyHtml = `<div class="preview-trunc-note">文件较大，仅显示前 1.5 MB 内容</div>${bodyHtml}`;
      }

      drawer.innerHTML = `
        <div class="preview-header">
          <div class="preview-title-wrap">
            <div class="preview-title" title="${escapeHtml(info.name)}">${escapeHtml(info.name)}</div>
            <div class="preview-meta">
              <span>${formatBytes(info.size)}</span>
              ${info.sha256_16 ? `<span class="artifact-hash">sha256:${escapeHtml(info.sha256_16)}</span>` : ''}
            </div>
          </div>
          <button type="button" class="icon-ghost-btn" id="btnClosePreview" title="关闭预览">×</button>
        </div>
        <div class="preview-toolbar">
          <button type="button" class="ghost-btn btn-sm" id="btnPreviewCopy">复制路径</button>
          <button type="button" class="ghost-btn btn-sm" id="btnPreviewBridge" title="同步给当前会话里的网页版 AI，让其直接读取原文或图片">同步云端</button>
          ${hasReveal ? '<button type="button" class="ghost-btn btn-sm" id="btnPreviewReveal">打开目录</button>' : ''}
          ${hasExtOpen ? '<button type="button" class="ghost-btn btn-sm" id="btnPreviewOpenExt">默认打开</button>' : ''}
        </div>
        ${outlineHtml}
        <div class="preview-body" id="previewBodyScroll">${bodyHtml}</div>
      `;

      drawer.querySelector('#btnClosePreview').addEventListener('click', closePreviewDrawer);
      drawer.querySelector('#btnPreviewCopy').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        try {
          await navigator.clipboard.writeText(info.absPath || info.relPath);
          btn.textContent = '已复制';
          setTimeout(() => { btn.textContent = '复制路径'; }, 1200);
        } catch (_e) {}
      });
      const bridgeBtn = drawer.querySelector('#btnPreviewBridge');
      if (bridgeBtn) {
        bridgeBtn.addEventListener('click', async () => {
          bridgeBtn.disabled = true;
          try {
            const bRes = await fetch(`/api/conversations/${encodeURIComponent(convId || '')}/bridge-files`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ filePath: info.absPath || info.relPath }),
            });
            const bData = await bRes.json().catch(() => ({}));
            if (!bRes.ok) throw new Error(bData.error || '同步失败');
            bridgeBtn.textContent = '已同步 ✓';
            setTimeout(() => {
              bridgeBtn.disabled = false;
              bridgeBtn.textContent = '同步云端';
            }, 1600);
          } catch (err) {
            bridgeBtn.disabled = false;
            alert(err.message);
          }
        });
      }
      const revealBtn = drawer.querySelector('#btnPreviewReveal');
      if (revealBtn) {
        revealBtn.addEventListener('click', () => window.desktopBridge.revealInFolder(info.absPath));
      }
      const openExtBtn = drawer.querySelector('#btnPreviewOpenExt');
      if (openExtBtn) {
        openExtBtn.addEventListener('click', () => window.desktopBridge.openFileExternal(info.absPath));
      }
      drawer.querySelectorAll('.preview-outline-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const hid = btn.getAttribute('data-heading-id');
          const target = hid ? drawer.querySelector(`#${CSS.escape(hid)}`) : null;
          if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      });
    } catch (err) {
      const body = drawer.querySelector('.preview-body');
      if (body) {
        body.innerHTML = `<div class="preview-error">无法预览该文件：${escapeHtml(err.message || '未知错误')}</div>`;
      }
    }
  }

  window.PreviewDrawer = { openPreviewDrawer, closePreviewDrawer };
})();
