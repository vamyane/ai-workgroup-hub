'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Honest two-bucket usage & budget ledger:
 * - kind: 'api'   -> metered token-based providers (OpenAI-compat APIs, DeepSeek Harness)
 * - kind: 'quota' -> subscription / browser-web AIs (calls + chars only, NEVER fake CNY cost)
 */
const DEFAULT_PRICE_TABLE_CNY_PER_1M = [
  { match: /deepseek-v4-pro|deepseek-reasoner/i, input: 4.0, output: 16.0 },
  { match: /deepseek-flash|deepseek-chat|deepseek/i, input: 1.0, output: 2.0 },
  { match: /gpt-4o-mini/i, input: 1.1, output: 4.4 },
  { match: /gpt-4o|gpt-5/i, input: 18.0, output: 72.0 },
  { match: /claude.*sonnet/i, input: 22.0, output: 110.0 },
  { match: /claude.*opus/i, input: 108.0, output: 540.0 },
  { match: /gemini.*flash/i, input: 0.75, output: 3.0 },
  { match: /gemini.*pro/i, input: 9.0, output: 36.0 },
  { match: /qwen.*max/i, input: 2.4, output: 9.6 },
  { match: /qwen|glm|kimi|minimax|mimo|seed|doubao/i, input: 1.5, output: 6.0 },
];

function todayKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function estimateCostCny(model, inputTokens, outputTokens) {
  const m = String(model || '');
  const rule = DEFAULT_PRICE_TABLE_CNY_PER_1M.find((r) => r.match.test(m)) || { input: 2.0, output: 6.0 };
  const cost = (inputTokens / 1e6) * rule.input + (outputTokens / 1e6) * rule.output;
  return Math.round(cost * 100000) / 100000;
}

class UsageLedger {
  constructor(dataDir) {
    this.dataDir = dataDir || process.env.AI_HUB_DATA_DIR || path.join(__dirname, '..', 'data');
    this.file = path.join(this.dataDir, 'usage-ledger.json');
    this.data = this._load();
  }

  _load() {
    if (fs.existsSync(this.file)) {
      try {
        const p = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        return {
          budgets: {
            dailyBudgetCny: Number(p.budgets?.dailyBudgetCny) || 0,
            perGroupBudgetCny: Number(p.budgets?.perGroupBudgetCny) || 0,
          },
          entries: Array.isArray(p.entries) ? p.entries : [],
        };
      } catch (_e) {}
    }
    return { budgets: { dailyBudgetCny: 0, perGroupBudgetCny: 0 }, entries: [] };
  }

