'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { buildIsolatedEnv } = require('./workspace-guard');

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

  const chosenModel = (model || 'deepseek-flash').trim();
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

function resetDshConversation(convId) {
  const prefix = `${convId}::`;
  for (const [key, proc] of activeProcs.entries()) {
    if (key.startsWith(prefix)) {
      killProc(proc);
      activeProcs.delete(key);
    }
  }
  for (const key of [...sessionMap.keys()]) {
    if (key.startsWith(prefix)) {
      sessionMap.delete(key);
    }
  }
}

function evictDshAgent(agentId) {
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
}

function runDshTurn({ convId, agent, cwd, allowedRoot, dataDir, promptText, onChunk, onTool, signal }) {
  return new Promise((resolve, reject) => {
    const dshCmd = agent && agent.command;
    if (!dshCmd || !fs.existsSync(dshCmd)) {
      return reject(new Error('未找到本机 DeepSeek Harness 命令行 (dsh.cmd)，请确认已安装 DeepSeek Harness。'));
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
    const existingSessionId = sessionMap.get(key) || '';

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
      return reject(new Error(`启动 DeepSeek Harness 失败：${err.message}`));
    }

    activeProcs.set(key, proc);

    let settled = false;
    let aborted = false;
    let buf = '';
    let stderrBuf = '';
    let fullText = '';
    let lastUsage = null;
    let thinkingNotified = false;

    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      activeProcs.delete(key);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve(val);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      activeProcs.delete(key);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      reject(err);
    };

    const onAbort = () => {
      aborted = true;
      killProc(proc);
      finishResolve({ text: fullText || '[已手动停止]' });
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
      if (ev.type === 'session' && ev.sessionId) {
        sessionMap.set(key, String(ev.sessionId));
        return;
      }
      if (ev.type === 'thinking') {
        if (!thinkingNotified && onTool) {
          thinkingNotified = true;
          onTool('正在深度思考...');
        }
        return;
      }
      if (ev.type === 'text' && typeof ev.text === 'string') {
        fullText += ev.text;
        if (onChunk) onChunk(ev.text, fullText);
        return;
      }
      if ((ev.type === 'tool_use' || ev.type === 'tool_call') && onTool) {
        const label = ev.name || ev.title || '正在执行工具...';
        onTool(String(label));
        return;
      }
      if (ev.type === 'status' && ev.phase === 'step_end' && ev.usage) {
        lastUsage = ev.usage;
        return;
      }
      if (ev.type === 'final') {
        if (ev.sessionId) sessionMap.set(key, String(ev.sessionId));
        if (ev.reason && ev.reason.kind === 'error') {
          const errObj = ev.reason.error || {};
          // If resuming an old session failed because it's missing, drop cached sessionId
          if (/session/i.test(String(errObj.message || '')) && existingSessionId) {
            sessionMap.delete(key);
          }
          finishReject(new Error(formatDshError(errObj.code, errObj.message)));
          return;
        }
        const finalText = fullText || (typeof ev.text === 'string' ? ev.text : '');
        finishResolve({ text: finalText, usage: lastUsage });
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
      stderrBuf += chunk.toString('utf8');
      if (stderrBuf.length > 2000) {
        stderrBuf = stderrBuf.slice(-2000);
      }
    });

    proc.on('error', (err) => {
      if (aborted) return;
      finishReject(new Error(`DeepSeek Harness 进程错误：${err.message}`));
    });

    proc.on('exit', (code) => {
      // Flush trailing line if stdout ended without newline
      if (buf.trim().startsWith('{')) {
        try {
          handleEvent(JSON.parse(buf.trim()));
        } catch (_e) {}
        buf = '';
      }
      if (settled || aborted) return;
      if (code === 0 && fullText) {
        finishResolve({ text: fullText, usage: lastUsage });
        return;
      }
      const errSnippet = stderrBuf.trim().replace(/\s+/g, ' ').slice(-240);
      finishReject(
        new Error(
          formatDshError(
            String(code || 'exit'),
            errSnippet || `DeepSeek Harness 本地进程已退出 (code ${code})`
          )
        )
      );
    });

    try {
      proc.stdin.write(String(promptText || ''), 'utf8');
      proc.stdin.end();
    } catch (err) {
      killProc(proc);
      finishReject(new Error(`向 DeepSeek Harness 写入消息失败：${err.message}`));
    }
  });
}

module.exports = {
  runDshTurn,
  getDshCapabilities,
  resetDshConversation,
  evictDshAgent,
  DSH_MODELS,
  DSH_EFFORTS,
};
