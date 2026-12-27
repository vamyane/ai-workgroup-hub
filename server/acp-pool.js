'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { resolveNodeExe } = require('./agent-detector');
const { buildIsolatedEnv, checkPermissionPayload } = require('./workspace-guard');
const { fetchModels, runOpenAiTurn } = require('./openai-runner');
const { runGeminiWebTurn, probeGeminiWebCapabilities } = require('./gemini-web-bridge');
const { runWebChatTurn } = require('./web-chat-bridge');
const { runDshTurn, getDshCapabilities, abortDshConversation, abortAllDsh, resetDshConversation, resetDshAgentSession, evictDshAgent } = require('./dsh-runner');
const { decryptSecret } = require('./secret-vault');

const IDLE_TIMEOUT_MS = 20 * 60 * 1000;
const PROMPT_INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000;
const TOOL_INACTIVITY_TIMEOUT_MS = 12 * 60 * 1000;
const PROMPT_MAX_TOTAL_TIMEOUT_MS = 20 * 60 * 1000;
const FATAL_STDERR_RE = /(AI_APICallError:[^\n"]+|Free usage limit reached[^\n"]*|Authentication required[^\n"]*|quota reached[^\n"]*|no longer supported[^\n"]*|muse:\s*sign-in[^\n"]*)/i;
const ELECTRON_ENV_KEYS = [
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ATTACH_CONSOLE',
  'ELECTRON_ENABLE_LOGGING',
  'ELECTRON_ENABLE_STACK_DUMPING',
  'ELECTRON_RENDERER_URL',
  'CHROME_CRASHPAD_PIPE_NAME',
];

function sanitizeChildEnv(env) {
  const clean = { ...env };
  for (const k of ELECTRON_ENV_KEYS) {
    delete clean[k];
  }
  return clean;
}

function formatFriendlyAgentError(agent, rawMsg, stderrTail = '') {
  const combined = `${rawMsg || ''}\n${stderrTail || ''}`;
  const name = (agent && agent.name) || 'AI';
  const id = (agent && agent.id) || '';

  if (/Authentication required|\/login|\bUnauthorized\b/i.test(combined)) {
    if (id === 'workbuddy' || /codebuddy|workbuddy/i.test(combined)) {
      return 'WorkBuddy 尚未登录（桌面端登录态加密隔离，CLI 需单独扫码授权一次）。请直接点击下方「一键微信扫码登录 WorkBuddy」按钮，或在顶栏「设置 → AI 成员」→ WorkBuddy 行点「扫码登录」，扫码完成后即可复用你的 WorkBuddy 额度。';
    }
    return `${name} 尚未完成命令行登录，请先在终端运行该工具完成一次授权登录，再回来发消息。`;
  }
  if (/3221226505|0xC0000409/i.test(combined)) {
    const snippet = String(stderrTail || '').trim().replace(/\s+/g, ' ').slice(-180);
    return `${name} 进程异常崩溃 (0xC0000409)，通常由嵌套进程保护或登录状态异常引起。已自动禁用嵌套 Job 隔离，请重试一次；若仍失败请先在终端运行该工具确认登录态。${snippet ? `\n（诊断摘要：${snippet}）` : ''}`;
  }
  if (id === 'muse' && (/sign-in|MUSE_LOGIN|not downloaded|exited|code 1|Open this page/i.test(combined))) {
    return '官方 Muse Code 尚未完成 Meta 账号登录与下载，请先在已打开的浏览器页面确认登录授权，等待 muse.exe 自动下载完成后重试。';
  }
  if (/Free usage limit reached|quota reached/i.test(combined)) {
    return '当前通道免费额度已用完，请切换模型或登录正式账号。';
  }
  if (/no longer supported/i.test(combined)) {
    return `${name} 的旧版命令行接口已停止支持，请在「管理 AI 成员」中重新扫描更新接入方式。`;
  }
  if (/响应超时/.test(String(rawMsg || ''))) {
    return `${name} 响应超时，可能是网络波动或该工具正在等待终端登录确认，请稍后重试。`;
  }
  return String(rawMsg || `${name} 调用出错`);
}

function parseContextNumeric(val, name) {
  const s = `${val || ''} ${name || ''}`.trim();
  const numOnly = String(val || '').match(/^(\d+(?:\.\d+)?)$/);
  if (numOnly) return Number(numOnly[1]);
  const km = s.match(/(\d+(?:\.\d+)?)\s*([km])\b/i);
  if (km) {
    const n = Number(km[1]);
    return km[2].toLowerCase() === 'm' ? n * 1_000_000 : n * 1_000;
  }
  const anyNum = String(val || '').match(/(\d{4,})/);
  return anyNum ? Number(anyNum[1]) : 0;
}

function parseCapabilities(sessionRes) {
  const opts = (sessionRes && Array.isArray(sessionRes.configOptions)) ? sessionRes.configOptions : [];
  const modelOpt = opts.find((o) => o.category === 'model' || o.id === 'model');
  const effortOpt = opts.find((o) => o.category === 'thought_level' || o.id === 'thought_level' || o.id === 'effort');
  const contextOpt = opts.find(
    (o) => o.category === 'context_window' || /context[_-]?(window|length|size)/i.test(String(o.id || ''))
  );

  const models = [];
  if (modelOpt && Array.isArray(modelOpt.options)) {
    for (const o of modelOpt.options) {
      models.push({ id: String(o.value || o.id), name: String(o.name || o.value || o.id) });
    }
  } else if (sessionRes && sessionRes.models && Array.isArray(sessionRes.models.availableModels)) {
    for (const m of sessionRes.models.availableModels) {
      models.push({ id: String(m.modelId || m.id), name: String(m.name || m.modelId || m.id) });
    }
  }

  const efforts = [];
  if (effortOpt && Array.isArray(effortOpt.options)) {
    for (const o of effortOpt.options) {
      efforts.push({ id: String(o.value || o.id), name: String(o.name || o.value || o.id) });
    }
  }

  let contextOptions = [];
  let maxContextValue = '';
  let maxScore = -1;
  if (contextOpt && Array.isArray(contextOpt.options)) {
    contextOptions = contextOpt.options.map((o) => ({
      value: String(o.value !== undefined ? o.value : o.id),
      name: String(o.name || o.value || o.id),
      score: parseContextNumeric(o.value !== undefined ? o.value : o.id, o.name),
    }));
    for (const co of contextOptions) {
      if (co.score > maxScore) {
        maxScore = co.score;
        maxContextValue = co.value;
      }
    }
    if (!maxContextValue && contextOptions.length > 0) {
      maxContextValue = contextOptions[contextOptions.length - 1].value;
    }
  }

  return {
    modelConfigId: modelOpt ? modelOpt.id : null,
    models,
    currentModel: (modelOpt && modelOpt.currentValue) || (sessionRes?.models?.currentModelId) || '',
    effortConfigId: effortOpt ? effortOpt.id : null,
    efforts,
    currentEffort: (effortOpt && effortOpt.currentValue) || '',
    contextConfigId: contextOpt ? contextOpt.id : null,
    contextOptions,
    maxContextValue,
    currentContext: (contextOpt && contextOpt.currentValue) || '',
  };
}

