'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { buildIsolatedEnv } = require('./workspace-guard');
const { checkProcessTreeAliveAndBusy } = require('./process-watchdog');

const ELECTRON_ENV_KEYS = [
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ATTACH_CONSOLE',
  'ELECTRON_ENABLE_LOGGING',
  'ELECTRON_ENABLE_STACK_DUMPING',
  'ELECTRON_RENDERER_URL',
  'CHROME_CRASHPAD_PIPE_NAME',
];

const DSH_MODELS = [
  { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash (DSH 默认)' },
  { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
];

const DSH_EFFORTS = [
  { id: 'off', name: '关闭思考 (off)' },
  { id: 'low', name: '低 (low)' },
  { id: 'high', name: '高 (high)' },
  { id: 'max', name: '拉满 (max)' },
];

const DSH_VALID_EFFORTS = new Set(['off', 'low', 'high', 'max']);

const sessionMap = new Map(); // `${convId}::${agentId}` -> sessionId
const activeProcs = new Map(); // `${convId}::${agentId}` -> ChildProcess

function sanitizeEnv(env) {
  const clean = { ...env };
  for (const k of ELECTRON_ENV_KEYS) {
    delete clean[k];
  }
  return clean;
}

function getDshCapabilities(agent) {
  return {
    mode: 'dsh-headless',
    models: DSH_MODELS,
    currentModel: (agent && agent.defaultModel) || 'deepseek-flash',
    efforts: DSH_EFFORTS,
    currentEffort: (agent && agent.defaultEffort) || 'max',
  };
}

function ensurePatchFile(dataDir, model, effort) {
  const dir = dataDir || process.env.AI_HUB_DATA_DIR || path.join(__dirname, '..', 'data');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const chosenModel = String(model || 'deepseek-flash').trim().replace(/[^a-zA-Z0-9._:/-]/g, '') || 'deepseek-flash';
  const safeEffort = DSH_VALID_EFFORTS.has(effort) ? effort : '';
  const suffix = `${chosenModel.replace(/[^a-zA-Z0-9_-]/g, '_')}-${safeEffort || 'default'}`;
  const patchPath = path.join(dir, `dsh-account-patch-${suffix}.yml`);

  const lines = [
    '- id: authorization',
    '  disabled: false',
    '- id: credentials',
    '  disabled: false',
    '- id: deepseek-account',
    '  disabled: false',
    '- id: agent-default-model',
    '  config:',
    '    provider: deepseek-account',
    `    model: ${chosenModel}`,
  ];
  if (safeEffort) {
    lines.push(`    reasoningEffort: ${safeEffort}`);
  }
  // Write UTF-8 without BOM (YAMLParseError occurs if BOM is present)
  fs.writeFileSync(patchPath, lines.join('\n') + '\n', { encoding: 'utf8' });
  return patchPath;
}

function formatDshError(code, message) {
  const msg = String(message || '');
  if (code === 'ACCOUNT_SIGN_IN_REQUIRED' || /Sign in to DeepSeek/i.test(msg)) {
    return 'DeepSeek Harness 尚未登录账号，请先打开本机 DeepSeek Harness 客户端登录你的 DeepSeek 账号。';
  }
  if (code === 'UNSUPPORTED_REASONING_EFFORT' || /reasoning effort/i.test(msg)) {
    return `当前 DeepSeek 模型不支持该思考强度（${msg}），请选择「关闭思考 (off) / 低 (low) / 高 (high) / 拉满 (max)」。`;
  }
  if (code === 'TRANSPORT' || /transport failed/i.test(msg)) {
    return `DeepSeek Harness 网络或账号鉴权异常（${msg}），请检查本机 DeepSeek Harness 登录态与网络连接。`;
  }
  if (/401|Unauthorized/i.test(msg)) {
    return 'DeepSeek Harness 账号鉴权已失效（HTTP 401），请打开 DeepSeek Harness 客户端重新登录。';
  }
  return msg || `DeepSeek Harness 调用失败 (${code || 'unknown'})`;
}

function killProc(proc) {
  if (!proc) return;
  const pid = proc.pid;
  try {
    proc.kill();
    if (process.platform === 'win32' && pid) {
      spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    }
  } catch (_e) {}
}

function abortAllDsh() {
  for (const [key, proc] of activeProcs.entries()) {
    killProc(proc);
    activeProcs.delete(key);
  }
}

function abortDshAgent(convId, agentId) {
  const key = `${convId}::${agentId}`;
  const proc = activeProcs.get(key);
  if (proc) {
    killProc(proc);
    activeProcs.delete(key);
  }
}

function abortDshConversation(convId) {
  const prefix = `${convId}::`;
  for (const [key, proc] of activeProcs.entries()) {
    if (key.startsWith(prefix)) {
      killProc(proc);
      activeProcs.delete(key);
    }
  }
}

function resetDshConversation(convId, sessionStore) {
  abortDshConversation(convId);
  const prefix = `${convId}::`;
  for (const key of [...sessionMap.keys()]) {
    if (key.startsWith(prefix)) {
      sessionMap.delete(key);
    }
  }
  if (sessionStore && typeof sessionStore.clearConversation === 'function') {
    sessionStore.clearConversation(convId);
  }
}

function resetDshAgentSession(convId, agentId, sessionStore) {
  const key = `${convId}::${agentId}`;
  const proc = activeProcs.get(key);
  if (proc) {
    killProc(proc);
    activeProcs.delete(key);
  }
  sessionMap.delete(key);
  if (sessionStore && typeof sessionStore.clearEntry === 'function') {
    sessionStore.clearEntry(convId, agentId);
  }
}

function evictDshAgent(agentId, sessionStore) {
  const suffix = `::${agentId}`;
  for (const [key, proc] of activeProcs.entries()) {
    if (key.endsWith(suffix)) {
      killProc(proc);
      activeProcs.delete(key);
    }
  }
  for (const key of [...sessionMap.keys()]) {
    if (key.endsWith(suffix)) {
      sessionMap.delete(key);
    }
  }
  if (sessionStore && typeof sessionStore.clearAgent === 'function') {
    sessionStore.clearAgent(agentId);
  }
}

function isSameDir(a, b) {
  if (!a || !b) return true;
  try {
    return path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();
  } catch (_e) {
    return String(a) === String(b);
  }
}

function isMissingSessionError(text) {
  return /session|unknown id|not found|ENOENT/i.test(String(text || ''));
}

function _execDshOnce({
  dshCmd,
  workDir,
  allowedRoot,
  agent,
  patchPath,
  key,
  convId,
  sessionStore,
  existingSessionId,
  actualPrompt,
  onChunk,
  onTool,
  signal,
}) {
  return new Promise((resolve, reject) => {
    const dshArgs = [
      '--profile',
      'headless',
      '--patch',
      patchPath,
      '--json',
      '--permission-mode',
      'workspace-write',
      '--approval-policy',
      'never',
    ];
    if (existingSessionId) {
      dshArgs.push('--session-id', existingSessionId);
    }
    dshArgs.push('-');

    const isCmd = /\.(cmd|bat)$/i.test(dshCmd);
    const spawnCmd = isCmd ? 'cmd.exe' : dshCmd;
    const spawnArgs = isCmd ? ['/d', '/s', '/c', dshCmd, ...dshArgs] : dshArgs;
    const env = sanitizeEnv(buildIsolatedEnv({ ...process.env, ...(agent.env || {}) }, allowedRoot || workDir));

    let proc;
    try {
      proc = spawn(spawnCmd, spawnArgs, {
        cwd: workDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
        windowsHide: true,
      });
    } catch (err) {
      const wrapped = new Error(`启动 DeepSeek Harness 失败：${err.message}`);
      wrapped.rawError = err.message;
      wrapped.hadOutput = false;
      return reject(wrapped);
    }

    if (proc.stdin) proc.stdin.on('error', () => {});
    activeProcs.set(key, proc);

    let settled = false;
    let aborted = false;
    let buf = '';
    let stderrBuf = '';
    let fullText = '';
    let lastUsage = null;
    let thinkingNotified = false;
    let capturedSessionId = existingSessionId || '';
    let hadOutput = false;
    let hadToolUse = false;
    let idleTimer = null;
    let maxTimer = null;
    let inToolCall = false;
    let touchSeq = 0;
    const IDLE_MS = 10 * 60 * 1000;
    const TOOL_IDLE_MS = 15 * 60 * 1000;
    const MAX_MS = 0; // 0 = no wall-clock cap for active multi-hour tasks

    const clearWatchdogs = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (maxTimer) {
        clearTimeout(maxTimer);
        maxTimer = null;
      }
    };

    const touchWatchdog = () => {
      if (settled) return;
      touchSeq += 1;
      if (idleTimer) clearTimeout(idleTimer);
      const effectiveIdle = inToolCall ? Math.max(IDLE_MS, TOOL_IDLE_MS) : IDLE_MS;
      idleTimer = setTimeout(() => {
        if (settled) return;
        const mySeq = touchSeq;
        if (!proc || !proc.pid) {
          killProc(proc);
          finishReject(new Error('DeepSeek Harness 超过预期时间无新输出且后台进程无活跃计算（疑似卡死或网络中断），已自动中止，请稍后重试'), 'timeout_idle');
          return;
        }
        Promise.resolve(checkProcessTreeAliveAndBusy(proc.pid, { sampleDelayMs: 2000, minDeltaCpuMs: 150 }))
          .then((probe) => {
            if (settled || touchSeq !== mySeq) return;
            if (probe && probe.alive === false) {
              finishReject(new Error('DeepSeek Harness 后台进程已意外退出且未返回结果，请重试'), 'exited');
              return;
            }
            if (probe && probe.busy) {
              const desc =
                Array.isArray(probe.descendants) && probe.descendants.length > 0
                  ? `：${probe.descendants.slice(0, 3).join('、')}`
                  : '';
              if (onTool) onTool(`长任务持续执行中（进程仍在活跃计算${desc}）…`);
              touchWatchdog();
              return;
            }
            killProc(proc);
            finishReject(new Error('DeepSeek Harness 超过预期时间无新输出且后台进程无活跃计算（疑似卡死或网络中断），已自动中止，请稍后重试'), 'timeout_idle');
          })
          .catch(() => {
            if (settled || touchSeq !== mySeq) return;
            killProc(proc);
            finishReject(new Error('DeepSeek Harness 超过预期时间无新输出且后台进程无活跃计算（疑似卡死或网络中断），已自动中止，请稍后重试'), 'timeout_idle');
          });
      }, effectiveIdle);
    };

    const persistSession = (sid) => {
      if (!sid) return;
      capturedSessionId = String(sid);
      sessionMap.set(key, capturedSessionId);
      if (sessionStore && typeof sessionStore.setSession === 'function') {
        sessionStore.setSession(convId, agent.id, { sessionId: capturedSessionId, cwd: workDir });
      }
    };

    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      clearWatchdogs();
      activeProcs.delete(key);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve(val);
    };

    const finishReject = (err, rawError = '') => {
      if (settled) return;
      settled = true;
      clearWatchdogs();
      activeProcs.delete(key);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      err.rawError = rawError || err.message || '';
      err.hadOutput = hadOutput;
      err.hadToolUse = hadToolUse;
      reject(err);
    };

    touchWatchdog();
    if (MAX_MS > 0) {
      maxTimer = setTimeout(() => {
        if (settled) return;
        killProc(proc);
        finishReject(new Error('DeepSeek Harness 本轮持续运行已达设定的最长等待上限，已自动中止'), 'timeout_max');
      }, MAX_MS);
    }

    const onAbort = () => {
      aborted = true;
      killProc(proc);
      finishResolve({
        text: fullText || '[已手动停止]',
        usage: lastUsage,
        sessionId: capturedSessionId,
        aborted: true,
      });
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const handleEvent = (ev) => {
      if (!ev || typeof ev !== 'object') return;
      touchWatchdog();
      if (ev.type === 'error') {
        const rawMsg = String(ev.message || (ev.error && ev.error.message) || '');
        const errCode = String(ev.code || (ev.error && ev.error.code) || 'error');
        killProc(proc);
        finishReject(new Error(formatDshError(errCode, rawMsg)), `${errCode} ${rawMsg}`);
        return;
      }
      if (ev.type === 'session' && ev.sessionId) {
        persistSession(ev.sessionId);
        return;
      }
      if (ev.type === 'thinking') {
        inToolCall = false;
        if (!thinkingNotified && onTool) {
          thinkingNotified = true;
          onTool('正在深度思考...');
        }
        return;
      }
      if (ev.type === 'text' && typeof ev.text === 'string') {
        inToolCall = false;
        if (ev.text.length > 0) hadOutput = true;
        fullText += ev.text;
        if (onChunk) onChunk(ev.text, fullText);
        return;
      }
      if (ev.type === 'tool_use' || ev.type === 'tool_call') {
        inToolCall = true;
        hadToolUse = true;
        if (onTool) {
          const label = ev.name || ev.title || '正在执行工具...';
          onTool(String(label));
        }
        return;
      }
      if (ev.type === 'status' && ev.phase === 'step_end' && ev.usage) {
        lastUsage = ev.usage;
        return;
      }
      if (ev.type === 'final') {
        if (ev.sessionId) persistSession(ev.sessionId);
        if (ev.reason && ev.reason.kind === 'error') {
          const errObj = ev.reason.error || {};
          const rawMsg = String(errObj.message || '');
          finishReject(new Error(formatDshError(errObj.code, rawMsg)), `${errObj.code || ''} ${rawMsg}`);
          return;
        }
        const finalText = fullText || (typeof ev.text === 'string' ? ev.text : '');
        finishResolve({ text: finalText, usage: lastUsage, sessionId: capturedSessionId });
      }
    };

    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          handleEvent(JSON.parse(trimmed));
        } catch (_e) {}
      }
    });

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (text.trim()) touchWatchdog();
      stderrBuf += text;
      if (stderrBuf.length > 2000) {
        stderrBuf = stderrBuf.slice(-2000);
      }
    });

    proc.on('error', (err) => {
      if (aborted) return;
      finishReject(new Error(`DeepSeek Harness 进程错误：${err.message}`), err.message);
    });

    proc.on('exit', (code) => {
      if (buf.trim().startsWith('{')) {
        try {
          handleEvent(JSON.parse(buf.trim()));
        } catch (_e) {}
        buf = '';
      }
      if (settled || aborted) return;
      if (code === 0 && fullText) {
        finishResolve({ text: fullText, usage: lastUsage, sessionId: capturedSessionId });
        return;
      }
      const errSnippet = stderrBuf.trim().replace(/\s+/g, ' ').slice(-240);
      finishReject(
        new Error(
          formatDshError(
            String(code || 'exit'),
            errSnippet || `DeepSeek Harness 本地进程已退出 (code ${code})`
          )
        ),
        errSnippet
      );
    });

    try {
      proc.stdin.write(String(actualPrompt || ''), 'utf8');
      proc.stdin.end();
    } catch (err) {
      killProc(proc);
      finishReject(new Error(`向 DeepSeek Harness 写入消息失败：${err.message}`), err.message);
    }
  });
}

