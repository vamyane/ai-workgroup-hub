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
const { ArtifactTracker, computeFileSha256_16 } = require('./artifact-tracker');
const {
  setCharter,
  addDecision,
  updateDecisionStatus,
  deleteDecision,
  createTask,
  claimTask,
  updateTask,
  deleteTask,
  setSummarizer,
  addBridgedFile,
  removeBridgedFile,
} = require('./collab-board');
const { resolveBridgeFile, isSensitiveFilePath } = require('./context-bridge');
const { GuardApprovalManager } = require('./guard-approvals');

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
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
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
  const artifactTracker = new ArtifactTracker(dataDir);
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

  const guardApprovals = new GuardApprovalManager({
    onPending: (info) => broadcast('guard_approval_pending', info),
    onResolved: ({ id, decision, info }) => {
      broadcast('guard_approval_resolved', { id, decision, info });
      if (decision === 'allow_once' || decision === 'allow_readonly_dir' || decision === 'timeout') {
        const label =
          decision === 'allow_once'
            ? `已一次性放行【${info.agentName}】访问：${info.blockedPath}`
            : decision === 'allow_readonly_dir'
            ? `已将 ${info.suggestedDir || info.blockedPath} 加入只读白名单并放行【${info.agentName}】`
            : `目录守卫确认已超时，已自动拒绝【${info.agentName}】访问：${info.blockedPath}`;
        try {
          const msg = store.appendMessage(info.convId, {
            role: 'system',
            text: `🛡️ ${label}`,
            status: 'done',
          });
          if (msg) broadcast('message_added', { convId: info.convId, message: msg });
        } catch (_e) {}
      }
    },
  });

  const pool = new RunnerPool(new Map(enabledAgents.map((a) => [a.id, a])), dataDir, {
    browserRegistry,
    onActivity: (status) => broadcast('agent_activity', status),
    getGuardMode: () => (store.state.workspaceGuardMode === 'strict' ? 'strict' : 'guide'),
    getExtraReadOnlyDirs: () => (Array.isArray(store.state.extraReadOnlyDirs) ? store.state.extraReadOnlyDirs : []),
    addExtraReadOnlyDir: (dir) => {
      const next = store.addExtraReadOnlyDir(dir);
      broadcast('agents_changed', {
        agents: agentsManager.getPublicEnabledAgents(),
        ...store.getPublicSnapshot(),
      });
      return next;
    },
    requestApproval: (info) => guardApprovals.requestApproval(info),
    guardApprovals,
    sessionStore,
  });

  const router = new GroupRouter({
    agents: enabledAgents,
    store,
    pool,
    usageLedger,
    sessionStore,
    artifactTracker,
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
    const allowQs =
      urlObj &&
      (urlObj.pathname === '/api/events' ||
        urlObj.pathname === '/api/workspace-file' ||
        urlObj.pathname === '/api/workspace-image');
    const qs = allowQs ? String(urlObj.searchParams.get('uiToken') || '').trim() : '';
    const provided = hdr || qs;
    if (!provided) return false;
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(uiToken, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function resolveWorkspacePreviewPath(convId, rawPath) {
    const input = String(rawPath || '').trim();
    if (!input) return null;
    const conv = store.getConversation(convId);
    const baseDir = realpathSafe((conv && conv.workspaceDir) || store.state.unifiedRootDir || dataDir);
    const rootDir = realpathSafe(store.state.unifiedRootDir || baseDir);
    const realDataDir = realpathSafe(dataDir);
    const absCandidate = realpathSafe(path.isAbsolute(input) ? input : path.resolve(baseDir, input));
    if (isPathWithin(absCandidate, realDataDir) || isSensitiveFilePath(absCandidate)) return null;
    const allowed =
      isPathWithin(absCandidate, baseDir) ||
      isPathWithin(absCandidate, rootDir);
    if (!allowed || !fs.existsSync(absCandidate)) return null;
    let stat;
    try {
      stat = fs.statSync(absCandidate);
      if (!stat.isFile()) return null;
    } catch (_e) {
      return null;
    }
    const relPath = isPathWithin(absCandidate, baseDir)
      ? path.relative(baseDir, absCandidate).replace(/\\/g, '/')
      : isPathWithin(absCandidate, rootDir)
      ? path.relative(rootDir, absCandidate).replace(/\\/g, '/')
      : path.basename(absCandidate);
    return { absPath: absCandidate, relPath, stat };
  }

  function classifyPreviewKind(ext) {
    if (ext === '.md' || ext === '.markdown') return 'markdown';
    if (ext === '.html' || ext === '.htm') return 'html';
    if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) return 'image';
    if (['.mp4', '.webm'].includes(ext)) return 'video';
    if (['.txt', '.json', '.js', '.mjs', '.cjs', '.ts', '.py', '.css', '.yml', '.yaml', '.csv', '.log', '.xml', '.toml'].includes(ext)) {
      return 'text';
    }
    return 'binary';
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

      // Per-session UI auth guard for all internal /api/* endpoints
      const isExternalAuthEndpoint = pathname.startsWith('/api/ext/');
      const isMcpAuthEndpoint = pathname.startsWith('/api/mcp/');
      if (
        pathname.startsWith('/api/') &&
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
        await Promise.race([
          pool.probeWebHealthPassive().catch(() => {}),
          new Promise((r) => setTimeout(r, 1200)),
        ]);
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
          pendingApprovals: guardApprovals.listPending(),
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
        if (req.method === 'GET' && pathname === '/api/mcp/group/tasks') {
          const convId = urlObj.searchParams.get('convId') || '';
          const boundConv = hdrConv || convId;
          if (convId !== boundConv || !verifyMcpToken(hdrToken, boundConv, hdrAgent)) {
            return sendJson(res, 403, { error: 'MCP 鉴权失败' });
          }
          return sendJson(res, 200, router.listTasksForMcp(convId));
        }
        if (req.method === 'POST' && pathname === '/api/mcp/group/tasks/claim') {
          const body = await readJsonBody(req);
          const convId = String(body.convId || '');
          const agentId = String(body.agentId || '');
          const boundConv = hdrConv || convId;
          const boundAgent = hdrAgent || agentId;
          if (convId !== boundConv || agentId !== boundAgent || !verifyMcpToken(hdrToken, boundConv, boundAgent)) {
            return sendJson(res, 403, { error: 'MCP 鉴权失败' });
          }
          return sendJson(res, 200, router.claimTaskForMcp({ convId, agentId, taskId: body.taskId }));
        }
        if (req.method === 'POST' && pathname === '/api/mcp/group/tasks/update') {
          const body = await readJsonBody(req);
          const convId = String(body.convId || '');
          const agentId = String(body.agentId || '');
          const boundConv = hdrConv || convId;
          const boundAgent = hdrAgent || agentId;
          if (convId !== boundConv || agentId !== boundAgent || !verifyMcpToken(hdrToken, boundConv, boundAgent)) {
            return sendJson(res, 403, { error: 'MCP 鉴权失败' });
          }
          return sendJson(res, 200, router.updateTaskForMcp({
            convId,
            agentId,
            taskId: body.taskId,
            status: body.status,
            artifactPath: body.artifactPath,
            note: body.note,
          }));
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
        const liveRes = await pool.applyLiveSetting(agentId, {
          model: body.model,
          effort: body.effort,
          webMode: body.webMode,
          cwd: body.cwd || store.state.unifiedRootDir,
        });
        let updatedAg = ag;
        if (
          liveRes &&
          liveRes.capabilities &&
          liveRes.capabilities.mode === 'acp' &&
          liveRes.effectiveEffort !== undefined &&
          liveRes.effectiveEffort !== ag.defaultEffort
        ) {
          updatedAg = agentsManager.updateAgentSettings(agentId, {
            defaultEffort: liveRes.effectiveEffort,
          }) || ag;
        }
        broadcast('agents_changed', {
          agents: agentsManager.getPublicEnabledAgents(),
          ...store.getPublicSnapshot(),
        });
        return sendJson(res, 200, {
          ok: true,
          agent: updatedAg,
          capabilities: (liveRes && liveRes.capabilities) || null,
        });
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

        if (req.method === 'GET' && pathname === '/api/workspace-file-info') {
        const convId = urlObj.searchParams.get('convId') || '';
        const rawPath = urlObj.searchParams.get('path') || '';
        const info = resolveWorkspacePreviewPath(convId, rawPath);
        if (!info) return sendJson(res, 404, { error: '文件不存在或超出当前工作区范围' });
        const ext = path.extname(info.absPath).toLowerCase();
        const kind = classifyPreviewKind(ext);
        let sha256_16 = '';
        if (info.stat.size <= 150 * 1024 * 1024) {
          try { sha256_16 = computeFileSha256_16(info.absPath); } catch (_e) {}
        }
        let content = '';
        let truncated = false;
        if (kind === 'markdown' || kind === 'text' || kind === 'html') {
          const maxRead = 1.5 * 1024 * 1024;
          try {
            if (info.stat.size > maxRead) {
              const fd = fs.openSync(info.absPath, 'r');
              try {
                const buf = Buffer.allocUnsafe(maxRead);
                const bytes = fs.readSync(fd, buf, 0, maxRead, 0);
                content = buf.subarray(0, bytes).toString('utf8');
              } finally {
                fs.closeSync(fd);
              }
              truncated = true;
            } else {
              content = fs.readFileSync(info.absPath, 'utf8');
            }
          } catch (_e) {
            return sendJson(res, 500, { error: '读取文件内容失败' });
          }
        }
        const streamUrl = `/api/workspace-file?convId=${encodeURIComponent(convId)}&path=${encodeURIComponent(info.absPath)}`;
        return sendJson(res, 200, {
          ok: true,
          name: path.basename(info.absPath),
          absPath: info.absPath,
          relPath: info.relPath,
          ext,
          kind,
          size: info.stat.size,
          mtimeMs: info.stat.mtimeMs,
          sha256_16,
          content,
          truncated,
          streamUrl,
        });
      }

      if (req.method === 'GET' && pathname === '/api/workspace-file') {
        const secFetch = String(req.headers['sec-fetch-site'] || '').toLowerCase();
        if (secFetch === 'cross-site') {
          return sendJson(res, 403, { error: '禁止跨站读取工作区文件' });
        }
        const convId = urlObj.searchParams.get('convId') || '';
        const rawPath = urlObj.searchParams.get('path') || '';
        const info = resolveWorkspacePreviewPath(convId, rawPath);
        if (!info) {
          res.writeHead(404, BASE_SECURITY_HEADERS);
          res.end('Not found');
          return;
        }
        const ext = path.extname(info.absPath).toLowerCase();
        const total = info.stat.size;
        const mime = MIME_TYPES[ext] || 'application/octet-stream';
        const baseHeaders = {
          ...BASE_SECURITY_HEADERS,
          'Content-Security-Policy': 'sandbox',
          'Content-Type': mime,
          'Cache-Control': 'no-cache',
          'Accept-Ranges': 'bytes',
        };
        const range = req.headers.range;
        if (range && (ext === '.mp4' || ext === '.webm')) {
          const m = String(range).match(/^bytes=(\d*)-(\d*)$/);
          if (m) {
            const start = m[1] ? Number(m[1]) : 0;
            const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
            if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end >= start && start < total) {
              res.writeHead(206, {
                ...baseHeaders,
                'Content-Range': `bytes ${start}-${end}/${total}`,
                'Content-Length': String(end - start + 1),
              });
              fs.createReadStream(info.absPath, { start, end }).pipe(res);
              return;
            }
          }
        }
        res.writeHead(200, { ...baseHeaders, 'Content-Length': String(total) });
        fs.createReadStream(info.absPath).pipe(res);
        return;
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
        const realDataDir = realpathSafe(dataDir);
        const candidate = realpathSafe(path.resolve(baseDir, relFile));
        const allowed =
          !isPathWithin(candidate, realDataDir) &&
          (isPathWithin(candidate, baseDir) || isPathWithin(candidate, rootDir));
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

      if (req.method === 'POST' && pathname === '/api/workspace/readonly-dirs') {
        const body = await readJsonBody(req);
        const dirs = store.setExtraReadOnlyDirs(body.dirs);
        broadcast('agents_changed', {
          agents: agentsManager.getPublicEnabledAgents(),
          ...store.getPublicSnapshot(),
        });
        return sendJson(res, 200, { ok: true, extraReadOnlyDirs: dirs });
      }

      if (req.method === 'GET' && pathname === '/api/guard-approvals') {
        const convId = urlObj.searchParams.get('convId') || null;
        return sendJson(res, 200, { ok: true, approvals: guardApprovals.listPending(convId) });
      }

      const approvalDecideMatch = pathname.match(/^\/api\/guard-approvals\/([^/]+)\/decide$/);
      if (approvalDecideMatch && req.method === 'POST') {
        const apId = decodeURIComponent(approvalDecideMatch[1]);
        const body = await readJsonBody(req);
        const resDec = guardApprovals.decide(apId, String(body.decision || ''));
        if (!resDec.ok) return sendJson(res, resDec.status || 404, resDec);
        return sendJson(res, 200, resDec);
      }

      const reauthMatch = pathname.match(/^\/api\/agents\/([^/]+)\/reauth$/);
      if (reauthMatch && req.method === 'POST') {
        const agentId = decodeURIComponent(reauthMatch[1]);
        const result = await pool.reauthAgent(agentId, store.state.unifiedRootDir);
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/agents/health-check') {
        await pool.probeWebHealthPassive().catch(() => {});
        return sendJson(res, 200, { ok: true, status: pool.getStatusSnapshot() });
      }

      // Collaboration board routes (charter, decisions, tasks, summarizer, bridged files)
      const charterMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/collab\/charter$/);
      if (charterMatch && req.method === 'POST') {
        const convId = decodeURIComponent(charterMatch[1]);
        const conv = store.getConversation(convId);
        if (!conv) return sendJson(res, 404, { error: '会话不存在' });
        const body = await readJsonBody(req);
        setCharter(conv, body.charter);
        store.save();
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, conversation: conv });
      }

      const decCreateMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/collab\/decisions$/);
      if (decCreateMatch && req.method === 'POST') {
        const convId = decodeURIComponent(decCreateMatch[1]);
        const conv = store.getConversation(convId);
        if (!conv) return sendJson(res, 404, { error: '会话不存在' });
        const body = await readJsonBody(req);
        const decision = addDecision(conv, { text: body.text, sourceMsgId: body.sourceMsgId });
        store.save();
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, decision, conversation: conv });
      }

      const decItemMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/collab\/decisions\/([^/]+)$/);
      if (decItemMatch && req.method === 'POST') {
        const conv = store.getConversation(decodeURIComponent(decItemMatch[1]));
        if (!conv) return sendJson(res, 404, { error: '会话不存在' });
        const body = await readJsonBody(req);
        const dec = updateDecisionStatus(conv, decodeURIComponent(decItemMatch[2]), body.status);
        if (!dec) return sendJson(res, 404, { error: '未找到该拍板记录' });
        store.save();
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, decision: dec, conversation: conv });
      }
      if (decItemMatch && req.method === 'DELETE') {
        const conv = store.getConversation(decodeURIComponent(decItemMatch[1]));
        if (!conv) return sendJson(res, 404, { error: '会话不存在' });
        deleteDecision(conv, decodeURIComponent(decItemMatch[2]));
        store.save();
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, conversation: conv });
      }

      const taskCreateMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/collab\/tasks$/);
      if (taskCreateMatch && req.method === 'POST') {
        const conv = store.getConversation(decodeURIComponent(taskCreateMatch[1]));
        if (!conv) return sendJson(res, 404, { error: '会话不存在' });
        const body = await readJsonBody(req);
        const task = createTask(conv, body);
        store.save();
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, task, conversation: conv });
      }

      const taskClaimMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/collab\/tasks\/([^/]+)\/claim$/);
      if (taskClaimMatch && req.method === 'POST') {
        const conv = store.getConversation(decodeURIComponent(taskClaimMatch[1]));
        if (!conv) return sendJson(res, 404, { error: '会话不存在' });
        const body = await readJsonBody(req);
        const resClaim = claimTask(conv, decodeURIComponent(taskClaimMatch[2]), {
          ownerId: body.ownerId,
          ownerName: body.ownerName,
          force: Boolean(body.force),
        });
        if (!resClaim.ok) return sendJson(res, 409, resClaim);
        store.save();
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, task: resClaim.task, conversation: conv });
      }

      const taskItemMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/collab\/tasks\/([^/]+)$/);
      if (taskItemMatch && req.method === 'POST') {
        const conv = store.getConversation(decodeURIComponent(taskItemMatch[1]));
        if (!conv) return sendJson(res, 404, { error: '会话不存在' });
        const body = await readJsonBody(req);
        const task = updateTask(conv, decodeURIComponent(taskItemMatch[2]), body);
        if (!task) return sendJson(res, 404, { error: '未找到该任务卡' });
        store.save();
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, task, conversation: conv });
      }
      if (taskItemMatch && req.method === 'DELETE') {
        const conv = store.getConversation(decodeURIComponent(taskItemMatch[1]));
        if (!conv) return sendJson(res, 404, { error: '会话不存在' });
        deleteTask(conv, decodeURIComponent(taskItemMatch[2]));
        store.save();
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, conversation: conv });
      }

      const summarizerMatch = pathname.match(/^\/api\/groups\/([^/]+)\/summarizer$/);
      if (summarizerMatch && req.method === 'POST') {
        const conv = store.getConversation(decodeURIComponent(summarizerMatch[1]));
        if (!conv || conv.type !== 'group') return sendJson(res, 404, { error: '群聊不存在' });
        const body = await readJsonBody(req);
        const summarizerId = setSummarizer(conv, body.summarizerId);
        store.save();
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, summarizerId, conversation: conv });
      }

      const approveArtMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/artifacts\/approve$/);
      if (approveArtMatch && req.method === 'POST') {
        const convId = decodeURIComponent(approveArtMatch[1]);
        const conv = store.getConversation(convId);
        if (!conv) return sendJson(res, 404, { error: '会话不存在' });
        const body = await readJsonBody(req);
        const relPath = String(body.relPath || '').trim();
        const sha = String(body.sha256_16 || '').trim().toLowerCase();
        if (!relPath || !sha) {
          return sendJson(res, 400, { ok: false, error: '缺少产物路径或哈希指纹，无法批准定稿。' });
        }
        const latest = artifactTracker.getLatestArtifact(convId, relPath);
        if (latest) {
          if (sha !== String(latest.sha256_16 || '').toLowerCase()) {
            return sendJson(res, 409, {
              ok: false,
              error: '该哈希对应旧版本或与当前最新版不一致，只能批准当前最新版。',
              currentSha256_16: latest.sha256_16,
              currentVersion: latest.version,
            });
          }
          if (latest.absPath) {
            if (!fs.existsSync(latest.absPath)) {
              return sendJson(res, 409, {
                ok: false,
                error: '该产物文件在磁盘上已不存在，无法批准定稿。',
              });
            }
            let diskHash = '';
            try {
              diskHash = computeFileSha256_16(latest.absPath);
            } catch (_e) {}
            if (!diskHash || diskHash.toLowerCase() !== sha) {
              return sendJson(res, 409, {
                ok: false,
                error: '文件在磁盘上已被外部修改，当前指纹与请求批准的版本不一致。',
                diskSha256_16: diskHash || '',
                recordedSha256_16: latest.sha256_16,
              });
            }
          }
        } else {
          const resolved = resolveWorkspacePreviewPath(convId, relPath);
          if (!resolved) {
            return sendJson(res, 404, { ok: false, error: '未找到对应的产物记录或文件，无法批准定稿。' });
          }
          let diskHash = '';
          try {
            diskHash = computeFileSha256_16(resolved.absPath);
          } catch (_e) {}
          if (!diskHash || diskHash.toLowerCase() !== sha) {
            return sendJson(res, 409, {
              ok: false,
              error: '产物未被追踪且与磁盘当前文件指纹不一致，无法批准。',
              diskSha256_16: diskHash || '',
            });
          }
        }
        const entry = artifactTracker.approveArtifact(convId, relPath, sha);
        let updatedAny = false;
        const normTarget = relPath.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
        for (const m of conv.messages || []) {
          if (!Array.isArray(m.artifacts)) continue;
          for (const a of m.artifacts) {
            if (!a || a.supersededBy) continue;
            const aRel = String(a.relPath || a.name || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
            const hashMatch = sha ? String(a.sha256_16 || '').toLowerCase() === sha : true;
            if ((aRel === normTarget || String(a.absPath || '').toLowerCase() === normTarget) && hashMatch) {
              a.status = 'approved';
              a.approvedAt = Date.now();
              updatedAny = true;
            }
          }
        }
        if (!entry && !updatedAny) {
          return sendJson(res, 404, { ok: false, error: '未找到可批准的产物记录' });
        }
        if (updatedAny) {
          store.save();
          const sys = store.appendMessage(convId, {
            role: 'system',
            text: `✅ 已批准定稿产物：${relPath}${sha ? `（sha256:${sha.slice(0, 8)}）` : ''}`,
            status: 'done',
          });
          broadcast('conv_updated', { conversation: conv });
          if (sys) broadcast('message_added', { convId, message: sys });
        }
        return sendJson(res, 200, { ok: Boolean(entry || updatedAny), artifact: entry });
      }

      const bridgeFilesMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/bridge-files$/);
      if (bridgeFilesMatch && req.method === 'POST') {
        const conv = store.getConversation(decodeURIComponent(bridgeFilesMatch[1]));
        if (!conv) return sendJson(res, 404, { error: '会话不存在' });
        const body = await readJsonBody(req);
        const resolved = resolveBridgeFile(conv, body.filePath, {
          unifiedRootDir: store.state.unifiedRootDir,
          dataDir,
        });
        if (!resolved) return sendJson(res, 400, { error: '文件不存在或超出允许的工作目录边界' });
        const item = addBridgedFile(conv, resolved);
        store.save();
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, file: item, conversation: conv });
      }

      const bridgeFileDelMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/bridge-files\/([^/]+)$/);
      if (bridgeFileDelMatch && req.method === 'DELETE') {
        const conv = store.getConversation(decodeURIComponent(bridgeFileDelMatch[1]));
        if (!conv) return sendJson(res, 404, { error: '会话不存在' });
        removeBridgedFile(conv, decodeURIComponent(bridgeFileDelMatch[2]));
        store.save();
        broadcast('conv_updated', { conversation: conv });
        return sendJson(res, 200, { ok: true, conversation: conv });
      }

      const bridgeSendMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/bridge-send$/);
      if (bridgeSendMatch && req.method === 'POST') {
        const convId = decodeURIComponent(bridgeSendMatch[1]);
        const body = await readJsonBody(req);
        router
          .sendBridgedFilesToWebAgents(convId, {
            filePath: body.filePath || '',
            agentIds: body.agentIds || null,
            note: body.note || '',
            bypassBudget: Boolean(body.bypassBudget),
          })
          .catch((err) => console.error('[bridge-send error]', err));
        return sendJson(res, 200, { ok: true });
      }

      const retryMsgMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/messages\/([^/]+)\/retry$/);
      if (retryMsgMatch && req.method === 'POST') {
        const convId = decodeURIComponent(retryMsgMatch[1]);
        const msgId = decodeURIComponent(retryMsgMatch[2]);
        const body = await readJsonBody(req);
        router.retryAgentMessage(convId, msgId, { bypassBudget: Boolean(body.bypassBudget) }).catch((err) => {
          console.error('[retryAgentMessage error]', err);
        });
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/theme') {
        const body = await readJsonBody(req);
        store.setTheme(body.theme);
        return sendJson(res, 200, { ok: true, theme: store.state.theme });
      }

      if (req.method === 'POST' && pathname === '/api/preferences') {
        const body = await readJsonBody(req);
        const prefs = store.setPreferences({
          sendKeyMode: body.sendKeyMode,
          privacyMode: body.privacyMode,
        });
        broadcast('preferences_changed', prefs);
        return sendJson(res, 200, { ok: true, ...prefs });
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
        if (body && body.maxHops !== undefined) router.syncActiveMaxHops(convId);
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
        let body = {};
        try {
          body = await readJsonBody(req, 64 * 1024);
        } catch (_e) {}
        if (body && body.agentId) {
          router.stopAgent(convId, String(body.agentId));
        } else {
          router.stopConversation(convId);
        }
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

      const maxHopsMatch = pathname.match(/^\/api\/groups\/([^/]+)\/max-hops$/);
      if (maxHopsMatch && req.method === 'POST') {
        const convId = decodeURIComponent(maxHopsMatch[1]);
        const body = await readJsonBody(req);
        const conv = store.updateGroup(convId, { maxHops: body.maxHops });
        if (!conv) return sendJson(res, 404, { error: '未找到该群聊' });
        router.syncActiveMaxHops(convId);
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
        const body = await readJsonBody(req, 32 * 1024 * 1024);
        const conv = store.getConversation(convId);
        const baseDir = (conv && conv.workspaceDir) || store.state.unifiedRootDir || dataDir;
        const attDir = path.join(baseDir, '.attachments');
        if (!fs.existsSync(attDir)) fs.mkdirSync(attDir, { recursive: true });
        const rawData = String(body.dataUrl || '');
        const m = rawData.match(/^data:([^;]*);base64,(.+)$/);
        if (!m) return sendJson(res, 400, { error: '附件格式无效' });
        const mime = m[1] || 'application/octet-stream';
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
        router.handleUserMessage(convId, body.text, body.attachments || [], { bypassBudget: Boolean(body.bypassBudget) }).catch((err) => {
          console.error('[handleUserMessage error]', err);
        });
        return sendJson(res, 200, { ok: true });
      }

      const relayMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/relay$/);
      if (relayMatch && req.method === 'POST') {
        const convId = decodeURIComponent(relayMatch[1]);
        const body = await readJsonBody(req);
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
        guardApprovals.dispose();
      } catch (_e) {}
      try {
        pool.disposeAll();
      } catch (_e) {}
      try {
        if (browserRegistry && typeof browserRegistry.dispose === 'function') browserRegistry.dispose();
      } catch (_e) {}
      for (const client of sseClients) {
        try {
          client.end();
          if (typeof client.destroy === 'function') client.destroy();
        } catch (_e) {}
      }
      sseClients.clear();
      try {
        server.close();
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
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
