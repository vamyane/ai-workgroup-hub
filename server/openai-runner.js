'use strict';

const fs = require('fs');
const path = require('path');
const { EXTRACTED_ICONS_DIR } = require('./icon-extractor');

/**
 * 云端 API + 本地量化轻量小模型统一运行器
 * 支持 12 个一键预设、流式 Token 统计、多模态图片/文本附件与官网 Favicon 自动抓取
 */

const API_PROVIDER_PRESETS = [
  { id: 'deepseek-api', label: 'DeepSeek API', baseUrl: 'https://api.deepseek.com/v1', icon: '/icons/custom.svg', color: '#1D4ED8', badge: 'DS', defaultModel: 'deepseek-chat', needsKey: true },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', icon: '/icons/codex.svg', color: '#10A37F', badge: 'OA', defaultModel: 'gpt-4o-mini', needsKey: true },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', icon: '/icons/custom.svg', color: '#6366F1', badge: 'OR', defaultModel: 'openai/gpt-4o-mini', needsKey: true },
  { id: 'siliconflow', label: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', icon: '/icons/custom.svg', color: '#7C3AED', badge: 'SF', defaultModel: 'Qwen/Qwen2.5-7B-Instruct', needsKey: true },
  { id: 'volcengine', label: '火山方舟', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', icon: '/icons/custom.svg', color: '#0284C7', badge: '火', defaultModel: '', needsKey: true },
  { id: 'dashscope', label: '阿里云百炼', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', icon: '/icons/qwen.svg', color: '#4F46E5', badge: '通', defaultModel: 'qwen-plus', needsKey: true },
  { id: 'kimi-api', label: 'Kimi API', baseUrl: 'https://api.moonshot.cn/v1', icon: '/icons/kimi.svg', color: '#0F172A', badge: 'K', defaultModel: 'moonshot-v1-8k', needsKey: true },
  { id: 'zhipu', label: '智谱 BigModel', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', icon: '/icons/custom.svg', color: '#2563EB', badge: '智', defaultModel: 'glm-4-flash', needsKey: true },
  { id: 'gemini-api', label: 'Gemini API', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', icon: '/icons/custom.svg', color: '#7C3AED', badge: 'G', defaultModel: 'gemini-2.5-flash', needsKey: true },
  { id: 'ollama', label: 'Ollama 本地', baseUrl: 'http://127.0.0.1:11434/v1', icon: '/icons/custom.svg', color: '#0D9488', badge: 'OL', defaultModel: '', needsKey: false },
  { id: 'lmstudio', label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', icon: '/icons/custom.svg', color: '#059669', badge: 'LM', defaultModel: '', needsKey: false },
  { id: 'llamacpp', label: 'llama.cpp', baseUrl: 'http://127.0.0.1:8080/v1', icon: '/icons/custom.svg', color: '#475569', badge: 'LC', defaultModel: '', needsKey: false },
];

const KNOWN_LOCAL_ENDPOINTS = [
  {
    id: 'ollama',
    name: 'Ollama 本地模型',
    baseUrl: 'http://127.0.0.1:11434/v1',
    tagsUrl: 'http://127.0.0.1:11434/api/tags',
    specialty: '本地量化轻量小模型（零网络消耗，适合基层日常整理/分类/总结）',
  },
  {
    id: 'lmstudio',
    name: 'LM Studio 本地模型',
    baseUrl: 'http://127.0.0.1:1234/v1',
    tagsUrl: 'http://127.0.0.1:1234/v1/models',
    specialty: '本地可视化模型服务（零网络消耗，适合轻量辅助任务）',
  },
  {
    id: 'llamacpp',
    name: 'llama.cpp 本地模型',
    baseUrl: 'http://127.0.0.1:8080/v1',
    tagsUrl: 'http://127.0.0.1:8080/v1/models',
    specialty: '本地 llama-server 轻量量化推理',
  },
  {
    id: 'dsh-gateway',
    name: 'DeepSeek Harness 转发',
    baseUrl: 'http://127.0.0.1:18899/v1',
    tagsUrl: 'http://127.0.0.1:18899/v1/models',
    specialty: '复用 DeepSeek Harness 本机模型转发网关',
  },
];

async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = 1500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch (_e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFaviconForUrl(baseUrl, targetId = 'api') {
  try {
    const u = new URL(String(baseUrl || '').trim());
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return null;
    const candidates = [`${u.origin}/favicon.ico`, `${u.origin}/favicon.png`];
    for (const url of candidates) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3500);
      try {
        const res = await fetch(url, { signal: ctrl.signal });
        if (!res.ok) continue;
        const ct = String(res.headers.get('content-type') || '').toLowerCase();
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 100 || buf.length > 512 * 1024) continue;
        const ext = ct.includes('png') ? 'png' : ct.includes('svg') ? 'svg' : 'ico';
        const safeId = String(targetId || 'api').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!fs.existsSync(EXTRACTED_ICONS_DIR)) fs.mkdirSync(EXTRACTED_ICONS_DIR, { recursive: true });
        const name = `fav-${safeId}-${Date.now()}.${ext}`;
        fs.writeFileSync(path.join(EXTRACTED_ICONS_DIR, name), buf);
        return `/extracted-icons/${name}`;
      } catch (_e) {
      } finally {
        clearTimeout(timer);
      }
    }
  } catch (_e) {}
  return null;
}

async function fetchModels(baseUrl, apiKey = '') {
  const clean = String(baseUrl || '').replace(/\/+$/, '');
  if (!clean) return [];
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};

  const data = await fetchJsonWithTimeout(`${clean}/models`, headers, 3500);
  if (data && Array.isArray(data.data)) {
    return data.data.map((m) => ({ id: m.id, name: m.name || m.id })).filter((m) => m.id);
  }
  const ollamaRoot = clean.replace(/\/v1$/i, '');
  const tags = await fetchJsonWithTimeout(`${ollamaRoot}/api/tags`, headers, 2000);
  if (tags && Array.isArray(tags.models)) {
    return tags.models.map((m) => ({ id: m.name || m.model, name: m.name || m.model })).filter((m) => m.id);
  }
  return [];
}

async function probeLocalOpenAiEndpoints() {
  const checks = KNOWN_LOCAL_ENDPOINTS.map(async (ep) => {
    const models = await fetchModels(ep.baseUrl, '');
    if (models.length === 0) return null;
    return {
      ...ep,
      models,
      defaultModel: models[0].id,
    };
  });
  const settled = await Promise.all(checks);
  return settled.filter(Boolean);
}

function buildMultimodalUserContent(promptText, attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  if (!list.length) return String(promptText || '');

  const parts = [];
  let textExtra = '';
  for (const att of list) {
    if (!att || !att.absPath || !fs.existsSync(att.absPath)) continue;
    const isImg = /^image\//i.test(att.mime || '') || /\.(png|jpe?g|webp|gif)$/i.test(att.absPath);
    if (isImg) {
      try {
        const mime = att.mime || `image/${path.extname(att.absPath).slice(1).toLowerCase().replace('jpg', 'jpeg')}`;
        const b64 = fs.readFileSync(att.absPath).toString('base64');
        parts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } });
      } catch (_e) {}
    } else {
      try {
        const stat = fs.statSync(att.absPath);
        if (stat.size <= 64 * 1024) {
          const content = fs.readFileSync(att.absPath, 'utf8');
          textExtra += `\n\n[附件: ${att.name || path.basename(att.absPath)}]\n\`\`\`\n${content}\n\`\`\``;
        }
      } catch (_e) {}
    }
  }

  parts.unshift({ type: 'text', text: `${promptText || ''}${textExtra}` });
  return parts.length === 1 ? parts[0].text : parts;
}

