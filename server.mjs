import http from 'node:http';
import { readFileSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const KEY_FILE = path.join(DIR, '.key');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const BASE = 'https://api.cerebras.ai/v1';
const DEFAULT_MODEL = 'qwen-3.8-27b';
const MAX_BODY_BYTES = 32 * 1024 * 1024; // images are base64-inlined

function getApiKey() {
  const env = (process.env.CEREBRAS_API_KEY || '').trim();
  if (env) return { key: env, source: 'env' };
  if (existsSync(KEY_FILE)) {
    const key = readFileSync(KEY_FILE, 'utf8').trim();
    if (key) return { key, source: 'file' };
  }
  return { key: null, source: null };
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function parseJsonBody(req) {
  const raw = await readBody(req);
  return JSON.parse(raw.toString('utf8'));
}

async function upstreamErrorMessage(res) {
  const text = await res.text().catch(() => '');
  let message = text || `upstream error (HTTP ${res.status})`;
  try {
    const parsed = JSON.parse(text);
    if (parsed?.error?.message) message = parsed.error.message;
    else if (typeof parsed?.error === 'string') message = parsed.error;
    else if (typeof parsed?.message === 'string') message = parsed.message;
  } catch {}
  return message;
}

async function saveKey(req, res) {
  let data;
  try {
    data = await parseJsonBody(req);
  } catch {
    return sendJson(res, 400, { error: 'Invalid JSON body' });
  }
  const key = String(data.key ?? '').trim();
  if (!key) return sendJson(res, 400, { error: 'Missing "key"' });

  let probe;
  try {
    probe = await fetch(`${BASE}/models`, { headers: { authorization: `Bearer ${key}` } });
  } catch (err) {
    return sendJson(res, 502, { error: `Could not reach Cerebras: ${err.message}` });
  }
  if (!probe.ok) {
    const message = await upstreamErrorMessage(probe);
    return sendJson(res, 401, { error: `Invalid API key: ${message}` });
  }
  await probe.body?.cancel().catch(() => {});
  writeFileSync(KEY_FILE, key, { mode: 0o600 });
  console.log('[server] API key saved to .key');
  sendJson(res, 200, { ok: true });
}

async function removeKey(_req, res) {
  const { source } = getApiKey();
  if (source === 'env') return sendJson(res, 400, { error: 'Key comes from CEREBRAS_API_KEY; unset the env var instead' });
  if (existsSync(KEY_FILE)) unlinkSync(KEY_FILE);
  sendJson(res, 200, { ok: true });
}

async function proxyChat(req, res) {
  const { key } = getApiKey();
  if (!key) {
    return sendJson(res, 400, { error: 'No API key set. Paste one in the sidebar, or set CEREBRAS_API_KEY and restart.' });
  }

  let payload;
  try {
    payload = await parseJsonBody(req);
  } catch {
    return sendJson(res, 400, { error: 'Invalid JSON body' });
  }
  if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
    return sendJson(res, 400, { error: '"messages" must be a non-empty array' });
  }

  const body = {
    model: typeof payload.model === 'string' && payload.model ? payload.model : DEFAULT_MODEL,
    messages: payload.messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  for (const field of ['temperature', 'top_p', 'max_completion_tokens', 'reasoning_effort', 'seed', 'stop', 'clear_thinking']) {
    if (payload[field] !== undefined) body[field] = payload[field];
  }

  const controller = new AbortController();
  req.on('close', () => controller.abort());

  let upstream;
  try {
    upstream = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (controller.signal.aborted || err.name === 'AbortError') {
      res.destroy();
      return;
    }
    return sendJson(res, 502, { error: `Could not reach Cerebras: ${err.message}` });
  }

  const isSse = (upstream.headers.get('content-type') || '').includes('text/event-stream');
  if (!upstream.ok || !isSse) {
    const message = await upstreamErrorMessage(upstream);
    const status = upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502;
    return sendJson(res, status, { error: message });
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });

  const decoder = new TextDecoder();
  let leftover = '';
  let usage = null;
  let timeInfo = null;
  try {
    for await (const chunk of upstream.body) {
      res.write(chunk);
      leftover += decoder.decode(chunk, { stream: true });
      let newline;
      while ((newline = leftover.indexOf('\n')) >= 0) {
        const line = leftover.slice(0, newline).trim();
        leftover = leftover.slice(newline + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        try {
          const parsed = JSON.parse(data);
          if (parsed.usage) usage = parsed.usage;
          if (parsed.time_info) timeInfo = parsed.time_info;
        } catch {}
      }
    }
    res.end();
    console.log(
      `[server] done usage=${JSON.stringify(usage)} time=${JSON.stringify(timeInfo?.total_time)}s`,
    );
  } catch (err) {
    if (controller.signal.aborted || err.name === 'AbortError') {
      console.log('[server] aborted by client');
      res.end();
      return;
    }
    console.error('[server] stream error', err);
    if (!res.writableEnded) res.destroy();
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  const route = `${req.method} ${url.pathname}`;
  try {
    if (route === 'GET /' || route === 'GET /index.html') {
      const page = readFileSync(path.join(DIR, 'public', 'index.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page);
    } else if (route === 'GET /healthz') {
      sendJson(res, 200, { ok: true });
    } else if (route === 'GET /api/status') {
      const { key, source } = getApiKey();
      sendJson(res, 200, { hasKey: Boolean(key), source, model: DEFAULT_MODEL });
    } else if (route === 'POST /api/key') {
      await saveKey(req, res);
    } else if (route === 'DELETE /api/key') {
      await removeKey(req, res);
    } else if (route === 'POST /api/chat') {
      await proxyChat(req, res);
    } else {
      sendJson(res, 404, { error: 'Not found' });
    }
  } catch (err) {
    console.error(`[server] ${route} failed:`, err);
    if (!res.headersSent) sendJson(res, 500, { error: err.message });
    else res.destroy();
  }
});

server.listen(PORT, HOST, () => {
  const { key, source } = getApiKey();
  console.log(`[server] playground on http://${HOST}:${PORT}`);
  console.log(`[server] model ${DEFAULT_MODEL} via ${BASE}`);
  console.log(key ? `[server] API key from ${source}` : '[server] no API key yet — paste one in the UI sidebar');
});