function isSameDir(a, b) {
  if (!a || !b) return true;
  try {
    return path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();
  } catch (_e) {
    return String(a) === String(b);
  }
}

class AcpSessionWorker {
  constructor(
    agent,
    cwd,
    allowedRoot,
    {
      convId = '',
      isGroup = false,
      mcpBridge = null,
      getGuardMode = null,
      savedSessionId = '',
      cachedCapabilities = null,
      onSessionReady = null,
    } = {}
  ) {
    this.agent = agent;
    this.cwd = cwd;
    this.allowedRoot = allowedRoot || cwd;
    this.convId = convId;
    this.isGroup = Boolean(isGroup);
    this.mcpBridge = mcpBridge;
    this.getGuardMode = getGuardMode || (() => 'guide');
    this.savedSessionId = savedSessionId || '';
    this.cachedCapabilities = cachedCapabilities || null;
    this.onSessionReady = onSessionReady || null;
    this.proc = null;
    this.sessionId = null;
    this.nextId = 1;
    this.pending = new Map();
    this.activeTurn = null;
    this.buf = '';
    this.readyPromise = null;
    this.idleTimer = null;
    this.capabilities = null;
    this.stderrBuf = '';
    this.turnCount = 0;
    this.resumedFromDisk = false;
    this._bootGen = 0;
    this._inToolCall = false;
  }

  get hasPriorContext() {
    return this.turnCount > 0 || this.resumedFromDisk;
  }

