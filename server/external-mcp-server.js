'use strict';

/**
 * Portable stdio MCP bridge forwarding external AI clients (Claude, Cursor, Muse, etc.)
 * to the running AI 工作群 desktop app's Streamable HTTP MCP endpoint (/mcp).
 * Supports both Content-Length framing and newline-delimited JSON-RPC.
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const HUB_URL = (process.env.AI_WORKGROUP_URL || 'http://127.0.0.1:17880').replace(/\/+$/, '');

function readToken() {
  if (process.env.AI_WORKGROUP_TOKEN) return process.env.AI_WORKGROUP_TOKEN.trim();
  const dataDir = process.env.AI_WORKGROUP_DATA_DIR || process.env.AI_HUB_DATA_DIR || '';
  if (dataDir) {
    try {
      const cfgPath = path.join(dataDir, 'external-api.json');
      if (fs.existsSync(cfgPath)) {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (parsed && parsed.token) {
          const raw = String(parsed.token).trim();
          if (raw.startsWith('b64:')) return Buffer.from(raw.slice(4), 'base64').toString('utf8').trim();
          if (!raw.startsWith('enc:')) return raw;
        }
      }
    } catch (_e) {}
  }
  return '';
}

let framingMode = 'auto';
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

function forwardToHub(msg) {
  return new Promise((resolve, reject) => {
    const token = readToken();
    let target;
    try {
      target = new URL(`${HUB_URL}/mcp`);
    } catch (err) {
      return reject(new Error(`无效的工作群地址: ${HUB_URL}`));
    }
    const client = target.protocol === 'https:' ? https : http;
    const bodyStr = JSON.stringify(msg);
    const req = client.request(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr, 'utf8'),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        timeout: 1230000,
      },
      (res) => {
        let out = '';
        res.on('data', (d) => (out += d.toString('utf8')));
        res.on('end', () => {
          if (res.statusCode === 202 || !out.trim()) return resolve(null);
          try {
            const parsed = JSON.parse(out);
            resolve(parsed);
          } catch (_e) {
            reject(new Error(`AI 工作群返回了无效响应 (HTTP ${res.statusCode})`));
          }
        });
      }
    );
    req.on('error', () => {
      reject(new Error(`无法连接到 AI 工作群 (${HUB_URL})，请先打开本机「AI 工作群」桌面端。`));
    });
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('等待 AI 工作群响应超时'));
    });
    req.write(bodyStr);
    req.end();
  });
}

async function handleRpc(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id } = msg;
  if (id === undefined || id === null) {
    // Notification: forward fire-and-forget
    forwardToHub(msg).catch(() => {});
    return;
  }
  try {
    const resp = await forwardToHub(msg);
    if (resp) sendResponse(resp);
  } catch (err) {
    sendResponse({
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: err.message || String(err) },
    });
  }
}

function drainBuffer() {
  while (rawBuf.length > 0) {
    const preview = rawBuf.slice(0, 64).toString('utf8');
    if (/^content-length:/i.test(preview)) {
      framingMode = 'cl';
      const headerEnd = rawBuf.indexOf('\r\n\r\n');
      const sepLen = headerEnd !== -1 ? 4 : 2;
      const idx = headerEnd !== -1 ? headerEnd : rawBuf.indexOf('\n\n');
      if (idx === -1) return;
      const headerStr = rawBuf.slice(0, idx).toString('utf8');
      const m = headerStr.match(/content-length:\s*(\d+)/i);
      if (!m) {
        rawBuf = rawBuf.slice(idx + sepLen);
        continue;
      }
      const len = Number(m[1]);
      const msgEnd = idx + sepLen + len;
      if (rawBuf.length < msgEnd) return;
      const body = rawBuf.slice(idx + sepLen, msgEnd).toString('utf8');
      rawBuf = rawBuf.slice(msgEnd);
      try {
        handleRpc(JSON.parse(body));
      } catch (_e) {}
      continue;
    }

    const nlIdx = rawBuf.indexOf('\n');
    if (nlIdx === -1) return;
    const line = rawBuf.slice(0, nlIdx).toString('utf8').trim();
    rawBuf = rawBuf.slice(nlIdx + 1);
    if (!line || !line.startsWith('{')) continue;
    if (framingMode === 'auto') framingMode = 'ndjson';
    try {
      handleRpc(JSON.parse(line));
    } catch (_e) {}
  }
}

process.stdin.on('data', (chunk) => {
  rawBuf = Buffer.concat([rawBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
  drainBuffer();
});

process.stdin.resume();
