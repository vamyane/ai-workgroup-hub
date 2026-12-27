'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const {
  getJson,
  cdpClient,
  detectDefaultBrowser,
  FALLBACK_PORTS,
  GEMINI_DEBUG_PORT,
} = require('./gemini-web-bridge');
const { enableTabDownloadDir, snapshotImageSrcs, captureResponseImages } = require('./web-media-saver');
const { BrowserRegistry } = require('./browser-registry');

const WEB_SITE_PRESETS = {
  muse: {
    name: 'Muse',
    url: 'https://muse.ai',
    urlPattern: /muse\.ai|agent\.meta\.ai|meta\.ai/i,
    loginPattern: /auth\.meta\.com|facebook\.com\/login|accountscenter\.meta\.com/i,
    customExtract: 'muse-visual-bottom',
    editorSel: 'textarea, div[contenteditable="true"], [role="textbox"]',
    sendSel:
      'button[type="submit"], button[aria-label*="Send" i], button[aria-label*="发送"], button[data-testid*="send" i]',
    stopSel: 'button[aria-label*="Stop" i], button[aria-label*="停止"]',
    respSel: '[role="log"] div.ur-sm',
  },
  qianwen: {
    name: '千问',
    url: 'https://www.qianwen.com',
    urlPattern: /qianwen\.com|tongyi\.aliyun\.com/i,
    loginPattern: /login\.taobao\.com|passport\.aliyun\.com|account\.aliyun\.com/i,
    editorSel: 'textarea, div[contenteditable="true"], [role="textbox"]',
    sendSel:
      'button[aria-label="发送消息"], button[aria-label*="发送"], button[type="submit"], [class*="send" i]:not([disabled]), [class*="operateBtn" i]',
    stopSel: 'button[aria-label*="停止"], [class*="stop" i]',
    respSel:
      '[class*="markdown" i], [class*="answer" i], [class*="assistant" i], [class*="message-content" i]',
  },
  kimi: {
    name: 'Kimi',
    url: 'https://kimi.moonshot.cn',
    urlPattern: /kimi\.moonshot\.cn|kimi\.com/i,
    loginPattern: /login|passport|auth/i,
    editorSel: 'div[contenteditable="true"], textarea, [role="textbox"]',
    sendSel:
      'button[aria-label*="发送"], button[type="submit"], [class*="send-button" i], [class*="sendButton" i]',
    stopSel: 'button[aria-label*="停止"], [class*="stop" i]',
    respSel: '[class*="markdown" i], [class*="segment-content" i], [class*="assistant" i]',
  },
  yuanbao: {
    name: '元宝',
    url: 'https://yuanbao.tencent.com',
    urlPattern: /yuanbao\.tencent\.com/i,
    loginPattern: /xui\.ptlogin2|login|passport/i,
    editorSel: 'div[contenteditable="true"], textarea, [role="textbox"]',
    sendSel: 'button[aria-label*="发送"], button[type="submit"], [class*="send" i]',
    stopSel: 'button[aria-label*="停止"], [class*="stop" i]',
    respSel: '[class*="markdown" i], [class*="hyc-content" i], [class*="assistant" i]',
  },
  chatgpt: {
    name: 'ChatGPT',
    url: 'https://chatgpt.com',
    urlPattern: /chatgpt\.com|chat\.openai\.com/i,
    loginPattern: /auth\.openai\.com|auth0\.com|chatgpt\.com\/auth/i,
    editorSel: '#prompt-textarea, div[contenteditable="true"], textarea',
    sendSel: 'button[data-testid="send-button"], button[aria-label*="Send" i]',
    stopSel: 'button[data-testid="stop-button"], button[aria-label*="Stop" i]',
    respSel: '[data-message-author-role="assistant"] .markdown, [data-message-author-role="assistant"]',
  },
  claude: {
    name: 'Claude',
    url: 'https://claude.ai',
    urlPattern: /claude\.ai/i,
    loginPattern: /claude\.ai\/login|accounts\.google\.com/i,
    editorSel: 'div.ProseMirror[contenteditable="true"], div[contenteditable="true"], textarea',
    sendSel: 'button[aria-label*="Send" i], button[type="submit"]',
    stopSel: 'button[aria-label*="Stop" i]',
    respSel: '[data-is-streaming], .font-claude-message, .markdown',
  },
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveWebSitePreset(webSite, webUrl, agentName) {
  const key = String(webSite || '').toLowerCase().trim();
  if (key && WEB_SITE_PRESETS[key]) {
    const base = WEB_SITE_PRESETS[key];
    return { ...base, url: webUrl || base.url, name: agentName || base.name };
  }
  for (const preset of Object.values(WEB_SITE_PRESETS)) {
    if (webUrl && preset.urlPattern.test(webUrl)) {
      return { ...preset, url: webUrl || preset.url, name: agentName || preset.name };
    }
  }
  let hostPattern = null;
  if (webUrl) {
    try {
      const host = new URL(webUrl).hostname.replace(/^www\./, '');
      hostPattern = new RegExp(escapeRegExp(host), 'i');
    } catch (_e) {}
  }
  return {
    name: agentName || '网页 AI',
    url: webUrl || 'https://muse.ai',
    urlPattern: hostPattern || /https?:\/\//i,
    loginPattern: /login|signin|sign-in|passport|oauth|auth\./i,
    editorSel: 'textarea, div[contenteditable="true"], [role="textbox"]',
    sendSel: 'button[type="submit"], button[aria-label*="Send" i], button[aria-label*="发送"]',
    stopSel: 'button[aria-label*="Stop" i], button[aria-label*="停止"]',
    respSel: '[data-message-author="assistant"], .assistant-message, .markdown, article',
  };
}

async function findSiteTab(preset, allowCreate = true) {
  for (const port of FALLBACK_PORTS) {
    const list = await getJson(`http://127.0.0.1:${port}/json`, 800);
    if (!Array.isArray(list)) continue;
    const matched = list.find(
      (t) => t.type === 'page' && t.webSocketDebuggerUrl && preset.urlPattern.test(t.url || '')
    );
    if (matched) return { port, tab: matched, justOpened: false };
    if (allowCreate) {
      const created =
        (await getJson(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(preset.url)}`, 2500, 'PUT')) ||
        (await getJson(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(preset.url)}`, 2500, 'GET'));
      if (created && created.webSocketDebuggerUrl) {
        return { port, tab: created, justOpened: true };
      }
    }
  }
  return null;
}