async function runOpenAiTurn({ baseUrl, apiKey, model, effort, promptText, attachments, history, signal, onChunk }) {
  const clean = String(baseUrl || '').replace(/\/+$/, '');
  if (!clean) throw new Error('未配置 API 接口地址 (Base URL)');
  if (!model) throw new Error('未选择模型名称，请在上方下拉框或编辑页指定模型');

  const userContent = buildMultimodalUserContent(promptText, attachments);
  const messages = Array.isArray(history) && history.length > 0
    ? [...history, { role: 'user', content: userContent }]
    : [{ role: 'user', content: userContent }];

  const payload = {
    model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (effort && effort !== 'default' && effort !== 'auto') {
    payload.reasoning_effort = effort;
  }

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  let res = await fetch(`${clean}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal,
  });

  // Fallback for older local servers that reject stream_options
  if (!res.ok && res.status === 400) {
    delete payload.stream_options;
    res = await fetch(`${clean}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal,
    });
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`API 接口报错 (HTTP ${res.status}): ${errText.slice(0, 180)}`);
  }

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('text/event-stream')) {
    const json = await res.json();
    const text = json?.choices?.[0]?.message?.content || '';
    const usage = json?.usage || null;
    if (onChunk && text) onChunk(text, text);
    return { text, usage };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let fullText = '';
  let usage = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const raw = trimmed.slice(5).trim();
      if (raw === '[DONE]') continue;
      try {
        const chunk = JSON.parse(raw);
        if (chunk && chunk.usage) usage = chunk.usage;
        const delta = chunk?.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta.length > 0) {
          fullText += delta;
          if (onChunk) onChunk(delta, fullText);
        }
      } catch (_e) {}
    }
  }

  return { text: fullText.trim(), usage };
}

module.exports = {
  API_PROVIDER_PRESETS,
  KNOWN_LOCAL_ENDPOINTS,
  fetchFaviconForUrl,
  fetchModels,
  probeLocalOpenAiEndpoints,
  runOpenAiTurn,
};
