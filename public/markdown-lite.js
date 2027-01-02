(function () {
  'use strict';

  const PREVIEWABLE_PATH_RE = /^(?:[A-Za-z]:[\\/][^\r\n<>|"*?]+|[.\w\u4e00-\u9fa5_-]+[\\/][^\r\n<>|"*?]+)\.(?:md|markdown|txt|json|html?|png|jpe?g|webp|gif|mp4|webm|pdf|csv|js|ts|py|css|ya?ml|log)$/i;

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function unescapeBasicHtml(str) {
    return String(str || '')
      .replace(/&quot;/g, '"')
      .replace(/&gt;/g, '>')
      .replace(/&lt;/g, '<')
      .replace(/&amp;/g, '&');
  }

  function decodeFileUriToPath(uri) {
    try {
      const cleaned = String(uri || '').replace(/^file:\/\/\//i, '');
      const decoded = decodeURIComponent(cleaned);
      if (/^[A-Za-z]:[\\/]/.test(decoded)) return decoded.replace(/\//g, '\\');
      return decoded;
    } catch (_e) {
      return '';
    }
  }

  function buildFileLinkHtml(labelEscaped, rawPath) {
    const safePath = String(rawPath || '').trim();
    if (!safePath) return labelEscaped;
    return `<button type="button" class="inline-file-link" data-preview-path="${escapeHtml(safePath)}" title="在应用内预览：${escapeHtml(safePath)}">${labelEscaped}</button>`;
  }

  function formatInline(escapedLine, agentNames, codeBlocksRef) {
    const inlines = [];
    const stash = (html) => {
      const idx = inlines.length;
      inlines.push(html);
      return `@@MD_INL_${idx}@@`;
    };

    // 1. Stash inline code (make previewable file paths clickable)
    let text = String(escapedLine || '').replace(/`([^`\n]+)`/g, (_m, codeEsc) => {
      const raw = unescapeBasicHtml(codeEsc).trim();
      if (PREVIEWABLE_PATH_RE.test(raw)) {
        return stash(buildFileLinkHtml(`<code>${codeEsc}</code>`, raw));
      }
      return stash(`<code>${codeEsc}</code>`);
    });

    // 2. Markdown links: [label](file:///...) or [label](https://...)
    text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, hrefEsc) => {
      const href = unescapeBasicHtml(hrefEsc).trim();
      if (/^file:\/\/\//i.test(href)) {
        const localPath = decodeFileUriToPath(href);
        if (localPath) return stash(buildFileLinkHtml(label, localPath));
      }
      if (/^https:\/\//i.test(href)) {
        return stash(`<a class="md-ext-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`);
      }
      return label;
    });

    // 3. Bold / Strike / Italic
    text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    text = text.replace(/(^|[\s(（])\*([^*\s][^*\n]*?)\*(?=[\s.,;:!?，。；：！？)）]|$)/g, '$1<em>$2</em>');

    // 4. @AI mention highlights (outside code & links)
    if (Array.isArray(agentNames) && agentNames.length > 0) {
      const sorted = [...agentNames].filter(Boolean).sort((a, b) => b.length - a.length);
      for (const name of sorted) {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const endsWithAsciiWord = /[a-z0-9_]$/i.test(name);
        const re = endsWithAsciiWord
          ? new RegExp(`@${escaped}(?![a-z0-9_])`, 'gi')
          : new RegExp(`@${escaped}`, 'gi');
        text = text.replace(re, (match) => `<span class="mention-highlight">${match}</span>`);
      }
    }

    // 5. Restore inline stashes
    text = text.replace(/@@MD_INL_(\d+)@@/g, (_m, i) => inlines[Number(i)] || '');
    // Preserve block code placeholders if passed through
    if (codeBlocksRef) {
      text = text.replace(/@@MD_CODE_(\d+)@@/g, (_m, i) => codeBlocksRef[Number(i)] || '');
    }
    return text;
  }

  function isTableSeparator(line) {
    const t = String(line || '').trim();
    if (!t.includes('-')) return false;
    const stripped = t.replace(/^\||\|$/g, '');
    const cells = stripped.split('|').map((c) => c.trim());
    return cells.length >= 1 && cells.every((c) => /^:?-{2,}:?$/.test(c));
  }

  function splitTableRow(line) {
    let t = String(line || '').trim();
    if (t.startsWith('|')) t = t.slice(1);
    if (t.endsWith('|')) t = t.slice(0, -1);
    return t.split('|').map((c) => c.trim());
  }

  function renderMarkdownCore(rawText, agentNames, opts = {}) {
    if (!rawText) return { html: '', headings: [] };
    const codeBlocks = [];
    const headings = [];

    // Extract fenced code blocks before escaping
    let source = String(rawText).replace(/\r\n/g, '\n').replace(/```([\w+-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
      const idx = codeBlocks.length;
      const langBadge = lang ? `<span class="md-code-lang">${escapeHtml(lang)}</span>` : '';
      codeBlocks.push(`<div class="md-code-block">${langBadge}<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre></div>`);
      return `\n@@MD_CODE_${idx}@@\n`;
    });

    const lines = escapeHtml(source).split('\n');
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        i += 1;
        continue;
      }

      // Code block placeholder
      const codeMatch = trimmed.match(/^@@MD_CODE_(\d+)@@$/);
      if (codeMatch) {
        out.push(codeBlocks[Number(codeMatch[1])] || '');
        i += 1;
        continue;
      }

      // Horizontal rule
      if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        out.push('<hr class="md-hr"/>');
        i += 1;
        continue;
      }

      // Headings
      const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
      if (hMatch) {
        const level = hMatch[1].length;
        const rawTitle = unescapeBasicHtml(hMatch[2].replace(/\*\*|__|`/g, '')).trim();
        const hid = `md-h-${headings.length}`;
        headings.push({ id: hid, level, text: rawTitle });
        const idAttr = opts.includeHeadingIds ? ` id="${hid}"` : '';
        out.push(`<h${level}${idAttr} class="md-h md-h${level}">${formatInline(hMatch[2], agentNames)}</h${level}>`);
        i += 1;
        continue;
      }

      // GFM Table
      if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        const headers = splitTableRow(lines[i]);
        i += 2;
        const bodyRows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          bodyRows.push(splitTableRow(lines[i]));
          i += 1;
        }
        const thead = `<thead><tr>${headers.map((h) => `<th>${formatInline(h, agentNames)}</th>`).join('')}</tr></thead>`;
        const tbody = bodyRows.length
          ? `<tbody>${bodyRows.map((r) => `<tr>${headers.map((_h, ci) => `<td>${formatInline(r[ci] || '', agentNames)}</td>`).join('')}</tr>`).join('')}</tbody>`
          : '';
        out.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
        continue;
      }

      // Blockquote
      if (/^&gt;\s?/.test(trimmed)) {
        const qLines = [];
        while (i < lines.length && /^&gt;\s?/.test(lines[i].trim())) {
          qLines.push(lines[i].trim().replace(/^&gt;\s?/, ''));
          i += 1;
        }
        out.push(`<blockquote class="md-quote">${qLines.map((ql) => formatInline(ql, agentNames)).join('<br/>')}</blockquote>`);
        continue;
      }

      // Unordered / Task list
      if (/^[-*+]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
          const itemRaw = lines[i].trim().replace(/^[-*+]\s+/, '');
          const taskMatch = itemRaw.match(/^\[( |x|X)\]\s+(.+)$/);
          if (taskMatch) {
            const checked = taskMatch[1].toLowerCase() === 'x';
            items.push(`<li class="md-task-item"><span class="md-task-box ${checked ? 'is-checked' : ''}">${checked ? '✓' : ''}</span><span>${formatInline(taskMatch[2], agentNames)}</span></li>`);
          } else {
            items.push(`<li>${formatInline(itemRaw, agentNames)}</li>`);
          }
          i += 1;
        }
        out.push(`<ul class="md-list">${items.join('')}</ul>`);
        continue;
      }

      // Ordered list
      if (/^\d+\.\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          const itemRaw = lines[i].trim().replace(/^\d+\.\s+/, '');
          items.push(`<li>${formatInline(itemRaw, agentNames)}</li>`);
          i += 1;
        }
        out.push(`<ol class="md-list md-olist">${items.join('')}</ol>`);
        continue;
      }

      // Paragraph (collect contiguous plain lines)
      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^@@MD_CODE_\d+@@$/.test(lines[i].trim()) &&
        !/^(#{1,6})\s+/.test(lines[i].trim()) &&
        !/^(?:-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim()) &&
        !/^&gt;\s?/.test(lines[i].trim()) &&
        !/^[-*+]\s+/.test(lines[i].trim()) &&
        !/^\d+\.\s+/.test(lines[i].trim()) &&
        !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        pLines.push(lines[i]);
        i += 1;
      }
      out.push(`<p>${pLines.map((pl) => formatInline(pl, agentNames, codeBlocks)).join('<br/>')}</p>`);
    }

    return { html: out.join(''), headings };
  }

  function renderMessageHtml(rawText, agentNames) {
    return renderMarkdownCore(rawText, agentNames, { includeHeadingIds: false }).html;
  }

  function renderMarkdownDocument(rawText) {
    return renderMarkdownCore(rawText, [], { includeHeadingIds: true });
  }

  function extractMarkdownHeadings(rawText) {
    return renderMarkdownCore(rawText, [], { includeHeadingIds: true }).headings;
  }

  window.MarkdownLite = {
    escapeHtml,
    renderMessageHtml,
    renderMarkdownDocument,
    extractMarkdownHeadings,
  };
})();
