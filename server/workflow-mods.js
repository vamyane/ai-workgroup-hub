'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { normalizeMaxHops } = require('./store');

/**
 * Pure declarative .hubmod.json workflow templates (NO executable code allowed).
 * Every template defines empty role slots so users fill in whichever AIs they own.
 */
const BUILTIN_MODS = [
  {
    id: 'dev-review-loop',
    schemaVersion: 1,
    builtin: true,
    name: '代码开发与验收闭环',
    description: '由主力开发写完代码后自动交给独立审稿 AI 挑刺验收，再汇总向老板交付。',
    parallelMode: false,
    maxHops: 4,
    slots: [
      { key: 'lead', title: '技术组长', isLeader: true, duty: '拆解任务、分配开发与审稿顺序，最终验收汇报', prefer: ['antigravity', 'muse', 'deepseek', 'claude'] },
      { key: 'coder', title: '主力开发', isLeader: false, duty: '实现代码、运行验证并汇报修改文件', prefer: ['antigravity', 'workbuddy', 'codex', 'deepseek'] },
      { key: 'reviewer', title: '独立审稿/挑刺', isLeader: false, duty: '检查隐藏 Bug、边界条件与代码整洁度，绝不商业互吹', prefer: ['gemini', 'deepseek', 'claude'] },
    ],
    groupRuleTemplate: '{{lead}} 担任本群组长。收到需求后先由 {{coder}} 动手实现，完成后必须 @{{reviewer}} 做独立审查挑刺；有问题打回 {{coder}} 修改，确认无误后向老板交付。',
  },
  {
    id: 'content-studio',
    schemaVersion: 1,
    builtin: true,
    name: '爆款内容与视频创作团',
    description: '选题策划、脚本文案、视觉评审分工协作，适合短视频/公众号/小红书创作。',
    parallelMode: false,
    maxHops: 3,
    slots: [
      { key: 'director', title: '选题总监', isLeader: true, duty: '把控受众视角、钩子张力与成稿质量', prefer: ['muse', 'doubao', 'gemini'] },
      { key: 'writer', title: '爆款文案', isLeader: false, duty: '产出高完播率脚本、标题与分镜文案', prefer: ['doubao', 'app-千问', 'kimi'] },
      { key: 'critic', title: '审美与质检', isLeader: false, duty: '审阅画面节奏、去 AI 味、指出表达平淡处', prefer: ['gemini', 'deepseek'] },
    ],
    groupRuleTemplate: '{{director}} 是选题总监。{{writer}} 写完初稿后自动 @{{critic}} 做去 AI 味与节奏审校，最后由 {{director}} 收口汇总给老板拍板。',
  },
  {
    id: 'brainstorm-panel',
    schemaVersion: 1,
    builtin: true,
    name: '多视角头脑风暴评审团',
    description: '默认开启并行回答：发一条想法，全体成员同时给出不同立场方案。',
    parallelMode: true,
    maxHops: 4,
    slots: [
      { key: 'host', title: '主持收敛', isLeader: true, duty: '综合各方观点并给出最终可执行建议', prefer: ['muse', 'antigravity', 'deepseek'] },
      { key: 'innovator', title: '创意激进派', isLeader: false, duty: '大胆发散，提出差异化与高上限玩法', prefer: ['doubao', 'muse', 'gemini'] },
      { key: 'critic', title: '风险挑刺派', isLeader: false, duty: '专门找致命漏洞、成本陷阱与反例', prefer: ['deepseek', 'gemini'] },
      { key: 'builder', title: '落地务实派', isLeader: false, duty: '从工期、工程复杂度和 ROI 角度评估可行性', prefer: ['workbuddy', 'antigravity'] },
    ],
    groupRuleTemplate: '本群鼓励独立观点，禁止附和。请各自按立场直接给出核心结论、理由与一条可执行建议（由 {{host}} 负责最终汇总）。',
  },
];

