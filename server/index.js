'use strict';

const http = require('http');
const fs = require('fs');
const { spawnSync } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { realpathSafe } = require('./workspace-guard');
const { AgentsManager, USER_ICONS_DIR, RECOMMENDED_ROLE_PRESETS } = require('./agents-registry');
const { EXTRACTED_ICONS_DIR } = require('./icon-extractor');
const { fetchModels, fetchFaviconForUrl, API_PROVIDER_PRESETS } = require('./openai-runner');
const { HubStore } = require('./store');
const { RunnerPool } = require('./acp-pool');
const { GroupRouter } = require('./group-router');
const { BrowserRegistry } = require('./browser-registry');
const { UsageLedger } = require('./usage-ledger');
const { SessionStore } = require('./session-store');
const { ExternalController } = require('./external-controller');
const { WorkflowModsStore, instantiateGroupFromMod } = require('./workflow-mods');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const BASE_SECURITY_HEADERS = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const APP_CSP =
  "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'";

function resolveCurrentWindowsSid() {
  try {
    const res = spawnSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
    });
    if (res && res.status === 0 && res.stdout) {
      const m = res.stdout.match(/S-1-5-[\d-]+/);
      if (m) return `*${m[0]}`;
    }
  } catch (_e) {}
  const user = os.userInfo().username;
  const domain = process.env.USERDOMAIN || '';
  return domain ? `${domain}\\${user}` : user;
}

function tightenDataDirAcl(dataDir) {
  if (process.platform !== 'win32' || process.env.AI_HUB_SKIP_ACL === '1') {
    return { ok: true, skipped: true };
  }
  try {
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    const principal = resolveCurrentWindowsSid();
    const dirRes = spawnSync(
      'icacls.exe',
      [
        dataDir,
        '/inheritance:r',
        '/grant:r',
        `${principal}:(OI)(CI)F`,
        '*S-1-5-18:(OI)(CI)F',
        '*S-1-5-32-544:(OI)(CI)F',
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 }
    );
    if (!dirRes || dirRes.status !== 0) {
      const detail = ((dirRes && (dirRes.stderr || dirRes.stdout)) || (dirRes && dirRes.error && dirRes.error.message) || `exit ${dirRes && dirRes.status}`).trim();
      console.error('[security] tightenDataDirAcl failed on dir:', detail);
      return { ok: false, error: detail };
    }
    const sensitiveFiles = [
      'external-api.json',
      'agents-config.json',
      'hub-state.json',
      'session-store.json',
      'usage-ledger.json',
    ];
    for (const name of sensitiveFiles) {
      const filePath = path.join(dataDir, name);
      if (!fs.existsSync(filePath)) continue;
      const fRes = spawnSync(
        'icacls.exe',
        [
          filePath,
          '/inheritance:r',
          '/grant:r',
          `${principal}:F`,
          '*S-1-5-18:F',
          '*S-1-5-32-544:F',
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 8000 }
      );
      if (!fRes || fRes.status !== 0) {
        const detail = ((fRes && (fRes.stderr || fRes.stdout)) || `exit ${fRes && fRes.status}`).trim();
        console.error(`[security] tightenDataDirAcl failed on ${name}:`, detail);
        return { ok: false, error: `${name}: ${detail}` };
      }
    }
    return { ok: true, principal };
  } catch (err) {
    const msg = (err && err.message) || String(err);
    console.error('[security] tightenDataDirAcl error:', msg);
    return { ok: false, error: msg };
  }
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 24 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let exceeded = false;
    req.on('data', (chunk) => {
      if (exceeded) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        try {
          req.destroy();
        } catch (_e) {}
        reject(new Error('文件或图片体积过大，请控制在 20 MB 以内'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (exceeded) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (_e) {
        reject(new Error('无效的 JSON'));
      }
    });
    req.on('error', (err) => {
      if (!exceeded) reject(err);
    });
  });
}

