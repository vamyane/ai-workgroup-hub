(function () {
  'use strict';

  const { escapeHtml } = window.MarkdownLite;
  let pending = [];

  function initAttachments({ inputEl, dropEl, barEl, addBtnEl, fileInputEl, getConvId }) {
    const render = () => {
      if (!barEl) return;
      if (pending.length === 0) {
        barEl.classList.add('hidden');
        barEl.innerHTML = '';
        return;
      }
      barEl.classList.remove('hidden');
      barEl.innerHTML = pending
        .map(
          (att, idx) => `
          <div class="att-chip">
            ${att.isImage && att.previewUrl ? `<img src="${att.previewUrl}" class="att-thumb" alt="" />` : '<span class="att-file-badge">文件</span>'}
            <span class="att-name" title="${escapeHtml(att.name)}">${escapeHtml(att.name)}</span>
            <button type="button" class="att-remove" data-att-idx="${idx}" title="移除附件">×</button>
          </div>`
        )
        .join('');
      barEl.querySelectorAll('.att-remove').forEach((btn) => {
        btn.addEventListener('click', () => {
          pending.splice(Number(btn.getAttribute('data-att-idx')), 1);
          render();
        });
      });
    };

    const compressImageIfNeeded = async (file, dataUrl) => {
      if (!file || !/^image\/(png|jpeg|webp|bmp)$/i.test(file.type || '')) return { name: file.name, dataUrl };
      if (file.size <= 3.5 * 1024 * 1024) return { name: file.name, dataUrl };
      try {
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = reject;
          el.src = dataUrl;
        });
        const maxSide = 2560;
        let w = img.naturalWidth || img.width;
        let h = img.naturalHeight || img.height;
        if (!w || !h) return { name: file.name, dataUrl };
        if (Math.max(w, h) > maxSide) {
          const scale = maxSide / Math.max(w, h);
          w = Math.round(w * scale);
          h = Math.round(h * scale);
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        const compressed = canvas.toDataURL('image/jpeg', 0.88);
        if (compressed.length < dataUrl.length) {
          const baseName = (file.name || `screenshot_${Date.now()}`).replace(/\.(png|bmp|webp|jpe?g)$/i, '');
          return { name: `${baseName}.jpg`, dataUrl: compressed };
        }
      } catch (_e) {}
      return { name: file.name, dataUrl };
    };

    const uploadFile = async (file) => {
      const convId = getConvId && getConvId();
      if (!convId || !file) return;
      if (file.size > 20 * 1024 * 1024) {
        alert('单个附件请不超过 20 MB');
        return;
      }
      const rawDataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result));
        fr.onerror = reject;
        fr.readAsDataURL(file);
      });
      const prepared = await compressImageIfNeeded(file, rawDataUrl);
      const safeName = prepared.name || `screenshot_${Date.now()}.png`;
      const res = await fetch(`/api/conversations/${encodeURIComponent(convId)}/attachments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: safeName, dataUrl: prepared.dataUrl }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '上传失败');
      pending.push({
        ...data.attachment,
        previewUrl: data.attachment.isImage ? prepared.dataUrl : '',
      });
      render();
    };

    if (addBtnEl && fileInputEl) {
      addBtnEl.addEventListener('click', () => fileInputEl.click());
      fileInputEl.addEventListener('change', async (e) => {
        for (const f of e.target.files || []) {
          try { await uploadFile(f); } catch (err) { alert(err.message); }
        }
        fileInputEl.value = '';
      });
    }

    if (inputEl) {
      inputEl.addEventListener('paste', async (e) => {
        const items = (e.clipboardData && e.clipboardData.items) || [];
        for (const it of items) {
          if (it.kind === 'file') {
            const f = it.getAsFile();
            if (f) {
              e.preventDefault();
              try { await uploadFile(f); } catch (err) { alert(err.message); }
            }
          }
        }
      });
    }

    if (dropEl) {
      dropEl.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropEl.classList.add('is-dragover');
      });
      dropEl.addEventListener('dragleave', () => dropEl.classList.remove('is-dragover'));
      dropEl.addEventListener('drop', async (e) => {
        e.preventDefault();
        dropEl.classList.remove('is-dragover');
        const files = (e.dataTransfer && e.dataTransfer.files) || [];
        for (const f of files) {
          try { await uploadFile(f); } catch (err) { alert(err.message); }
        }
      });
    }

    return {
      getPending: () => [...pending],
      clear: () => {
        pending = [];
        render();
      },
    };
  }

  window.AttachmentsUI = { initAttachments };
})();
