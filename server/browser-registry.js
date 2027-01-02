'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const BASE_PORTS = {
  doubao: 9229,
  edge: 9230,
  chrome: 9231,
  brave: 9232,
  chromium: 9233,
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getJsonLocal(url, timeoutMs = 1200, method = 'GET') {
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

function classifyBrowser(exePath) {
  const base = path.basename(exePath || '').toLowerCase();
  if (base === 'doubao.exe') return { id: 'doubao', name: '豆包浏览器', port: BASE_PORTS.doubao };
  if (base === 'msedge.exe') return { id: 'edge', name: 'Microsoft Edge', port: BASE_PORTS.edge };
  if (base === 'chrome.exe') return { id: 'chrome', name: 'Google Chrome', port: BASE_PORTS.chrome };
  if (base === 'brave.exe') return { id: 'brave', name: 'Brave', port: BASE_PORTS.brave };
  if (base === 'chromium.exe') return { id: 'chromium', name: 'Chromium', port: BASE_PORTS.chromium };
  return { id: base.replace(/\.exe$/i, '') || 'custom', name: path.basename(exePath || '浏览器', '.exe'), port: 9234 };
}

function readWindowsDefaultBrowserExe() {
  if (process.platform !== 'win32') return null;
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
    if (!raw) return null;
    const quoted = raw.match(/^"([^"]+)"/);
    if (quoted && quoted[1] && fs.existsSync(quoted[1])) return quoted[1];
    const unquoted = raw.match(/^(.+?\.exe)\b/i);
    if (unquoted && unquoted[1] && fs.existsSync(unquoted[1])) return unquoted[1];
  } catch (_e) {}
  return null;
}

