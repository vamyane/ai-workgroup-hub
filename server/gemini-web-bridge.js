'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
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

function isProcessRunning(processName) {
  if (!processName || process.platform !== 'win32') return false;
  try {
    const out = execFileSync('tasklist.exe', ['/FI', `IMAGENAME eq ${processName}`, '/NH'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      windowsHide: true,
    });
    return out.toLowerCase().includes(processName.toLowerCase());
  } catch (_e) {
    return false;
  }
}

async function findGeminiTab(allowCreate = true) {
  for (const port of FALLBACK_PORTS) {
    const list = await getJson(`http://127.0.0.1:${port}/json`, 800);
    if (!Array.isArray(list)) continue;
    const gem = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && /gemini\.google\.com/i.test(t.url || ''));
    if (gem) return { port, tab: gem };
    if (port === GEMINI_DEBUG_PORT) {
      const anyPage = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (anyPage) return { port, tab: anyPage, needsNav: true };
    }
    if (allowCreate) {
      const created =
        (await getJson(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(GEMINI_URL)}`, 2000, 'PUT')) ||
        (await getJson(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(GEMINI_URL)}`, 2000, 'GET'));
      if (created && created.webSocketDebuggerUrl) {
        return { port, tab: created, needsNav: false, justOpened: true };
      }
    }
  }
  return null;
}

