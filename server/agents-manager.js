'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { scanLocalAgents, scanLocalAgentsAsync } = require('./agent-detector');
const { EXTRACTED_ICONS_DIR, extractIconFromPath } = require('./icon-extractor');
const { fetchModels } = require('./openai-runner');
const { encryptSecret, decryptSecret, maskSecret } = require('./secret-vault');

const DATA_DIR = process.env.AI_HUB_DATA_DIR || path.join(__dirname, '..', 'data');
const AGENTS_FILE = path.join(DATA_DIR, 'agents-config.json');
const USER_ICONS_DIR = path.join(DATA_DIR, 'user-icons');

const BUILTIN_ICON_GALLERY = [
  { label: 'Claude', url: '/icons/claude.svg' },
  { label: 'Codex / OpenAI', url: '/icons/codex.svg' },
  { label: 'Kimi', url: '/icons/kimi.svg' },
  { label: '通义千问', url: '/icons/qwen.svg' },
  { label: '通用终端 / 本地小模型', url: '/icons/custom.svg' },
];

const RECOMMENDED_ROLE_PRESETS = {
  antigravity: '你擅长全栈工程开发、复杂架构拆解与自动化验收。群聊派活时优先认领代码实现、构建打包与 Bug 排查任务。',
  doubao: '你擅长中文爆款文案、短视频脚本、创意策划与快速检索。群聊派活时优先认领文案创意、脚本与选题任务。',
  gemini: '你擅长超长上下文代码审查、前端视觉审美把关与独立挑刺。群聊派活时优先认领审稿、方案挑刺与 UI 评审任务。',
  workbuddy: '你擅长小工具/小游戏工程落地、云端部署与国内生态打包。群聊派活时优先认领快速原型与上线部署任务。',
  deepseek: '你擅长深度逻辑推理、复杂算法攻坚与严谨数据结构设计。群聊派活时优先认领算法分析与疑难排障任务。',
  muse: '你擅长产品总监视角、需求统筹、分工验收与多模态创意。群聊派活时优先认领全局规划与汇报收口任务。',
  'app-千问': '你擅长中文综合问答、文档总结与信息整理。群聊派活时优先认领资料提炼与中文润色任务。',
};