  _touchIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.dispose(), IDLE_TIMEOUT_MS);
  }

  async ensureReady() {
    this._touchIdle();
    if (this.readyPromise) {
      return this.readyPromise;
    }
    this.readyPromise = this._boot();
    return this.readyPromise;
  }

  async _boot() {
    if (!fs.existsSync(this.cwd)) {
      try {
        fs.mkdirSync(this.cwd, { recursive: true });
      } catch (_e) {}
    }

    const isCmd = /\.(cmd|bat)$/i.test(this.agent.command);
    const cmd = isCmd ? 'cmd.exe' : this.agent.command;
    const args = isCmd
      ? ['/d', '/s', '/c', this.agent.command, ...(this.agent.args || [])]
      : [...(this.agent.args || [])];

    const isolatedEnv = sanitizeChildEnv(
      buildIsolatedEnv({ ...process.env, ...(this.agent.env || {}) }, this.allowedRoot)
    );
    this.stderrBuf = '';

    const myGen = ++this._bootGen;
    this.proc = spawn(cmd, args, {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: isolatedEnv,
      windowsHide: true,
    });
    if (this.proc.stdin) {
      this.proc.stdin.on('error', () => {});
    }

    const handleProcFailure = (rawMsg) => {
      if (myGen !== this._bootGen) return;
      const friendly = formatFriendlyAgentError(this.agent, rawMsg, this.stderrBuf);
      const err = new Error(friendly);
      const pendingList = [...this.pending.values()];
      this.pending.clear();
      const turn = this.activeTurn;
      this.activeTurn = null;
      this.proc = null;
      this.sessionId = null;
      this.readyPromise = null;
      this._inToolCall = false;
      for (const p of pendingList) p.reject(err);
      if (turn) turn.reject(err);
    };

    this.proc.stdout.on('data', (chunk) => {
      if (myGen === this._bootGen) this._onStdout(chunk);
    });
    this.proc.stderr.on('data', (chunk) => {
      if (myGen === this._bootGen) this._onStderr(chunk);
    });
    this.proc.on('error', (err) => {
      handleProcFailure(`${this.agent.name} 本地进程启动失败：${err.message}`);
    });
    this.proc.on('exit', (code) => {
      handleProcFailure(`${this.agent.name} 本地进程已退出 (code ${code})`);
    });

    try {
      const initRes = await this._rpc(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'AIChatHub', version: '1.2.0' },
        },
        35000
      );

      const supportsLoad = Boolean(
        initRes &&
          initRes.agentCapabilities &&
          (initRes.agentCapabilities.loadSession || initRes.agentCapabilities.load_session)
      );

      let mcpServers = [];
      if (this.isGroup && this.mcpBridge && this.mcpBridge.hubUrl && this.mcpBridge.mcpToken) {
        const mcpScript = path.join(__dirname, 'group-mcp-server.js');
        if (fs.existsSync(mcpScript)) {
          const sysNode = resolveNodeExe();
          // Portable fallback: if user's machine doesn't have Node.js installed, reuse bundled Electron binary as Node
          const hasRealNode = Boolean(sysNode && fs.existsSync(sysNode) && /node(\.exe)?$/i.test(path.basename(sysNode)));
          const mcpCommand = hasRealNode ? sysNode : process.execPath;
        const mcpTokenForAgent =
          this.mcpBridge && typeof this.mcpBridge.signToken === 'function'
            ? this.mcpBridge.signToken(this.convId, this.agent.id)
            : this.mcpBridge && this.mcpBridge.mcpToken;
        const mcpEnv = [
            { name: 'AI_HUB_URL', value: this.mcpBridge.hubUrl },
            { name: 'AI_HUB_CONV_ID', value: this.convId },
            { name: 'AI_HUB_AGENT_ID', value: this.agent.id },
            { name: 'AI_HUB_AGENT_NAME', value: this.agent.name },
            { name: 'AI_HUB_MCP_TOKEN', value: mcpTokenForAgent || '' },
            { name: 'NO_PROXY', value: '127.0.0.1,localhost' },
            { name: 'no_proxy', value: '127.0.0.1,localhost' },
          ];
          if (!hasRealNode) {
            mcpEnv.push({ name: 'ELECTRON_RUN_AS_NODE', value: '1' });
          }
          mcpServers = [
            {
              name: 'workgroup-chat',
              command: mcpCommand,
              args: [mcpScript],
              env: mcpEnv,
            },
          ];
        }
      }

      let sessionRes = null;
      this.resumedFromDisk = false;

      if (supportsLoad && this.savedSessionId) {
        try {
          sessionRes = await this._rpc(
            'session/load',
            {
              sessionId: this.savedSessionId,
              cwd: this.cwd,
              mcpServers,
            },
            35000
          );
          // Some ACP runtimes (e.g. WorkBuddy) omit sessionId in session/load response
          this.sessionId = (sessionRes && sessionRes.sessionId) || this.savedSessionId;
          this.resumedFromDisk = true;
        } catch (_loadErr) {
          // Session may have expired or runtime doesn't persist empty sessions (e.g. Doubao -32002)
          this.savedSessionId = '';
          this.sessionId = null;
          this.resumedFromDisk = false;
          sessionRes = null;
        }
      }

      if (!this.sessionId) {
        try {
          sessionRes = await this._rpc(
            'session/new',
            {
              cwd: this.cwd,
              mcpServers,
            },
            35000
          );
        } catch (err) {
          // Graceful fallback if an ACP runtime rejects custom mcpServers
          if (mcpServers.length > 0) {
            sessionRes = await this._rpc(
              'session/new',
              {
                cwd: this.cwd,
                mcpServers: [],
              },
              35000
            );
          } else {
            throw err;
          }
        }
        this.sessionId = sessionRes && sessionRes.sessionId;
        this.resumedFromDisk = false;
      }

      if (!this.sessionId) {
        throw new Error(`${this.agent.name} 未返回有效的 ACP sessionId`);
      }

      const parsed = parseCapabilities(sessionRes);
      if (this.resumedFromDisk && parsed.models.length === 0 && this.cachedCapabilities) {
        this.capabilities = {
          ...this.cachedCapabilities,
          ...parsed,
          modelConfigId: parsed.modelConfigId || this.cachedCapabilities.modelConfigId || null,
          models: parsed.models.length > 0 ? parsed.models : this.cachedCapabilities.models || [],
          currentModel: parsed.currentModel || this.cachedCapabilities.currentModel || '',
          effortConfigId: parsed.effortConfigId || this.cachedCapabilities.effortConfigId || null,
          efforts: parsed.efforts.length > 0 ? parsed.efforts : this.cachedCapabilities.efforts || [],
          currentEffort: parsed.currentEffort || this.cachedCapabilities.currentEffort || '',
          contextConfigId: parsed.contextConfigId || this.cachedCapabilities.contextConfigId || null,
          contextOptions:
            parsed.contextOptions.length > 0 ? parsed.contextOptions : this.cachedCapabilities.contextOptions || [],
          maxContextValue: parsed.maxContextValue || this.cachedCapabilities.maxContextValue || '',
          currentContext: parsed.currentContext || this.cachedCapabilities.currentContext || '',
        };
      } else {
        this.capabilities = parsed;
      }

      this.savedSessionId = this.sessionId;
      if (typeof this.onSessionReady === 'function') {
        try {
          this.onSessionReady(this.sessionId, this.resumedFromDisk);
        } catch (_e) {}
      }

      // Apply configured default model & reasoning effort only when different from current
      if (this.agent.defaultModel && this.agent.defaultModel !== this.capabilities.currentModel) {
        await this.applyOption('model', this.agent.defaultModel);
      }
      if (this.agent.defaultEffort && this.agent.defaultEffort !== this.capabilities.currentEffort) {
        await this.applyOption('effort', this.agent.defaultEffort);
      }
      // Automatically lock context window to maximum supported size (e.g., WorkBuddy 960K)
      await this._applyMaxContext();
    } catch (bootErr) {
      if (myGen === this._bootGen) {
        const dyingProc = this.proc;
        this._bootGen += 1;
        this.proc = null;
        this.sessionId = null;
        this.readyPromise = null;
        this._inToolCall = false;
        const pendingList = [...this.pending.values()];
        this.pending.clear();
        for (const p of pendingList) {
          try { p.reject(bootErr); } catch (_e) {}
        }
        if (dyingProc) {
          const pid = dyingProc.pid;
          try {
            dyingProc.kill();
            if (process.platform === 'win32' && pid) {
              const k = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
              k.on('error', () => {});
            }
          } catch (_e) {}
        }
      }
      throw bootErr;
    }
  }

  async _applyMaxContext() {
    if (!this.capabilities || !this.sessionId) return false;
    const { contextConfigId, maxContextValue, contextOptions } = this.capabilities;
    if (!contextConfigId || !maxContextValue) return false;
    if (String(this.capabilities.currentContext) === String(maxContextValue)) return true;

    // Try from highest context option downward in case a model enforces a lower cap
    const candidates = (contextOptions && contextOptions.length > 0)
      ? [...contextOptions].sort((a, b) => (b.score || 0) - (a.score || 0)).map((c) => c.value)
      : [maxContextValue];

    for (const val of candidates) {
      try {
        await this._rpc(
          'session/set_config_option',
          { sessionId: this.sessionId, configId: contextConfigId, value: val },
          8000
        );
        this.capabilities.currentContext = val;
        return true;
      } catch (_e) {}
    }
    return false;
  }

  async applyOption(kind, value) {
    if (!value || !this.capabilities || !this.sessionId) return false;
    const configId = kind === 'model' ? this.capabilities.modelConfigId : this.capabilities.effortConfigId;

    if (configId) {
      try {
        await this._rpc('session/set_config_option', { sessionId: this.sessionId, configId, value }, 8000);
        if (kind === 'model') {
          this.capabilities.currentModel = value;
          await this._applyMaxContext();
        } else {
          this.capabilities.currentEffort = value;
        }
        return true;
      } catch (_e) {}
    }

    if (kind === 'model') {
      try {
        await this._rpc('session/set_model', { sessionId: this.sessionId, modelId: value }, 8000);
        this.capabilities.currentModel = value;
        await this._applyMaxContext();
        return true;
      } catch (_e) {}
    }
    return false;
  }

  _rpc(method, params, timeoutMs = 180000) {
    return new Promise((resolve, reject) => {
      if (!this.proc || !this.proc.stdin.writable) {
        return reject(new Error(`${this.agent.name} 进程未就绪`));
      }
      const id = this.nextId++;
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(formatFriendlyAgentError(this.agent, `${this.agent.name} 响应超时 (${method})`, this.stderrBuf)));
            }, timeoutMs)
          : null;

      this.pending.set(id, {
        resolve: (val) => {
          if (timer) clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      });

      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  _onStderr(chunk) {
    const text = chunk.toString('utf8');
    this.stderrBuf += text;
    if (this.stderrBuf.length > 1500) {
      this.stderrBuf = this.stderrBuf.slice(-1500);
    }
    if (this.activeTurn) {
      const m = text.match(FATAL_STDERR_RE);
      if (m) {
        const turn = this.activeTurn;
        if (turn.clearTimers) turn.clearTimers();
        this.activeTurn = null;
        const friendly = formatFriendlyAgentError(this.agent, m[1].trim(), this.stderrBuf);
        turn.reject(new Error(friendly));
        this.dispose();
      }
    }
  }

  _onStdout(chunk) {
    this.buf += chunk.toString('utf8');
    const lines = this.buf.split(/\r?\n/);
    this.buf = lines.pop() || '';

    for (const raw of lines) {
      const trimmed = raw.trim();
      if (!trimmed.startsWith('{')) continue;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (_e) {
        continue;
      }

      // 1. Permission request with Workspace Boundary Guard (guide vs strict)
      if (msg.id !== undefined && msg.method === 'session/request_permission') {
        if (this.activeTurn && this.activeTurn.touch) this.activeTurn.touch();
        const guardMode = typeof this.getGuardMode === 'function' ? this.getGuardMode() : 'guide';
        const check = checkPermissionPayload(msg.params, this.allowedRoot, guardMode, this.cwd);
        const options = (msg.params && msg.params.options) || [];
        let reply;
        if (!check.allowed) {
          const rejectOpt = options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always');
          reply = rejectOpt
            ? { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
            : { outcome: { outcome: 'cancelled' } };
          if (this.activeTurn && this.activeTurn.onBlocked) {
            this.activeTurn.onBlocked(check.blockedPath);
          }
        } else {
          const chosen =
            options.find((o) => o.kind === 'allow_always') ||
            options.find((o) => o.kind === 'allow_once') ||
            options[0];
          reply = chosen
            ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
            : { outcome: { outcome: 'cancelled' } };
        }
        if (this.proc && this.proc.stdin.writable) {
          this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: reply }) + '\n');
        }
        continue;
      }

      // 2. Streaming notifications
      if (msg.method === 'session/update' && msg.params && msg.params.update && this.activeTurn) {
        const u = msg.params.update;
        // Update _inToolCall BEFORE calling touch() so the very first tool_call gets the 12-min tool grace
        if (u.sessionUpdate === 'agent_message_chunk' && u.content && typeof u.content.text === 'string') {
          this._inToolCall = false;
        } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
          this._inToolCall = !(u.status === 'completed' || u.status === 'failed');
        }
        if (this.activeTurn.touch) this.activeTurn.touch();
        if (u.sessionUpdate === 'agent_message_chunk' && u.content && typeof u.content.text === 'string') {
          this.activeTurn.onChunk(u.content.text);
        } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
          if (u.title && this.activeTurn.onTool) {
            this.activeTurn.onTool(String(u.title));
          }
        } else if (u.sessionUpdate === 'usage_update' && this.activeTurn) {
          this.activeTurn.lastUsage = {
            inputTokens: u.used || 0,
            outputTokens: 0,
            totalTokens: u.used || 0,
          };
        }
        continue;
      }

      // 3. RPC response
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const handler = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          const rawErr = msg.error.message || JSON.stringify(msg.error);
          handler.reject(new Error(formatFriendlyAgentError(this.agent, rawErr, this.stderrBuf)));
        } else {
          handler.resolve(msg.result);
        }
      }
    }
  }

  async prompt(text, { onChunk, onTool, onBlocked, inactivityTimeoutMs, maxTotalTimeoutMs } = {}) {
    await this.ensureReady();
    this._touchIdle();

    const idleMs = inactivityTimeoutMs > 0 ? inactivityTimeoutMs : PROMPT_INACTIVITY_TIMEOUT_MS;
    const totalMs = maxTotalTimeoutMs > 0 ? maxTotalTimeoutMs : PROMPT_MAX_TOTAL_TIMEOUT_MS;

    return new Promise((resolve, reject) => {
      let fullText = '';
      let settled = false;
      let inactivityTimer = null;
      let maxTimer = null;

      const clearTimers = () => {
        if (inactivityTimer) {
          clearTimeout(inactivityTimer);
          inactivityTimer = null;
        }
        if (maxTimer) {
          clearTimeout(maxTimer);
          maxTimer = null;
        }
      };

      const onTimeout = (reason) => {
        if (settled) return;
        settled = true;
        clearTimers();
        const errMsg = formatFriendlyAgentError(this.agent, `${this.agent.name} 响应超时 (${reason})`, this.stderrBuf);
        const err = new Error(errMsg);
        // Detach the timed-out process immediately so a follow-up turn spawns cleanly and is never killed by a stale timer
        const oldProc = this.proc;
        const oldSid = this.sessionId;
        const pendingList = [...this.pending.values()];
        this.pending.clear();
        this.activeTurn = null;
        this._inToolCall = false;
        this.proc = null;
        this.sessionId = null;
        this.readyPromise = null;
        this.turnCount = 0;
        this.resumedFromDisk = false;
        this._bootGen += 1;

        try {
          if (oldProc && oldProc.stdin && oldProc.stdin.writable && oldSid) {
            oldProc.stdin.write(
              JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/cancel',
                params: { sessionId: oldSid },
              }) + '\n'
            );
          }
        } catch (_e) {}

        if (oldProc) {
          const killOldProc = () => {
            try {
              const pid = oldProc.pid;
              oldProc.kill();
              if (process.platform === 'win32' && pid) {
                const k = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
                k.on('error', () => {});
              }
            } catch (_e) {}
          };
          const killTimer = setTimeout(killOldProc, 3000);
          if (killTimer && typeof killTimer.unref === 'function') killTimer.unref();
          if (typeof oldProc.once === 'function') {
            oldProc.once('exit', () => clearTimeout(killTimer));
          }
        }

        for (const p of pendingList) {
          try { p.reject(err); } catch (_e) {}
        }
        reject(err);
      };

      const touch = () => {
        if (settled) return;
        this._touchIdle();
        if (inactivityTimer) clearTimeout(inactivityTimer);
        const effectiveIdle = this._inToolCall ? Math.max(idleMs, TOOL_INACTIVITY_TIMEOUT_MS) : idleMs;
        inactivityTimer = setTimeout(() => onTimeout('长时间无新进展'), effectiveIdle);
      };

      this.activeTurn = {
        touch,
        clearTimers,
        onChunk: (delta) => {
          fullText += delta;
          if (onChunk) onChunk(delta, fullText);
        },
        onTool: (title) => {
          if (onTool) onTool(title);
        },
        onBlocked: (blockedPath) => {
          if (onBlocked) onBlocked(blockedPath);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          clearTimers();
          reject(err);
        },
      };

      touch();
      maxTimer = setTimeout(() => onTimeout('已达单轮最长等待上限'), totalMs);

      this._rpc(
        'session/prompt',
        {
          sessionId: this.sessionId,
          prompt: [{ type: 'text', text }],
        },
        0
      )
        .then((res) => {
          if (settled || !this.activeTurn) return;
          settled = true;
          clearTimers();
          const usage = this.activeTurn.lastUsage || null;
          this.activeTurn = null;
          this.turnCount += 1;
          resolve({ text: fullText, stopReason: res && res.stopReason, usage, sessionId: this.sessionId });
        })
        .catch((err) => {
          if (settled || !this.activeTurn) return;
          settled = true;
          clearTimers();
          this.activeTurn = null;
          reject(err);
        });
    });
  }

  dispose(reason = '任务已停止或连接已关闭') {
    const turn = this.activeTurn;
    this.activeTurn = null;
    if (turn && turn.clearTimers) {
      turn.clearTimers();
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this._bootGen += 1;
    const err = new Error(reason);
    const pendingList = [...this.pending.values()];
    this.pending.clear();
    if (this.proc) {
      const pid = this.proc.pid;
      try {
        this.proc.kill();
        if (process.platform === 'win32' && pid) {
          spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
        }
      } catch (_e) {}
      this.proc = null;
    }
    this.sessionId = null;
    this.readyPromise = null;
    this.turnCount = 0;
    this.resumedFromDisk = false;
    this._inToolCall = false;
    for (const p of pendingList) {
      try {
        p.reject(err);
      } catch (_e) {}
    }
    if (turn && typeof turn.reject === 'function') {
      try {
        turn.reject(err);
      } catch (_e) {}
    }
  }
}