async function runDshTurn({
  convId,
  agent,
  cwd,
  allowedRoot,
  dataDir,
  sessionStore,
  promptText,
  promptBuilder,
  onChunk,
  onTool,
  signal,
}) {
  const dshCmd = agent && agent.command;
  if (!dshCmd || !fs.existsSync(dshCmd)) {
    throw new Error('未找到本机 DeepSeek Harness 命令行 (dsh.cmd)，请确认已安装 DeepSeek Harness。');
  }

  const workDir = cwd && fs.existsSync(cwd) ? cwd : allowedRoot || process.cwd();
  if (!fs.existsSync(workDir)) {
    try {
      fs.mkdirSync(workDir, { recursive: true });
    } catch (_e) {}
  }

  const model = (agent && agent.defaultModel) || 'deepseek-flash';
  const effort = (agent && agent.defaultEffort) || 'max';
  const patchPath = ensurePatchFile(dataDir, model, effort);

  const key = `${convId}::${agent.id}`;
  const saved = sessionStore && typeof sessionStore.get === 'function' ? sessionStore.get(convId, agent.id) : null;
  let existingSessionId = '';
  if (saved) {
    if (saved.sessionId && isSameDir(saved.cwd, workDir)) {
      existingSessionId = saved.sessionId;
    }
  } else {
    existingSessionId = sessionMap.get(key) || '';
  }

  const actualPrompt =
    typeof promptBuilder === 'function' ? promptBuilder(Boolean(existingSessionId)) : String(promptText || '');

  try {
    const res = await _execDshOnce({
      dshCmd,
      workDir,
      allowedRoot,
      agent,
      patchPath,
      key,
      convId,
      sessionStore,
      existingSessionId,
      actualPrompt,
      onChunk,
      onTool,
      signal,
    });
    return {
      ...res,
      resumed: Boolean(existingSessionId && !res.aborted),
    };
  } catch (err) {
    const canRetry =
      Boolean(existingSessionId) &&
      !err.hadOutput &&
      !err.hadToolUse &&
      !(signal && signal.aborted) &&
      isMissingSessionError(err.rawError || err.message);

    if (!canRetry) throw err;

    // Self-heal stale/deleted persisted session: clear and retry once cleanly
    sessionMap.delete(key);
    if (sessionStore && typeof sessionStore.clearSessionId === 'function') {
      sessionStore.clearSessionId(convId, agent.id);
    }
    const retryPrompt =
      typeof promptBuilder === 'function' ? promptBuilder(false) : String(promptText || '');
    const retryRes = await _execDshOnce({
      dshCmd,
      workDir,
      allowedRoot,
      agent,
      patchPath,
      key,
      convId,
      sessionStore,
      existingSessionId: '',
      actualPrompt: retryPrompt,
      onChunk,
      onTool,
      signal,
    });
    return {
      ...retryRes,
      resumed: false,
    };
  }
}

module.exports = {
  runDshTurn,
  getDshCapabilities,
  abortDshAgent,
  abortDshConversation,
  abortAllDsh,
  resetDshConversation,
  resetDshAgentSession,
  evictDshAgent,
  DSH_MODELS,
  DSH_EFFORTS,
};
