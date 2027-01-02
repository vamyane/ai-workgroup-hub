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
        kind: {
          type: 'string',
          enum: ['final', 'progress'],
          description: '默认 final（正式群发言）；阶段性进度汇报请传 progress，避免在群里重复刷屏',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'list_tasks',
    description: '获取当前工作群的协作任务卡列表（含认领人、状态、产物路径）。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'claim_task',
    description: '认领一张未被其他成员占用的任务卡，避免多人重复作业。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: '要认领的任务卡 ID（例如 tsk-xxxx）',
        },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'update_task_status',
    description: '更新任务卡状态（进行中/复核中/已完成）或登记产出路径。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: '任务卡 ID',
        },
        status: {
          type: 'string',
          enum: ['open', 'claimed', 'reviewing', 'done'],
          description: '新状态',
        },
        artifactPath: {
          type: 'string',
          description: '可选，最新产出文件路径',
        },
        note: {
          type: 'string',
          description: '可选，简短进度备注',
        },
      },
      required: ['taskId', 'status'],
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
        const sections = [];
        if (data.charter && String(data.charter).trim()) {
          sections.push(`【群公约（始终生效）】\n${String(data.charter).trim()}`);
        }
        if (Array.isArray(data.decisions) && data.decisions.length > 0) {
          const decLines = data.decisions.map((d) =>
            d.status === 'withdrawn' ? `- [已撤回/作废] ${d.text}` : `- ${d.text}`
          );
          sections.push(`【已拍板结论】\n${decLines.join('\n')}`);
        }
        if (Array.isArray(data.tasks) && data.tasks.length > 0) {
          const tLines = data.tasks.map((t) =>
            `- [#${t.id}][${t.status}] ${t.title}${t.ownerName ? ` | 负责人:${t.ownerName}` : ''}${t.artifactPath ? ` | 产物:${t.artifactPath}` : ''}`
          );
          sections.push(`【当前任务卡】\n${tLines.join('\n')}`);
        }
        if (Array.isArray(data.busyMembers) && data.busyMembers.length > 0) {
          sections.push(`【当前正在忙碌的成员】${data.busyMembers.join('、')}（可能正在写入文件，验收前请留意）`);
        }
        if (Array.isArray(data.latestArtifacts) && data.latestArtifacts.length > 0) {
          const artLines = data.latestArtifacts.map(
            (a) => `- ${a.relPath} (v${a.version}${a.status === 'approved' ? '·已批准' : ''} | sha256:${a.sha256_16} | ${a.size}B | ${a.agentName})`
          );
          sections.push(`【本群最新产物指纹】\n${artLines.join('\n')}`);
        }
        const msgText = (data.messages || [])
          .map((m) => `[${m.timeStr || ''} #${m.id || ''}] ${m.sender}：${m.text}`)
          .join('\n');
        sections.push(msgText || '（暂无消息）');
        return sendResponse({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: sections.join('\n\n') }] },
        });
      }

      if (name === 'post_group_message') {
        const text = String(args.text || '').trim();
        if (!text) throw new Error('消息内容不能为空');
        const kind = args.kind === 'progress' ? 'progress' : 'final';
        const data = await callHub('POST', '/api/mcp/group/post', {
          convId: CONV_ID,
          agentId: AGENT_ID,
          text,
          kind,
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

      if (name === 'list_tasks') {
        const data = await callHub(
          'GET',
          `/api/mcp/group/tasks?convId=${encodeURIComponent(CONV_ID)}`
        );
        const list = Array.isArray(data.tasks) ? data.tasks : [];
        const text = list.length
          ? list
              .map(
                (t) =>
                  `- [#${t.id}][${t.status}] ${t.title}${t.ownerName ? ` | 负责人: ${t.ownerName}` : ' | 待认领'}${t.artifactPath ? ` | 产物: ${t.artifactPath}` : ''}`
              )
              .join('\n')
          : '（当前暂无任务卡）';
        return sendResponse({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text }] },
        });
      }

      if (name === 'claim_task') {
        const taskId = String(args.taskId || '').trim();
        if (!taskId) throw new Error('缺少 taskId');
        const data = await callHub('POST', '/api/mcp/group/tasks/claim', {
          convId: CONV_ID,
          agentId: AGENT_ID,
          taskId,
        });
        return sendResponse({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: data.ok ? `已成功认领任务 ${taskId}（${data.task.title}）` : data.error }],
            isError: !data.ok,
          },
        });
      }

      if (name === 'update_task_status') {
        const taskId = String(args.taskId || '').trim();
        const status = String(args.status || '').trim();
        if (!taskId || !status) throw new Error('缺少 taskId 或 status');
        const data = await callHub('POST', '/api/mcp/group/tasks/update', {
          convId: CONV_ID,
          agentId: AGENT_ID,
          taskId,
          status,
          artifactPath: args.artifactPath,
          note: args.note,
        });
        return sendResponse({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `任务 ${taskId} 状态已更新为 ${data.task ? data.task.status : status}` }],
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