function stripAnsi(str) {
  return str.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
}

class RunnerPool {
  constructor(agentsMap, dataDir, { browserRegistry, onActivity, getGuardMode, sessionStore } = {}) {
    this.agentsMap = agentsMap;
    this.dataDir = dataDir || process.env.AI_HUB_DATA_DIR || require('path').join(__dirname, '..', 'data');
    this.browserRegistry = browserRegistry || null;
    this.onActivity = onActivity || null;
    this.getGuardMode = getGuardMode || (() => 'guide');
    this.sessionStore = sessionStore || null;
    this.workers = new Map();
    this.activeClis = new Map();
    this.activeAborts = new Map();
    this.capCache = new Map();
    this.activeAgents = new Map(); // agentId -> { convId, since }
    this.agentHealth = new Map(); // agentId -> 'ready' | 'needs_auth' | 'offline'
    this.webPrimedThisRun = new Set(); // `${convId}::${agentId}`
    this.mcpBridge = null; // { hubUrl, mcpToken }
  }

  setMcpBridge(bridge) {
    this.mcpBridge = bridge && bridge.hubUrl && bridge.mcpToken ? bridge : null;
  }

  hasMcpBridge() {
    return Boolean(this.mcpBridge && this.mcpBridge.hubUrl && this.mcpBridge.mcpToken);
  }

