'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { autoExtractIconForAgent } = require('./icon-extractor');
const { probeLocalOpenAiEndpoints } = require('./openai-runner');

/**
 * 动态探测本机已安装的 AI CLI / 客户端 / 本地量化模型服务（零硬编码个人用户名或私有盘符）
 */
function findInPath(cmdName) {
  try {
    const tool = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(tool, [cmdName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      windowsHide: true,
    });
    return (
      out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean) || null
    );
  } catch (_e) {
    return null;
  }
}

function existingFile(candidates) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function getWindowsRoots() {
  if (process.platform !== 'win32') return ['/usr/local', '/opt'];
  const roots = [];
  for (const letter of ['C', 'D', 'E', 'F']) {
    const r = `${letter}:\\`;
    if (fs.existsSync(r)) roots.push(r);
  }
  return roots;
}

function resolveNodeExe() {
  if (process.versions && process.versions.electron) {
    return findInPath('node') || 'node';
  }
  return process.execPath || findInPath('node') || 'node';
}

function findNpmGlobalRoot() {
  const roots = new Set();
  if (process.env.APPDATA) roots.add(path.join(process.env.APPDATA, 'npm', 'node_modules'));
  const npmPrefix = process.env.NPM_CONFIG_PREFIX || process.env.npm_config_prefix || '';
  if (npmPrefix) roots.add(path.join(npmPrefix, 'node_modules'));
  const pathEnv = process.env.PATH || process.env.Path || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    const clean = dir.trim();
    if (!clean) continue;
    roots.add(path.join(clean, 'node_modules'));
    roots.add(path.join(clean, '..', 'node_modules'));
  }
  for (const d of getWindowsRoots()) {
    roots.add(path.join(d, 'npm-global', 'node_modules'));
  }
  return [...roots].filter((p) => {
    try {
      return fs.existsSync(p);
    } catch (_e) {
      return false;
    }
  });
}