function validateMod(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Mod 格式无效：必须是 JSON 对象');
  }
  const name = String(raw.name || '').trim();
  if (!name) throw new Error('Mod 缺少 name 字段');
  if (!Array.isArray(raw.slots) || raw.slots.length < 1 || raw.slots.length > 10) {
    throw new Error('Mod 的 slots 必须是 1~10 个岗位数组');
  }
  const cleanSlots = raw.slots.map((s, idx) => {
    const key = String(s.key || `slot${idx + 1}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || `slot${idx + 1}`;
    const title = String(s.title || key).trim().slice(0, 32);
    return {
      key,
      title,
      isLeader: Boolean(s.isLeader),
      duty: String(s.duty || '').trim().slice(0, 200),
      prefer: Array.isArray(s.prefer) ? s.prefer.map(String).slice(0, 8) : [],
    };
  });
  const id = String(raw.id || `mod-${crypto.randomBytes(3).toString('hex')}`)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .slice(0, 40);

  return {
    id,
    schemaVersion: 1,
    builtin: false,
    name: name.slice(0, 40),
    description: String(raw.description || '').trim().slice(0, 200),
    parallelMode: Boolean(raw.parallelMode),
    maxHops: normalizeMaxHops(raw.maxHops, 3),
    slots: cleanSlots,
    groupRuleTemplate: String(raw.groupRuleTemplate || '').trim().slice(0, 600),
  };
}

function recommendSlotMapping(mod, enabledAgents) {
  const mapping = {};
  const used = new Set();
  for (const slot of mod.slots || []) {
    let pick = null;
    for (const pref of slot.prefer || []) {
      const hit = enabledAgents.find((a) => (a.id === pref || a.name.toLowerCase().includes(pref)) && !used.has(a.id));
      if (hit) { pick = hit; break; }
    }
    if (!pick) {
      pick = enabledAgents.find((a) => !used.has(a.id)) || enabledAgents[0] || null;
    }
    if (pick) {
      mapping[slot.key] = pick.id;
      used.add(pick.id);
    }
  }
  return mapping;
}

function instantiateGroupFromMod({ mod, slotAssignments, customName, customSlots, customRule, parallelMode, workspaceDir, agents }) {
  const slots = Array.isArray(customSlots) && customSlots.length ? customSlots : mod.slots || [];
  const agentsMap = new Map(agents.map((a) => [a.id, a]));
  const members = [];
  let leaderId = '';
  const nameByKey = {};

  for (const s of slots) {
    const aid = slotAssignments && slotAssignments[s.key];
    if (!aid || !agentsMap.has(aid)) continue;
    const ag = agentsMap.get(aid);
    nameByKey[s.key] = ag.name;
    if (!members.includes(aid)) members.push(aid);
    if (s.isLeader && !leaderId) leaderId = aid;
  }

  if (members.length < 1) {
    throw new Error('请至少为 1 个岗位选择对应的 AI');
  }

  let rule = String(customRule !== undefined ? customRule : mod.groupRuleTemplate || '').trim();
  rule = rule.replace(/\{\{([a-zA-Z0-9_-]+)\}\}/g, (_m, k) => (nameByKey[k] ? `@${nameByKey[k]}` : '负责人'));

  // Append concise duty list so each assigned AI knows what slot it filled
  const dutyLines = slots
    .filter((s) => nameByKey[s.key] && s.duty)
    .map((s) => `- ${nameByKey[s.key]}（${s.title}）：${s.duty}`);
  if (dutyLines.length) {
    rule = `${rule ? rule + '\n' : ''}【岗位分工】\n${dutyLines.join('\n')}`;
  }

  return {
    name: String(customName || mod.name || '协作工作群').trim(),
    members,
    leaderId,
    groupRule: rule,
    maxHops: normalizeMaxHops(mod.maxHops, 3),
    parallelMode: parallelMode !== undefined ? Boolean(parallelMode) : Boolean(mod.parallelMode),
    workspaceDir,
  };
}

class WorkflowModsStore {
  constructor(dataDir) {
    this.dataDir = dataDir || process.env.AI_HUB_DATA_DIR || path.join(__dirname, '..', 'data');
    this.file = path.join(this.dataDir, 'workflow-mods.json');
    this.customMods = this._load();
  }

  _load() {
    if (fs.existsSync(this.file)) {
      try {
        const arr = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        return Array.isArray(arr) ? arr : [];
      } catch (_e) {}
    }
    return [];
  }

  _save() {
    if (!fs.existsSync(this.dataDir)) fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.customMods, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  listAll(enabledAgents = []) {
    return [...BUILTIN_MODS, ...this.customMods].map((m) => ({
      ...m,
      recommendedMapping: recommendSlotMapping(m, enabledAgents),
    }));
  }

  getById(id) {
    return BUILTIN_MODS.find((m) => m.id === id) || this.customMods.find((m) => m.id === id) || null;
  }

  importMod(raw) {
    const clean = validateMod(raw);
    const idx = this.customMods.findIndex((m) => m.id === clean.id);
    if (idx === -1) this.customMods.push(clean);
    else this.customMods[idx] = clean;
    this._save();
    return clean;
  }

  deleteMod(id) {
    const idx = this.customMods.findIndex((m) => m.id === id);
    if (idx === -1) return false;
    this.customMods.splice(idx, 1);
    this._save();
    return true;
  }
}

module.exports = { WorkflowModsStore, BUILTIN_MODS, validateMod, instantiateGroupFromMod, recommendSlotMapping };