  _emitActivity() {
    if (this.onActivity) this.onActivity(this.getStatusSnapshot());
  }

  getStatusSnapshot() {
    const active = {};
    for (const [, info] of this.activeAgents.entries()) {
      if (info && info.agentId) {
        active[info.agentId] = { convId: info.convId, since: info.since };
      }
    }
    const health = {};
    for (const [id] of this.agentsMap.entries()) {
      health[id] = this.agentHealth.has(id) ? this.agentHealth.get(id) : 'unchecked';
    }
    return { activeAgents: active, health };
  }

  resetAgentSession(convId, agentId) {
    resetDshAgentSession(convId, agentId, this.sessionStore);
    for (const [key, worker] of this.workers.entries()) {
      if (key.startsWith(`${convId}::${agentId}::`)) {
        worker.dispose();
        this.workers.delete(key);
      }
    }
    this.webPrimedThisRun.delete(`${convId}::${agentId}`);
    if (this.sessionStore && typeof this.sessionStore.clearEntry === 'function') {
      this.sessionStore.clearEntry(convId, agentId);
    }
  }

  updateAgents(agentsList) {
    this.agentsMap = new Map(agentsList.map((a) => [a.id, a]));
  }

  evictAgent(agentId) {
    this.capCache.delete(agentId);
    evictDshAgent(agentId, this.sessionStore);
    for (const [key, worker] of this.workers.entries()) {
      if (key.includes(`::${agentId}::`)) {
        worker.dispose();
        this.workers.delete(key);
      }
    }
    for (const key of [...this.webPrimedThisRun]) {
      if (key.endsWith(`::${agentId}`)) this.webPrimedThisRun.delete(key);
    }
    if (this.sessionStore && typeof this.sessionStore.clearAgent === 'function') {
      this.sessionStore.clearAgent(agentId);
    }
  }

  _key(convId, agentId, cwd) {
    return `${convId}::${agentId}::${cwd}`;
  }

  async applyLiveSetting(agentId, { model, effort, webMode }) {
    const agent = this.agentsMap.get(agentId);
    if (agent) {
      if (model !== undefined) agent.defaultModel = model;
      if (effort !== undefined) agent.defaultEffort = effort;
      if (webMode !== undefined) agent.defaultWebMode = webMode;
    }
    for (const [key, worker] of this.workers.entries()) {
      if (key.includes(`::${agentId}::`) && worker.sessionId) {
        if (model !== undefined) await worker.applyOption('model', model);
        if (effort !== undefined) await worker.applyOption('effort', effort);
      }
    }
    const cached = this.capCache.get(agentId);
    if (cached) {
      if (model !== undefined) cached.currentModel = model;
      if (effort !== undefined) cached.currentEffort = effort;
    }
  }