async function ensureGeminiBrowser(dataDir, onTool) {
  // Tier 1: reuse any already-open CDP browser (prioritizes 9333 & 9222, then 9229)
  let found = await findGeminiTab(true);
  if (found) {
    return { ...found, browserName: '已打开的调试浏览器', tier: 1 };
  }

  const browser = detectDefaultBrowser();
  if (!browser) {
    throw new Error('未找到可用的 Chromium 内核浏览器（豆包浏览器 / Chrome / Edge），无法启动 Gemini 网页桥接。');
  }

  // Tier 2: if default browser is NOT running, try launching with default profile + CDP port first
  const running = isProcessRunning(browser.processName);
  if (!running) {
    if (onTool) onTool(`正在用默认浏览器（${browser.name}）打开 Gemini 并尝试复用已登录账号...`);
    spawn(
      browser.exePath,
      [`--remote-debugging-port=${GEMINI_DEBUG_PORT}`, GEMINI_URL],
      { detached: true, stdio: 'ignore', windowsHide: false }
    ).unref();

    for (let i = 0; i < 8; i++) {
      await sleep(450);
      found = await findGeminiTab(true);
      if (found) {
        return { ...found, browserName: browser.name, tier: 2 };
      }
    }
  }

  // Tier 3: default browser was already running without CDP OR Chromium blocked default-profile CDP
  const profileDir = path.join(dataDir, 'gemini-web-profile');
  if (!fs.existsSync(profileDir)) fs.mkdirSync(profileDir, { recursive: true });

  const reason = running
    ? `检测到 ${browser.name} 已在运行（未开启调试端口）`
    : `${browser.name} 默认配置禁止直接挂载调试端口`;
  if (onTool) onTool(`${reason}，正在用 ${browser.name} 独立窗口打开 Gemini...`);
  spawn(
    browser.exePath,
    [
      `--remote-debugging-port=${GEMINI_DEBUG_PORT}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      `--app=${GEMINI_URL}`,
    ],
    { detached: true, stdio: 'ignore', windowsHide: false }
  ).unref();

  for (let i = 0; i < 22; i++) {
    await sleep(450);
    found = await findGeminiTab(true);
    if (found) {
      return { ...found, browserName: browser.name, tier: 3, alreadyRunning: running };
    }
  }
  throw new Error(`默认浏览器（${browser.name}）Gemini 桥接端口 (${GEMINI_DEBUG_PORT}) 启动超时，请重试一次。`);
}

let geminiQueue = Promise.resolve();
function withGeminiLock(fn) {
  const next = geminiQueue.then(() => fn(), () => fn());
  geminiQueue = next.catch(() => {});
  return next;
}

function cdpClient(wsUrl) {
  return new Promise((resolve, reject) => {
    let settledOpen = false;
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();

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
        close() {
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
  return withGeminiLock(() => _probeGeminiWebCapabilitiesInner(opts));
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
  return withGeminiLock(() => _runGeminiWebTurnInner(opts));
}

async function _runGeminiWebTurnInner({ dataDir, cwd, browserRegistry, webMode, model, thinkingLevel, attachments, promptText, onChunk, onTool, signal }) {
  const reg = browserRegistry || new BrowserRegistry(dataDir);
  const { port, tab, needsNav, justOpened, browser } = await reg.ensureTabForUrl(
    'gemini',
    GEMINI_URL,
    /gemini\.google\.com/i,
    onTool
  );
  const browserName = (browser && browser.name) || '默认浏览器';
  const cdp = await cdpClient(tab.webSocketDebuggerUrl);
  try {
    await cdp.call('Runtime.enable');
    try {
      await cdp.call('Emulation.setFocusEmulationEnabled', { enabled: true });
    } catch (_e) {}
    if (needsNav) {
      await cdp.call('Page.enable');
      await cdp.call('Page.navigate', { url: GEMINI_URL });
      await sleep(2500);
    } else if (justOpened) {
      await sleep(2500);
    }

    const evalJs = async (expression, userGesture = false, awaitPromise = false) => {
      const exec = async () => {
        const res = await cdp.call('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise,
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
      try {
        return await exec();
      } catch (err) {
        if (/CDP 调用超时/i.test(String((err && err.message) || ''))) {
          // One-shot wake & retry when a backgrounded Chromium tab temporarily stalled
          try { await cdp.call('Emulation.setFocusEmulationEnabled', { enabled: true }, 8000); } catch (_e) {}
          try { await cdp.call('Page.bringToFront', {}, 8000); } catch (_e) {}
          await sleep(400);
          return await exec();
        }
        throw err;
      }
    };

    // Smart hydration poll (up to 15s): hidden/minimized Chromium windows throttle timers while loading Angular/SPA
    let state = null;
    let consecutiveLoginHits = 0;
    let hydrationErrors = 0;
    let reloadedOnce = false;
    const pollStart = Date.now();
    const maxWaitMs = 15000;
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
        const onLoginPage = /accounts\.google\.com/i.test(url);
        const needsLogin = onLoginPage || (readyState === 'complete' && hasSignInLink && !hasAccountAvatar);
        const count = document.querySelectorAll('model-response, message-content, .model-response-text, .response-content').length;
        const uqCount = document.querySelectorAll('user-query').length;
        return { url, readyState, onLoginPage, hasEditor: Boolean(editor), hasAccountAvatar, needsLogin, respCount: count, uqCount };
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
        if (consecutiveLoginHits >= 4) break; // ~2s steady confirmation before disturbing user
      } else {
        consecutiveLoginHits = 0;
      }
      await sleep(500);
    }

    if (!state || state.needsLogin || consecutiveLoginHits >= 4) {
      await reg.setBrowserWindowVisible(port, true, tab.id).catch(() => {});
      return {
        text: `检测到你的 ${browserName} 尚未登录 Gemini，已自动弹出登录窗口。请先在该窗口登录一次 Google 账号，看到输入框后再发消息即可正常对话（登录完成后可继续后台隐藏运行）。`,
      };
    }

    if (!state.hasEditor) {
      await reg.setBrowserWindowVisible(port, true, tab.id).catch(() => {});
      return {
        text: `${browserName} 里的 Gemini 页面加载较慢或需要人机验证，已自动弹出窗口，请确认看到输入框后再重试。`,
      };
    }

    const prevCount = state.respCount || 0;
    const prevUserQueries = state.uqCount || 0;
    const mediaSaveDir = cwd || dataDir;
    await enableTabDownloadDir(cdp, mediaSaveDir);
    const seenImgs = await snapshotImageSrcs(cdp, 'model-response');
    await switchGeminiModeAndModel(cdp, evalJs, webMode, model, thinkingLevel);

    // Attach local images/files via CDP file input if provided
    const attachFiles = (Array.isArray(attachments) ? attachments : [])
      .map((a) => (typeof a === 'string' ? a : a && a.absPath))
      .filter((p) => p && fs.existsSync(p));
    if (attachFiles.length) {
      try {
        await cdp.call('DOM.enable');
        const doc = await cdp.call('DOM.getDocument', { depth: -1 });
        const q = doc && doc.root ? await cdp.call('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type="file"]' }) : null;
        if (q && q.nodeId) {
          await cdp.call('DOM.setFileInputFiles', { nodeId: q.nodeId, files: attachFiles });
          await sleep(600);
        }
      } catch (_e) {}
    }

    if (signal && signal.aborted) {
      return { text: '[已手动停止]' };
    }
    if (onTool) onTool('正在向 Gemini 网页发送指令...');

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
    })()`);

    if (!focused || focused.__evalError || !focused.ok) {
      throw new Error(
        `未能聚焦 Gemini 网页输入框${focused && focused.__evalError ? `：${focused.__evalError}` : '，请确认页面已加载完成。'}`
      );
    }

    // Step 2: Insert text via native Chromium CDP Input.insertText (bypasses TrustedHTML CSP)
    await cdp.call('Input.insertText', { text: String(promptText) });
    await sleep(180);

    // Step 3: Verify text landed; fallback to execCommand('insertText') if needed
    let hasText = await evalJs(`(() => {
      const editor = document.querySelector('rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea');
      if (!editor) return false;
      const val = editor.tagName === 'TEXTAREA' ? editor.value : (editor.innerText || editor.textContent || '');
      return val.trim().length > 0;
    })()`);

    if (!hasText || hasText.__evalError) {
      await evalJs(`(() => {
        const editor = document.querySelector('rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea');
        if (!editor) return false;
        editor.focus();
        if (editor.tagName === 'TEXTAREA') {
          editor.value = ${JSON.stringify(String(promptText))};
          editor.dispatchEvent(new Event('input', { bubbles: true }));
        } else {
          document.execCommand('insertText', false, ${JSON.stringify(String(promptText))});
          editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(String(promptText))} }));
        }
        return true;
      })()`);
      await sleep(180);
      hasText = await evalJs(`(() => {
        const editor = document.querySelector('rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea');
        if (!editor) return false;
        const val = editor.tagName === 'TEXTAREA' ? editor.value : (editor.innerText || editor.textContent || '');
        return val.trim().length > 0;
      })()`);
    }

    if (!hasText || hasText.__evalError) {
      throw new Error('未能把内容填入 Gemini 网页输入框，请确认页面已加载完成且处于可输入状态。');
    }

    // Step 4: Verified 3-method submit cascade (handles backgrounded/hidden tabs)
    const checkSubmitted = async () => {
      const st = await evalJs(`(() => {
        const editor = document.querySelector('rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea');
        const edText = editor ? (editor.tagName === 'TEXTAREA' ? editor.value : (editor.innerText || editor.textContent || '')).trim() : '';
        const uq = document.querySelectorAll('user-query').length;
        const mr = document.querySelectorAll('model-response, message-content, .model-response-text, .response-content').length;
        const stop = Boolean(document.querySelector('mat-icon[fonticon="stop"], button[aria-label*="Stop" i], button[aria-label*="停止"], .stop-button'));
        return { edEmpty: edText.length === 0, uq, mr, stop, vis: document.visibilityState };
      })()`);
      if (!st || st.__evalError) return { ok: false, state: st };
      const ok = st.edEmpty || st.uq > prevUserQueries || st.mr > prevCount || st.stop;
      return { ok, state: st };
    };

    let submitCheck = { ok: false, state: null };

    // Wait briefly for send button to render
    await sleep(300);

    // Method A: userGesture:true DOM click on enabled send button
    await evalJs(`(() => {
      const candidates = [...document.querySelectorAll('gem-icon-button.send-button button, button.send-button, button[aria-label*="发送"], button[aria-label*="Send" i], button[aria-label*="提交"], button.submit')];
      const btn = candidates.find(b => b.offsetParent !== null && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
      if (btn) { btn.click(); return true; }
      return false;
    })()`, true);
    await sleep(1200);
    submitCheck = await checkSubmitted();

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
      await sleep(700);
      submitCheck = await checkSubmitted();
    }

    // Method C: bring tab to front & trusted CDP mouse click at send button center
    if (!submitCheck.ok) {
      try { await cdp.call('Page.bringToFront'); } catch (_e) {}
      await sleep(250);
      const btnInfo = await evalJs(`(() => {
        const candidates = [...document.querySelectorAll('gem-icon-button.send-button button, button.send-button, button[aria-label*="发送"], button[aria-label*="Send" i], button[aria-label*="提交"], button.submit')];
        const btn = candidates.find(b => b.offsetParent !== null && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
        if (!btn) return { ok: false };
        const r = btn.getBoundingClientRect();
        return { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`, true);
      if (btnInfo && btnInfo.ok && btnInfo.x > 0 && btnInfo.y > 0) {
        await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: btnInfo.x, y: btnInfo.y });
        await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: btnInfo.x, y: btnInfo.y, button: 'left', clickCount: 1 });
        await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: btnInfo.x, y: btnInfo.y, button: 'left', clickCount: 1 });
      }
      await sleep(700);
      submitCheck = await checkSubmitted();
    }

    if (!submitCheck.ok) {
      throw new Error(
        `消息已填入 Gemini 输入框，但未能触发发送（页面状态：${JSON.stringify(submitCheck.state)}）。请切到 Gemini 标签页确认没有弹窗遮挡后重试。`
      );
    }

    if (onTool) onTool('等待 Gemini 网页回复...');
    let lastText = '';
    let stableTicks = 0;
    let consecutivePollErrors = 0;
    const start = Date.now();
    let lastActivityAt = start;
    const idleLimitMs = webMode === 'task' ? 360000 : 240000;
    const maxTotalMs = 720000;

    while (Date.now() - start < maxTotalMs && Date.now() - lastActivityAt < idleLimitMs) {
      if (signal && signal.aborted) {
        return { text: lastText || '[已手动停止]' };
      }
      await sleep(600);
      let poll = null;
      try {
        poll = await evalJs(`(() => {
        const nodes = document.querySelectorAll('model-response .markdown, model-response message-content, message-content .markdown, model-response .model-response-text, .response-content, response-container .markdown, [data-test-id*="response"]');
        const stopBtn = document.querySelector('mat-icon[fonticon="stop"], button[aria-label*="Stop" i], button[aria-label*="停止"], .stop-button, mat-progress-spinner, [aria-label*="Generating" i], [aria-label*="正在生成"]');
        const count = document.querySelectorAll('model-response, message-content, .model-response-text, .response-content, response-container').length;
        const last = nodes.length ? nodes[nodes.length - 1] : null;
        return {
          count,
          generating: Boolean(stopBtn),
          text: last ? (last.innerText || '').trim() : ''
        };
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
      if (poll.generating) {
        lastActivityAt = Date.now();
      }
      if (poll.count > prevCount && poll.text) {
        if (poll.text !== lastText) {
          lastText = poll.text;
          stableTicks = 0;
          lastActivityAt = Date.now();
          if (onChunk) onChunk('', lastText);
        } else {
          stableTicks += 1;
        }
        if (!poll.generating && stableTicks >= 3) {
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

    return {
      text: lastText || '等待 Gemini 网页回复超时，请查看独立 Gemini 窗口确认是否遇到人机验证或网络波动。',
    };
  } finally {
    cdp.close();
  }
}

module.exports = { runGeminiWebTurn, probeGeminiWebCapabilities, detectDefaultBrowser, getJson, cdpClient, FALLBACK_PORTS, GEMINI_DEBUG_PORT };