  _save() {
    if (!fs.existsSync(this.dataDir)) fs.mkdirSync(this.dataDir, { recursive: true });
    // Keep at most last 2000 entries to prevent unbounded growth
    if (this.data.entries.length > 2000) {
      this.data.entries = this.data.entries.slice(-2000);
    }
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  updateBudgets({ dailyBudgetCny, perGroupBudgetCny }) {
    if (dailyBudgetCny !== undefined) this.data.budgets.dailyBudgetCny = Math.max(0, Number(dailyBudgetCny) || 0);
    if (perGroupBudgetCny !== undefined) this.data.budgets.perGroupBudgetCny = Math.max(0, Number(perGroupBudgetCny) || 0);
    this._save();
    return this.getSummary();
  }

  recordUsage({ agentId, agentName, convId, mode, model, usage, chars = 0 }) {
    const isLocalFree = mode === 'openai-compat' && /^(http:\/\/127\.0\.0\.1|http:\/\/localhost)/i.test(String(model || ''));
    const hasExactTokens =
      usage &&
      (Number(usage.inputTokens || usage.prompt_tokens || 0) > 0 ||
        Number(usage.outputTokens || usage.completion_tokens || 0) > 0);
    const isMetered = Boolean(hasExactTokens && !isLocalFree && (mode === 'openai-compat' || mode === 'dsh-headless'));

    const inputTokens = Number(usage?.inputTokens ?? usage?.prompt_tokens ?? 0) || 0;
    const outputTokens = Number(usage?.outputTokens ?? usage?.completion_tokens ?? 0) || 0;
    const cacheReadTokens = Number(usage?.cacheReadTokens ?? usage?.prompt_cache_hit_tokens ?? 0) || 0;
    const costCny = isMetered ? estimateCostCny(model, inputTokens, outputTokens) : 0;

    const entry = {
      ts: Date.now(),
      day: todayKey(),
      agentId: String(agentId || ''),
      agentName: String(agentName || agentId || ''),
      convId: String(convId || ''),
      mode: String(mode || ''),
      model: String(model || ''),
      kind: isMetered ? 'api' : 'quota',
      inputTokens,
      outputTokens,
      cacheReadTokens,
      costCny,
      chars: Math.max(0, Number(chars) || 0),
    };
    this.data.entries.push(entry);
    this._save();
    return entry;
  }

  checkBudget(convId) {
    const dailyCap = Number(this.data.budgets.dailyBudgetCny) || 0;
    const groupCap = Number(this.data.budgets.perGroupBudgetCny) || 0;
    const today = todayKey();

    let todayCostCny = 0;
    let groupCostCny = 0;
    for (const e of this.data.entries) {
      if (e.kind !== 'api') continue;
      if (e.day === today) todayCostCny += Number(e.costCny) || 0;
      if (convId && e.convId === convId && e.day === today) groupCostCny += Number(e.costCny) || 0;
    }

    if (dailyCap > 0 && todayCostCny >= dailyCap) {
      return {
        allowed: false,
        reason: `今日 API 费用已达上限（¥${todayCostCny.toFixed(4)} / ¥${dailyCap.toFixed(2)}）`,
        todayCostCny,
        groupCostCny,
      };
    }
    if (groupCap > 0 && groupCostCny >= groupCap) {
      return {
        allowed: false,
        reason: `本群今日 API 费用已达上限（¥${groupCostCny.toFixed(4)} / ¥${groupCap.toFixed(2)}）`,
        todayCostCny,
        groupCostCny,
      };
    }
    return { allowed: true, todayCostCny, groupCostCny };
  }

  getSummary() {
    const today = todayKey();
    const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    let todayCostCny = 0;
    let weekCostCny = 0;
    let totalCostCny = 0;
    let todayInput = 0;
    let todayOutput = 0;
    let todayQuotaCalls = 0;
    let todayQuotaChars = 0;
    const byAgent = {};

    for (const e of this.data.entries) {
      const k = e.agentId || 'unknown';
      if (!byAgent[k]) {
        byAgent[k] = {
          agentId: k,
          agentName: e.agentName || k,
          kind: e.kind,
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          costCny: 0,
          chars: 0,
        };
      }
      const row = byAgent[k];
      row.agentName = e.agentName || row.agentName;
      row.calls += 1;
      row.inputTokens += e.inputTokens || 0;
      row.outputTokens += e.outputTokens || 0;
      row.costCny += e.costCny || 0;
      row.chars += e.chars || 0;
      if (e.kind === 'api') row.kind = 'api';

      totalCostCny += e.costCny || 0;
      if (e.ts >= weekAgo) weekCostCny += e.costCny || 0;
      if (e.day === today) {
        if (e.kind === 'api') {
          todayCostCny += e.costCny || 0;
          todayInput += e.inputTokens || 0;
          todayOutput += e.outputTokens || 0;
        } else {
          todayQuotaCalls += 1;
          todayQuotaChars += e.chars || 0;
        }
      }
    }

    return {
      budgets: this.data.budgets,
      today: {
        costCny: Math.round(todayCostCny * 10000) / 10000,
        inputTokens: todayInput,
        outputTokens: todayOutput,
        quotaCalls: todayQuotaCalls,
        quotaChars: todayQuotaChars,
      },
      weekCostCny: Math.round(weekCostCny * 10000) / 10000,
      totalCostCny: Math.round(totalCostCny * 10000) / 10000,
      byAgent: Object.values(byAgent).sort((a, b) => b.costCny - a.costCny || b.calls - a.calls),
    };
  }
}

module.exports = { UsageLedger, DEFAULT_PRICE_TABLE_CNY_PER_1M };