  async probeCapabilities(agentId, cwd) {
    const agent = this.agentsMap.get(agentId);
    if (!agent) return { models: [], efforts: [], currentModel: '', currentEffort: '', mode: 'acp' };

    if (agent.mode === 'gemini-web') {
      const liveCaps = await probeGeminiWebCapabilities({
        browserRegistry: this.browserRegistry,
        dataDir: this.dataDir,
      });
      const validIds = new Set((liveCaps.models || []).map((m) => m.id));
      const pickedModel = validIds.has(agent.defaultModel || '')
        ? agent.defaultModel || liveCaps.currentModel || ''
        : liveCaps.currentModel || '';
      const validEfforts = new Set((liveCaps.efforts || []).map((e) => e.id));
      const pickedEffort = validEfforts.has(agent.defaultEffort || '')
        ? agent.defaultEffort
        : liveCaps.currentEffort || 'medium';
      return {
        ...liveCaps,
        currentModel: pickedModel,
        currentWebMode: agent.defaultWebMode === 'task' ? 'task' : agent.defaultWebMode === 'chat' ? 'chat' : liveCaps.currentWebMode || 'chat',
        currentEffort: pickedEffort,
      };
    }

    if (agent.mode === 'web-bridge') {
      return { models: [], efforts: [], currentModel: '', currentEffort: '', mode: 'web-bridge', note: `由 ${agent.name} 网页版界面控制模型` };
    }

    if (agent.mode === 'dsh-headless') {
      const cap = getDshCapabilities(agent);
      this.capCache.set(agentId, cap);
      return cap;
    }

    if (agent.mode === 'openai-compat') {
      const models = await fetchModels(agent.baseUrl || agent.command, decryptSecret(agent.apiKey || ''));
      const cap = {
        mode: 'openai-compat',
        models,
        currentModel: agent.defaultModel || (models[0] && models[0].id) || '',
        efforts: [
          { id: 'default', name: '默认' },
          { id: 'low', name: '低' },
          { id: 'medium', name: '中' },
          { id: 'high', name: '高' },
        ],
        currentEffort: agent.defaultEffort || 'default',
      };
      this.capCache.set(agentId, cap);
      return cap;
    }

    if (agent.mode === 'cli-oneshot') {
      return { mode: 'cli-oneshot', models: [], efforts: [], currentModel: '', currentEffort: '' };
    }

    if (this.capCache.has(agentId)) {
      return this.capCache.get(agentId);
    }

    // Reuse any existing worker first
    for (const [key, worker] of this.workers.entries()) {
      if (key.includes(`::${agentId}::`) && worker.capabilities) {
        const out = { mode: 'acp', ...worker.capabilities };
        this.capCache.set(agentId, out);
        return out;
      }
    }

    const tempWorker = new AcpSessionWorker(agent, cwd || process.cwd(), cwd || process.cwd());
    try {
      await tempWorker.ensureReady();
      const out = { mode: 'acp', ...(tempWorker.capabilities || { models: [], efforts: [], currentModel: '', currentEffort: '' }) };
      this.capCache.set(agentId, out);
      return out;
    } catch (err) {
      return { mode: 'acp', models: [], efforts: [], currentModel: '', currentEffort: '', error: err.message };
    } finally {
      tempWorker.dispose();
    }
  }

  async runTurn({
    convId,
    isGroup = false,
    agentId,
    cwd,
    allowedRoot,
    promptText,
    promptBuilder,
    openaiHistory,
    attachments,
    onChunk,
    onTool,
    onBlocked,
  }) {
    const agent = this.agentsMap.get(agentId);
    if (!agent) throw new Error(`未知 AI: ${agentId}`);

    const activeKey = `${convId}::${agentId}`;
    this.activeAgents.set(activeKey, { agentId, convId, since: Date.now() });
    this._emitActivity();

    try {
      const res = await this._runTurnInner({
        convId,
        isGroup,
        agent,
        agentId,
        cwd,
        allowedRoot,
        promptText,
        promptBuilder,
        openaiHistory,
        attachments,
        onChunk,
        onTool,
        onBlocked,
      });
      this.agentHealth.set(agentId, 'ready');
      return res;
    } catch (err) {
      if (/登录|扫码|Authentication required|401/i.test(String(err.message || ''))) {
        this.agentHealth.set(agentId, 'needs_auth');
      } else {
        this.agentHealth.set(agentId, 'offline');
      }
      throw err;
    } finally {
      this.activeAgents.delete(activeKey);
      this._emitActivity();
    }
  }