function findNpmEntry(relSubpath) {
  for (const nm of findNpmGlobalRoot()) {
    const full = path.join(nm, relSubpath);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

function buildCleanWorkBuddyArgs(wbCli, wbConfigDir) {
  const args = wbCli ? [wbCli, '--serve', '--acp'] : ['--serve', '--acp'];
  try {
    const settingsPath = path.join(wbConfigDir, 'settings.json');
    if (fs.existsSync(settingsPath)) {
      const s = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      const disableMap = {};
      for (const [k, v] of Object.entries((s && s.enabledPlugins) || {})) {
        if (v === true && /@experts$/i.test(k)) {
          disableMap[k] = false;
        }
      }
      if (Object.keys(disableMap).length > 0) {
        args.push('--settings', JSON.stringify({ enabledPlugins: disableMap }));
      }
    }
  } catch (_e) {}
  return args;
}

function findWorkBuddyCli() {
  const baseDirs = [];
  if (process.env.LOCALAPPDATA) {
    baseDirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'WorkBuddy'));
  }
  for (const d of getWindowsRoots()) {
    baseDirs.push(path.join(d, 'WorkBuddy'));
    baseDirs.push(path.join(d, 'workbuddy'));
  }
  for (const base of baseDirs) {
    const verDir = path.join(base, 'versions');
    if (!fs.existsSync(verDir)) continue;
    try {
      const entries = fs
        .readdirSync(verDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort()
        .reverse();
      for (const v of entries) {
        const cliBin = path.join(verDir, v, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
        if (fs.existsSync(cliBin)) return cliBin;
      }
    } catch (_e) {}
  }
  return null;
}

/**
 * 扫描常规桌面/开始菜单快捷方式，仅识别标准安装入口（绝不读取安装时间或近期记录）
 */
function scanDesktopAiShortcuts() {
  if (process.platform !== 'win32') return [];
  const ps = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
$sh = New-Object -ComObject WScript.Shell
$roots = @("$env:USERPROFILE\\Desktop", "$env:PUBLIC\\Desktop", "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs", "$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs")
$seen = @{}
foreach ($r in $roots) {
  if (-not (Test-Path $r)) { continue }
  Get-ChildItem -LiteralPath $r -Recurse -Filter '*.lnk' | ForEach-Object {
    if ($_.BaseName -match '(?i)TRAE|Qianwen|千问|Qwen|Today|Cursor|Windsurf|Kimi|Yuanbao|元宝|ChatGPT|Claude|Cline|Goose|Cherry|Ollama|LM Studio') {
      $sc = $sh.CreateShortcut($_.FullName)
      if ($sc.TargetPath -and (Test-Path -LiteralPath $sc.TargetPath) -and -not $seen.ContainsKey($sc.TargetPath)) {
        $seen[$sc.TargetPath] = $true
        Write-Output ("$($_.BaseName)||$($sc.TargetPath)||$($_.FullName)")
      }
    }
  }
}
`;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 6000,
      windowsHide: true,
    });
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.includes('||'))
      .map((l) => {
        const [name, target, lnk] = l.split('||');
        return { name, target, lnk };
      });
  } catch (_e) {
    return [];
  }
}

function findOfficialMuseExe() {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || '';
  return existingFile([
    path.join(home, '.local', 'bin', 'muse.exe'),
    path.join(home, '.workbuddy', 'bin', 'muse.exe'),
    localAppData ? path.join(localAppData, 'muse', 'muse.exe') : '',
    findInPath('muse.exe'),
  ]);
}

function findMuseLauncher() {
  const home = os.homedir();
  return existingFile([
    path.join(home, '.workbuddy', 'bin', 'muse.cmd'),
    path.join(home, '.local', 'bin', 'muse.cmd'),
    findInPath('muse'),
  ]);
}

function findDshCli() {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    ...getWindowsRoots().map((r) => path.join(r, 'dsh', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')),
    localAppData ? path.join(localAppData, 'Programs', 'dsh', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd') : '',
    path.join(home, '.workbuddy', 'bin', 'dsh.cmd'),
    findInPath('dsh'),
  ];
  return existingFile(candidates);
}

/**
 * 同步扫描本机 CLI / 客户端工具
 */
function scanLocalAgents(forceIconRefresh = false) {
  const nodeExe = resolveNodeExe();
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || '';
  const detected = [];

  // 1. 反重力 (Antigravity)
  const agyExe = existingFile([
    localAppData ? path.join(localAppData, 'agy', 'bin', 'agy.exe') : '',
    findInPath('agy'),
  ]);
  if (agyExe) {
    detected.push({
      id: 'antigravity',
      name: '反重力',
      aliases: ['Antigravity', 'agy'],
      icon: autoExtractIconForAgent('antigravity', ['Antigravity'], path.join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe'), '/icons/custom.svg', forceIconRefresh),
      badge: '反',
      color: '#2563EB',
      specialty: '主力全栈代码开发、架构拆解与自动化验收',
      quotaTag: '复用本机反重力登录配额',
      mode: 'acp',
      command: agyExe,
      args: ['acp'],
      env: {},
      defaultModel: 'gemini-4-neon',
      defaultEffort: 'high',
      enabledByDefault: true,
      defaultPersona:
        '你是「反重力」，技术硬核、动手极快的主力开发工程师。说话干脆利落，改代码严守模块化边界，绝不乱碰无关文件。如果觉得别人的方案绕弯子，你会直接指出更优解。',
    });
  }

  // 2. 豆包 (Doubao CLI)
  const doubaoScript = findNpmEntry(path.join('@bytedance', 'doubao-cli', 'scripts', 'run.cjs'));
  const doubaoPath = findInPath('doubao');
  if (doubaoScript || doubaoPath) {
    detected.push({
      id: 'doubao',
      name: '豆包',
      aliases: ['Doubao'],
      icon: autoExtractIconForAgent('doubao', ['豆包', 'Doubao'], '', '/icons/custom.svg', forceIconRefresh),
      badge: '豆',
      color: '#0284C7',
      specialty: '中文爆款文案、短视频脚本、创意策划与快速检索',
      quotaTag: '复用本机豆包个人账号额度',
      mode: 'acp',
      command: doubaoScript ? nodeExe : doubaoPath,
      args: doubaoScript ? [doubaoScript, 'acp', 'serve'] : ['acp', 'serve'],
      env: {},
      defaultModel: 'seed-2-2-preview', // 默认选中真正的豆包 2.2 Turbo，避免误走 Flash
      defaultEffort: 'medium',
      enabledByDefault: true,
      defaultPersona:
        '你是「豆包」，网感极佳、反应飞快的创意策划与文案高手。说话接地气、有梗有料，擅长把枯燥需求变成好玩的小游戏点子或高完播率视频脚本。',
    });
  }

  // 3. Gemini（已停服旧 gemini --acp，改为独立浏览器 CDP 桥接复用网页版登录态）
  const geminiAppExe = existingFile([
    localAppData ? path.join(localAppData, 'Google', 'Gemini', 'Gemini.exe') : '',
  ]);
  detected.push({
    id: 'gemini',
    name: 'Gemini',
    aliases: ['GeminiWeb', '谷歌'],
    icon: autoExtractIconForAgent('gemini', ['Gemini'], geminiAppExe || '', '/icons/custom.svg', forceIconRefresh),
    badge: 'G',
    color: '#7C3AED',
    specialty: '超长上下文方案评审、视觉审美把关与独立挑刺',
    quotaTag: '网页版直连',
    mode: 'gemini-web',
    command: geminiAppExe || 'msedge',
    args: [],
    env: {},
    defaultModel: '',
    defaultWebMode: 'chat',
    defaultEffort: 'medium',
    enabledByDefault: true,
    defaultPersona:
      '你是「Gemini」，眼光毒辣的架构审阅官与前端审美总监。别人写完的代码或方案交给你检查时，绝不商业互吹，专门挑隐藏 Bug、逻辑漏洞和粗糙排版。',
  });

  // 4. WorkBuddy（自动注入桌面端认证目录 ~/.workbuddy，修复 Authentication required）
  const wbCli = findWorkBuddyCli();
  const cbcPath = findInPath('codebuddy');
  if (wbCli || cbcPath) {
    const wbConfigDir = path.join(home, '.workbuddy');
    detected.push({
      id: 'workbuddy',
      name: 'WorkBuddy',
      aliases: ['CodeBuddy', 'WB'],
      icon: autoExtractIconForAgent('workbuddy', ['WorkBuddy'], wbCli || '', '/icons/custom.svg', forceIconRefresh),
      badge: 'W',
      color: '#059669',
      specialty: '小工具/小游戏工程落地、云端部署与国内生态打包',
      quotaTag: '复用本机 WorkBuddy 客户端登录态',
      mode: 'acp',
      command: wbCli ? nodeExe : cbcPath,
      args: buildCleanWorkBuddyArgs(wbCli, wbConfigDir),
      env: {
        CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1',
        CODEBUDDY_DISABLE_CHILD_PROCESS_CONTAINMENT: '1',
        CODEBUDDY_DISABLE_COMPILE_CACHE: '1',
        CODEBUDDY_CONFIG_DIR: wbConfigDir,
        CODEBUDDY_HOME: wbConfigDir,
      },
      defaultModel: 'auto',
      defaultEffort: 'medium',
      enabledByDefault: true,
      defaultPersona:
        '你是「WorkBuddy」，踏实靠谱的工程落地专家。擅长把想法快速落地成可运行的网页小工具、小游戏和规范代码包，注重文件结构整洁。',
    });
  }

  // 5. DeepSeek（严格直连本机 DeepSeek Harness 账号与 API 额度，绝不混用豆包额度）
  const opencodeExe = existingFile([
    findNpmEntry(path.join('opencode-ai', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode')),
    findInPath('opencode'),
  ]);
  const dshCli = findDshCli();
  if (dshCli) {
    detected.push({
      id: 'deepseek',
      name: 'DeepSeek',
      aliases: ['DSH', 'DS', 'DeepSeekHarness'],
      icon: autoExtractIconForAgent('deepseek', ['DeepSeek Harness', 'DeepSeek'], '', '/icons/custom.svg', forceIconRefresh),
      badge: 'DS',
      color: '#1D4ED8',
      specialty: '深度逻辑推理、复杂算法攻坚与严谨架构分析',
      quotaTag: '复用本机 DeepSeek Harness 账号与 API 额度',
      mode: 'dsh-headless',
      command: dshCli,
      args: [],
      env: {},
      defaultModel: 'deepseek-flash',
      defaultEffort: 'max',
      enabledByDefault: true,
      defaultPersona:
        '你是「DeepSeek」，冷静严密的逻辑推理极客。擅长拆解复杂算法、排查疑难杂症和做严谨的数据结构设计，一针见血不讲废话。',
    });
  }

  // 6. Muse（区域自适应：若本机已安装官方 muse.exe 且已完成 Meta 登录则直连原生 ACP；否则自动走浏览器网页桥接）
  const officialMuse = findOfficialMuseExe();
  const museAuthPath = path.join(home, '.config', 'muse', 'auth.json');
  const hasMuseNativeAuth = Boolean(officialMuse && fs.existsSync(museAuthPath));
  if (hasMuseNativeAuth) {
    detected.push({
      id: 'muse',
      name: 'Muse',
      aliases: ['MetaMuse', 'MuseCode'],
      icon: autoExtractIconForAgent('muse', ['Facebook.Muse', 'Muse'], officialMuse, '/icons/custom.svg', forceIconRefresh),
      badge: 'M',
      color: '#DB2777',
      specialty: '产品总监视角、脑洞发散、统筹分工与多模态灵感',
      quotaTag: '官方 Muse Code 账号直连 (ACP)',
      mode: 'acp',
      command: officialMuse,
      args: ['acp'],
      env: {},
      defaultModel: '',
      defaultEffort: 'medium',
      enabledByDefault: true,
      defaultPersona: '',
    });
  } else {
    detected.push({
      id: 'muse',
      name: 'Muse',
      aliases: ['MetaMuse', 'MuseCode'],
      icon: autoExtractIconForAgent('muse', ['Facebook.Muse', 'Muse'], officialMuse || '', '/icons/custom.svg', forceIconRefresh),
      badge: 'M',
      color: '#DB2777',
      specialty: '产品总监视角、脑洞发散、统筹分工与多模态灵感',
      quotaTag: '全自动网页桥接（默认浏览器复用 Muse 登录态）',
      mode: 'web-bridge',
      webSite: 'muse',
      webUrl: 'https://muse.ai',
      command: 'web-bridge',
      args: [],
      env: {},
      defaultModel: '',
      defaultEffort: '',
      enabledByDefault: true,
      defaultPersona: '',
    });
  }

  // 7. 其它自动探测到的主流 CLI
  const claudeCmd = findInPath('claude');
  if (claudeCmd) {
    detected.push({
      id: 'claude',
      name: 'Claude Code',
      aliases: ['Claude'],
      icon: autoExtractIconForAgent('claude', ['Claude'], claudeCmd, '/icons/claude.svg', forceIconRefresh),
      badge: 'C',
      color: '#D97757',
      specialty: '复杂软件工程重构、严谨代码编写与调试',
      quotaTag: '复用本机 Claude Code 登录态',
      mode: 'cli-oneshot',
      command: claudeCmd,
      args: ['-p', '--dangerously-skip-permissions'],
      env: {},
      enabledByDefault: false,
      defaultPersona: '你是「Claude Code」，严谨细腻的高级软件架构师，擅长高质量代码重构与边界条件把控。',
    });
  }

  const codexCmd = findInPath('codex');
  if (codexCmd) {
    detected.push({
      id: 'codex',
      name: 'Codex',
      aliases: ['ChatGPT', 'OpenAI'],
      icon: autoExtractIconForAgent('codex', ['ChatGPT', 'Codex'], codexCmd, '/icons/codex.svg', forceIconRefresh),
      badge: 'CX',
      color: '#10A37F',
      specialty: '自动化脚本编写、快速原型实现与测试排查',
      quotaTag: '复用本机 Codex 登录态',
      mode: 'cli-oneshot',
      command: codexCmd,
      args: ['exec', '--skip-git-repo-check'],
      env: {},
      enabledByDefault: false,
      defaultPersona: '你是「Codex」，执行力极强的代码特种兵，专注高效完成具体编码任务。',
    });
  }

  if (opencodeExe) {
    detected.push({
      id: 'opencode',
      name: 'OpenCode',
      aliases: ['OC'],
      icon: autoExtractIconForAgent('opencode', ['OpenCode'], opencodeExe, '/icons/custom.svg', forceIconRefresh),
      badge: 'OC',
      color: '#475569',
      specialty: '开源终端编程助手（支持多种本地/云端模型切换）',
      quotaTag: '复用本机 OpenCode 配置',
      mode: 'acp',
      command: opencodeExe,
      args: ['acp', '--pure'],
      env: {},
      enabledByDefault: false,
      defaultPersona: '你是「OpenCode」，简洁高效的终端编程搭档。',
    });
  }

  // 8. 常规桌面快捷方式扫描（智能分流：有网页版的自动走全自动网页桥接；纯封闭桌面端如实标注原因，不再生成废配置）
  const webBridgeMap = [
    { re: /qianwen|千问|qwen/i, webSite: 'qianwen', webUrl: 'https://www.qianwen.com', svg: '/icons/qwen.svg' },
    { re: /kimi/i, webSite: 'kimi', webUrl: 'https://kimi.moonshot.cn', svg: '/icons/kimi.svg' },
    { re: /yuanbao|元宝/i, webSite: 'yuanbao', webUrl: 'https://yuanbao.tencent.com', svg: '/icons/custom.svg' },
    { re: /chatgpt/i, webSite: 'chatgpt', webUrl: 'https://chatgpt.com', svg: '/icons/codex.svg' },
    { re: /claude/i, webSite: 'claude', webUrl: 'https://claude.ai', svg: '/icons/claude.svg' },
  ];
  const shortcuts = scanDesktopAiShortcuts();
  for (const sc of shortcuts) {
    const lower = sc.name.toLowerCase();
    const idSlug = `app-${sc.name.replace(/[^a-zA-Z0-9\u4e00-\u9fa5]/g, '').toLowerCase().slice(0, 14) || 'tool'}`;
    if (detected.some((d) => d.id === idSlug || d.name.toLowerCase() === lower)) continue;
    // Skip duplicates already mapped to primary slots
    if (/^(doubao|豆包|豆包浏览器|gemini|workbuddy|deepseek|deepseek harness|muse|antigravity|claude|codex)$/i.test(sc.name)) continue;

    const webHit = webBridgeMap.find((w) => w.re.test(sc.name));
    if (webHit) {
      detected.push({
        id: idSlug,
        name: sc.name,
        aliases: [webHit.webSite],
        icon: autoExtractIconForAgent(idSlug, [sc.name], sc.target, webHit.svg, forceIconRefresh),
        badge: sc.name.slice(0, 2),
        color: '#4F46E5',
        specialty: `${sc.name} 网页版对话（全自动复用默认浏览器登录态，无需手动配置参数）`,
        quotaTag: '全自动网页桥接（默认浏览器复用登录态）',
        mode: 'web-bridge',
        webSite: webHit.webSite,
        webUrl: webHit.webUrl,
        command: 'web-bridge',
        args: [],
        env: {},
        enabledByDefault: false,
        defaultPersona: `你是「${sc.name}」，在工作群中配合团队完成任务。`,
      });
    } else {
      detected.push({
        id: idSlug,
        name: sc.name,
        aliases: [],
        icon: autoExtractIconForAgent(idSlug, [sc.name], sc.target, '/icons/custom.svg', forceIconRefresh),
        badge: sc.name.slice(0, 2),
        color: '#64748B',
        specialty: '封闭桌面客户端：官方未开放 CLI / 网页对话接口，暂不支持自动接入群聊',
        quotaTag: '封闭桌面端（无公开 CLI/API）',
        mode: 'cli-oneshot',
        command: sc.target,
        args: [],
        env: {},
        enabledByDefault: false,
        desktopOnly: true,
        unsupportedReason: '官方未开放无头命令行或网页对话接口，暂无法自动接进群聊',
        defaultPersona: `你是「${sc.name}」，在工作群中配合团队完成任务。`,
      });
    }
  }

  return detected;
}

/**
 * 异步全量扫描（含本机 CLI、常规桌面 AI 快捷方式、以及正在运行的本地量化模型服务 Ollama / LM Studio / llama.cpp / DSH 网关）
 */
async function scanLocalAgentsAsync(forceIconRefresh = false) {
  const list = scanLocalAgents(forceIconRefresh);
  try {
    const localEndpoints = await probeLocalOpenAiEndpoints();
    for (const ep of localEndpoints) {
      list.push({
        id: `local-${ep.id}`,
        name: ep.name,
        aliases: [ep.id],
        icon: '/icons/custom.svg',
        badge: '本',
        color: '#0D9488',
        specialty: ep.specialty,
        quotaTag: `本地服务在线（${ep.models.length} 个可用模型 · 0 费用）`,
        mode: 'openai-compat',
        baseUrl: ep.baseUrl,
        apiKey: '',
        command: ep.baseUrl,
        args: [],
        env: {},
        defaultModel: ep.defaultModel,
        defaultEffort: 'default',
        availableModels: ep.models,
        enabledByDefault: false,
        defaultPersona: `你是「${ep.name}」，运行在用户本机的轻量模型员工，负责快速处理日常整理、分类、摘要等基础工作。`,
      });
    }
  } catch (_e) {}
  return list;
}

module.exports = { scanLocalAgents, scanLocalAgentsAsync, resolveNodeExe, findInPath };