async function ensureSiteBrowser(dataDir, preset, onTool) {
  // Tier 1: reuse already-running CDP browser (shares the exact same window as Gemini!)
  let found = await findSiteTab(preset, true);
  if (found) {
    return { ...found, browserName: '默认调试浏览器', tier: 1 };
  }

  const browser = detectDefaultBrowser();
  if (!browser) {
    throw new Error(`未找到可用的 Chromium 内核浏览器，无法启动 ${preset.name} 网页桥接。`);
  }

  // Tier 2: launch default browser with debug port
  if (onTool) onTool(`正在用默认浏览器（${browser.name}）打开 ${preset.name}...`);
  spawn(browser.exePath, [`--remote-debugging-port=${GEMINI_DEBUG_PORT}`, preset.url], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  }).unref();

  for (let i = 0; i < 8; i++) {
    await sleep(450);
    found = await findSiteTab(preset, true);
    if (found) return { ...found, browserName: browser.name, tier: 2 };
  }

  // Tier 3: dedicated profile under same default browser
  const profileDir = path.join(dataDir, 'gemini-web-profile');
  if (!fs.existsSync(profileDir)) fs.mkdirSync(profileDir, { recursive: true });
  if (onTool) onTool(`正在用 ${browser.name} 独立窗口打开 ${preset.name}...`);
  spawn(
    browser.exePath,
    [
      `--remote-debugging-port=${GEMINI_DEBUG_PORT}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      preset.url,
    ],
    { detached: true, stdio: 'ignore', windowsHide: false }
  ).unref();

  for (let i = 0; i < 22; i++) {
    await sleep(450);
    found = await findSiteTab(preset, true);
    if (found) return { ...found, browserName: browser.name, tier: 3 };
  }
  throw new Error(`默认浏览器（${browser.name}）${preset.name} 桥接端口 (${GEMINI_DEBUG_PORT}) 启动超时，请重试一次。`);
}

async function attachFilesViaCdp(cdp, attachments) {
  const files = (Array.isArray(attachments) ? attachments : [])
    .map((a) => (typeof a === 'string' ? a : a && a.absPath))
    .filter((p) => p && fs.existsSync(p));
  if (!files.length) return false;
  try {
    await cdp.call('DOM.enable');
    const doc = await cdp.call('DOM.getDocument', { depth: -1 });
    const rootId = doc && doc.root && doc.root.nodeId;
    if (!rootId) return false;
    const q = await cdp.call('DOM.querySelector', { nodeId: rootId, selector: 'input[type="file"]' });
    if (q && q.nodeId) {
      await cdp.call('DOM.setFileInputFiles', { nodeId: q.nodeId, files });
      await sleep(500);
      return true;
    }
  } catch (_e) {}
  return false;
}

function buildExtractJs(preset, promptSnippet = '') {
  if (preset.customExtract === 'muse-visual-bottom') {
    return `
      const logEl = document.querySelector('[role="log"]') || document.body;
      const logRect = logEl.getBoundingClientRect();
      const rawPrompt = ${JSON.stringify(String(promptSnippet || '').slice(0, 60))};
      const cleanMuseText = (t) => String(t || '').trim().replace(/^(助手消息：|Assistant message:\\s*)/i, '').trim();
      const assistantItems = [];
      for (const el of logEl.querySelectorAll('div.ur-sm')) {
        const t = cleanMuseText(el.innerText || el.textContent);
        if (!t || t.length < 1) continue;
        if (/^(用户消息：|User message:)/i.test((el.textContent || '').trim())) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 16 || r.height < 12) continue;
        // Skip right-aligned user bubbles
        if (logRect.width > 200 && r.left > logRect.left + logRect.width * 0.48) continue;
        if (rawPrompt && t === rawPrompt.trim()) continue;
        assistantItems.push({ bottom: r.bottom, top: r.top, text: t });
      }
      // Fallback to sr-only only if no visual ur-sm bubbles rendered
      if (assistantItems.length === 0) {
        for (const el of logEl.querySelectorAll('span.sr-only')) {
          const raw = (el.textContent || '').trim();
          if (!/^(助手消息：|Assistant message:)/i.test(raw)) continue;
          const r = (el.parentElement || el).getBoundingClientRect();
          assistantItems.push({ bottom: r.bottom, top: r.top, text: cleanMuseText(raw) });
        }
      }
      // Sort by visual bottom ascending so the newest bottommost message is ALWAYS last!
      assistantItems.sort((a, b) => a.bottom - b.bottom);
      const nodes = assistantItems;
      const readText = (item) => (item ? item.text : '');
    `;
  }
  return `
    const nodes = [...document.querySelectorAll(${JSON.stringify(preset.respSel)})];
    const readText = (el) => el ? (el.innerText || '').trim() : '';
  `;
}

async function runWebChatTurn({ dataDir, cwd, agentId, browserRegistry, webSite, webUrl, agentName, promptText, attachments, onChunk, onTool, signal }) {
  const preset = resolveWebSitePreset(webSite, webUrl, agentName);
  const reg = browserRegistry || new BrowserRegistry(dataDir);
  const { port, tab, justOpened, browser } = await reg.ensureTabForUrl(
    agentId || webSite || 'web',
    preset.url,
    preset.urlPattern,
    onTool
  );
  const browserName = (browser && browser.name) || '默认浏览器';
  const cdp = await cdpClient(tab.webSocketDebuggerUrl);
  try {
    await cdp.call('Runtime.enable');
    try {
      await cdp.call('Emulation.setFocusEmulationEnabled', { enabled: true });
    } catch (_e) {}
    if (justOpened) {
      await sleep(3200);
    }

    const extractNodesJs = buildExtractJs(preset, promptText);
    const imgContainerSel = preset.customExtract === 'muse-visual-bottom' ? '[role="log"]' : preset.respSel;
    const mediaSaveDir = cwd || dataDir;
    await enableTabDownloadDir(cdp, mediaSaveDir);
    const seenImgs = await snapshotImageSrcs(cdp, imgContainerSel);

    const evalJs = async (expression, userGesture = false) => {
      const res = await cdp.call('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture,
      });
      if (res && res.exceptionDetails) {
        const msg =
          (res.exceptionDetails.exception && res.exceptionDetails.exception.description) ||
          res.exceptionDetails.text ||
          'eval_exception';
        return { __evalError: String(msg) };
      }
      return res?.result?.value;
    };

    // Smart hydration poll (up to 10s) so hidden/minimized Chromium windows don't falsely report logged out
    let state = null;
    const pollStart = Date.now();
    const maxWaitMs = 10000;
    while (Date.now() - pollStart < maxWaitMs) {
      state = await evalJs(`(() => {
        const url = location.href || '';
        const pickEditor = () => {
          const els = [...document.querySelectorAll(${JSON.stringify(preset.editorSel)})];
          return els.find(e => e.offsetParent !== null && e.getBoundingClientRect().width > 40) || null;
        };
        ${extractNodesJs}
        const last = nodes.length ? nodes[nodes.length - 1] : null;
        return {
          url,
          hasEditor: Boolean(pickEditor()),
          respCount: nodes.length,
          lastRespText: readText(last),
        };
      })()`);

      if (state && state.__evalError) {
        throw new Error(`检查 ${preset.name} 网页状态失败：${state.__evalError}`);
      }
      if (state && (state.hasEditor || preset.loginPattern.test(state.url || ''))) {
        break;
      }
      await sleep(500);
    }

    if (!state || preset.loginPattern.test(state.url || '') || !state.hasEditor) {
      await reg.setBrowserWindowVisible(port, true, tab.id).catch(() => {});
      return {
        text: `检测到你的 ${browserName} 尚未登录 ${preset.name}（或页面加载较慢），已自动弹出浏览器窗口（${preset.url}）。确认登录并看到输入框后再发消息即可正常对话。`,
      };
    }

    const prevCount = state.respCount || 0;
    const prevLastText = state.lastRespText || '';
    if (attachments && attachments.length) {
      await attachFilesViaCdp(cdp, attachments);
    }
    if (onTool) onTool(`正在向 ${preset.name} 网页发送指令...`);

    const focused = await evalJs(`(() => {
      const els = [...document.querySelectorAll(${JSON.stringify(preset.editorSel)})];
      const editor = els.find(e => e.offsetParent !== null && e.getBoundingClientRect().width > 40);
      if (!editor) return { ok: false };
      editor.click();
      editor.focus();
      if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
        editor.select();
      } else {
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(editor);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
      return { ok: true };
    })()`);

    if (!focused || focused.__evalError || !focused.ok) {
      throw new Error(`未能聚焦 ${preset.name} 网页输入框，请确认页面加载完成且已登录。`);
    }

    await cdp.call('Input.insertText', { text: String(promptText) });
    await sleep(220);

    const checkSubmitted = async () => {
      const st = await evalJs(`(() => {
        const els = [...document.querySelectorAll(${JSON.stringify(preset.editorSel)})];
        const editor = els.find(e => e.offsetParent !== null && e.getBoundingClientRect().width > 40);
        const edText = editor ? (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT' ? editor.value : (editor.innerText || editor.textContent || '')).trim() : '';
        ${extractNodesJs}
        const last = nodes.length ? nodes[nodes.length - 1] : null;
        const stop = Boolean(document.querySelector(${JSON.stringify(preset.stopSel)}));
        return {
          edEmpty: edText.length === 0,
          respCount: nodes.length,
          lastText: readText(last),
          stop,
        };
      })()`);
      if (!st || st.__evalError) return false;
      return st.edEmpty || st.respCount > prevCount || (st.lastText && st.lastText !== prevLastText) || st.stop;
    };

    // Method A: userGesture click
    await sleep(250);
    await evalJs(`(() => {
      const els = [...document.querySelectorAll(${JSON.stringify(preset.sendSel)})];
      const btn = els.find(b => b.offsetParent !== null && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
      if (btn) { btn.click(); return true; }
      return false;
    })()`, true);
    await sleep(700);
    let submitted = await checkSubmitted();

    // Method B: CDP Enter
    if (!submitted) {
      await cdp.call('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
      await cdp.call('Input.dispatchKeyEvent', {
        type: 'char',
        key: 'Enter',
        code: 'Enter',
        text: '\r',
        unmodifiedText: '\r',
      });
      await cdp.call('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
      await sleep(700);
      submitted = await checkSubmitted();
    }

    // Method C: bringToFront + trusted CDP click
    if (!submitted) {
      try {
        await cdp.call('Page.bringToFront');
      } catch (_e) {}
      await sleep(250);
      const btnInfo = await evalJs(`(() => {
        const els = [...document.querySelectorAll(${JSON.stringify(preset.sendSel)})];
        const btn = els.find(b => b.offsetParent !== null && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`, true);
      if (btnInfo && btnInfo.x > 0 && btnInfo.y > 0) {
        await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: btnInfo.x, y: btnInfo.y });
        await cdp.call('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: btnInfo.x,
          y: btnInfo.y,
          button: 'left',
          clickCount: 1,
        });
        await cdp.call('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: btnInfo.x,
          y: btnInfo.y,
          button: 'left',
          clickCount: 1,
        });
      }
      await sleep(700);
      submitted = await checkSubmitted();
    }

    if (!submitted) {
      throw new Error(`消息已填入 ${preset.name} 输入框，但未找到可用的发送按钮。请切到浏览器里的 ${preset.name} 标签页确认无弹窗遮挡后重试。`);
    }

    if (onTool) onTool(`等待 ${preset.name} 网页回复...`);
    let lastText = '';
    let stableTicks = 0;
    const start = Date.now();

    while (Date.now() - start < 120000) {
      if (signal && signal.aborted) {
        return { text: lastText || '[已手动停止]' };
      }
      await sleep(600);
      const poll = await evalJs(`(() => {
        ${extractNodesJs}
        const stopBtn = document.querySelector(${JSON.stringify(preset.stopSel)});
        const last = nodes.length ? nodes[nodes.length - 1] : null;
        return {
          count: nodes.length,
          generating: Boolean(stopBtn),
          text: readText(last),
        };
      })()`);
      if (!poll || poll.__evalError) continue;
      const isNew = (poll.count > prevCount && poll.text) || (poll.text && poll.text !== prevLastText);
      if (isNew) {
        if (poll.text !== lastText) {
          lastText = poll.text;
          stableTicks = 0;
          if (onChunk) onChunk('', lastText);
        } else {
          stableTicks += 1;
        }
        if (!poll.generating && stableTicks >= 3) {
          const savedImages = await captureResponseImages(cdp, {
            containerSelector: imgContainerSel,
            saveDir: mediaSaveDir,
            prefix: preset.customExtract === 'muse-visual-bottom' ? 'muse' : String(webSite || 'web'),
            seenSrcs: seenImgs,
          });
          return {
            text: savedImages.length
              ? `${lastText}\n\n（已自动保存 ${savedImages.length} 张生成图片至 \`web-outputs/\` 目录）`
              : lastText,
            savedImages,
            touchedFiles: savedImages.map((s) => s.relPath),
          };
        }
      }
    }

    return {
      text: lastText || `等待 ${preset.name} 网页回复超时，请查看浏览器标签页确认是否需要登录或人机验证。`,
    };
  } finally {
    cdp.close();
  }
}

module.exports = { runWebChatTurn, WEB_SITE_PRESETS, resolveWebSitePreset, buildExtractJs };