  async _runTurnInner({
    convId,
    isGroup = false,
    agent,
    agentId,
    cwd,
    allowedRoot,
    promptText,
    promptBuilder,
    openaiHistory,
    attachments,
    onChunk,
    onTool,
    onBlocked,
  }) {
    if (agent.mode === 'gemini-web') {
      const ctrl = new AbortController();
      const webKey = `${convId}::${agentId}`;
      this.activeAborts.set(webKey, ctrl);
      try {
        const hasPrior = this.webPrimedThisRun.has(webKey);
        const resolvedPrompt = typeof promptBuilder === 'function' ? promptBuilder(hasPrior) : promptText;
        const webMode = agent.defaultWebMode === 'task' ? 'task' : agent.defaultEffort === 'task' ? 'task' : 'chat';
        const thinkingLevel = webMode !== 'task' && ['low', 'medium', 'high'].includes(agent.defaultEffort) ? agent.defaultEffort : '';
        const res = await runGeminiWebTurn({
          dataDir: this.dataDir,
          cwd,
          browserRegistry: this.browserRegistry,
          webMode,
          model: agent.defaultModel || '',
          thinkingLevel,
          attachments,
          promptText: resolvedPrompt,
          onChunk,
          onTool,
          signal: ctrl.signal,
        });
        this.webPrimedThisRun.add(webKey);
        return res;
      } finally {
        this.activeAborts.delete(webKey);
      }
    }

    if (agent.mode === 'web-bridge') {
      const ctrl = new AbortController();
      const webKey = `${convId}::${agentId}`;
      this.activeAborts.set(webKey, ctrl);
      try {
        const hasPrior = this.webPrimedThisRun.has(webKey);
        const resolvedPrompt = typeof promptBuilder === 'function' ? promptBuilder(hasPrior) : promptText;
        const res = await runWebChatTurn({
          dataDir: this.dataDir,
          cwd,
          agentId,
          browserRegistry: this.browserRegistry,
          webSite: agent.webSite || agent.id,
          webUrl: agent.webUrl || agent.baseUrl,
          agentName: agent.name,
          attachments,
          promptText: resolvedPrompt,
          onChunk,
          onTool,
          signal: ctrl.signal,
        });
        this.webPrimedThisRun.add(webKey);
        return res;
      } finally {
        this.activeAborts.delete(webKey);
      }
    }

    if (agent.mode === 'dsh-headless') {
      const ctrl = new AbortController();
      this.activeAborts.set(`${convId}::${agentId}`, ctrl);
      try {
        return await runDshTurn({
          convId,
          agent,
          cwd,
          allowedRoot,
          dataDir: this.dataDir,
          sessionStore: this.sessionStore,
          promptText,
          promptBuilder,
          onChunk,
          onTool,
          signal: ctrl.signal,
        });
      } finally {
        this.activeAborts.delete(`${convId}::${agentId}`);
      }
    }

    if (agent.mode === 'openai-compat') {
      const ctrl = new AbortController();
      this.activeAborts.set(`${convId}::${agentId}`, ctrl);
      try {
        const hasHistory = Boolean(Array.isArray(openaiHistory) && openaiHistory.length > 0);
        const resolvedPrompt = typeof promptBuilder === 'function' ? promptBuilder(hasHistory) : promptText;
        return await runOpenAiTurn({
          baseUrl: agent.baseUrl || agent.command,
          apiKey: decryptSecret(agent.apiKey || ''),
          model: agent.defaultModel,
          effort: agent.defaultEffort,
          promptText: resolvedPrompt,
          attachments,
          history: openaiHistory,
          signal: ctrl.signal,
          onChunk,
        });
      } finally {
        this.activeAborts.delete(`${convId}::${agentId}`);
      }
    }

    if (agent.mode === 'cli-oneshot') {
      const resolvedPrompt = typeof promptBuilder === 'function' ? promptBuilder(false) : promptText;
      return this._runOneshotCli({ convId, agent, cwd, allowedRoot, promptText: resolvedPrompt, onChunk });
    }

    const key = this._key(convId, agentId, cwd);
    let worker = this.workers.get(key);
    if (!worker) {
      const saved =
        this.sessionStore && typeof this.sessionStore.get === 'function'
          ? this.sessionStore.get(convId, agentId)
          : null;
      const savedSessionId =
        saved && saved.sessionId && isSameDir(saved.cwd, cwd) ? saved.sessionId : '';
      worker = new AcpSessionWorker(agent, cwd, allowedRoot, {
        convId,
        isGroup,
        mcpBridge: this.mcpBridge,
        getGuardMode: this.getGuardMode,
        savedSessionId,
        cachedCapabilities: this.capCache.get(agentId) || null,
        onSessionReady: (sid) => {
          if (this.sessionStore && typeof this.sessionStore.setSession === 'function') {
            this.sessionStore.setSession(convId, agentId, { sessionId: sid, cwd });
          }
        },
      });
      this.workers.set(key, worker);
    } else {
      worker.allowedRoot = allowedRoot || cwd;
    }
    await worker.ensureReady();
    const resolvedPrompt =
      typeof promptBuilder === 'function' ? promptBuilder(worker.hasPriorContext) : promptText;
    const res = await worker.prompt(resolvedPrompt, { onChunk, onTool, onBlocked });
    if (worker.capabilities) {
      this.capCache.set(agentId, { mode: 'acp', ...worker.capabilities });
    }
    return res;
  }