class AgentsManager {
  constructor() {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(USER_ICONS_DIR)) fs.mkdirSync(USER_ICONS_DIR, { recursive: true });
    if (!fs.existsSync(EXTRACTED_ICONS_DIR)) fs.mkdirSync(EXTRACTED_ICONS_DIR, { recursive: true });
    this.onboardingDone = true;
    this._cachedScanned = [];
    this._scanInFlight = null;
    this._lastScanAt = 0;
    this.agents = this._loadOrSeed();
  }

  isOnboardingDone() {
    return this.onboardingDone !== false;
  }

  _loadOrSeed() {
    if (fs.existsSync(AGENTS_FILE)) {
      const scanned = scanLocalAgents();
      this._cachedScanned = scanned;
      this._lastScanAt = Date.now();
      try {
        const saved = JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8'));
        this.onboardingDone = saved.onboardingDone !== false;
        if (Array.isArray(saved.agents) && saved.agents.length > 0) {
          let dirty = false;
          const wbConfigDir = path.join(os.homedir(), '.workbuddy');

          for (const a of saved.agents) {
            const fresh = scanned.find((s) => s.id === a.id);

            // Auto-heal missing, fallback custom.svg, or legacy static PNG icons for built-in agents
            const missingExtracted =
              typeof a.icon === 'string' &&
              a.icon.startsWith('/extracted-icons/') &&
              !fs.existsSync(path.join(EXTRACTED_ICONS_DIR, path.basename(a.icon)));
            const isLegacyStaticPng =
              typeof a.icon === 'string' &&
              /^\/icons\/(antigravity|doubao|gemini|workbuddy|deepseek|muse)\.png$/i.test(a.icon);
            if (!a.isCustom && fresh && fresh.icon && fresh.icon !== '/icons/custom.svg') {
              if (!a.icon || a.icon === '/icons/custom.svg' || isLegacyStaticPng || missingExtracted) {
                a.icon = fresh.icon;
                dirty = true;
              }
            } else if (!a.icon || isLegacyStaticPng || missingExtracted) {
              a.icon = (fresh && fresh.icon) || '/icons/custom.svg';
              dirty = true;
            }
            if (a.enabled === undefined) {
              a.enabled = true;
              dirty = true;
            }

            // Migrate WorkBuddy auth, anti-crash env & clean expert-plugin override (prevents opc-team-lead hijack)
            if (a.id === 'workbuddy') {
              const prevEnv = a.env || {};
              if (
                !prevEnv.CODEBUDDY_CONFIG_DIR ||
                prevEnv.CODEBUDDY_DISABLE_CHILD_PROCESS_CONTAINMENT !== '1' ||
                prevEnv.CODEBUDDY_DISABLE_COMPILE_CACHE !== '1'
              ) {
                a.env = {
                  ...prevEnv,
                  CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1',
                  CODEBUDDY_DISABLE_CHILD_PROCESS_CONTAINMENT: '1',
                  CODEBUDDY_DISABLE_COMPILE_CACHE: '1',
                  CODEBUDDY_CONFIG_DIR: prevEnv.CODEBUDDY_CONFIG_DIR || wbConfigDir,
                  CODEBUDDY_HOME: prevEnv.CODEBUDDY_HOME || wbConfigDir,
                };
                a.quotaTag = '复用本机 WorkBuddy 客户端登录态';
                dirty = true;
              }
              if (fresh && Array.isArray(fresh.args) && JSON.stringify(a.args) !== JSON.stringify(fresh.args)) {
                a.args = [...fresh.args];
                dirty = true;
              }
            }

            // Migrate deprecated Gemini CLI -> Gemini Web CDP Bridge
            if (a.id === 'gemini' && a.mode === 'acp' && /gemini\.js/i.test((a.args || []).join(' '))) {
              a.mode = 'gemini-web';
              a.quotaTag = '网页版直连';
              a.defaultModel = '';
              a.defaultWebMode = 'chat';
              a.defaultEffort = 'medium';
              dirty = true;
            }
            // Migrate legacy gemini.defaultEffort ('chat'/'task') -> defaultWebMode
            if (a.mode === 'gemini-web' && (a.defaultEffort === 'chat' || a.defaultEffort === 'task')) {
              a.defaultWebMode = a.defaultEffort;
              a.defaultEffort = 'medium';
              dirty = true;
            }

            // Ensure Doubao defaults to actual Doubao 2.2 Turbo instead of DeepSeek Flash
            if (a.id === 'doubao' && !a.defaultModel) {
              a.defaultModel = 'seed-2-2-preview';
              a.defaultEffort = a.defaultEffort || 'medium';
              dirty = true;
            }

            // Migrate DeepSeek away from doubao-cli -> real DeepSeek Harness (dsh-headless)
            if (
              !a.isCustom &&
              a.id === 'deepseek' &&
              ((a.args || []).join(' ').includes('doubao-cli') || a.mode !== 'dsh-headless') &&
              fresh &&
              fresh.mode === 'dsh-headless'
            ) {
              a.mode = fresh.mode;
              a.command = fresh.command;
              a.args = fresh.args || [];
              a.env = fresh.env || {};
              a.quotaTag = fresh.quotaTag;
              a.defaultModel = fresh.defaultModel;
              a.defaultEffort = fresh.defaultEffort;
              dirty = true;
            }

            // Migrate Muse to browser web-bridge (avoids CLI auth.meta.com region block)
            if (a.id === 'muse' && a.mode !== 'web-bridge') {
              a.mode = 'web-bridge';
              a.webSite = 'muse';
              a.webUrl = 'https://muse.ai';
              a.command = 'web-bridge';
              a.args = [];
              a.env = {};
              a.quotaTag = '全自动网页桥接（默认浏览器复用 Muse 登录态）';
              a.defaultModel = '';
              a.defaultEffort = '';
              dirty = true;
            }

            // Migrate Qianwen desktop shortcut -> zero-config browser web-bridge
            if (a.id === 'app-千问' && /qianwen\.exe/i.test(a.command || '') && a.mode !== 'web-bridge') {
              a.mode = 'web-bridge';
              a.webSite = 'qianwen';
              a.webUrl = 'https://www.qianwen.com';
              a.command = 'web-bridge';
              a.args = [];
              a.env = {};
              a.specialty = '千问 网页版对话（全自动复用默认浏览器登录态，无需手动配置参数）';
              a.quotaTag = '全自动网页桥接（默认浏览器复用登录态）';
              a.needsSetupHint = false;
              dirty = true;
            }

            // Upgrade Muse effort default from minimal -> medium
            if (a.id === 'muse' && !a.defaultEffort) {
              a.defaultEffort = 'medium';
              dirty = true;
            }
          }

          if (dirty) this._persist(saved.agents);
          return saved.agents;
        }
        if (this.onboardingDone === false && Array.isArray(saved.agents)) {
          return saved.agents;
        }
      } catch (err) {
        console.error('[agents-manager] agents-config.json 损坏，已备份:', err && err.message ? err.message : err);
        try {
          fs.copyFileSync(AGENTS_FILE, `${AGENTS_FILE}.corrupt-${Date.now()}`);
        } catch (_e) {}
      }
    }

    // Fresh install (no agents-config.json): do NOT ship a hardcoded user-specific list!
    // Trigger the First-Run Onboarding Wizard so each user scans their own machine and picks what to enable.
    this.onboardingDone = false;
    this._persist([]);
    return [];
  }

  completeOnboarding(selectedAgents) {
    const clean = (Array.isArray(selectedAgents) ? selectedAgents : [])
      .filter((a) => a && a.id && a.name)
      .map((a) => ({
        ...a,
        enabled: true,
        isCustom: Boolean(a.isCustom),
        pinned: false,
      }));
    this.agents = clean;
    this.onboardingDone = true;
    this._persist(clean);
    return clean;
  }

  _persist(list = this.agents) {
    const tmp = `${AGENTS_FILE}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ version: 4, onboardingDone: this.onboardingDone !== false, agents: list }, null, 2),
      'utf8'
    );
    fs.renameSync(tmp, AGENTS_FILE);
  }

  getEnabledAgents() {
    return this.agents.filter((a) => a.enabled !== false);
  }

  getAllAgents() {
    return this.agents;
  }

  getAgentById(id) {
    return this.agents.find((a) => a.id === id) || null;
  }

  getPublicEnabledAgents() {
    return this.getEnabledAgents().map(
      ({
        id,
        name,
        aliases,
        icon,
        badge,
        color,
        specialty,
        quotaTag,
        mode,
        baseUrl,
        webSite,
        webUrl,
        desktopOnly,
        pinned,
        defaultModel,
        defaultEffort,
        defaultWebMode,
        defaultPersona,
        isCustom,
      }) => ({
        id,
        name,
        aliases: aliases || [],
        icon: icon || '/icons/custom.svg',
        badge: badge || name.slice(0, 1),
        color: color || '#2563EB',
        apiKeyMasked: mode === 'openai-compat' ? maskSecret(this.getAgentById(id)?.apiKey || '') : '',
        specialty: specialty || '本地自定义 AI 助手',
        quotaTag:
          quotaTag ||
          (mode === 'openai-compat'
            ? 'API / 本地模型'
            : mode === 'gemini-web' || mode === 'web-bridge'
            ? '网页版直连'
            : mode === 'dsh-headless'
            ? 'DeepSeek 账号直连'
            : mode === 'acp'
            ? '本机应用直连'
            : '本机命令直连'),
        mode: mode || 'acp',
        baseUrl: baseUrl || '',
        webSite: webSite || '',
        webUrl: webUrl || '',
        desktopOnly: Boolean(desktopOnly),
        pinned: Boolean(pinned),
        defaultModel: defaultModel || '',
        defaultEffort: defaultEffort || '',
        defaultWebMode: defaultWebMode || '',
        defaultPersona: defaultPersona || '',
        isCustom: Boolean(isCustom),
      })
    );
  }

  _publicForManage() {
    const SENSITIVE_ENV_RE = /KEY|TOKEN|SECRET|PASS|AUTH|COOKIE/i;
    return this.agents.map((a) => {
      const copy = {
        ...a,
        supportsQrAuth: Boolean(a.mode === 'acp' && /codebuddy/i.test(String(a.command || ''))),
      };
      if (copy.mode === 'openai-compat') {
        copy.apiKeyMasked = maskSecret(copy.apiKey || '');
      }
      delete copy.apiKey;
      if (copy.env && typeof copy.env === 'object' && !Array.isArray(copy.env)) {
        const maskedEnv = {};
        for (const [k, v] of Object.entries(copy.env)) {
          maskedEnv[k] = SENSITIVE_ENV_RE.test(k) && String(v || '').trim() ? '********' : v;
        }
        copy.env = maskedEnv;
      }
      return copy;
    });
  }

  getManagementSnapshotCached() {
    const existingIds = new Set(this.agents.map((a) => a.id));
    const discoverable = (this._cachedScanned || []).filter((s) => !existingIds.has(s.id));
    return {
      configured: this._publicForManage(),
      discoverable,
      iconGallery: BUILTIN_ICON_GALLERY,
      lastScanAt: this._lastScanAt || 0,
    };
  }

  async refreshLocalScanAsync(forceRefresh = false) {
    if (!forceRefresh && this._scanInFlight) return this._scanInFlight;
    this._scanInFlight = scanLocalAgentsAsync(forceRefresh)
      .then((scanned) => {
        this._cachedScanned = Array.isArray(scanned) ? scanned : [];
        this._lastScanAt = Date.now();
        return this.getManagementSnapshotCached();
      })
      .finally(() => {
        this._scanInFlight = null;
      });
    return this._scanInFlight;
  }

  async getManagementSnapshotAsync(forceRefresh = false) {
    if (!forceRefresh && this._cachedScanned && this._cachedScanned.length > 0) {
      return this.getManagementSnapshotCached();
    }
    return this.refreshLocalScanAsync(forceRefresh);
  }

  getManagementSnapshot() {
    return this.getManagementSnapshotCached();
  }

  upsertAgent(input) {
    const name = String(input.name || '').trim();
    if (!name) throw new Error('请填写 AI 名称');
    const mode = ['acp', 'cli-oneshot', 'openai-compat', 'gemini-web', 'web-bridge', 'dsh-headless'].includes(input.mode)
      ? input.mode
      : 'acp';
    const command = String(input.command || input.baseUrl || (mode === 'web-bridge' ? 'web-bridge' : '')).trim();
    if (mode !== 'gemini-web' && mode !== 'web-bridge' && !command) {
      throw new Error(mode === 'openai-compat' ? '请填写本地接口地址 (Base URL)' : '请填写本地启动命令或程序路径');
    }

    const id =
      input.id && /^[a-z0-9_\u4e00-\u9fa5-]{2,40}$/i.test(input.id)
        ? String(input.id).toLowerCase()
        : `custom-${crypto.randomBytes(3).toString('hex')}`;

    const args = Array.isArray(input.args)
      ? input.args.map((s) => String(s)).filter((s) => s.length > 0)
      : String(input.argsText || '')
          .split(/\s+/)
          .map((s) => s.trim())
          .filter(Boolean);

    const existingAg = input.id ? this.getAgentById(String(input.id).toLowerCase()) : null;
    let env = {};
    if (input.env && typeof input.env === 'object' && !Array.isArray(input.env)) {
      for (const [k, v] of Object.entries(input.env)) {
        if (v === '********' && existingAg && existingAg.env && existingAg.env[k] !== undefined) {
          env[k] = existingAg.env[k];
        } else {
          env[k] = v;
        }
      }
    }

    const aliases = Array.isArray(input.aliases)
      ? input.aliases
      : String(input.aliasesText || '')
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean);

    const rawKey = input.apiKey !== undefined ? String(input.apiKey || '').trim() : '';
    const storedApiKey =
      mode === 'openai-compat'
        ? rawKey && !rawKey.includes('****')
          ? encryptSecret(rawKey)
          : (existingAg && existingAg.apiKey) || ''
        : '';

    const record = {
      id,
      name,
      aliases,
      icon: String(input.icon || '/icons/custom.svg').trim(),
      badge: String(input.badge || name.slice(0, 2)).trim(),
      color: String(input.color || '#2563EB').trim(),
      specialty: String(input.specialty || '本地自定义接入 AI').trim(),
      quotaTag: String(
        input.quotaTag ||
          (mode === 'openai-compat' ? 'API / 本地模型' : mode === 'gemini-web' || mode === 'web-bridge' ? '网页版直连' : '本机应用直连')
      ).trim(),
      mode,
      baseUrl: mode === 'openai-compat' ? String(input.baseUrl || command).trim() : '',
      webSite: mode === 'web-bridge' ? String(input.webSite || id).trim() : '',
      webUrl: mode === 'web-bridge' ? String(input.webUrl || input.baseUrl || '').trim() : '',
      apiKey: storedApiKey,
      defaultModel: String(input.defaultModel || '').trim(),
      defaultEffort: String(input.defaultEffort || '').trim(),
      command,
      args,
      env,
      enabled: input.enabled !== false,
      isCustom: input.isCustom !== undefined ? Boolean(input.isCustom) : true,
      defaultPersona: String(input.defaultPersona || `你是「${name}」，在团队工作群中配合完成老板交代的任务。`).trim(),
    };

    const idx = this.agents.findIndex((a) => a.id === id);
    if (idx === -1) {
      this.agents.push(record);
    } else {
      this.agents[idx] = { ...this.agents[idx], ...record };
    }
    this._persist();
    return record;
  }

  updateAgentSettings(id, { defaultModel, defaultEffort, defaultWebMode }) {
    const ag = this.getAgentById(id);
    if (!ag) return null;
    if (defaultModel !== undefined) ag.defaultModel = String(defaultModel || '').trim();
    if (defaultEffort !== undefined) ag.defaultEffort = String(defaultEffort || '').trim();
    if (defaultWebMode !== undefined) ag.defaultWebMode = String(defaultWebMode || '').trim();
    this._persist();
    return ag;
  }

  cloneAgent(sourceId, newName) {
    const src = this.getAgentById(sourceId);
    if (!src) throw new Error('找不到要克隆的 AI');
    const id = `${src.id}-c${crypto.randomBytes(2).toString('hex')}`;
    const clone = {
      ...JSON.parse(JSON.stringify(src)),
      id,
      name: String(newName || `${src.name}分身`).trim(),
      aliases: [],
      isCustom: true,
      enabled: true,
    };
    this.agents.push(clone);
    this._persist();
    return clone;
  }

  renameAgent(id, newName) {
    const ag = this.getAgentById(id);
    if (!ag) throw new Error('未找到该 AI');
    const clean = String(newName || '').trim();
    if (!clean) throw new Error('名称不能为空');
    const prev = ag.name;
    if (prev && prev !== clean) {
      if (!Array.isArray(ag.aliases)) ag.aliases = [];
      if (!ag.aliases.includes(prev)) ag.aliases.push(prev);
      ag.renamedFrom = prev;
    }
    ag.name = clean;
    this._persist();
    return ag;
  }

  togglePinAgent(id) {
    const ag = this.getAgentById(id);
    if (!ag) throw new Error('未找到该 AI');
    ag.pinned = !ag.pinned;
    this._persist();
    return ag;
  }

  setAgentEnabled(id, enabled) {
    const ag = this.getAgentById(id);
    if (!ag) return null;
    ag.enabled = Boolean(enabled);
    this._persist();
    return ag;
  }

  deleteAgent(id) {
    const idx = this.agents.findIndex((a) => a.id === id);
    if (idx === -1) return false;
    if (this.agents.length <= 1) {
      throw new Error('至少需保留 1 位 AI 成员');
    }
    this.agents.splice(idx, 1);
    this._persist();
    return true;
  }

  extractIconFromLocalApp(filePath, targetId) {
    if (path.extname(String(filePath || '')).toLowerCase() === '.svg') {
      throw new Error('出于安全考虑，不支持导入 SVG 图标，请改用 PNG / JPG / WebP / ICO / EXE / LNK');
    }
    const outId = targetId || `pick-${crypto.randomBytes(3).toString('hex')}`;
    const iconUrl = extractIconFromPath(filePath, outId);
    if (!iconUrl) throw new Error('无法从该文件提取图标，请选择 .exe / .lnk / .ico / .png 文件');
    return iconUrl;
  }

  saveUploadedIcon(dataUrlOrLocalPath) {
    const raw = String(dataUrlOrLocalPath || '').trim();
    if (raw.startsWith('data:image/')) {
      const match = raw.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
      if (!match) throw new Error('图片格式无效');
      const mimeSub = match[1].toLowerCase();
      if (mimeSub.includes('svg')) {
        throw new Error('出于安全考虑，不支持上传 SVG 图标，请改用 PNG / JPG / WebP / ICO');
      }
      const ext = mimeSub.includes('ico')
        ? 'ico'
        : mimeSub.includes('webp')
        ? 'webp'
        : mimeSub.includes('jpeg') || mimeSub.includes('jpg')
        ? 'jpg'
        : 'png';
      const filename = `icon-${crypto.randomBytes(4).toString('hex')}.${ext}`;
      fs.writeFileSync(path.join(USER_ICONS_DIR, filename), Buffer.from(match[2], 'base64'));
      return `/user-icons/${filename}`;
    }
    if (fs.existsSync(raw)) {
      if (path.extname(raw).toLowerCase() === '.svg') {
        throw new Error('出于安全考虑，不支持上传 SVG 图标，请改用 PNG / JPG / WebP / ICO');
      }
      return this.extractIconFromLocalApp(raw);
    }
    throw new Error('找不到图标文件');
  }

  async testConnection(input) {
    const mode = ['acp', 'cli-oneshot', 'openai-compat', 'gemini-web', 'web-bridge'].includes(input.mode) ? input.mode : 'acp';

    if (mode === 'gemini-web' || mode === 'web-bridge') {
      return { ok: true, detail: '网页桥接已就绪。首次发消息会自动在你的默认浏览器打开标签页供你登录一次。' };
    }

    if (mode === 'openai-compat') {
      const existing = input.id ? this.getAgentById(String(input.id).toLowerCase()) : null;
      const rawKey = String(input.apiKey || '').trim();
      const usingNewKey = Boolean(rawKey && !rawKey.includes('****'));
      const url = !usingNewKey && existing ? String(existing.baseUrl || existing.command || '').trim() : String(input.baseUrl || input.command || '').trim();
      const effectiveKey = usingNewKey ? rawKey : decryptSecret(existing?.apiKey || '');
      const models = await fetchModels(url, effectiveKey);
      if (models.length === 0) {
        return { ok: false, detail: `无法从 ${url} 获取模型列表，请检查接口地址、API Key 或确认本地模型服务已启动。` };
      }
      return {
        ok: true,
        detail: `连接成功！发现 ${models.length} 个模型（如 ${models.slice(0, 3).map((m) => m.id).join(', ')}）`,
        models,
      };
    }

    return new Promise((resolve) => {
      const command = String(input.command || '').trim();
      if (!command) return resolve({ ok: false, detail: '未填写启动命令' });

      const args = Array.isArray(input.args)
        ? input.args
        : String(input.argsText || '')
            .split(/\s+/)
            .filter(Boolean);

      let env = { ...process.env };
      if (input.env && typeof input.env === 'object') env = { ...env, ...input.env };

      const t0 = Date.now();
      const isScript = /\.(cmd|bat|ps1)$/i.test(command);
      const spawnCmd = isScript && process.platform === 'win32' ? 'cmd.exe' : command;
      const buildArgs = (a) => (isScript && process.platform === 'win32' ? ['/d', '/s', '/c', command, ...a] : a);

      if (mode === 'cli-oneshot') {
        try {
          const p = spawn(spawnCmd, buildArgs(['--version']), {
            stdio: ['ignore', 'pipe', 'pipe'],
            env,
            windowsHide: true,
          });
          let out = '';
          const timer = setTimeout(() => {
            p.kill();
            resolve({ ok: true, detail: `进程可正常拉起 (${Date.now() - t0}ms)` });
          }, 5000);
          p.stdout.on('data', (d) => (out += d.toString()));
          p.stderr.on('data', (d) => (out += d.toString()));
          p.on('error', (err) => {
            clearTimeout(timer);
            resolve({ ok: false, detail: `无法启动程序：${err.message}` });
          });
          p.on('exit', (code) => {
            clearTimeout(timer);
            const firstLine = out.split(/\r?\n/).find((l) => l.trim()) || `exit ${code}`;
            resolve({ ok: true, detail: `命令可用：${firstLine.slice(0, 60)} (${Date.now() - t0}ms)` });
          });
        } catch (err) {
          resolve({ ok: false, detail: err.message });
        }
        return;
      }

      try {
        const p = spawn(spawnCmd, buildArgs(args), { stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true });
        let buf = '';
        let errOut = '';
        const timer = setTimeout(() => {
          try {
            if (p.pid && process.platform === 'win32') {
              spawn('taskkill.exe', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true });
            } else {
              p.kill();
            }
          } catch (_e) {}
          resolve({
            ok: false,
            detail: `12 秒内未收到 ACP 握手响应。${errOut ? ' 输出: ' + errOut.slice(0, 90) : ''}`,
          });
        }, 12000);

        p.on('error', (err) => {
          clearTimeout(timer);
          resolve({ ok: false, detail: `无法启动进程：${err.message}` });
        });
        if (p.stdin) p.stdin.on('error', () => {});
        p.stderr.on('data', (d) => (errOut += d.toString()));
        p.stdout.on('data', (d) => {
          buf += d.toString();
          const lines = buf.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
          if (lines.length > 0) {
            clearTimeout(timer);
            try {
              if (p.pid && process.platform === 'win32') {
                spawn('taskkill.exe', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true });
              } else {
                p.kill();
              }
            } catch (_e) {}
            resolve({ ok: true, detail: `ACP 双向协议握手成功！耗时 ${Date.now() - t0}ms` });
          }
        });
        p.stdin.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'AIChatHub', version: '1.2.0' } },
          }) + '\n'
        );
      } catch (err) {
        resolve({ ok: false, detail: err.message });
      }
    });
  }
}

module.exports = { AgentsManager, USER_ICONS_DIR, RECOMMENDED_ROLE_PRESETS };