function detectInstalledBrowsers() {
  const found = [];
  const seenIds = new Set();
  const pushIfExists = (exePath, isDefault = false) => {
    if (!exePath || !fs.existsSync(exePath)) return;
    if (/firefox|librewolf|waterfox|iexplore/i.test(exePath)) return;
    const info = classifyBrowser(exePath);
    if (seenIds.has(info.id)) {
      if (isDefault) {
        const hit = found.find((b) => b.id === info.id);
        if (hit) hit.isDefault = true;
      }
      return;
    }
    seenIds.add(info.id);
    found.push({
      id: info.id,
      name: info.name,
      exePath,
      processName: path.basename(exePath),
      port: info.port,
      isDefault,
    });
  };

  const defaultExe = readWindowsDefaultBrowserExe();
  if (defaultExe) pushIfExists(defaultExe, true);

  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const lad = process.env.LOCALAPPDATA || '';

  for (const d of ['C:\\', 'D:\\', 'E:\\']) {
    pushIfExists(path.join(d, 'Doubao', 'app', 'Doubao.exe'));
  }
  pushIfExists(path.join(lad, 'Doubao', 'Application', 'app', 'Doubao.exe'));
  pushIfExists(path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  pushIfExists(path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  pushIfExists(path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  pushIfExists(path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  pushIfExists(path.join(lad, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  pushIfExists(path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'));
  pushIfExists(path.join(lad, 'Chromium', 'Application', 'chrome.exe'));

  return found;
}

class BrowserRegistry {
  constructor(dataDir) {
    this.dataDir = dataDir || process.env.AI_HUB_DATA_DIR || path.join(__dirname, '..', 'data');
    this.settingsFile = path.join(this.dataDir, 'browser-settings.json');
    this.settings = this._load();
    this.cachedBrowsers = null;
    this._inFlightTabs = new Map();
    this._convTabIds = new Map(); // `${agentId}::${tabKey}` -> tab.id
    this._spawnedPids = new Set();
  }

  _load() {
    if (fs.existsSync(this.settingsFile)) {
      try {
        const s = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'));
        return {
          defaultBrowserId: s.defaultBrowserId || 'auto',
          defaultWindowMode: s.defaultWindowMode === 'hide' ? 'hide' : 'show',
          overrides: s.overrides && typeof s.overrides === 'object' ? s.overrides : {},
        };
      } catch (_e) {}
    }
    return { defaultBrowserId: 'auto', defaultWindowMode: 'show', overrides: {} };
  }

  _save() {
    if (!fs.existsSync(this.dataDir)) fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.settingsFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.settings, null, 2), 'utf8');
    fs.renameSync(tmp, this.settingsFile);
  }

  getBrowsers(force = false) {
    if (!this.cachedBrowsers || force) {
      this.cachedBrowsers = detectInstalledBrowsers();
    }
    return this.cachedBrowsers;
  }

  getPublicState(force = false) {
    return {
      browsers: this.getBrowsers(force).map(({ id, name, port, isDefault }) => ({
        id,
        name,
        port,
        isDefault,
      })),
      settings: this.settings,
    };
  }

  updateSettings(patch = {}) {
    if (patch.defaultBrowserId !== undefined) {
      this.settings.defaultBrowserId = String(patch.defaultBrowserId || 'auto');
    }
    if (patch.defaultWindowMode !== undefined) {
      this.settings.defaultWindowMode = patch.defaultWindowMode === 'hide' ? 'hide' : 'show';
    }
    if (patch.overrides && typeof patch.overrides === 'object') {
      for (const [agentId, ov] of Object.entries(patch.overrides)) {
        if (!ov || typeof ov !== 'object') continue;
        this.settings.overrides[agentId] = {
          browserId: String(ov.browserId || 'inherit'),
          windowMode: String(ov.windowMode || 'inherit'),
        };
      }
    }
    this._save();
    return this.getPublicState(false);
  }

  resolveBrowserForAgent(agentId) {
    const browsers = this.getBrowsers(false);
    const ov = (agentId && this.settings.overrides && this.settings.overrides[agentId]) || {};
    const wantedBrowserId = ov.browserId && ov.browserId !== 'inherit' ? ov.browserId : this.settings.defaultBrowserId;
    const windowMode =
      ov.windowMode && ov.windowMode !== 'inherit'
        ? ov.windowMode === 'hide'
          ? 'hide'
          : 'show'
        : this.settings.defaultWindowMode;

    let chosen = null;
    if (wantedBrowserId && wantedBrowserId !== 'auto') {
      chosen = browsers.find((b) => b.id === wantedBrowserId);
    }
    if (!chosen) {
      chosen = browsers.find((b) => b.isDefault) || browsers[0] || null;
    }
    if (!chosen) return null;
    return { ...chosen, windowMode };
  }

  getProfileDir(browser) {
    const id = (browser && browser.id) || 'default';
    const isolatedDir = path.join(this.dataDir, 'web-profiles', id);
    if (fs.existsSync(isolatedDir)) return isolatedDir;
    // Preserve existing gemini-web-profile only for the default browser if no isolated profile exists yet
    const legacyDir = path.join(this.dataDir, 'gemini-web-profile');
    if (browser && browser.isDefault && fs.existsSync(legacyDir)) {
      return legacyDir;
    }
    fs.mkdirSync(isolatedDir, { recursive: true });
    return isolatedDir;
  }

  async isRealBrowserPort(port) {
    const ver = await getJsonLocal(`http://127.0.0.1:${port}/json/version`, 700);
    if (!ver || typeof ver !== 'object') return false;
    const browserStr = String(ver.Browser || '');
    if (/electron/i.test(browserStr)) return false;
    return /chrome|edg|doubao|brave|chromium/i.test(browserStr);
  }

  async isPortAlive(port) {
    const isReal = await this.isRealBrowserPort(port);
    if (!isReal) return null;
    const list = await getJsonLocal(`http://127.0.0.1:${port}/json`, 700);
    return Array.isArray(list) ? list : null;
  }

  async setBrowserWindowVisible(port, show, targetTabId = null) {
    const list = await this.isPortAlive(port);
    if (!list) return false;
    const page = targetTabId
      ? list.find((t) => t.type === 'page' && t.id === targetTabId && t.webSocketDebuggerUrl)
      : list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!page) return false;
    return new Promise((resolve) => {
      let ws;
      try {
        ws = new WebSocket(page.webSocketDebuggerUrl);
      } catch (_e) {
        return resolve(false);
      }
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { ws.close(); } catch (_e) {}
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), 5000);
      let windowId = null;

      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ id: 1, method: 'Browser.getWindowForTarget', params: { targetId: page.id } }));
      });
      ws.addEventListener('message', (ev) => {
        try {
          const m = JSON.parse(String(ev.data));
          if (m.error) {
            return done(false);
          }
          if (m.id === 1 && m.result && m.result.windowId !== undefined) {
            windowId = m.result.windowId;
            if (!show) {
              ws.send(
                JSON.stringify({
                  id: 2,
                  method: 'Browser.setWindowBounds',
                  params: { windowId, bounds: { windowState: 'minimized' } },
                })
              );
            } else {
              // Step 1: restore from minimized (Chromium rejects combining windowState + coords in one call!)
              ws.send(
                JSON.stringify({
                  id: 2,
                  method: 'Browser.setWindowBounds',
                  params: { windowId, bounds: { windowState: 'normal' } },
                })
              );
            }
          } else if (m.id === 2) {
            if (!show) return done(true);
            // Step 2: move back from -32000,-32000 into visible screen area and bring login tab forward
            setTimeout(() => {
              try {
                ws.send(
                  JSON.stringify({
                    id: 3,
                    method: 'Browser.setWindowBounds',
                    params: { windowId, bounds: { left: 100, top: 70, width: 1180, height: 800 } },
                  })
                );
                ws.send(JSON.stringify({ id: 4, method: 'Page.bringToFront' }));
              } catch (_e) {
                done(false);
              }
            }, 160);
          } else if (m.id === 3) {
            done(true);
          }
        } catch (_e) {}
      });
      ws.addEventListener('error', () => done(false));
    });
  }

  releaseConvTab(agentId, tabKey) {
    if (!tabKey) return;
    this._convTabIds.delete(`${agentId || 'default'}::${tabKey}`);
  }

  closeTab(port, tabId) {
    if (!port || !tabId) return Promise.resolve(false);
    for (const [k, id] of [...this._convTabIds.entries()]) {
      if (id === tabId) this._convTabIds.delete(k);
    }
    return new Promise((resolve) => {
      const req = http.request(
        `http://127.0.0.1:${port}/json/close/${encodeURIComponent(tabId)}`,
        { method: 'GET' },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300));
        }
      );
      req.on('error', () => resolve(false));
      req.setTimeout(2500, () => {
        req.destroy();
        resolve(false);
      });
      req.end();
    });
  }

  async ensureTabForUrl(agentId, targetUrl, urlPattern, onTool, opts = {}) {
    const tabKey = opts && opts.tabKey ? String(opts.tabKey) : '';
    const key = `${agentId || 'default'}::${tabKey}::${targetUrl}`;
    if (this._inFlightTabs.has(key)) {
      return await this._inFlightTabs.get(key);
    }
    const p = this._ensureTabForUrlInner(agentId, targetUrl, urlPattern, onTool, opts).finally(() => {
      this._inFlightTabs.delete(key);
    });
    this._inFlightTabs.set(key, p);
    return await p;
  }

  async _ensureTabForUrlInner(agentId, targetUrl, urlPattern, onTool, opts = {}) {
    const tabKey = opts && opts.tabKey ? String(opts.tabKey) : '';
    const agentPrefix = `${agentId || 'default'}::`;
    const mapKey = tabKey ? `${agentPrefix}${tabKey}` : '';

    const browser = this.resolveBrowserForAgent(agentId);
    if (!browser) {
      throw new Error('未找到可用的 Chromium 内核浏览器（豆包浏览器 / Edge / Chrome）。');
    }

    const tryFindOnPort = async (port, allowCreate) => {
      const list = await this.isPortAlive(port);
      if (!list) return null;
      if (tabKey) {
        const mappedId = this._convTabIds.get(mapKey);
        if (mappedId) {
          const mappedHit = list.find(
            (t) => t.type === 'page' && t.id === mappedId && t.webSocketDebuggerUrl && urlPattern.test(t.url || '')
          );
          if (mappedHit) return { port, tab: mappedHit, justOpened: false, browser };
        }
        const claimedIds = new Set();
        for (const [k, id] of this._convTabIds.entries()) {
          if (k.startsWith(agentPrefix) && k !== mapKey && id) claimedIds.add(id);
        }
        const unclaimedHit = list.find(
          (t) => t.type === 'page' && t.webSocketDebuggerUrl && urlPattern.test(t.url || '') && !claimedIds.has(t.id)
        );
        if (unclaimedHit) {
          this._convTabIds.set(mapKey, unclaimedHit.id);
          return { port, tab: unclaimedHit, justOpened: false, browser };
        }
        if (allowCreate) {
          const created =
            (await getJsonLocal(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(targetUrl)}`, 2500, 'PUT')) ||
            (await getJsonLocal(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(targetUrl)}`, 2500, 'GET'));
          if (created && created.webSocketDebuggerUrl) {
            this._convTabIds.set(mapKey, created.id);
            return { port, tab: created, justOpened: true, browser };
          }
        }
        return null;
      }
      const hit = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && urlPattern.test(t.url || ''));
      if (hit) return { port, tab: hit, justOpened: false, browser };
      if (allowCreate) {
        const created =
          (await getJsonLocal(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(targetUrl)}`, 2500, 'PUT')) ||
          (await getJsonLocal(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(targetUrl)}`, 2500, 'GET'));
        if (created && created.webSocketDebuggerUrl) {
          return { port, tab: created, justOpened: true, browser };
        }
      }
      return null;
    };

    // Only connect to the resolved browser's dedicated CDP port (never hijack unrelated debug browsers)
    let found = await tryFindOnPort(browser.port, true);
    if (found) return found;

    // 3. Launch the selected browser with its own profile and requested window mode
    const profileDir = this.getProfileDir(browser);
    const args = [
      `--remote-debugging-port=${browser.port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion,msEdgeSleepingTabs',
    ];
    if (browser.windowMode === 'hide') {
      args.push('--window-position=-32000,-32000', '--start-minimized');
    }
    args.push(targetUrl);

    if (onTool) {
      onTool(
        browser.windowMode === 'hide'
          ? `正在后台静默启动 ${browser.name}...`
          : `正在用 ${browser.name} 打开网页...`
      );
    }

    // Do NOT pass windowsHide: true (SW_HIDE prevents Chromium from restoring the window via CDP when login is needed!)
    const proc = spawn(browser.exePath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    proc.on('error', () => {});
    if (proc && proc.pid) {
      this._spawnedPids.add(proc.pid);
      proc.once('exit', () => this._spawnedPids.delete(proc.pid));
    }
    proc.unref();

    for (let i = 0; i < 24; i++) {
      await sleep(450);
      found = await tryFindOnPort(browser.port, true);
      if (found) {
        if (browser.windowMode === 'hide') {
          this.setBrowserWindowVisible(browser.port, false).catch(() => {});
        }
        return { ...found, justOpened: true };
      }
    }

    throw new Error(`${browser.name} 调试端口 (${browser.port}) 启动超时，请重试或切换其他浏览器。`);
  }

  dispose() {
    const pids = [...this._spawnedPids];
    this._spawnedPids.clear();
    for (const pid of pids) {
      try {
        if (process.platform === 'win32') {
          const k = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          k.on('error', () => {});
        } else {
          process.kill(pid, 'SIGTERM');
        }
      } catch (_e) {}
    }
  }
}

module.exports = { BrowserRegistry, detectInstalledBrowsers, getJsonLocal };
