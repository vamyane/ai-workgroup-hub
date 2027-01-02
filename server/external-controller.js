'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { resolveNodeExe } = require('./agent-detector');
const { encryptSecret, decryptSecret } = require('./secret-vault');

const EXTERNAL_TOOLS = [
  {
    name: 'list_conversations',
    description: '列出所有工作群与 AI 单聊会话及其成员、工作目录、运行状态。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_agents',
    description: '列出当前已启用的所有 AI 成员及其模式、默认模型、思考强度与在线忙碌状态。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read_messages',
    description: '读取指定群聊或单聊最近的聊天记录（默认 group-all 全员工作群）。',
    inputSchema: {
      type: 'object',
      properties: {
        convId: { type: 'string', description: '会话 ID（默认 group-all）' },
        limit: { type: 'number', description: '最多返回最近多少条消息（1~50，默认 20）' },
      },
    },
  },
  {
    name: 'send_task',
    description: '向指定工作群或单聊派发任务消息（默认以 Muse 身份发送），可选等待本轮及自动接力全部完成后直接返回各位 AI 的回复。',
    inputSchema: {
      type: 'object',
      properties: {
        convId: { type: 'string', description: '会话 ID（默认 group-all）' },
        text: { type: 'string', description: '任务正文，可用 @成员名 或 @所有人 指定执行者' },
        senderName: { type: 'string', description: '发件人显示名（默认 Muse）' },
        wait: { type: 'boolean', description: '是否等待执行完成再返回结果（默认 true）' },
        timeoutSec: { type: 'number', description: '等待超时秒数（10~1200，默认 1200）' },
      },
      required: ['text'],
    },
  },
  {
    name: 'trigger_relay',
    description: '根据群聊中某条 AI 消息里的 @点名，手动唤醒对应成员接力响应。',
    inputSchema: {
      type: 'object',
      properties: {
        convId: { type: 'string', description: '群聊 ID（默认 group-all）' },
        msgId: { type: 'string', description: '包含 @点名 的 AI 消息 ID' },
        wait: { type: 'boolean', description: '是否等待接力完成再返回（默认 true）' },
        timeoutSec: { type: 'number', description: '等待超时秒数（10~1200，默认 1200）' },
      },
      required: ['msgId'],
    },
  },
  {
    name: 'get_status',
    description: '查看当前各会话运行状态以及各 AI 成员是否忙碌、登录态是否正常。',
    inputSchema: {
      type: 'object',
      properties: {
        convId: { type: 'string', description: '可选，仅查看指定会话状态' },
      },
    },
  },
  {
    name: 'stop_conversation',
    description: '立即中断指定会话正在执行的任务（保留各 AI 已有对话记忆，不销毁会话）。',
    inputSchema: {
      type: 'object',
      properties: {
        convId: { type: 'string', description: '会话 ID（默认 group-all）' },
      },
    },
  },
  {
    name: 'new_topic',
    description: '在指定会话插入新话题分割线并开启全新上下文窗口（历史记录保留）。',
    inputSchema: {
      type: 'object',
      properties: {
        convId: { type: 'string', description: '会话 ID（默认 group-all）' },
        title: { type: 'string', description: '可选的新话题标题' },
      },
    },
  },
];

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function timingSafeEqualsStr(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

class ExternalController {
  constructor({ store, router, pool, agentsManager, broadcast, dataDir }) {
    this.store = store;
    this.router = router;
    this.pool = pool;
    this.agentsManager = agentsManager;
    this.broadcast = broadcast;
    this.dataDir = dataDir || process.env.AI_HUB_DATA_DIR || path.join(__dirname, '..', 'data');
    this.configPath = path.join(this.dataDir, 'external-api.json');
    this.hubUrl = `http://127.0.0.1:${Number(process.env.AI_HUB_PORT) || 17880}`;
    this.config = this._loadOrInit();
  }

  _loadOrInit() {
    try {
      if (fs.existsSync(this.configPath)) {
        const rawText = fs.readFileSync(this.configPath, 'utf8');
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed.token === 'string' && parsed.token.length >= 16) {
          const isEncrypted = parsed.token.startsWith('enc:') || parsed.token.startsWith('b64:');
          const decrypted = decryptSecret(parsed.token);
          if (decrypted && decrypted.length >= 16) {
            const cfg = {
              version: 2,
              enabled: parsed.enabled !== false,
              token: decrypted,
            };
            // Migrate legacy plaintext token on disk to secret-vault encryption
            if (!isEncrypted) this._save(cfg);
            return cfg;
          }
          console.error('[external-api] 密钥无法解密，已备份原文件并生成新配置');
        }
        const backup = `${this.configPath}.corrupt-${Date.now()}`;
        try {
          fs.copyFileSync(this.configPath, backup);
        } catch (err) {
      console.error('[external-api] 保存配置失败:', err && err.message ? err.message : err);
    }
      }
    } catch (err) {
      console.error('[external-api] 配置文件损坏，已备份:', err && err.message ? err.message : err);
      try {
        if (fs.existsSync(this.configPath)) {
          fs.copyFileSync(this.configPath, `${this.configPath}.corrupt-${Date.now()}`);
        }
      } catch (err) {
      console.error('[external-api] 保存配置失败:', err && err.message ? err.message : err);
    }
    }
    const initial = {
      version: 2,
      enabled: true,
      token: crypto.randomBytes(16).toString('hex'),
    };
    this._save(initial);
    return initial;
  }

  _save(cfg = this.config) {
    try {
      if (!fs.existsSync(this.dataDir)) fs.mkdirSync(this.dataDir, { recursive: true });
      const persisted = {
        version: 2,
        enabled: cfg.enabled !== false,
        token: encryptSecret(cfg.token),
      };
      const tmp = `${this.configPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(persisted, null, 2), 'utf8');
      fs.renameSync(tmp, this.configPath);
    } catch (err) {
      console.error('[external-api] 保存配置失败:', err && err.message ? err.message : err);
    }
  }

  setHubUrl(url) {
    if (url) this.hubUrl = String(url).replace(/\/+$/, '');
  }

  getConfig() {
    return { ...this.config };
  }

  updateConfig({ enabled, regenerateToken } = {}) {
    if (typeof enabled === 'boolean') this.config.enabled = enabled;
    if (regenerateToken) this.config.token = crypto.randomBytes(16).toString('hex');
    this._save(this.config);
    return this.getClientSetupInfo();
  }

  _extractToken(req, _urlObj) {
    const auth = String((req && req.headers && req.headers.authorization) || '');
    if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
    const headerTok = String((req && req.headers && req.headers['x-workgroup-token']) || '').trim();
    return headerTok;
  }

  checkAuth(req, urlObj) {
    if (!this.config.enabled) {
      return {
        ok: false,
        status: 403,
        error: '外部总控接口已关闭，请在「设置 → 外部总控」开启后再调用。',
      };
    }
    const provided = this._extractToken(req, urlObj);
    if (!timingSafeEqualsStr(provided, this.config.token)) {
      return {
        ok: false,
        status: 401,
        error: '外部总控密钥无效，请核对「设置 → 外部总控」中的 Bearer Token。',
      };
    }
    return { ok: true };
  }

  getClientSetupInfo() {
    const base = this.hubUrl || 'http://127.0.0.1:17880';
    const mcpHttpUrl = `${base}/mcp`;
    const scriptPath = path.join(__dirname, 'external-mcp-server.js');
    const sysNode = resolveNodeExe();
    const hasRealNode = Boolean(sysNode && fs.existsSync(sysNode) && /node(\.exe)?$/i.test(path.basename(sysNode)));
    const cmd = hasRealNode ? sysNode : process.execPath;
    const env = {
      AI_WORKGROUP_URL: base,
      AI_WORKGROUP_TOKEN: this.config.token,
      AI_WORKGROUP_DATA_DIR: this.dataDir,
      NO_PROXY: '127.0.0.1,localhost',
    };
    if (!hasRealNode) env.ELECTRON_RUN_AS_NODE = '1';

    const stdioConfigObj = {
      mcpServers: {
        'ai-workgroup-hub': {
          command: cmd,
          args: [scriptPath],
          env,
        },
      },
    };
    const stdioConfigJson = JSON.stringify(stdioConfigObj, null, 2);

    const memberNames = (this.agentsManager.getEnabledAgents() || []).map((a) => a.name).filter(Boolean);
    const memberSummary = memberNames.length ? memberNames.join('、') : '各本机 AI 成员';
    const musePromptText = [
      `你可以直接操控我电脑上的「AI 工作群」软件，给里面的所有本地 AI（${memberSummary}）派任务并收集结果。`,
      '',
      `本机接口地址：${base}`,
      `授权密钥（Bearer Token）：${this.config.token}`,
      '',
      '常用接口：',
      '- 查看群和单聊：GET /api/ext/conversations',
      '- 查看 AI 成员：GET /api/ext/agents',
      '- 读取最近消息：GET /api/ext/messages?convId=group-all&limit=20',
      '- 派发任务并等待回复：POST /api/ext/send（JSON：{ "convId": "group-all", "text": "@反重力 ...", "senderName": "Muse", "wait": true }）',
      '- 唤醒某条 AI 消息里 @ 的成员接力：POST /api/ext/relay（JSON：{ "convId": "group-all", "msgId": "消息ID", "wait": true }）',
      '- 停止当前任务：POST /api/ext/stop（JSON：{ "convId": "group-all" }）',
      '- 开启新话题：POST /api/ext/new-topic（JSON：{ "convId": "group-all", "title": "新任务" }）',
      '',
      'PowerShell 调用示例（给全员工作群派任务并直接拿回各位 AI 的回复）：',
      `$h = @{ Authorization = "Bearer ${this.config.token}" }`,
      `$body = @{ convId = "group-all"; text = "@所有人 请简要汇报各自当前状态"; senderName = "Muse"; wait = $true } | ConvertTo-Json -Depth 4`,
      `Invoke-RestMethod -Uri "${base}/api/ext/send" -Method Post -Headers $h -ContentType "application/json; charset=utf-8" -Body ([System.Text.Encoding]::UTF8.GetBytes($body))`,
      '',
      '收到回复后请汇总关键结论再向我汇报；需要某个 AI 接力就继续调用 /api/ext/send 或 /api/ext/relay。',
    ].join('\n');

    return {
      enabled: this.config.enabled,
      token: this.config.token,
      hubUrl: base,
      mcpHttpUrl,
      stdioConfigJson,
      musePromptText,
    };
  }

  _collectReplies(conv, prevIds) {
    const added = (conv.messages || []).filter((m) => m && m.id && !prevIds.has(m.id));
    const replies = added
      .filter((m) => m.role === 'agent')
      .map((m) => ({
        id: m.id,
        agentId: m.agentId,
        sender: m.senderName || m.agentId || 'AI',
        status: m.status,
        text: m.text || '',
        touchedFiles: m.touchedFiles || [],
        viaMcp: Boolean(m.viaMcp),
      }));
    const systemNotices = added
      .filter((m) => m.role === 'system')
      .map((m) => m.text || '');
    return { replies, systemNotices };
  }

  async _runWithWait(conv, prevIds, taskPromise, wait, timeoutSec) {
    if (!wait) {
      taskPromise.catch((err) => console.error('[external task error]', err));
      return { started: true, convId: conv.id };
    }
    const ms = Math.min(Math.max(Number(timeoutSec) || 1200, 10), 1200) * 1000;
    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ __timedOut: true }), ms);
    });
    const outcome = await Promise.race([
      taskPromise.then(() => ({ __timedOut: false })).catch((err) => ({ __timedOut: false, __error: err })),
      timeoutPromise,
    ]);
    if (timer) clearTimeout(timer);
    if (outcome.__error) throw outcome.__error;
    const { replies, systemNotices } = this._collectReplies(conv, prevIds);
    if (outcome.__timedOut) {
      return {
        completed: false,
        timedOut: true,
        stillRunning: true,
        note: '任务仍在后台运行，请勿重复派发；可稍后调用 read_messages / get_status 查看进展，或调用 stop_conversation 停止。',
        convId: conv.id,
        replies,
        systemNotices,
      };
    }
    const allErrored = replies.length > 0 && replies.every((r) => r.status === 'error');
    const anyErrored = replies.some((r) => r.status === 'error');
    return {
      completed: !allErrored,
      timedOut: false,
      hadError: anyErrored,
      convId: conv.id,
      replies,
      systemNotices,
    };
  }

  async invokeTool(name, args = {}) {
    const agents = this.agentsManager.getEnabledAgents();
    const agentsMap = new Map(agents.map((a) => [a.id, a]));

    if (name === 'list_conversations') {
      return {
        conversations: (this.store.state.conversations || []).map((c) => ({
          id: c.id,
          type: c.type,
          name: c.name,
          members: c.members || (c.agentId ? [c.agentId] : []),
          memberNames: (c.members || (c.agentId ? [c.agentId] : [])).map((id) => (agentsMap.get(id) || {}).name || id),
          workspaceDir: c.workspaceDir || '',
          parallelMode: Boolean(c.parallelMode),
          maxHops: c.maxHops === 0 ? 0 : (c.maxHops || 3),
          running: Boolean(this.router.isRunning(c.id)),
          messageCount: (c.messages || []).length,
        })),
      };
    }

    if (name === 'list_agents') {
      const snap = this.pool.getStatusSnapshot();
      return {
        agents: agents.map((a) => ({
          id: a.id,
          name: a.name,
          aliases: a.aliases || [],
          mode: a.mode,
          defaultModel: a.defaultModel || '',
          defaultEffort: a.defaultEffort || '',
          busy: Boolean(snap.activeAgents && snap.activeAgents[a.id]),
          health: (snap.health && snap.health[a.id]) || 'ready',
        })),
      };
    }

    if (name === 'read_messages') {
      const convId = String(args.convId || 'group-all');
      const conv = this.store.getConversation(convId);
      if (!conv) throw new Error(`未找到会话：${convId}`);
      const lim = Math.max(1, Math.min(50, Number(args.limit) || 20));
      const messages = (conv.messages || [])
        .filter((m) => m && m.role !== 'topic_divider' && m.text && m.text.trim())
        .slice(-lim)
        .map((m) => ({
          id: m.id,
          role: m.role,
          agentId: m.agentId || null,
          sender: m.senderName || (m.role === 'user' ? '我' : m.role === 'system' ? '系统' : m.agentId || 'AI'),
          text: m.text,
          status: m.status || 'done',
          touchedFiles: m.touchedFiles || [],
          createdAt: m.createdAt,
        }));
      return { convId: conv.id, name: conv.name, messages };
    }

    if (name === 'send_task') {
      const convId = String(args.convId || 'group-all');
      const conv = this.store.getConversation(convId);
      if (!conv) throw new Error(`未找到会话：${convId}`);
      const text = String(args.text || '').trim();
      if (!text) throw new Error('任务内容 text 不能为空');
      if (conv.type === 'dm') {
        if (this.router.isRunning(convId)) {
          throw new Error('该会话当前正在执行任务，请先等待完成或调用 stop_conversation。');
        }
      } else {
        const { queue } = this.router.resolveTargetAgents(conv, text);
        const busy = this.router.getBusyAgents(convId);
        if (queue.length > 0 && queue.every((id) => busy.has(id))) {
          throw new Error('目标成员当前正在执行任务，请先等待完成或调用 stop_conversation。');
        }
      }
      const prevIds = new Set((conv.messages || []).map((m) => m.id));
      const senderName = String(args.senderName || 'Muse').trim() || 'Muse';
      const wait = args.wait !== false;
      const taskPromise = this.router.handleUserMessage(convId, text, [], { senderName });
      return await this._runWithWait(conv, prevIds, taskPromise, wait, args.timeoutSec);
    }

    if (name === 'trigger_relay') {
      const convId = String(args.convId || 'group-all');
      const conv = this.store.getConversation(convId);
      if (!conv) throw new Error(`未找到会话：${convId}`);
      const info = this.router.getRelayTargetsForMessage(convId, args.msgId);
      if (!info.targets || info.targets.length === 0) {
        throw new Error('该消息中没有可唤醒的其他群成员。');
      }
      const busy = this.router.getBusyAgents(convId);
      if (info.targets.every((id) => busy.has(id))) {
        throw new Error('目标成员当前正在执行任务，请先等待完成或调用 stop_conversation。');
      }
      const prevIds = new Set((conv.messages || []).map((m) => m.id));
      const wait = args.wait !== false;
      const taskPromise = this.router.triggerMessageRelay(convId, args.msgId);
      const res = await this._runWithWait(conv, prevIds, taskPromise, wait, args.timeoutSec);
      return { ...res, targets: info.targets };
    }

    if (name === 'get_status') {
      const convId = args.convId ? String(args.convId) : '';
      if (convId) {
        return {
          convId,
          running: this.router.isRunning(convId),
          status: this.pool.getStatusSnapshot(),
        };
      }
      const allRunning = {};
      for (const c of this.store.state.conversations || []) {
        const r = this.router.isRunning(c.id);
        if (r) allRunning[c.id] = r;
      }
      return { running: allRunning, status: this.pool.getStatusSnapshot() };
    }

    if (name === 'stop_conversation') {
      const convId = String(args.convId || 'group-all');
      this.router.stopConversation(convId);
      return { ok: true, convId };
    }

    if (name === 'new_topic') {
      const convId = String(args.convId || 'group-all');
      this.router.resetConversation(convId);
      const divider = this.store.insertTopicDivider(convId, args.title || '');
      if (!divider) throw new Error(`未找到会话：${convId}`);
      this.broadcast('message_added', { convId, message: divider });
      return { ok: true, convId, divider };
    }

    throw new Error(`未知工具：${name}`);
  }

  async handleMcpHttp(req, res, urlObj, body) {
    const auth = this.checkAuth(req, urlObj);
    if (!auth.ok) {
      return sendJson(res, auth.status, {
        jsonrpc: '2.0',
        id: body && body.id !== undefined ? body.id : null,
        error: { code: -32001, message: auth.error },
      });
    }

    if (!body || typeof body !== 'object') {
      return sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: '无效的 JSON-RPC 请求体' },
      });
    }

    const { id, method, params } = body;
    if (id === undefined || id === null) {
      res.writeHead(202);
      res.end();
      return;
    }

    try {
      if (method === 'initialize') {
        return sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: (params && params.protocolVersion) || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'ai-workgroup-hub', version: '2.7.1' },
          },
        });
      }
      if (method === 'ping') {
        return sendJson(res, 200, { jsonrpc: '2.0', id, result: {} });
      }
      if (method === 'tools/list') {
        return sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: EXTERNAL_TOOLS } });
      }
      if (method === 'tools/call') {
        const name = params && params.name;
        const args = (params && params.arguments) || {};
        try {
          const result = await this.invokeTool(name, args);
          return sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] },
          });
        } catch (err) {
          return sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: err.message || String(err) }] },
          });
        }
      }
      return sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unsupported method: ${method}` },
      });
    } catch (err) {
      return sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err.message || 'Internal error' },
      });
    }
  }

  async handleRest(req, res, pathname, urlObj, readJsonBody) {
    const auth = this.checkAuth(req, urlObj);
    if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });

    try {
      if (req.method === 'GET' && pathname === '/api/ext/conversations') {
        return sendJson(res, 200, await this.invokeTool('list_conversations'));
      }
      if (req.method === 'GET' && pathname === '/api/ext/agents') {
        return sendJson(res, 200, await this.invokeTool('list_agents'));
      }
      if (req.method === 'GET' && pathname === '/api/ext/messages') {
        const convId = urlObj.searchParams.get('convId') || 'group-all';
        const limit = Number(urlObj.searchParams.get('limit')) || 20;
        return sendJson(res, 200, await this.invokeTool('read_messages', { convId, limit }));
      }
      if (req.method === 'GET' && pathname === '/api/ext/status') {
        const convId = urlObj.searchParams.get('convId') || '';
        return sendJson(res, 200, await this.invokeTool('get_status', { convId }));
      }
      if (req.method === 'POST' && pathname === '/api/ext/send') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await this.invokeTool('send_task', body));
      }
      if (req.method === 'POST' && pathname === '/api/ext/relay') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await this.invokeTool('trigger_relay', body));
      }
      if (req.method === 'POST' && pathname === '/api/ext/stop') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await this.invokeTool('stop_conversation', body));
      }
      if (req.method === 'POST' && pathname === '/api/ext/new-topic') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await this.invokeTool('new_topic', body));
      }
      return sendJson(res, 404, { error: '未知外部控制接口' });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '操作失败' });
    }
  }
}

module.exports = { ExternalController, EXTERNAL_TOOLS };
