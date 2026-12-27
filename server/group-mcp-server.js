'use strict';

/**
 * Local MCP stdio server providing a real group-chat channel for ACP-capable AIs.
 * Supports both standard Content-Length framing and newline-delimited JSON-RPC.
 * Communicates with the running AI 工作群 Hub over localhost with a per-process token.
 */

const http = require('http');

const HUB_URL = (process.env.AI_HUB_URL || '').replace(/\/+$/, '');
const CONV_ID = process.env.AI_HUB_CONV_ID || '';
const AGENT_ID = process.env.AI_HUB_AGENT_ID || '';
const AGENT_NAME = process.env.AI_HUB_AGENT_NAME || AGENT_ID || 'AI';
const MCP_TOKEN = process.env.AI_HUB_MCP_TOKEN || '';

let framingMode = 'auto'; // 'cl' (Content-Length) or 'ndjson'
let rawBuf = Buffer.alloc(0);

function sendResponse(obj) {
  const payload = JSON.stringify(obj);
  if (framingMode === 'cl') {
    const byteLen = Buffer.byteLength(payload, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${payload}`);
  } else {
    process.stdout.write(`${payload}\n`);
  }
}

function callHub(method, pathname, bodyObj = null) {
  return new Promise((resolve, reject) => {
    if (!HUB_URL || !CONV_ID) {
      return reject(new Error('群聊 MCP 环境变量未就绪'));
    }
    const target = new URL(`${HUB_URL}${pathname}`);
    const bodyStr = bodyObj !== null ? JSON.stringify(bodyObj) : null;
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method,
        headers: {
          'x-hub-mcp-token': MCP_TOKEN,
          'x-hub-mcp-conv': CONV_ID,
          'x-hub-mcp-agent': AGENT_ID,
          ...(bodyStr !== null
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(bodyStr, 'utf8'),
              }
            : {}),
        },
        timeout: 10000,
      },
      (res) => {
        let out = '';
        res.on('data', (d) => (out += d.toString('utf8')));
        res.on('end', () => {
          try {
            const parsed = out.trim() ? JSON.parse(out) : {};
            if (res.statusCode >= 400) {
              return reject(new Error(parsed.error || `HTTP ${res.statusCode}`));
            }
            resolve(parsed);
          } catch (_e) {
            reject(new Error(`无效响应: ${out.slice(0, 120)}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('请求群聊中心超时'));
    });
    if (bodyStr !== null) req.write(bodyStr);
    req.end();
  });
}

const TOOLS = [
  {
    name: 'list_group_members',
    description: '获取当前工作群名称、组长、共享工作目录以及成员列表。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'read_group_messages',
    description: '主动读取当前工作群最近的聊天记录。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: '最多读取最近多少条消息（1~50，默认 15）',
        },
      },
    },
  },
  {
    name: 'post_group_message',
    description: '以你的身份直接在工作群里发送一条消息。在定向派活轮次中 @某成员名会自动唤醒对方接力；在 @所有人 齐答轮次中会在消息下方提供一键接力按钮供用户确认。',
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: '要发送到群聊中的正文内容',
        },
      },
      required: ['text'],
    },
  },
];

async function handleRpc(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Notifications require no response
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      const protocolVersion = (params && params.protocolVersion) || '2024-11-05';
      return sendResponse({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'workgroup-chat', version: '1.0.0' },
        },
      });
    }

    if (method === 'ping') {
      return sendResponse({ jsonrpc: '2.0', id, result: {} });
    }

    if (method === 'tools/list') {
      return sendResponse({
        jsonrpc: '2.0',
        id,
        result: { tools: TOOLS },
      });
    }

    if (method === 'tools/call') {
      const name = params && params.name;
      const args = (params && params.arguments) || {};

      if (name === 'list_group_members') {
        const data = await callHub(
          'GET',
          `/api/mcp/group/members?convId=${encodeURIComponent(CONV_ID)}`
        );
        const lines = [
          `群聊：${data.name}`,
          `你的身份：${AGENT_NAME}`,
          data.leaderName ? `组长：${data.leaderName}` : null,
          data.workspaceDir ? `工作目录：${data.workspaceDir}` : null,
          `成员：${(data.members || []).map((m) => (m.isLeader ? `${m.name}（组长）` : m.name)).join('、')}`,
        ].filter(Boolean);
        return sendResponse({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: lines.join('\n') }] },
        });
      }

      if (name === 'read_group_messages') {
        const limit = Math.max(1, Math.min(50, Number(args.limit) || 15));
        const data = await callHub(
          'GET',
          `/api/mcp/group/messages?convId=${encodeURIComponent(CONV_ID)}&limit=${limit}`
        );
        const text = (data.messages || [])
          .map((m) => `${m.sender}：${m.text}`)
          .join('\n');
        return sendResponse({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: text || '（暂无消息）' }] },
        });
      }

      if (name === 'post_group_message') {
        const text = String(args.text || '').trim();
        if (!text) throw new Error('消息内容不能为空');
        const data = await callHub('POST', '/api/mcp/group/post', {
          convId: CONV_ID,
          agentId: AGENT_ID,
          text,
        });
        return sendResponse({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: `已发送到群聊（messageId: ${data.messageId || 'ok'}）`,
              },
            ],
          },
        });
      }

      return sendResponse({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `未知工具: ${name}` },
      });
    }

    return sendResponse({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `不支持的方法: ${method}` },
    });
  } catch (err) {
    return sendResponse({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: `调用失败：${err.message}` }],
        isError: true,
      },
    });
  }
}

function drainBuffer() {
  while (rawBuf.length > 0) {
    const str = rawBuf.toString('utf8');
    if (framingMode === 'auto') {
      const trimmedStart = str.trimStart();
      if (!trimmedStart) return;
      if (/^Content-Length:/i.test(trimmedStart)) {
        framingMode = 'cl';
      } else if (trimmedStart.startsWith('{')) {
        framingMode = 'ndjson';
      } else {
        // Wait for more bytes
        return;
      }
    }

    if (framingMode === 'cl') {
      const headerEnd = rawBuf.indexOf('\r\n\r\n');
      const sepLen = headerEnd !== -1 ? 4 : 2;
      const idx = headerEnd !== -1 ? headerEnd : rawBuf.indexOf('\n\n');
      if (idx === -1) return;
      const header = rawBuf.slice(0, idx).toString('utf8');
      const m = header.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        rawBuf = rawBuf.slice(idx + sepLen);
        continue;
      }
      const len = Number(m[1]);
      if (rawBuf.length < idx + sepLen + len) return;
      const body = rawBuf.slice(idx + sepLen, idx + sepLen + len).toString('utf8');
      rawBuf = rawBuf.slice(idx + sepLen + len);
      try {
        handleRpc(JSON.parse(body));
      } catch (_e) {}
    } else {
      const nl = rawBuf.indexOf('\n');
      if (nl === -1) return;
      const line = rawBuf.slice(0, nl).toString('utf8').trim();
      rawBuf = rawBuf.slice(nl + 1);
      if (!line) continue;
      try {
        handleRpc(JSON.parse(line));
      } catch (_e) {}
    }
  }
}

process.stdin.on('data', (chunk) => {
  rawBuf = Buffer.concat([rawBuf, chunk]);
  drainBuffer();
});

process.stdout.on('error', (err) => {
  if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) process.exit(0);
});
process.stdin.on('error', () => process.exit(0));
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
