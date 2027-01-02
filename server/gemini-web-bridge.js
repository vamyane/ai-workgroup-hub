'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');
const { enableTabDownloadDir, snapshotImageSrcs, captureResponseImages } = require('./web-media-saver');
const { BrowserRegistry } = require('./browser-registry');

const GEMINI_DEBUG_PORT = 9229;
const FALLBACK_PORTS = [9333, 9222, 9229, 9223];
const GEMINI_URL = 'https://gemini.google.com/app';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getJson(url, timeoutMs = 1500, method = 'GET') {
  return new Promise((resolve) => {
    const req = http.request(url, { method }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d.toString('utf8')));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (_e) {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

function friendlyBrowserName(exePath) {
  const base = path.basename(exePath || '').toLowerCase();
  if (base === 'doubao.exe') return '豆包浏览器';
  if (base === 'chrome.exe') return 'Google Chrome';
  if (base === 'msedge.exe') return 'Microsoft Edge';
  if (base === 'brave.exe') return 'Brave';
  if (base === 'vivaldi.exe') return 'Vivaldi';
  if (base === 'chromium.exe') return 'Chromium';
  if (base === 'arc.exe') return 'Arc';
  if (base === '360chrome.exe' || base === '360chromex.exe') return '360 极速浏览器';
  if (base === 'qqbrowser.exe') return 'QQ 浏览器';
  return path.basename(exePath || '默认浏览器', path.extname(exePath || ''));
}

function isChromiumExe(exePath) {
  const base = path.basename(exePath || '').toLowerCase();
  if (!base) return false;
  if (/firefox|librewolf|waterfox|safari|iexplore/.test(base)) return false;
  return true;
}

function findFallbackChromium() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  const hit = candidates.find((p) => p && fs.existsSync(p));
  if (!hit) return null;
  return {
    exePath: hit,
    name: friendlyBrowserName(hit),
    processName: path.basename(hit),
    isDefault: false,
  };
}

function detectDefaultBrowser() {
  if (process.platform === 'win32') {
    const ps = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
$progId = (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice').ProgId
if ($progId) {
  $cmd = (Get-ItemProperty "Registry::HKEY_CLASSES_ROOT\\$progId\\shell\\open\\command").'(default)'
  if ($cmd) { Write-Output $cmd }
}
`;
    try {
      const raw = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 4000,
        windowsHide: true,
      }).trim();
      if (raw) {
        let exePath = '';
        const quoted = raw.match(/^"([^"]+)"/);
        if (quoted && quoted[1]) {
          exePath = quoted[1];
        } else {
          const unquoted = raw.match(/^(.+?\.exe)\b/i);
          if (unquoted && unquoted[1]) exePath = unquoted[1];
        }
        if (exePath && fs.existsSync(exePath) && isChromiumExe(exePath)) {
          return {
            exePath,
            name: friendlyBrowserName(exePath),
            processName: path.basename(exePath),
            isDefault: true,
          };
        }
      }
    } catch (_e) {}
  }
  return findFallbackChromium();
}

let geminiInputQueue = Promise.resolve();
let geminiTurnsInFlight = 0;
function withGeminiInputLock(fn) {
  const next = geminiInputQueue.then(() => fn(), () => fn());
  geminiInputQueue = next.catch(() => {});
  return next;
}

const FIND_SEND_BUTTON_JS = `(() => {
  const candidates = [...document.querySelectorAll('gem-icon-button.send-button button, button.send-button, button[aria-label*="发送"], button[aria-label*="Send" i], button[aria-label*="提交"], button.submit')];
  return candidates.find((b) => {
    if (!b || b.offsetParent === null) return false;
    if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
    const aria = b.getAttribute('aria-label') || '';
    if (/stop|停止|取消/i.test(aria)) return false;
    if (/\\bstop\\b/i.test(String(b.className || ''))) return false;
    const host = typeof b.closest === 'function' ? b.closest('gem-icon-button') : null;
    if (host && /\\bstop\\b/i.test(String(host.className || ''))) return false;
    if (typeof b.querySelector === 'function' && b.querySelector('mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"], [class*="stop-icon"]')) return false;
    return true;
  }) || null;
})()`;

const IS_GENERATING_JS = `(() => {
  const els = document.querySelectorAll('mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"], gem-icon-button.send-button.stop, button[aria-label*="Stop" i], button[aria-label*="停止"], .stop-button, [aria-label*="Generating" i], [aria-label*="正在生成"]');
  for (const el of els) {
    if (el && el.offsetParent !== null) return true;
  }
  return false;
})()`;

const COUNT_RESPONSES_JS = `(() => {
  const mr = document.querySelectorAll('model-response').length;
  return mr > 0 ? mr : document.querySelectorAll('message-content, .model-response-text, .response-content').length;
})()`;

function isSubmissionConfirmed(st, prev = {}) {
  if (!st || st.__evalError) return false;
  const urlChanged = Boolean(
    prev.url && st.url && st.url !== prev.url && /\/app\/[^/?#]+/i.test(st.url)
  );
  return Boolean(
    st.edEmpty ||
    (typeof st.uq === 'number' && st.uq > (prev.uq || 0)) ||
    (typeof st.mr === 'number' && st.mr > (prev.mr || 0)) ||
    urlChanged
  );
}

function cdpClient(wsUrl) {
  return new Promise((resolve, reject) => {
    let settledOpen = false;
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const listeners = new Map();

    const rejectAllPending = (reason) => {
      const err = new Error(reason);
      for (const [, h] of pending) {
        try {
          h.reject(err);
        } catch (_e) {}
      }
      pending.clear();
    };

    const openTimer = setTimeout(() => {
      if (settledOpen) return;
      settledOpen = true;
      try {
        ws.close();
      } catch (_e) {}
      reject(new Error('连接 Gemini 浏览器调试通道超时'));
    }, 10000);

    ws.addEventListener('open', () => {
      if (settledOpen) return;
      settledOpen = true;
      clearTimeout(openTimer);
      resolve({
        call(method, params = {}, timeoutMs = 30000) {
          return new Promise((res, rej) => {
            const id = nextId++;
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP 调用超时: ${method}`));
            }, timeoutMs);
            pending.set(id, {
              resolve: (v) => {
                clearTimeout(timer);
                res(v);
              },
              reject: (e) => {
                clearTimeout(timer);
                rej(e);
              },
            });
            try {
              ws.send(JSON.stringify({ id, method, params }));
            } catch (sendErr) {
              clearTimeout(timer);
              pending.delete(id);
              rej(sendErr);
            }
          });
        },
        on(method, fn) {
          if (!method || typeof fn !== 'function') return;
          let set = listeners.get(method);
          if (!set) {
            set = new Set();
            listeners.set(method, set);
          }
          set.add(fn);
        },
        off(method, fn) {
          const set = listeners.get(method);
          if (!set) return;
          set.delete(fn);
          if (set.size === 0) listeners.delete(method);
        },
        close() {
          listeners.clear();
          try {
            ws.close();
          } catch (_e) {}
          rejectAllPending('浏览器调试连接已关闭');
        },
      });
    });

    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && pending.has(msg.id)) {
          const h = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) h.reject(new Error(msg.error.message || 'CDP error'));
          else h.resolve(msg.result);
        } else if (!msg.id && msg.method) {
          const set = listeners.get(msg.method);
          if (set && set.size > 0) {
            for (const fn of [...set]) {
              try {
                fn(msg.params);
              } catch (_cbErr) {}
            }
          }
        }
      } catch (_e) {}
    });

    ws.addEventListener('close', () => {
      clearTimeout(openTimer);
      rejectAllPending('浏览器调试连接已断开');
    });

    ws.addEventListener('error', () => {
      clearTimeout(openTimer);
      rejectAllPending('无法连接 Gemini 浏览器调试通道');
      if (!settledOpen) {
        settledOpen = true;
        reject(new Error('无法连接 Gemini 浏览器调试通道'));
      }
    });
  });
}

