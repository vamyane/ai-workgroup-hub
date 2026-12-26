(function () {
  'use strict';

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderMessageHtml(rawText, agentNames) {
    if (!rawText) return '';
    const blocks = [];
    // Extract fenced code blocks first
    let text = String(rawText).replace(/```([\w-]*)\r?\n([\s\S]*?)```/g, (_m, _lang, code) => {
      const idx = blocks.length;
      blocks.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
      return `@@CODEBLOCK_${idx}@@`;
    });

    text = escapeHtml(text);

    // Inline code
    text = text.replace(/`([^`\n]+)`/g, '<code>$1</code>');

    // Bold
    text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

    // Highlight @AI mentions
    if (Array.isArray(agentNames) && agentNames.length > 0) {
      const sorted = [...agentNames].sort((a, b) => b.length - a.length);
      for (const name of sorted) {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`@${escaped}`, 'gi');
        text = text.replace(re, (match) => `<span class="mention-highlight">${match}</span>`);
      }
    }

    // Paragraphs & line breaks
    const parts = text
      .split(/\n{2,}/)
      .map((para) => `<p>${para.replace(/\n/g, '<br/>')}</p>`)
      .join('');

    return parts.replace(/<p>@@CODEBLOCK_(\d+)@@<\/p>|@@CODEBLOCK_(\d+)@@/g, (_m, a, b) => {
      const i = Number(a !== undefined ? a : b);
      return blocks[i] || '';
    });
  }

  window.MarkdownLite = { escapeHtml, renderMessageHtml };
})();