function createHubServer() {
  const dataDir = process.env.AI_HUB_DATA_DIR || path.join(__dirname, '..', 'data');
  tightenDataDirAcl(dataDir);
  const agentsManager = new AgentsManager();
  // Silently warm up full async local scan in background so Settings opens instantly
  setTimeout(() => {
    agentsManager.refreshLocalScanAsync(false).catch(() => {});
  }, 1200);
  const enabledAgents = agentsManager.getEnabledAgents();
  const store = new HubStore(enabledAgents);
  const browserRegistry = new BrowserRegistry(dataDir);
  const usageLedger = new UsageLedger(dataDir);
  const sessionStore = new SessionStore(dataDir);
  const modsStore = new WorkflowModsStore(dataDir);
  const sseClients = new Set();
  const mcpToken = crypto.randomBytes(18).toString('hex');
  const uiToken = crypto.randomBytes(24).toString('hex');

  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch (_e) {
        sseClients.delete(res);
      }
    }
  }

  const pool = new RunnerPool(new Map(enabledAgents.map((a) => [a.id, a])), dataDir, {
    browserRegistry,
    onActivity: (status) => broadcast('agent_activity', status),
    getGuardMode: () => (store.state.workspaceGuardMode === 'strict' ? 'strict' : 'guide'),
    sessionStore,
  });

  const router = new GroupRouter({
    agents: enabledAgents,
    store,
    pool,
    usageLedger,
    sessionStore,
    broadcast,
  });

  const externalController = new ExternalController({
    store,
    router,
    pool,
    agentsManager,
    broadcast,
    dataDir,
  });

  function refreshAgentsLive() {
    const nextEnabled = agentsManager.getEnabledAgents();
    pool.updateAgents(nextEnabled);
    router.updateAgents(nextEnabled);
    store.syncWithAgents(nextEnabled);
    broadcast('agents_changed', {
      agents: agentsManager.getPublicEnabledAgents(),
      ...store.getPublicSnapshot(),
    });
  }

  function isPathWithin(targetPath, baseDir) {
    const t = path.resolve(String(targetPath || '')).replace(/[\\/]+$/, '').toLowerCase();
    const b = path.resolve(String(baseDir || '')).replace(/[\\/]+$/, '').toLowerCase();
    return Boolean(t && b && (t === b || t.startsWith(b + path.sep)));
  }

  function signMcpToken(convId, agentId) {
    return crypto
      .createHmac('sha256', mcpToken)
      .update(`${String(convId || '')}::${String(agentId || '')}`)
      .digest('hex');
  }

  function verifyMcpToken(provided, convId, agentId) {
    if (!provided || !convId || !agentId) return false;
    const expected = signMcpToken(convId, agentId);
    const a = Buffer.from(String(provided), 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function verifyUiToken(req, urlObj) {
    const hdr = String((req && req.headers && req.headers['x-hub-ui-token']) || '').trim();
    const qs = urlObj && urlObj.pathname === '/api/events' ? String(urlObj.searchParams.get('uiToken') || '').trim() : '';
    const provided = hdr || qs;
    if (!provided) return false;
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(uiToken, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function serveSafeFile(res, baseDir, rel, opts = {}) {
    const safePath = path.resolve(baseDir, String(rel || ''));
    if (!isPathWithin(safePath, baseDir) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
      res.writeHead(404, BASE_SECURITY_HEADERS);
      res.end('Not found');
      return;
    }
    const ext = path.extname(safePath).toLowerCase();
    const headers = {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    };
    if (opts.sandbox) {
      headers['Content-Security-Policy'] = 'sandbox';
    } else if (ext === '.html') {
      headers['Content-Security-Policy'] = APP_CSP;
      headers['Cache-Control'] = 'no-store';
    }
    res.writeHead(200, headers);
    fs.createReadStream(safePath).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const hostHdr = String(req.headers.host || '').trim();
      if (!hostHdr) {
        return sendJson(res, 400, { error: '缺少 Host 请求头' });
      }
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(hostHdr)) {
        return sendJson(res, 403, { error: '禁止非本机 Host 访问' });
      }
      const originHdr = String(req.headers.origin || '');
      if (originHdr && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(originHdr)) {
        return sendJson(res, 403, { error: '禁止跨站来源访问' });
      }

      const urlObj = new URL(req.url, 'http://127.0.0.1');
      const pathname = urlObj.pathname;

      if (
        (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') &&
        pathname.startsWith('/api/') &&
        !pathname.startsWith('/api/ext/') &&
        !pathname.startsWith('/api/mcp/')
      ) {
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (ct && /^(text\/plain|application\/x-www-form-urlencoded|multipart\/form-data)/.test(ct)) {
          return sendJson(res, 415, { error: '仅接受 application/json 请求' });
        }
      }

      // Per-session UI auth guard for all internal /api/* endpoints (<img> workspace-image excluded)
      const isPublicImgEndpoint = pathname === '/api/workspace-image' && req.method === 'GET';
      const isExternalAuthEndpoint = pathname.startsWith('/api/ext/');
      const isMcpAuthEndpoint = pathname.startsWith('/api/mcp/');
      if (
        pathname.startsWith('/api/') &&
        !isPublicImgEndpoint &&
        !isExternalAuthEndpoint &&
        !isMcpAuthEndpoint
      ) {
        if (!verifyUiToken(req, urlObj)) {
          return sendJson(res, 403, { error: '缺少有效的界面会话令牌' });
        }
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          ...BASE_SECURITY_HEADERS,
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write('event: connected\ndata: {"ok":true}\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/bootstrap') {
        const running = {};
        for (const conv of store.state.conversations) {
          const r = router.isRunning(conv.id);
          if (r) running[conv.id] = r;
        }
        return sendJson(res, 200, {
          agents: agentsManager.getPublicEnabledAgents(),
          onboardingDone: agentsManager.isOnboardingDone(),
          status: pool.getStatusSnapshot(),
          usageSummary: usageLedger.getSummary(),
          browserState: browserRegistry.getPublicState(false),
          apiPresets: API_PROVIDER_PRESETS,
          ...store.getPublicSnapshot(),
          running,
        });
      }

      // Agent management & local scan (cached instant read; explicit rescan refreshes cache)
      if (req.method === 'GET' && pathname === '/api/agents/manage') {
        return sendJson(res, 200, agentsManager.getManagementSnapshotCached());
      }

      if (req.method === 'GET' && pathname === '/api/agents/scan-local') {
        const snap = await agentsManager.refreshLocalScanAsync(false);
        return sendJson(res, 200, snap);
      }

      if (req.method === 'POST' && pathname === '/api/agents/test') {
        const body = await readJsonBody(req);
        const result = await agentsManager.testConnection(body);
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/openai/models') {
        const body = await readJsonBody(req);
        const { decryptSecret } = require('./secret-vault');
        const existing = body.agentId ? agentsManager.getAgentById(body.agentId) : null;
        const rawKey = String(body.apiKey || '').trim();
        const usingNewKey = Boolean(rawKey && !rawKey.includes('****'));
        const key = usingNewKey ? rawKey : decryptSecret(existing?.apiKey || '');
        // Never send a stored decrypted API key to a caller-overridden baseUrl
        const targetBaseUrl = !usingNewKey && existing ? (existing.baseUrl || existing.command) : body.baseUrl;
        if (!targetBaseUrl) return sendJson(res, 400, { error: '缺少接口地址 baseUrl' });
        const models = await fetchModels(targetBaseUrl, key);
        return sendJson(res, 200, { models });
      }

      if (req.method === 'GET' && pathname === '/api/openai/presets') {
        return sendJson(res, 200, { presets: API_PROVIDER_PRESETS });
      }

      if (req.method === 'POST' && pathname === '/api/agents/fetch-favicon') {
        const body = await readJsonBody(req);
        const iconUrl = await fetchFaviconForUrl(body.baseUrl, body.agentId || 'api');
        if (!iconUrl) return sendJson(res, 200, { ok: false, iconUrl: null });
        return sendJson(res, 200, { ok: true, iconUrl });
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        return sendJson(res, 200, pool.getStatusSnapshot());
      }

      if (req.method === 'GET' && pathname === '/api/browsers') {
        const refresh = urlObj.searchParams.get('refresh') === '1';
        return sendJson(res, 200, browserRegistry.getPublicState(refresh));
      }

      if (req.method === 'POST' && pathname === '/api/browsers/settings') {
        const body = await readJsonBody(req);
        const next = browserRegistry.updateSettings(body);
        return sendJson(res, 200, { ok: true, ...next });
      }

      if (req.method === 'POST' && pathname === '/api/browsers/visibility') {
        const body = await readJsonBody(req);
        const port = Number(body.port) || (browserRegistry.resolveBrowserForAgent(body.agentId || 'gemini') || {}).port || 9229;
        const ok = await browserRegistry.setBrowserWindowVisible(port, Boolean(body.show));
        return sendJson(res, 200, { ok, port });
      }

      if (req.method === 'GET' && pathname === '/api/usage/summary') {
        return sendJson(res, 200, usageLedger.getSummary());
      }

      if (req.method === 'POST' && pathname === '/api/usage/budget') {
        const body = await readJsonBody(req);
        const summary = usageLedger.updateBudgets(body);
        broadcast('usage_updated', summary);
        return sendJson(res, 200, { ok: true, summary });
      }

      if (req.method === 'GET' && pathname === '/api/mods') {
        return sendJson(res, 200, { mods: modsStore.listAll(agentsManager.getEnabledAgents()) });
      }

      if (req.method === 'POST' && pathname === '/api/mods/import') {
        const body = await readJsonBody(req);
        const mod = modsStore.importMod(body.mod || body);
        return sendJson(res, 200, { ok: true, mod, mods: modsStore.listAll(agentsManager.getEnabledAgents()) });
      }

      const modDelMatch = pathname.match(/^\/api\/mods\/([^/]+)$/);
      if (modDelMatch && req.method === 'DELETE') {
        const ok = modsStore.deleteMod(decodeURIComponent(modDelMatch[1]));
        return sendJson(res, 200, { ok, mods: modsStore.listAll(agentsManager.getEnabledAgents()) });
      }

      if (req.method === 'POST' && pathname === '/api/mods/create-group') {
        const body = await readJsonBody(req);
        const mod = modsStore.getById(body.modId) || body.mod;
        if (!mod) return sendJson(res, 404, { error: '未找到该协作模板' });
        const grpPayload = instantiateGroupFromMod({
          mod,
          slotAssignments: body.slotAssignments || {},
          customName: body.name,
          customSlots: body.slots,
          customRule: body.groupRule,
          parallelMode: body.parallelMode,
          workspaceDir: body.workspaceDir || store.state.unifiedRootDir,
          agents: agentsManager.getEnabledAgents(),
        });
        const conv = store.createGroup(grpPayload);
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, conversation: conv });
      }

      if (req.method === 'POST' && pathname === '/api/agents/icon') {
        const body = await readJsonBody(req);
        const iconUrl = agentsManager.saveUploadedIcon(body.data || body.filePath);
        return sendJson(res, 200, { ok: true, iconUrl });
      }

      if (req.method === 'POST' && pathname === '/api/agents/extract-icon') {
        const body = await readJsonBody(req);
        const iconUrl = agentsManager.extractIconFromLocalApp(body.filePath, body.agentId);
        return sendJson(res, 200, { ok: true, iconUrl });
      }

      // Internal protected MCP group-chat bridge endpoints (per-conv, per-agent HMAC identity binding)
      if (pathname.startsWith('/api/mcp/group/')) {
        const hdrToken = String(req.headers['x-hub-mcp-token'] || '');
        const hdrConv = String(req.headers['x-hub-mcp-conv'] || '');
        const hdrAgent = String(req.headers['x-hub-mcp-agent'] || '');
        if (req.method === 'GET' && pathname === '/api/mcp/group/members') {
          const convId = urlObj.searchParams.get('convId') || '';
          const boundConv = hdrConv || convId;
          if (convId !== boundConv || !verifyMcpToken(hdrToken, boundConv, hdrAgent)) {
            return sendJson(res, 403, { error: 'MCP 鉴权失败' });
          }
          return sendJson(res, 200, router.listGroupMembersForMcp(convId));
        }
        if (req.method === 'GET' && pathname === '/api/mcp/group/messages') {
          const convId = urlObj.searchParams.get('convId') || '';
          const boundConv = hdrConv || convId;
          if (convId !== boundConv || !verifyMcpToken(hdrToken, boundConv, hdrAgent)) {
            return sendJson(res, 403, { error: 'MCP 鉴权失败' });
          }
          const limit = Number(urlObj.searchParams.get('limit')) || 15;
          return sendJson(res, 200, router.readGroupMessagesForMcp(convId, limit));
        }
        if (req.method === 'POST' && pathname === '/api/mcp/group/post') {
          const body = await readJsonBody(req);
          const convId = String(body.convId || '');
          const agentId = String(body.agentId || '');
          const boundConv = hdrConv || convId;
          const boundAgent = hdrAgent || agentId;
          if (convId !== boundConv || agentId !== boundAgent || !verifyMcpToken(hdrToken, boundConv, boundAgent)) {
            return sendJson(res, 403, { error: 'MCP 鉴权失败' });
          }
          return sendJson(res, 200, router.handleMcpPost(body));
        }
        return sendJson(res, 403, { error: 'MCP 鉴权失败' });
      }

      // External commander protocol (Streamable HTTP MCP + REST API)
      if (req.method === 'POST' && pathname === '/mcp') {
        const body = await readJsonBody(req);
        return await externalController.handleMcpHttp(req, res, urlObj, body);
      }

      if (req.method === 'GET' && pathname === '/api/ext/info') {
        if (!verifyUiToken(req, urlObj) && !externalController.checkAuth(req, urlObj).ok) {
          return sendJson(res, 403, { error: '仅限本应用界面或携带有效密钥访问' });
        }
        return sendJson(res, 200, externalController.getClientSetupInfo());
      }

      if (req.method === 'POST' && pathname === '/api/ext/config') {
        if (!verifyUiToken(req, urlObj) && !externalController.checkAuth(req, urlObj).ok) {
          return sendJson(res, 403, { error: '仅限本应用界面或携带有效密钥访问' });
        }
        const body = await readJsonBody(req);
        return sendJson(res, 200, externalController.updateConfig(body));
      }

      if (pathname.startsWith('/api/ext/')) {
        return await externalController.handleRest(req, res, pathname, urlObj, readJsonBody);
      }

      if (req.method === 'POST' && pathname === '/api/agents/save') {
        const body = await readJsonBody(req);
        const saved = agentsManager.upsertAgent(body);
        pool.evictAgent(saved.id);
        refreshAgentsLive();
        return sendJson(res, 200, { ok: true, agent: saved, manage: agentsManager.getManagementSnapshotCached() });
      }

      // Live model & thinking-effort capabilities
      const capMatch = pathname.match(/^\/api\/agents\/([^/]+)\/capabilities$/);
      if (capMatch && req.method === 'GET') {
        const agentId = decodeURIComponent(capMatch[1]);
        const cwd = urlObj.searchParams.get('cwd') || store.state.unifiedRootDir;
        const caps = await pool.probeCapabilities(agentId, cwd);
        return sendJson(res, 200, caps);
      }

      const setMatch = pathname.match(/^\/api\/agents\/([^/]+)\/settings$/);
      if (setMatch && req.method === 'POST') {
        const agentId = decodeURIComponent(setMatch[1]);
        const body = await readJsonBody(req);
        const ag = agentsManager.updateAgentSettings(agentId, {
          defaultModel: body.model,
          defaultEffort: body.effort,
          defaultWebMode: body.webMode,
        });
        if (!ag) return sendJson(res, 404, { error: '未找到该 AI' });
        await pool.applyLiveSetting(agentId, { model: body.model, effort: body.effort, webMode: body.webMode });
        broadcast('agents_changed', {
          agents: agentsManager.getPublicEnabledAgents(),
          ...store.getPublicSnapshot(),
        });
        return sendJson(res, 200, { ok: true, agent: ag });
      }

      const authMatch = pathname.match(/^\/api\/agents\/([^/]+)\/authenticate$/);
      if (authMatch && req.method === 'POST') {
        const agentId = decodeURIComponent(authMatch[1]);
        const body = await readJsonBody(req);
        const result = await pool.authenticateAgent(
          agentId,
          body.methodId || 'internal',
          store.state.unifiedRootDir
        );
        return sendJson(res, 200, result);
      }

      const renameMatch = pathname.match(/^\/api\/agents\/([^/]+)\/rename$/);
      if (renameMatch && req.method === 'POST') {
        const agentId = decodeURIComponent(renameMatch[1]);
        const body = await readJsonBody(req);
        const ag = agentsManager.renameAgent(agentId, body.name);
        pool.evictAgent(agentId);
        router.resetAgentPrimed(agentId);
        refreshAgentsLive();
        return sendJson(res, 200, { ok: true, agent: ag });
      }

      const enabledMatch = pathname.match(/^\/api\/agents\/([^/]+)\/enabled$/);
      if (enabledMatch && req.method === 'POST') {
        const agentId = decodeURIComponent(enabledMatch[1]);
        const body = await readJsonBody(req);
        const ag = agentsManager.setAgentEnabled(agentId, Boolean(body.enabled));
        if (!ag) return sendJson(res, 404, { error: '未找到该 AI' });
        if (!ag.enabled) pool.evictAgent(agentId);
        refreshAgentsLive();
        return sendJson(res, 200, { ok: true, agent: ag, manage: agentsManager.getManagementSnapshotCached() });
      }

      const pinMatch = pathname.match(/^\/api\/agents\/([^/]+)\/pin$/);
      if (pinMatch && req.method === 'POST') {
        const agentId = decodeURIComponent(pinMatch[1]);
        const ag = agentsManager.togglePinAgent(agentId);
        refreshAgentsLive();
        return sendJson(res, 200, { ok: true, agent: ag });
      }

      if (req.method === 'POST' && pathname === '/api/personas/preset') {
        const body = await readJsonBody(req);
        const snap =
          body.action === 'apply_recommended'
            ? store.applyRecommendedPersonas(RECOMMENDED_ROLE_PRESETS, agentsManager.getEnabledAgents())
            : store.clearAllPersonas();
        router.resetAllPrimed();
        broadcast('agents_changed', {
          agents: agentsManager.getPublicEnabledAgents(),
          ...snap,
        });
        return sendJson(res, 200, { ok: true, ...snap });
      }

      if (req.method === 'POST' && pathname === '/api/onboarding/complete') {
        const body = await readJsonBody(req);
        agentsManager.completeOnboarding(body.agents || []);
        const nextEnabled = agentsManager.getEnabledAgents();
        if (body.unifiedRootDir) {
          store.setUnifiedRoot(body.unifiedRootDir, nextEnabled);
        }
        store.syncWithAgents(nextEnabled);
        if (body.applyRecommendedRoles) {
          store.applyRecommendedPersonas(RECOMMENDED_ROLE_PRESETS, nextEnabled);
        } else {
          store.clearAllPersonas();
        }
        pool.updateAgents(nextEnabled);
        router.updateAgents(nextEnabled);
        router.resetAllPrimed();
        const snap = store.getPublicSnapshot();
        broadcast('agents_changed', {
          agents: agentsManager.getPublicEnabledAgents(),
          onboardingDone: true,
          ...snap,
        });
        return sendJson(res, 200, { ok: true, onboardingDone: true, ...snap });
      }

      if (req.method === 'GET' && pathname === '/api/workspace-image') {
        const secFetch = String(req.headers['sec-fetch-site'] || '').toLowerCase();
        if (secFetch === 'cross-site') {
          return sendJson(res, 403, { error: '禁止跨站读取工作区图片' });
        }
        const convId = urlObj.searchParams.get('convId') || '';
        const relFile = urlObj.searchParams.get('file') || '';
        const conv = store.getConversation(convId);
        const baseDir = realpathSafe((conv && conv.workspaceDir) || store.state.unifiedRootDir || dataDir);
        const rootDir = realpathSafe(store.state.unifiedRootDir || baseDir);
        const candidate = realpathSafe(path.resolve(baseDir, relFile));
        const allowed = isPathWithin(candidate, baseDir) || isPathWithin(candidate, rootDir);
        const ext = path.extname(candidate).toLowerCase();
        if (!allowed || !['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext) || !fs.existsSync(candidate)) {
          res.writeHead(404, BASE_SECURITY_HEADERS);
          res.end('Not found');
          return;
        }
        res.writeHead(200, {
          ...BASE_SECURITY_HEADERS,
          'Content-Security-Policy': 'sandbox',
          'Content-Type': MIME_TYPES[ext] || 'image/png',
          'Cache-Control': 'no-cache',
        });
        fs.createReadStream(candidate).pipe(res);
        return;
      }

      const cloneMatch = pathname.match(/^\/api\/agents\/([^/]+)\/clone$/);
      if (cloneMatch && req.method === 'POST') {
        const agentId = decodeURIComponent(cloneMatch[1]);
        const body = await readJsonBody(req);
        const cloned = agentsManager.cloneAgent(agentId, body.name);
        refreshAgentsLive();
        return sendJson(res, 200, { ok: true, agent: cloned, manage: agentsManager.getManagementSnapshotCached() });
      }

      const agentDelMatch = pathname.match(/^\/api\/agents\/([^/]+)$/);
      if (agentDelMatch && req.method === 'DELETE') {
        const agentId = decodeURIComponent(agentDelMatch[1]);
        pool.evictAgent(agentId);
        const ok = agentsManager.deleteAgent(agentId);
        if (!ok) return sendJson(res, 404, { error: '未找到该 AI' });
        refreshAgentsLive();
        return sendJson(res, 200, { ok: true, manage: agentsManager.getManagementSnapshotCached() });
      }

      // Unified AI root folder setup
      if (req.method === 'POST' && pathname === '/api/workspace/unified-root') {
        const body = await readJsonBody(req);
        const snap = store.setUnifiedRoot(body.rootDir, agentsManager.getEnabledAgents());
        broadcast('agents_changed', {
          agents: agentsManager.getPublicEnabledAgents(),
          ...snap,
        });
        return sendJson(res, 200, { ok: true, ...snap });
      }

      if (req.method === 'POST' && pathname === '/api/workspace/guard-mode') {
        const body = await readJsonBody(req);
        const mode = store.setWorkspaceGuardMode(body.mode);
        broadcast('agents_changed', {
          agents: agentsManager.getPublicEnabledAgents(),
          ...store.getPublicSnapshot(),
        });
        return sendJson(res, 200, { ok: true, workspaceGuardMode: mode });
      }

      if (req.method === 'POST' && pathname === '/api/theme') {
        const body = await readJsonBody(req);
        store.setTheme(body.theme);
        return sendJson(res, 200, { ok: true, theme: store.state.theme });
      }

      if (req.method === 'POST' && pathname === '/api/persona') {
        const body = await readJsonBody(req);
        if (!body.agentId) return sendJson(res, 400, { error: '缺少 agentId' });
        store.setPersona(body.agentId, body.persona);
        return sendJson(res, 200, { ok: true, personas: store.state.personas });
      }

      if (req.method === 'POST' && pathname === '/api/groups') {
        const body = await readJsonBody(req);
        const conv = store.createGroup(body);
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, conversation: conv });
      }

      const groupMatch = pathname.match(/^\/api\/groups\/([^/]+)$/);
      if (groupMatch && req.method === 'PUT') {
        const convId = decodeURIComponent(groupMatch[1]);
        const body = await readJsonBody(req);
        const conv = store.updateGroup(convId, body);
        if (!conv) return sendJson(res, 404, { error: '未找到该群聊' });
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, conversation: conv });
      }
      if (groupMatch && req.method === 'DELETE') {
        const convId = decodeURIComponent(groupMatch[1]);
        router.resetConversation(convId);
        const ok = store.deleteGroup(convId);
        if (!ok) return sendJson(res, 404, { error: '无法删除该会话' });
        broadcast('conv_deleted', { convId });
        return sendJson(res, 200, { ok: true });
      }

      const wsMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/workspace$/);
      if (wsMatch && req.method === 'POST') {
        const convId = decodeURIComponent(wsMatch[1]);
        const body = await readJsonBody(req);
        router.resetConversation(convId);
        const conv = store.setWorkspace(convId, body.workspaceDir);
        if (!conv) return sendJson(res, 400, { error: '目录无效' });
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, conversation: conv });
      }

      const clearMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/clear$/);
      if (clearMatch && req.method === 'POST') {
        const convId = decodeURIComponent(clearMatch[1]);
        router.resetConversation(convId);
        const conv = store.clearMessages(convId);
        if (!conv) return sendJson(res, 404, { error: '会话不存在' });
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, conversation: conv });
      }

      const stopMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/stop$/);
      if (stopMatch && req.method === 'POST') {
        const convId = decodeURIComponent(stopMatch[1]);
        router.stopConversation(convId);
        return sendJson(res, 200, { ok: true });
      }

      const parallelMatch = pathname.match(/^\/api\/groups\/([^/]+)\/parallel$/);
      if (parallelMatch && req.method === 'POST') {
        const convId = decodeURIComponent(parallelMatch[1]);
        const body = await readJsonBody(req);
        const conv = store.updateGroup(convId, { parallelMode: Boolean(body.parallelMode) });
        if (!conv) return sendJson(res, 404, { error: '未找到该群聊' });
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, conversation: conv });
      }

      const newTopicMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/new-topic$/);
      if (newTopicMatch && req.method === 'POST') {
        const convId = decodeURIComponent(newTopicMatch[1]);
        const body = await readJsonBody(req);
        router.resetConversation(convId);
        const divider = store.insertTopicDivider(convId, body.title);
        if (!divider) return sendJson(res, 404, { error: '会话不存在' });
        broadcast('message_added', { convId, message: divider });
        return sendJson(res, 200, { ok: true, divider });
      }

      const renTopicMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/topics\/([^/]+)\/rename$/);
      if (renTopicMatch && req.method === 'POST') {
        const convId = decodeURIComponent(renTopicMatch[1]);
        const tid = decodeURIComponent(renTopicMatch[2]);
        const body = await readJsonBody(req);
        const t = store.renameTopicDivider(convId, tid, body.title);
        if (!t) return sendJson(res, 404, { error: '未找到该话题' });
        broadcast('message_updated', { convId, msgId: tid, patch: t });
        return sendJson(res, 200, { ok: true, topic: t });
      }

      const exportMdMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/export-md$/);
      if (exportMdMatch && req.method === 'GET') {
        const convId = decodeURIComponent(exportMdMatch[1]);
        const topicId = urlObj.searchParams.get('topicId') || '';
        const out = store.exportConversationMarkdown(convId, topicId);
        if (!out) return sendJson(res, 404, { error: '会话不存在' });
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(out.filename)}`,
        });
        res.end(out.content);
        return;
      }

      const attMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/attachments$/);
      if (attMatch && req.method === 'POST') {
        const convId = decodeURIComponent(attMatch[1]);
        const body = await readJsonBody(req);
        const conv = store.getConversation(convId);
        const baseDir = (conv && conv.workspaceDir) || store.state.unifiedRootDir || dataDir;
        const attDir = path.join(baseDir, '.attachments');
        if (!fs.existsSync(attDir)) fs.mkdirSync(attDir, { recursive: true });
        const rawData = String(body.dataUrl || '');
        const m = rawData.match(/^data:([^;]+);base64,(.+)$/);
        if (!m) return sendJson(res, 400, { error: '附件格式无效' });
        const mime = m[1];
        const safeName = String(body.name || 'file').replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_').slice(0, 60);
        const filename = `${Date.now()}_${safeName}`;
        const absPath = path.join(attDir, filename);
        fs.writeFileSync(absPath, Buffer.from(m[2], 'base64'));
        return sendJson(res, 200, {
          ok: true,
          attachment: {
            name: body.name || filename,
            relPath: `.attachments/${filename}`,
            absPath,
            mime,
            isImage: /^image\//i.test(mime),
          },
        });
      }

      const msgMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/messages$/);
      if (msgMatch && req.method === 'POST') {
        const convId = decodeURIComponent(msgMatch[1]);
        const body = await readJsonBody(req);
        if (router.isRunning(convId)) {
          return sendJson(res, 409, { error: '当前对话正在执行中，可点击上方「立即停止」打断后再发。' });
        }
        router.handleUserMessage(convId, body.text, body.attachments || [], { bypassBudget: Boolean(body.bypassBudget) }).catch((err) => {
          console.error('[handleUserMessage error]', err);
        });
        return sendJson(res, 200, { ok: true });
      }

      const relayMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/relay$/);
      if (relayMatch && req.method === 'POST') {
        const convId = decodeURIComponent(relayMatch[1]);
        const body = await readJsonBody(req);
        if (router.isRunning(convId)) {
          return sendJson(res, 409, { error: '当前对话正在执行中，请等待完成或点击「立即停止」后再唤醒接力。' });
        }
        let targets;
        try {
          const info = router.getRelayTargetsForMessage(convId, body.msgId);
          targets = info.targets;
          if (!targets || targets.length === 0) {
            return sendJson(res, 400, { error: '这条消息里没有可唤醒的其他群成员。' });
          }
        } catch (err) {
          return sendJson(res, 400, { error: err.message || '无法发起接力' });
        }
        router.triggerMessageRelay(convId, body.msgId, { bypassBudget: Boolean(body.bypassBudget) }).catch((err) => {
          console.error('[triggerMessageRelay error]', err);
        });
        return sendJson(res, 200, { ok: true, targets });
      }

      if (req.method === 'GET' && pathname.startsWith('/extracted-icons/')) {
        return serveSafeFile(res, EXTRACTED_ICONS_DIR, pathname.slice('/extracted-icons/'.length), { sandbox: true });
      }

      if (req.method === 'GET' && pathname.startsWith('/user-icons/')) {
        return serveSafeFile(res, USER_ICONS_DIR, pathname.slice('/user-icons/'.length), { sandbox: true });
      }

      if (req.method === 'GET') {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        return serveSafeFile(res, PUBLIC_DIR, rel);
      }

      sendJson(res, 404, { error: '未知接口' });
    } catch (err) {
      sendJson(res, 500, { error: err.message || '服务器内部错误' });
    }
  });

  return {
    server,
    store,
    uiToken,
    setHubUrl(hubUrl) {
      pool.setMcpBridge({ hubUrl, mcpToken, signToken: signMcpToken });
      externalController.setHubUrl(hubUrl);
    },
    dispose() {
      try {
        pool.disposeAll();
      } catch (_e) {}
      try {
        if (browserRegistry && typeof browserRegistry.dispose === 'function') browserRegistry.dispose();
      } catch (_e) {}
      for (const client of sseClients) {
        try {
          client.end();
        } catch (_e) {}
      }
      sseClients.clear();
      try {
        server.close();
      } catch (_e) {}
    },
  };
}

function startHubServer(port = Number(process.env.AI_HUB_PORT) || 17880, host = '127.0.0.1') {
  const hub = createHubServer();
  return new Promise((resolve, reject) => {
    const onListen = () => {
      const addr = hub.server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const url = `http://${host}:${actualPort}`;
      hub.setHubUrl(url);
      resolve({ ...hub, port: actualPort, url });
    };
    const onError = (err) => {
      if (err && err.code === 'EADDRINUSE' && port !== 0) {
        console.warn(`[hub] 端口 ${port} 已被占用，自动切换至空闲端口`);
        hub.server.once('error', reject);
        hub.server.listen(0, host, onListen);
      } else {
        reject(err);
      }
    };
    hub.server.once('error', onError);
    hub.server.listen(port, host, () => {
      hub.server.removeListener('error', onError);
      onListen();
    });
  });
}

if (require.main === module) {
  startHubServer()
    .then(({ url, uiToken, dispose }) => {
      console.log(`AI 工作群服务已启动（含会话令牌，请通过以下完整链接访问）: ${url}/?uiToken=${uiToken}`);
      process.on('SIGINT', () => {
        dispose();
        process.exit(0);
      });
      process.on('SIGTERM', () => {
        dispose();
        process.exit(0);
      });
    })
    .catch((err) => {
      console.error('启动失败:', err);
      process.exit(1);
    });
}

module.exports = { createHubServer, startHubServer, tightenDataDirAcl, APP_CSP };