async function switchGeminiModeAndModel(cdp, evalJs, webMode, modelName, thinkingLevel) {
  if (webMode === 'chat' || webMode === 'task') {
    const labelRe = webMode === 'task' ? /^(任务|Tasks?)$/i : /^(对话|Chat)$/i;
    await evalJs(`(() => {
      const btn = [...document.querySelectorAll('button')].find(b => b.offsetParent !== null && ${labelRe.toString()}.test((b.innerText || '').trim()));
      if (btn) { btn.click(); return true; }
      return false;
    })()`, true);
    await sleep(260);
  }
  const openPicker = async () => {
    return evalJs(`(() => {
      const picker = document.querySelector('button[aria-label*="模式选择器"], button[aria-label*="mode picker" i], button[aria-label*="model" i]');
      if (!picker || picker.offsetParent === null) return { ok: false };
      picker.click();
      return { ok: true, label: (picker.innerText || '').trim() };
    })()`, true);
  };
  const closeMenus = async () => {
    await evalJs(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      document.body.click();
    })()`, true);
    await sleep(160);
  };

  if (modelName) {
    const curLabel = await evalJs(`(() => {
      const picker = document.querySelector('button[aria-label*="模式选择器"], button[aria-label*="mode picker" i], button[aria-label*="model" i]');
      return picker ? (picker.innerText || '').trim().toLowerCase() : '';
    })()`, true);
    if (curLabel !== String(modelName).toLowerCase()) {
      const opened = await openPicker();
      if (opened && opened.ok) {
        await sleep(340);
        await evalJs(`(() => {
          const target = ${JSON.stringify(String(modelName).toLowerCase())};
          const items = [...document.querySelectorAll('[role="menuitemradio"], [role="menuitem"], [role="option"], mat-option, .mat-mdc-menu-item')];
          const visible = items.filter(el => {
            if (el.offsetParent === null) return false;
            if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
            const hasLock = [...el.querySelectorAll('mat-icon, svg, [data-mat-icon-name], [fonticon]')].some(i => {
              const name = (i.getAttribute('data-mat-icon-name') || i.getAttribute('fonticon') || i.textContent || '').trim().toLowerCase();
              return name === 'lock' || name === 'lock_outline' || name === 'encrypted';
            });
            return !hasLock && (el.innerText || '').trim();
          });
          const hit = visible.find(el => {
            const lines = (el.innerText || '').split(/\\r?\\n/).map(s => s.trim().toLowerCase()).filter(Boolean);
            return lines.some(l => l === target) || lines.join(' ').includes(target);
          });
          if (hit) { hit.click(); return true; }
          return false;
        })()`, true);
        await sleep(240);
        await closeMenus();
      }
    }
  }

  // Only Chat mode supports thinking levels (Low / Medium / High) on Gemini Web
  if (webMode !== 'task' && thinkingLevel && ['low', 'medium', 'high'].includes(thinkingLevel)) {
    const labelMap = { low: ['低', 'low'], medium: ['中', 'medium'], high: ['高', 'high'] };
    const want = labelMap[thinkingLevel];
    const opened = await openPicker();
    if (opened && opened.ok) {
      await sleep(320);
      const subOpened = await evalJs(`(() => {
        const items = [...document.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')].filter(el => el.offsetParent !== null);
        const t = items.find(el => /思考等级|Thinking/i.test((el.innerText || '').trim()));
        if (!t) return false;
        t.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        t.click();
        return true;
      })()`, true);
      if (subOpened) {
        await sleep(380);
        await evalJs(`(() => {
          const want = ${JSON.stringify(want)};
          const panels = [...document.querySelectorAll('[role="menu"], .mat-mdc-menu-panel')].filter(el => el.offsetParent !== null);
          const subPanel = panels.length > 0 ? panels[panels.length - 1] : document;
          const items = [...subPanel.querySelectorAll('[role="menuitemradio"], [role="menuitem"]')].filter(el => el.offsetParent !== null);
          const hit = items.find(el => {
            const firstLine = ((el.innerText || '').split(/\\r?\\n/)[0] || '').trim().toLowerCase();
            return want.includes(firstLine);
          });
          if (hit && hit.getAttribute('aria-checked') !== 'true') {
            hit.click();
            return true;
          }
          return false;
        })()`, true);
        await sleep(200);
      }
      await closeMenus();
    }
  }
}

/**
 * Passive probe: reads unlocked model options, current Chat/Task mode, and 3-tier thinking level
 * directly from an already-open Gemini web tab via CDP.
 * Filters out locked models (e.g., Carbon with lock icon on Pro accounts).
 */
async function probeGeminiWebCapabilities(opts = {}) {
  if (geminiTurnsInFlight > 0) {
    return {
      models: [{ id: '', name: '跟随网页当前模型' }],
      webModes: [
        { id: 'chat', name: '对话' },
        { id: 'task', name: '任务' },
      ],
      currentWebMode: 'chat',
      efforts: [
        { id: 'low', name: '低（快速）' },
        { id: 'medium', name: '中（适中）' },
        { id: 'high', name: '高（详尽）' },
      ],
      currentModel: '',
      currentEffort: 'medium',
      mode: 'gemini-web',
      liveDetected: false,
      note: 'Gemini 正在生成回复中，暂不探测页面菜单',
    };
  }
  return withGeminiInputLock(() => _probeGeminiWebCapabilitiesInner(opts));
}

async function _probeGeminiWebCapabilitiesInner({ browserRegistry, dataDir } = {}) {
  const baseModels = [{ id: '', name: '跟随网页当前模型' }];
  const webModes = [
    { id: 'chat', name: '对话' },
    { id: 'task', name: '任务' },
  ];
  const defaultEfforts = [
    { id: 'low', name: '低（快速）' },
    { id: 'medium', name: '中（适中）' },
    { id: 'high', name: '高（详尽）' },
  ];

  const portsToCheck = new Set([...FALLBACK_PORTS, 9229, 9230, 9231, 9232, 9233]);
  try {
    const reg = browserRegistry || (dataDir ? new BrowserRegistry(dataDir) : null);
    if (reg && reg.resolveBrowserForAgent) {
      const b = reg.resolveBrowserForAgent('gemini');
      if (b && b.port) portsToCheck.add(Number(b.port));
    }
  } catch (_e) {}

  let targetTab = null;
  for (const port of portsToCheck) {
    const tabs = await getJson(`http://127.0.0.1:${port}/json/list`, 900);
    if (!Array.isArray(tabs)) continue;
    const hit = tabs.find((t) => t.type === 'page' && /gemini\.google\.com/i.test(t.url || '') && t.webSocketDebuggerUrl);
    if (hit) {
      targetTab = hit;
      break;
    }
  }

  if (!targetTab) {
    return {
      models: baseModels,
      webModes,
      currentWebMode: 'chat',
      efforts: defaultEfforts,
      currentModel: '',
      currentEffort: 'medium',
      mode: 'gemini-web',
      liveDetected: false,
      note: '打开 Gemini 网页标签后可自动读取已解锁模型与思考等级',
    };
  }

  let cdp = null;
  try {
    cdp = await cdpClient(targetTab.webSocketDebuggerUrl);
    await cdp.call('Runtime.enable', {}, 4000);
    const evalJs = async (expression, userGesture = false) => {
      const res = await cdp.call(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true, userGesture },
        6000
      );
      return res && res.result ? res.result.value : undefined;
    };

    // Detect active web mode (对话 vs 任务)
    const detectedWebMode = await evalJs(`(() => {
      const btns = [...document.querySelectorAll('button')].filter(b => b.offsetParent !== null);
      const taskBtn = btns.find(b => /^(任务|Tasks?)$/i.test((b.innerText || '').trim()));
      const chatBtn = btns.find(b => /^(对话|Chat)$/i.test((b.innerText || '').trim()));
      const isSelected = (el) => el && (el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-selected') === 'true' || /selected|active/i.test((el.className || '').toString()));
      if (isSelected(taskBtn) && !isSelected(chatBtn)) return 'task';
      return 'chat';
    })()`, false);

    const opened = await evalJs(`(() => {
      const picker = document.querySelector('button[aria-label*="模式选择器"], button[aria-label*="mode picker" i], button[aria-label*="model" i]');
      if (!picker || picker.offsetParent === null) return { found: false };
      const label = (picker.innerText || '').trim();
      picker.click();
      return { found: true, label };
    })()`, true);

    if (!opened || !opened.found) {
      return {
        models: baseModels,
        webModes,
        currentWebMode: detectedWebMode || 'chat',
        efforts: detectedWebMode === 'task' ? [] : defaultEfforts,
        currentModel: '',
        currentEffort: 'medium',
        mode: 'gemini-web',
        liveDetected: false,
      };
    }

    await sleep(360);
    const rawItems = await evalJs(`(() => {
      const items = [...document.querySelectorAll('[role="menuitemradio"], [role="option"], mat-option')];
      return items
        .filter(el => el.offsetParent !== null)
        .map(el => {
          const disabled = el.disabled || el.getAttribute('aria-disabled') === 'true';
          const locked = [...el.querySelectorAll('mat-icon, svg, [data-mat-icon-name], [fonticon]')].some(i => {
            const name = (i.getAttribute('data-mat-icon-name') || i.getAttribute('fonticon') || i.textContent || '').trim().toLowerCase();
            return name === 'lock' || name === 'lock_outline' || name === 'encrypted';
          });
          return {
            text: (el.innerText || '').trim(),
            checked: el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true',
            locked: Boolean(locked || disabled),
          };
        })
        .filter(x => x.text && !/^思考等级$/.test(x.text));
    })()`, true);

    // Probe 3-tier thinking level submenu if present
    let thinkingResult = { supported: false, items: [] };
    const openedThink = await evalJs(`(() => {
      const items = [...document.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')].filter(el => el.offsetParent !== null);
      const t = items.find(el => /思考等级|Thinking/i.test((el.innerText || '').trim()));
      if (!t) return false;
      t.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      t.click();
      return true;
    })()`, true);

    if (openedThink) {
      await sleep(380);
      const subItems = await evalJs(`(() => {
        const panels = [...document.querySelectorAll('[role="menu"], .mat-mdc-menu-panel')].filter(el => el.offsetParent !== null);
        const sub = panels.length > 0 ? panels[panels.length - 1] : null;
        if (!sub) return [];
        return [...sub.querySelectorAll('[role="menuitemradio"], [role="menuitem"]')]
          .filter(el => el.offsetParent !== null)
          .map(el => ({
            text: (el.innerText || '').trim(),
            checked: el.getAttribute('aria-checked') === 'true',
          }))
          .filter(x => x.text);
      })()`, true);
      if (Array.isArray(subItems) && subItems.length > 0) {
        thinkingResult = { supported: true, items: subItems };
      }
    }

    // Close all menus cleanly
    await evalJs(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      document.body.click();
    })()`, true);

    const parsed = [...baseModels];
    const seen = new Set(['']);
    let currentModel = '';

    for (const item of Array.isArray(rawItems) ? rawItems : []) {
      if (item.locked) continue; // Skip locked models (e.g., Carbon on Pro accounts)
      const lines = String(item.text || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (lines.length === 0) continue;

      let id = lines[0];
      let name = lines[0];
      if (lines.length >= 2) {
        const l1 = lines[0];
        const l2 = lines[1];
        if (l2.length <= 24 && /^[a-z0-9 .+-]+$/i.test(l2)) {
          id = l2;
          name = `${l2}（${l1}）`;
        } else {
          id = l1;
          name = l1;
        }
      }
      if (!seen.has(id)) {
        seen.add(id);
        parsed.push({ id, name });
      }
      if (item.checked) currentModel = id;
    }

    if (!currentModel && opened.label && seen.has(opened.label)) {
      currentModel = opened.label;
    }

    // Map live thinking levels
    const parsedEfforts = [];
    let currentEffort = '';
    if (thinkingResult.supported) {
      for (const ti of thinkingResult.items) {
        const lines = String(ti.text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        const head = (lines[0] || '').toLowerCase();
        const desc = lines[1] || '';
        let tid = head;
        if (head === '低' || head === 'low') tid = 'low';
        else if (head === '中' || head === 'medium') tid = 'medium';
        else if (head === '高' || head === 'high') tid = 'high';
        else continue;
        parsedEfforts.push({ id: tid, name: desc ? `${lines[0]}（${desc}）` : lines[0] });
        if (ti.checked) currentEffort = tid;
      }
    }

    const finalEfforts = parsedEfforts.length > 0 ? parsedEfforts : defaultEfforts;

    return {
      models: parsed,
      webModes,
      currentWebMode: detectedWebMode || 'chat',
      efforts: finalEfforts,
      currentModel,
      currentEffort: currentEffort || finalEfforts[0].id,
      mode: 'gemini-web',
      liveDetected: parsed.length > 1,
    };
  } catch (_e) {
    return {
      models: baseModels,
      webModes,
      currentWebMode: 'chat',
      efforts: defaultEfforts,
      currentModel: '',
      currentEffort: 'medium',
      mode: 'gemini-web',
      liveDetected: false,
    };
  } finally {
    if (cdp) cdp.close();
  }
}

async function runGeminiWebTurn(opts) {
  if (opts && opts.signal && opts.signal.aborted) {
    return { text: '[已手动停止]' };
  }
  geminiTurnsInFlight += 1;
  try {
    const ctx = await withGeminiInputLock(() => _prepareAndSubmitGeminiTurn(opts));
    if (ctx && ctx.aborted) {
      return { text: '[已手动停止]' };
    }
    return await _pollGeminiWebResponse(ctx, opts);
  } finally {
    geminiTurnsInFlight = Math.max(0, geminiTurnsInFlight - 1);
  }
}

async function attachFilesToGeminiWeb(cdp, evalJs, attachFiles, onTool) {
  if (!Array.isArray(attachFiles) || attachFiles.length === 0) return { uploaded: false, count: 0 };
  if (onTool) onTool(`正在向 Gemini 网页上传 ${attachFiles.length} 个附件...`);

  const fileNames = attachFiles.map((p) => path.basename(String(p)));
  const hasZip = attachFiles.some((p) => /\.zip$/i.test(String(p)));

  const inspectComposerUploadState = async () => {
    const res = await evalJs(`(() => {
      const names = ${JSON.stringify(fileNames)};
      const composer =
        document.querySelector('input-container, .input-area-container, .input-area, form') || document.body;
      const chipEls = composer.querySelectorAll(
        'uploader-file-preview, file-preview, [data-test-id*="file-preview"], .file-preview-container, button[aria-label*="Remove file" i], button[aria-label*="移除文件"], button[aria-label*="删除文件"], .attachment-preview, xap-file-preview'
      );
      const compText = (composer.innerText || '').toLowerCase();
      let nameMatches = 0;
      for (const n of names) {
        const stem = n.toLowerCase();
        const shortStem = stem.length > 12 ? stem.slice(0, 12) : stem;
        if (shortStem && compText.includes(shortStem)) nameMatches += 1;
      }
      const uploading = Boolean(
        composer.querySelector('mat-progress-bar, [role="progressbar"], .uploading, .upload-progress')
      );
      let toastError = '';
      const alertEls = document.querySelectorAll('mat-snack-bar-container, [role="alert"], .mat-mdc-snack-bar-label');
      const errRe = /不支持|无法上传|不能上传|超过|unsupported|can't upload|cannot upload|failed to upload|not supported|too large/i;
      for (const el of alertEls) {
        const t = (el.innerText || el.textContent || '').trim();
        if (t && errRe.test(t)) {
          toastError = t.slice(0, 200);
          break;
        }
      }
      return {
        chipCount: Math.max(chipEls.length, nameMatches),
        uploading,
        toastError,
      };
    })()`);
    if (!res || res.__evalError) return { chipCount: 0, uploading: false, toastError: '' };
    return res;
  };

  const beforeState = await inspectComposerUploadState();
  const beforeChips = beforeState.chipCount || 0;
  let injectedVia = '';

  // Attempt A: Direct DOM.setFileInputFiles with shadow DOM piercing
  try {
    await cdp.call('DOM.enable');
    const doc = await cdp.call('DOM.getDocument', { depth: -1, pierce: true });
    const rootId = doc && doc.root && doc.root.nodeId;
    if (rootId) {
      const q = await cdp.call('DOM.querySelectorAll', { nodeId: rootId, selector: 'input[type="file"]' });
      const nodeIds = (q && Array.isArray(q.nodeIds) && q.nodeIds) || [];
      if (nodeIds.length > 0) {
        await cdp.call('DOM.setFileInputFiles', { nodeId: nodeIds[nodeIds.length - 1], files: attachFiles });
        injectedVia = 'direct';
        await sleep(1200);
      }
    }
  } catch (_e) {}

  let state = await inspectComposerUploadState();
  if (state.toastError) {
    throw new Error(
      `Gemini 网页拒绝了附件上传：${state.toastError}${hasZip ? '（提示：Gemini 网页端部分账号不支持直接上传 .zip，建议解压或转为文本/文档后重试）' : ''}`
    );
  }

  // Attempt B: Trigger composer-scoped upload button & intercept file chooser via CDP
  if ((state.chipCount || 0) <= beforeChips) {
    let chooserHandler = null;
    let interceptEnabled = false;
    try {
      await cdp.call('Page.enable');
      await cdp.call('Page.setInterceptFileChooserDialog', { enabled: true });
      interceptEnabled = true;

      let resolveChooser = null;
      const chooserPromise = new Promise((resolve) => {
        resolveChooser = resolve;
      });
      chooserHandler = (params) => {
        if (resolveChooser) {
          const r = resolveChooser;
          resolveChooser = null;
          r(params || null);
        }
      };
      if (typeof cdp.on === 'function') {
        cdp.on('Page.fileChooserOpened', chooserHandler);
      }

      const clickedTrigger = await evalJs(`(() => {
        const composerSelector = '.input-area-container, input-container, .input-area, .input-buttons-wrapper-bottom, uploader';
        const isVisible = (el) => el && el.offsetParent !== null && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
        const explicitSelectors = [
          'uploader button',
          'button.upload-card-button',
          'button[aria-label*="打开上传文件菜单"]',
          'button[aria-label*="Open upload file menu" i]',
          'button[aria-label*="上传文件"]',
          'button[aria-label*="Upload files" i]',
          'button[aria-label*="添加文件"]',
          'button[aria-label*="Add files" i]',
        ];
        for (const sel of explicitSelectors) {
          const btns = [...document.querySelectorAll(sel)].filter((b) => isVisible(b) && b.closest(composerSelector));
          if (btns.length > 0) {
            btns[btns.length - 1].click();
            return { ok: true, how: sel };
          }
        }
        const addIconBtns = [...document.querySelectorAll('button')].filter((b) => {
          if (!isVisible(b)) return false;
          if (!b.closest(composerSelector)) return false;
          return Boolean(b.querySelector('mat-icon[fonticon="add"], mat-icon[data-mat-icon-name="add"]'));
        });
        if (addIconBtns.length > 0) {
          addIconBtns[addIconBtns.length - 1].click();
          return { ok: true, how: 'composer-add-icon' };
        }
        return { ok: false };
      })()`, true, false, false);

      if (clickedTrigger && clickedTrigger.ok) {
        let chooserParams = await Promise.race([chooserPromise, sleep(1000).then(() => '__timeout__')]);
        if (chooserParams === '__timeout__') {
          await evalJs(`(() => {
            const containers = document.querySelectorAll('.cdk-overlay-container, [role="menu"]');
            const re = /^(上传文件|从计算机上传|Upload files?|Upload from computer)/i;
            for (const c of containers) {
              const items = [...c.querySelectorAll('button, [role="menuitem"], mat-list-item, div[tabindex]')];
              const hit = items.find((el) => {
                if (el.offsetParent === null) return false;
                const txt = (el.innerText || el.textContent || '').trim();
                return re.test(txt);
              });
              if (hit) {
                hit.click();
                return true;
              }
            }
            return false;
          })()`, true, false, false);
          chooserParams = await Promise.race([chooserPromise, sleep(3500).then(() => null)]);
        }

        if (chooserParams && chooserParams.backendNodeId) {
          await cdp.call('DOM.setFileInputFiles', {
            backendNodeId: chooserParams.backendNodeId,
            files: attachFiles,
          });
          injectedVia = 'chooser';
          await sleep(800);
        }
      }
    } catch (_e) {
    } finally {
      if (chooserHandler && typeof cdp.off === 'function') {
        cdp.off('Page.fileChooserOpened', chooserHandler);
      }
      if (interceptEnabled) {
        try {
          await cdp.call('Page.setInterceptFileChooserDialog', { enabled: false });
        } catch (_e) {}
      }
    }
  }

  // Wait up to 25s for upload confirmation (chip present & not uploading)
  const waitStart = Date.now();
  while (Date.now() - waitStart < 25000) {
    state = await inspectComposerUploadState();
    if (state.toastError) {
      throw new Error(
        `Gemini 网页拒绝了附件上传：${state.toastError}${hasZip ? '（提示：Gemini 网页端部分账号不支持直接上传 .zip，建议解压或转为文本/文档后重试）' : ''}`
      );
    }
    if ((state.chipCount || 0) > beforeChips && !state.uploading) {
      return { uploaded: true, count: attachFiles.length, via: injectedVia || 'confirmed' };
    }
    await sleep(500);
  }

  if (!injectedVia && (state.chipCount || 0) <= beforeChips) {
    throw new Error(
      `未能将附件自动上传到 Gemini 网页（可能该格式不被网页端支持或页面控件未就绪），已取消发送，请检查 Gemini 窗口后重试。${hasZip ? '（若为 .zip 文件，建议先解压或转为文本后重试）' : ''}`
    );
  }
  return { uploaded: Boolean(injectedVia), count: attachFiles.length, via: injectedVia };
}

async function insertTextIntoGeminiEditor(cdp, evalJs, promptText) {
  const str = String(promptText || '');
  if (!str) return { ok: false, method: 'empty' };

  const readEditorLen = async () => {
    const len = await evalJs(
      `(() => {
        const editor = document.querySelector('rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea');
        if (!editor) return 0;
        const val = editor.tagName === 'TEXTAREA' ? editor.value : (editor.innerText || editor.textContent || '');
        return val.trim().length;
      })()`,
      false,
      false,
      true,
      6000
    );
    return typeof len === 'number' && !Number.isNaN(len) ? len : 0;
  };

  // Tier 1: Atomic text-only ClipboardEvent('paste') — bypasses TrustedHTML CSP and avoids Quill O(N^2) hangs
  const pasteRes = await evalJs(
    `(() => {
      const editor = document.querySelector('rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea');
      if (!editor) return false;
      editor.focus();
      const text = ${JSON.stringify(str)};
      if (editor.tagName === 'TEXTAREA') {
        editor.value = text;
        editor.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      }
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
        editor.dispatchEvent(ev);
        return true;
      } catch (_e) {
        return false;
      }
    })()`,
    true,
    false,
    false,
    8000
  );
  if (pasteRes && !pasteRes.__evalError) {
    await sleep(180);
    if ((await readEditorLen()) > 0) {
      return { ok: true, method: 'paste' };
    }
  }

  // Tier 2: document.execCommand('insertText') fallback
  const execRes = await evalJs(
    `(() => {
      const editor = document.querySelector('rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea');
      if (!editor) return false;
      editor.focus();
      if (editor.tagName === 'TEXTAREA') {
        editor.value = ${JSON.stringify(str)};
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(editor);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        document.execCommand('insertText', false, ${JSON.stringify(str)});
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(str)} }));
      }
      return true;
    })()`,
    true,
    false,
    false,
    8000
  );
  if (execRes && !execRes.__evalError) {
    await sleep(180);
    if ((await readEditorLen()) > 0) {
      return { ok: true, method: 'execCommand' };
    }
  }

  // Tier 3: Last-resort chunked CDP Input.insertText (<=400 chars per chunk, 8s timeout)
  for (let i = 0; i < str.length; i += 400) {
    await cdp.call('Input.insertText', { text: str.slice(i, i + 400) }, 8000);
    await sleep(25);
  }
  await sleep(180);
  if ((await readEditorLen()) > 0) {
    return { ok: true, method: 'chunked_cdp' };
  }

  return { ok: false, method: 'none' };
}

async function _prepareAndSubmitGeminiTurn({ convId, dataDir, cwd, browserRegistry, webMode, model, thinkingLevel, attachments, promptText, onTool, signal }) {
  if (signal && signal.aborted) {
    return { aborted: true };
  }
  const reg = browserRegistry || new BrowserRegistry(dataDir);
  const tabKey = convId ? String(convId) : 'default';

  const connectHealthyTab = async (allowRebuild = true) => {
    const info = await reg.ensureTabForUrl(
      'gemini',
      GEMINI_URL,
      /gemini\.google\.com/i,
      onTool,
      { tabKey }
    );
    const conn = await cdpClient(info.tab.webSocketDebuggerUrl);
    try {
      await conn.call('Runtime.enable', {}, 5000);
      await conn.call('Runtime.evaluate', { expression: '1', returnByValue: true }, 5000);
      return { ...info, cdp: conn };
    } catch (pingErr) {
      try { conn.close(); } catch (_e) {}
      if (!allowRebuild) {
        throw new Error(`Gemini 网页标签页无响应，且自动重建后仍失败：${pingErr.message}`);
      }
      if (onTool) onTool('检测到旧 Gemini 标签页无响应，正在自动重建健康标签页...');
      await reg.closeTab(info.port, info.tab.id).catch(() => {});
      reg.releaseConvTab('gemini', tabKey);
      await sleep(400);
      return connectHealthyTab(false);
    }
  };

  const { port, tab, needsNav, justOpened, browser, cdp } = await connectHealthyTab(true);
  const browserName = (browser && browser.name) || '默认浏览器';
  let handoff = false;
  try {
    try {
      await cdp.call('Emulation.setFocusEmulationEnabled', { enabled: true }, 5000);
    } catch (_e) {}
    if (needsNav) {
      await cdp.call('Page.enable', {}, 8000);
      await cdp.call('Page.navigate', { url: GEMINI_URL }, 15000);
      await sleep(2500);
    } else if (justOpened) {
      await sleep(2500);
    }

    const evalJs = async (expression, userGesture = false, awaitPromise = false, idempotent = true, timeoutMs = 15000) => {
      const exec = async () => {
        const res = await cdp.call(
          'Runtime.evaluate',
          {
            expression,
            returnByValue: true,
            awaitPromise,
            userGesture,
          },
          timeoutMs
        );
        if (res && res.exceptionDetails) {
          const msg =
            (res.exceptionDetails.exception && res.exceptionDetails.exception.description) ||
            res.exceptionDetails.text ||
            'eval_exception';
          return { __evalError: String(msg) };
        }
        return res?.result?.value;
      };
      try {
        return await exec();
      } catch (err) {
        if (idempotent && /CDP 调用超时/i.test(String((err && err.message) || ''))) {
          // One-shot wake & retry ONLY for idempotent/read-only evaluations
          try { await cdp.call('Emulation.setFocusEmulationEnabled', { enabled: true }, 8000); } catch (_e) {}
          try { await cdp.call('Page.bringToFront', {}, 8000); } catch (_e) {}
          await sleep(400);
          return await exec();
        }
        throw err;
      }
    };

    const hydrateEditor = async (maxWaitMs = 15000) => {
      let state = null;
      let consecutiveLoginHits = 0;
      let hydrationErrors = 0;
      let reloadedOnce = false;
      const pollStart = Date.now();
      while (Date.now() - pollStart < maxWaitMs) {
        try {
          state = await evalJs(`(() => {
            const url = location.href || '';
            const readyState = document.readyState || '';
            const editor = document.querySelector('rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea');
            const hasSignInLink = [...document.querySelectorAll('a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/signin"], button')].some(el => {
              if (!el.offsetParent) return false;
              const txt = (el.innerText || '').trim();
              return /^(登录|Sign in)$/i.test(txt);
            });
            const hasAccountAvatar = Boolean(document.querySelector('a[aria-label*="Google Account"], a[aria-label*="Google 账号"], button[aria-label*="Google Account"], button[aria-label*="Google 账号"], img[alt*="Profile"]'));
            const onLoginPage = /accounts\\.google\\.com/i.test(url);
            const needsLogin = onLoginPage || (readyState === 'complete' && hasSignInLink && !hasAccountAvatar);
            const count = ${COUNT_RESPONSES_JS};
            const uqCount = document.querySelectorAll('user-query').length;
            const generating = ${IS_GENERATING_JS};
            return { url, readyState, onLoginPage, hasEditor: Boolean(editor), hasAccountAvatar, needsLogin, respCount: count, uqCount, generating };
          })()`);
          hydrationErrors = 0;
        } catch (err) {
          hydrationErrors += 1;
          if (hydrationErrors >= 2 && !reloadedOnce) {
            reloadedOnce = true;
            try {
              await cdp.call('Page.enable', {}, 8000);
              await cdp.call('Page.navigate', { url: GEMINI_URL }, 15000);
              await sleep(2500);
              hydrationErrors = 0;
              continue;
            } catch (_reErr) {}
          }
          if (hydrationErrors >= 3) {
            throw new Error(`Gemini 网页标签页无响应（可能被浏览器冻结），请先重启对应的 Gemini 浏览器窗口后再试：${err.message}`);
          }
          await sleep(600);
          continue;
        }

        if (state && state.__evalError) {
          throw new Error(`检查 Gemini 页面状态失败：${state.__evalError}`);
        }
        if (state && state.hasEditor && !state.needsLogin) {
          break;
        }
        if (state && state.onLoginPage) {
          consecutiveLoginHits = 99;
          break;
        }
        if (state && state.needsLogin) {
          consecutiveLoginHits += 1;
          if (consecutiveLoginHits >= 4) break;
        } else {
          consecutiveLoginHits = 0;
        }
        await sleep(500);
      }
      return { state, consecutiveLoginHits };
    };

    // Smart hydration poll (up to 15s)
    let { state, consecutiveLoginHits } = await hydrateEditor(15000);

    if (!state || state.needsLogin || consecutiveLoginHits >= 4) {
      await reg.setBrowserWindowVisible(port, true, tab.id).catch(() => {});
      throw new Error(
        `检测到你的 ${browserName} 尚未登录 Gemini，已自动弹出登录窗口。请先在该窗口登录一次 Google 账号，看到输入框后再发消息即可正常对话（登录完成后可继续后台隐藏运行）。`
      );
    }

    if (!state.hasEditor) {
      await reg.setBrowserWindowVisible(port, true, tab.id).catch(() => {});
      throw new Error(
        `${browserName} 里的 Gemini 页面加载较慢或需要人机验证，已自动弹出窗口，请确认看到输入框后再重试。`
      );
    }

    // Pre-send busy-page guard: never type/click into a tab that is still actively generating
    if (state.generating) {
      if (onTool) onTool('检测到 Gemini 网页上一轮仍在生成，等待就绪...');
      const busyStart = Date.now();
      let stillBusy = true;
      while (Date.now() - busyStart < 12000) {
        if (signal && signal.aborted) {
          return { aborted: true };
        }
        await sleep(800);
        const gen = await evalJs(IS_GENERATING_JS);
        if (!gen || gen.__evalError) {
          stillBusy = false;
          break;
        }
      }
      if (stillBusy) {
        if (onTool) onTool('上一轮生成未结束，正在打开新 Gemini 对话...');
        await cdp.call('Page.enable', {}, 8000);
        await cdp.call('Page.navigate', { url: GEMINI_URL }, 15000);
        await sleep(2500);
        const re = await hydrateEditor(10000);
        if (!re.state || !re.state.hasEditor || re.state.generating) {
          throw new Error('Gemini 网页上一轮仍在生成且未能切换到新对话，请稍后再试或检查独立窗口。');
        }
        state = re.state;
      }
    }

    const mediaSaveDir = cwd || dataDir;
    await enableTabDownloadDir(cdp, mediaSaveDir);
    const seenImgs = await snapshotImageSrcs(cdp, 'model-response');
    await switchGeminiModeAndModel(cdp, evalJs, webMode, model, thinkingLevel);

    // Attach local images/files via verified CDP upload cascade
    const attachFiles = (Array.isArray(attachments) ? attachments : [])
      .map((a) => (typeof a === 'string' ? a : a && a.absPath))
      .filter((p) => p && fs.existsSync(p));
    if (attachFiles.length) {
      await attachFilesToGeminiWeb(cdp, evalJs, attachFiles, onTool);
    }

    if (signal && signal.aborted) {
      return { aborted: true };
    }
    if (onTool) onTool('正在向 Gemini 网页发送指令...');

    // Snapshot pre-send baseline right before typing
    const baseline = await evalJs(`(() => {
      const nodes = document.querySelectorAll('model-response .markdown, model-response message-content, message-content .markdown, model-response .model-response-text, .response-content, response-container .markdown, [data-test-id*="response"]');
      const last = nodes.length ? nodes[nodes.length - 1] : null;
      return {
        url: location.href || '',
        mr: ${COUNT_RESPONSES_JS},
        uq: document.querySelectorAll('user-query').length,
        lastRespText: last ? (last.innerText || '').trim() : '',
      };
    })()`);
    const prev = {
      url: (baseline && !baseline.__evalError && baseline.url) || state.url || '',
      mr: (baseline && !baseline.__evalError && typeof baseline.mr === 'number') ? baseline.mr : (state.respCount || 0),
      uq: (baseline && !baseline.__evalError && typeof baseline.uq === 'number') ? baseline.uq : (state.uqCount || 0),
      lastRespText: (baseline && !baseline.__evalError && baseline.lastRespText) || '',
    };

    // Step 1: Focus editor & select all existing content (NEVER assign innerHTML — Gemini enforces Trusted Types)
    const focused = await evalJs(`(() => {
      const editor = document.querySelector('rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea');
      if (!editor) return { ok: false, reason: 'no_editor' };
      editor.click();
      editor.focus();
      if (editor.tagName === 'TEXTAREA') {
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
      return { ok: true, isTextarea: editor.tagName === 'TEXTAREA' };
    })()`, false, false, false);

    if (!focused || focused.__evalError || !focused.ok) {
      throw new Error(
        `未能聚焦 Gemini 网页输入框${focused && focused.__evalError ? `：${focused.__evalError}` : '，请确认页面已加载完成。'}`
      );
    }

    // Step 2 & 3: Atomic paste-first insertion (avoids Quill O(N^2) CDP hangs) with zombie-tab cleanup on timeout
    let insertRes;
    try {
      insertRes = await insertTextIntoGeminiEditor(cdp, evalJs, promptText);
    } catch (insertErr) {
      if (/CDP 调用超时/i.test(String((insertErr && insertErr.message) || ''))) {
        await reg.closeTab(port, tab.id).catch(() => {});
        reg.releaseConvTab('gemini', tabKey);
        throw new Error('Gemini 网页输入卡死无响应，已自动关闭并释放该异常标签页。请直接重试一次（将自动重建健康窗口）。');
      }
      throw insertErr;
    }

    if (!insertRes || !insertRes.ok) {
      throw new Error('未能把内容填入 Gemini 网页输入框，请确认页面已加载完成且处于可输入状态。');
    }

    // Step 4: Verified 3-method submit cascade (strictly excludes Stop buttons)
    const checkSubmitted = async () => {
      const st = await evalJs(`(() => {
        const editor = document.querySelector('rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea');
        const edText = editor ? (editor.tagName === 'TEXTAREA' ? editor.value : (editor.innerText || editor.textContent || '')).trim() : '';
        const uq = document.querySelectorAll('user-query').length;
        const mr = ${COUNT_RESPONSES_JS};
        const stop = ${IS_GENERATING_JS};
        return { edEmpty: edText.length === 0, uq, mr, stop, url: location.href || '', vis: document.visibilityState };
      })()`);
      if (!st || st.__evalError) return { ok: false, state: st };
      return { ok: isSubmissionConfirmed(st, prev), state: st };
    };

    const waitForSubmit = async (maxMs) => {
      const startWait = Date.now();
      let last = { ok: false, state: null };
      while (Date.now() - startWait < maxMs) {
        if (signal && signal.aborted) return { ok: false, aborted: true, state: last.state };
        await sleep(300);
        last = await checkSubmitted();
        if (last.ok) return last;
      }
      return last;
    };

    // Wait for strict send button to bind/enable (handles long prompts and fresh attachments)
    const sendWaitLimitMs = attachFiles.length ? 5000 : 1500;
    const btnWaitStart = Date.now();
    while (Date.now() - btnWaitStart < sendWaitLimitMs) {
      const ready = await evalJs(`Boolean(${FIND_SEND_BUTTON_JS})`);
      if (ready && !ready.__evalError) break;
      await sleep(200);
    }

    // Method A: userGesture:true DOM click on strict send button (never clicks Stop!)
    await evalJs(`(() => {
      const btn = ${FIND_SEND_BUTTON_JS};
      if (btn) { btn.click(); return true; }
      return false;
    })()`, true, false, false);
    let submitCheck = await waitForSubmit(2500);
    if (submitCheck.aborted) return { aborted: true };

    // Method B: native CDP Enter key sequence (rawKeyDown -> char -> keyUp) on focused editor
    if (!submitCheck.ok) {
      await evalJs(`(() => {
        const editor = document.querySelector('rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea');
        if (editor) editor.focus();
      })()`, true);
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
      submitCheck = await waitForSubmit(1800);
      if (submitCheck.aborted) return { aborted: true };
    }

    // Method C: bring tab to front & trusted CDP mouse click at strict send button center
    if (!submitCheck.ok) {
      try { await cdp.call('Page.bringToFront'); } catch (_e) {}
      await sleep(250);
      const btnInfo = await evalJs(`(() => {
        const btn = ${FIND_SEND_BUTTON_JS};
        if (!btn) return { ok: false };
        const r = btn.getBoundingClientRect();
        return { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`, true);
      if (btnInfo && btnInfo.ok && btnInfo.x > 0 && btnInfo.y > 0) {
        await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: btnInfo.x, y: btnInfo.y });
        await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: btnInfo.x, y: btnInfo.y, button: 'left', clickCount: 1 });
        await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: btnInfo.x, y: btnInfo.y, button: 'left', clickCount: 1 });
      }
      submitCheck = await waitForSubmit(3000);
      if (submitCheck.aborted) return { aborted: true };
    }

    if (!submitCheck.ok) {
      throw new Error(
        `消息已填入 Gemini 输入框，但未能触发发送（页面状态：${JSON.stringify(submitCheck.state)}）。请切到 Gemini 标签页确认没有弹窗遮挡后重试。`
      );
    }

    handoff = true;
    return {
      cdp,
      evalJs,
      mediaSaveDir,
      seenImgs,
      prevCount: prev.mr,
      prevUserQueries: prev.uq,
      prevUrl: prev.url,
      prevLastRespText: prev.lastRespText,
      webMode,
    };
  } finally {
    if (!handoff) {
      try { cdp.close(); } catch (_e) {}
    }
  }
}

async function _pollGeminiWebResponse(ctx, { onChunk, onTool, signal, unsentGraceMs = 25000, pollIntervalMs = 600 } = {}) {
  const { cdp, evalJs, mediaSaveDir, seenImgs, prevCount, prevUserQueries, prevUrl, prevLastRespText, webMode } = ctx;
  try {
    if (onTool) onTool('等待 Gemini 网页回复...');
    let lastText = '';
    let stableTicks = 0;
    let consecutivePollErrors = 0;
    let everSawActivity = false;
    const start = Date.now();
    let lastActivityAt = start;
    const idleLimitMs = webMode === 'task' ? 360000 : 240000;
    const maxTotalMs = 720000;

    while (Date.now() - start < maxTotalMs && Date.now() - lastActivityAt < idleLimitMs) {
      if (signal && signal.aborted) {
        try {
          await evalJs(`(() => {
            const btn = [...document.querySelectorAll('button[aria-label*="Stop" i], button[aria-label*="停止"], .stop-button')].find(el => el.offsetParent !== null);
            if (btn) btn.click();
          })()`, true, false, false);
        } catch (_e) {}
        return { text: lastText || '[已手动停止]' };
      }
      await sleep(pollIntervalMs);
      let poll = null;
      try {
        poll = await evalJs(`(() => {
          const nodes = document.querySelectorAll('model-response .markdown, model-response message-content, message-content .markdown, model-response .model-response-text, .response-content, response-container .markdown, [data-test-id*="response"]');
          const count = ${COUNT_RESPONSES_JS};
          const uq = document.querySelectorAll('user-query').length;
          const url = location.href || '';
          const editor = document.querySelector('rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea');
          const edLen = editor ? (editor.tagName === 'TEXTAREA' ? editor.value : (editor.innerText || editor.textContent || '')).trim().length : 0;
          const generating = ${IS_GENERATING_JS};
          const last = nodes.length ? nodes[nodes.length - 1] : null;
          const text = last ? (last.innerText || '').trim() : '';
          const allMr = document.querySelectorAll('model-response');
          const newestMrText = allMr.length ? (allMr[allMr.length - 1].innerText || '') : '';
          const stoppedBanner = !text && /你已让系统停止这条回答|You stopped this response/i.test(newestMrText);
          return { count, uq, url, edLen, generating, text, stoppedBanner };
        })()`);
        consecutivePollErrors = 0;
      } catch (pollErr) {
        consecutivePollErrors += 1;
        if (consecutivePollErrors >= 5) {
          throw new Error(`等待 Gemini 回复时标签页连续无响应，请确认窗口未冻结后重试：${pollErr.message}`);
        }
        continue;
      }

      if (!poll || poll.__evalError) continue;
      if (
        poll.generating ||
        poll.uq > prevUserQueries ||
        poll.count > prevCount ||
        (poll.url && prevUrl && poll.url !== prevUrl) ||
        (poll.text && poll.text !== prevLastRespText)
      ) {
        everSawActivity = true;
      }
      if (poll.generating) {
        lastActivityAt = Date.now();
      }

      // Fast-fail #1: never wait 4-6 minutes on a prompt that never actually left the composer
      if (Date.now() - start >= unsentGraceMs && !everSawActivity && !poll.generating && poll.edLen > 0) {
        throw new Error('Gemini 网页未能真正发出该消息（输入框仍有未发送内容），已提前释放通道，请重试或检查独立窗口。');
      }

      // Fast-fail #2: detect aborted/stopped response immediately instead of hanging until timeout
      if (poll.count > prevCount && !poll.generating && poll.stoppedBanner && !poll.text) {
        throw new Error('Gemini 本次回答在网页端被中止，请重试。');
      }

      const hasNewResponse =
        poll.count > prevCount ||
        (poll.uq > prevUserQueries && Boolean(poll.text) && poll.text !== prevLastRespText);

      if (hasNewResponse && poll.text) {
        if (poll.text !== lastText) {
          lastText = poll.text;
          stableTicks = 0;
          lastActivityAt = Date.now();
          if (onChunk) onChunk('', lastText);
        } else {
          stableTicks += 1;
        }
        if (!poll.generating && stableTicks >= 5) {
          const savedImages = await captureResponseImages(cdp, {
            containerSelector: 'model-response',
            saveDir: mediaSaveDir,
            prefix: 'gemini',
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

    try {
      await evalJs(`(() => {
        const btn = [...document.querySelectorAll('button[aria-label*="Stop" i], button[aria-label*="停止"], .stop-button')].find(el => el.offsetParent !== null);
        if (btn) btn.click();
      })()`, true, false, false);
    } catch (_e) {}
    throw new Error(
      lastText
        ? '等待 Gemini 网页回复超时（已生成部分内容，请检查独立窗口是否中断）。'
        : '等待 Gemini 网页回复超时，请查看独立 Gemini 窗口确认是否遇到人机验证或网络波动。'
    );
  } finally {
    try { cdp.close(); } catch (_e) {}
  }
}

module.exports = {
  runGeminiWebTurn,
  probeGeminiWebCapabilities,
  detectDefaultBrowser,
  getJson,
  cdpClient,
  insertTextIntoGeminiEditor,
  attachFilesToGeminiWeb,
  withGeminiInputLock,
  FIND_SEND_BUTTON_JS,
  IS_GENERATING_JS,
  COUNT_RESPONSES_JS,
  isSubmissionConfirmed,
  _pollGeminiWebResponse,
  FALLBACK_PORTS,
  GEMINI_DEBUG_PORT,
};