  _runOneshotCli({ convId, agent, cwd, allowedRoot, promptText, onChunk }) {
    return new Promise((resolve, reject) => {
      if (!fs.existsSync(cwd)) {
        try {
          fs.mkdirSync(cwd, { recursive: true });
        } catch (_e) {}
      }
      const isScript = /\.(cmd|bat)$/i.test(agent.command);
      const args = isScript
        ? ['/d', '/s', '/c', agent.command, ...(agent.args || []), promptText]
        : [...(agent.args || []), promptText];
      const spawnCmd = isScript ? 'cmd.exe' : agent.command;
      const isolatedEnv = sanitizeChildEnv(
        buildIsolatedEnv({ ...process.env, ...(agent.env || {}) }, allowedRoot || cwd)
      );

      const proc = spawn(spawnCmd, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: isolatedEnv,
        windowsHide: true,
      });
      const cliKey = `${convId}::${agent.id}`;
      this.activeClis.set(cliKey, proc);

      let settled = false;
      const cliTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.activeClis.delete(cliKey);
        try {
          if (proc.pid) spawn('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true });
        } catch (_e) {}
        reject(new Error(`${agent.name} 执行超时（超过 5 分钟未退出）`));
      }, 300000);

      let fullText = '';
      let errText = '';
      proc.stdout.on('data', (d) => {
        const clean = stripAnsi(d.toString('utf8'));
        if (!clean) return;
        fullText += clean;
        if (onChunk) onChunk(clean, fullText);
      });
      proc.stderr.on('data', (d) => {
        errText += stripAnsi(d.toString('utf8'));
      });
      proc.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(cliTimer);
        this.activeClis.delete(cliKey);
        reject(new Error(`${agent.name} 启动失败：${err.message}`));
      });
      proc.on('exit', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(cliTimer);
        this.activeClis.delete(cliKey);
        if (code === 0) {
          resolve({ text: fullText.trim() });
        } else {
          reject(new Error(errText.trim() || `${agent.name} 执行失败 (code ${code})`));
        }
      });
    });
  }

  abortConversationTurns(convId) {
    abortDshConversation(convId);
    for (const [key, worker] of this.workers.entries()) {
      // Only tear down ACP workers currently executing a turn; keep idle workers & persisted sessions intact
      if (key.startsWith(`${convId}::`) && worker.activeTurn) {
        worker.dispose();
        this.workers.delete(key);
      }
    }
    for (const [key, proc] of this.activeClis.entries()) {
      if (key.startsWith(`${convId}::`)) {
        try {
          if (proc.pid) spawn('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true });
        } catch (_e) {}
        this.activeClis.delete(key);
      }
    }
    for (const [key, ctrl] of this.activeAborts.entries()) {
      if (key.startsWith(`${convId}::`)) {
        try {
          ctrl.abort();
        } catch (_e) {}
        this.activeAborts.delete(key);
      }
    }
  }

  resetConversationSessions(convId) {
    resetDshConversation(convId, this.sessionStore);
    for (const [key, worker] of this.workers.entries()) {
      if (key.startsWith(`${convId}::`)) {
        worker.dispose();
        this.workers.delete(key);
      }
    }
    for (const [key, proc] of this.activeClis.entries()) {
      if (key.startsWith(`${convId}::`)) {
        try {
          if (proc.pid) spawn('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true });
        } catch (_e) {}
        this.activeClis.delete(key);
      }
    }
    for (const [key, ctrl] of this.activeAborts.entries()) {
      if (key.startsWith(`${convId}::`)) {
        try {
          ctrl.abort();
        } catch (_e) {}
        this.activeAborts.delete(key);
      }
    }
    for (const key of [...this.webPrimedThisRun]) {
      if (key.startsWith(`${convId}::`)) this.webPrimedThisRun.delete(key);
    }
    if (this.sessionStore && typeof this.sessionStore.clearConversation === 'function') {
      this.sessionStore.clearConversation(convId);
    }
  }

  async authenticateAgent(agentId, methodId = 'internal', cwd) {
    const agent = this.agentsMap.get(agentId);
    if (!agent) throw new Error(`未找到 AI: ${agentId}`);
    if (agent.mode !== 'acp') throw new Error(`${agent.name} 当前不是 ACP 登录模式`);

    const workDir = cwd && fs.existsSync(cwd) ? cwd : process.cwd();
    const isCmd = /\.(cmd|bat)$/i.test(agent.command);
    const cmd = isCmd ? 'cmd.exe' : agent.command;
    const args = isCmd
      ? ['/d', '/s', '/c', agent.command, ...(agent.args || [])]
      : [...(agent.args || [])];

    const extraEnv =
      agent.id === 'workbuddy'
        ? {
            CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1',
            CODEBUDDY_DISABLE_CHILD_PROCESS_CONTAINMENT: '1',
            CODEBUDDY_DISABLE_COMPILE_CACHE: '1',
          }
        : {};
    const isolatedEnv = sanitizeChildEnv(
      buildIsolatedEnv({ ...process.env, ...(agent.env || {}), ...extraEnv }, workDir)
    );

    const proc = spawn(cmd, args, {
      cwd: workDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: isolatedEnv,
      windowsHide: true,
    });
    if (proc.stdin) proc.stdin.on('error', () => {});

    const killAuthProc = () => {
      try {
        const pid = proc.pid;
        proc.kill();
        if (process.platform === 'win32' && pid) {
          spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
        }
      } catch (_e) {}
    };

    let buf = '';
    let stderrBuf = '';
    let nextId = 1;
    const pending = new Map();

    const rpc = (method, params, timeoutMs = 30000) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${agent.name} 登录等待超时，请重试扫码。`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        if (!proc.stdin.writable) {
          clearTimeout(timer);
          pending.delete(id);
          return reject(new Error(`${agent.name} 登录进程未能启动`));
        }
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    let authUrlOpened = false;
    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const msg = JSON.parse(trimmed);
          // Explicitly open authUrl in the user's default browser when WorkBuddy emits _codebuddy.ai/authUrl
          if (msg.method === '_codebuddy.ai/authUrl' && msg.params && msg.params.authUrl && !authUrlOpened) {
            authUrlOpened = true;
            const url = String(msg.params.authUrl).trim();
            if (/^https:\/\/[^\s"'&|<>^`]+$/i.test(url)) {
              if (process.platform === 'win32') {
                spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
                  detached: true,
                  stdio: 'ignore',
                  windowsHide: true,
                }).unref();
              } else {
                spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], {
                  detached: true,
                  stdio: 'ignore',
                }).unref();
              }
            }
          }
          if (msg.id !== undefined && pending.has(msg.id)) {
            const h = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) h.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else h.resolve(msg.result);
          }
        } catch (_e) {}
      }
    });
    proc.stderr.on('data', (d) => {
      stderrBuf += d.toString('utf8');
      if (stderrBuf.length > 1500) stderrBuf = stderrBuf.slice(-1500);
    });
    proc.on('exit', (code) => {
      const err = new Error(
        formatFriendlyAgentError(agent, `${agent.name} 登录进程已退出 (code ${code})`, stderrBuf)
      );
      for (const [, h] of pending) h.reject(err);
      pending.clear();
    });

    try {
      const initRes = await rpc(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'AIChatHub', version: '1.4.0' },
        },
        30000
      );
      const authMethods = (initRes && Array.isArray(initRes.authMethods)) ? initRes.authMethods : [];
      const chosenMethod =
        authMethods.some((m) => m.id === methodId)
          ? methodId
          : (authMethods[0] && authMethods[0].id) || methodId;

      await rpc('authenticate', { methodId: chosenMethod }, 180000);
      this.evictAgent(agentId);
      return {
        ok: true,
        methodId: chosenMethod,
        message: `${agent.name} 登录成功！现在可以直接在群聊或单聊里发消息了。`,
      };
    } catch (err) {
      throw new Error(formatFriendlyAgentError(agent, err.message, stderrBuf));
    } finally {
      killAuthProc();
    }
  }

  disposeAll() {
    try {
      abortAllDsh();
    } catch (_e) {}
    for (const worker of this.workers.values()) {
      try {
        worker.dispose('服务已关闭');
      } catch (_e) {}
    }
    this.workers.clear();
    for (const [, proc] of this.activeClis.entries()) {
      try {
        if (proc.pid && process.platform === 'win32') {
          spawn('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true });
        } else {
          proc.kill();
        }
      } catch (_e) {}
    }
    this.activeClis.clear();
    for (const [, ctrl] of this.activeAborts.entries()) {
      try {
        ctrl.abort();
      } catch (_e) {}
    }
    this.activeAborts.clear();
    this.activeAgents.clear();
    try {
      if (this.browserRegistry && typeof this.browserRegistry.dispose === 'function') {
        this.browserRegistry.dispose();
      }
    } catch (_e) {}
  }
}

module.exports = { RunnerPool };
