import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { createApp } from '../src/server.js';

/**
 * Invokes an Express app entirely in-memory without opening TCP sockets.
 */
function invokeApp(app, { method = 'GET', url = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    socket.remoteAddress = '127.0.0.1';
    socket.destroy = () => {};

    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = { ...headers };

    if (body !== null) {
      const payload = typeof body === 'string' ? body : JSON.stringify(body);
      req.headers['content-type'] = req.headers['content-type'] || 'application/json';
      req.headers['content-length'] = String(Buffer.byteLength(payload));
      req.push(payload);
    }
    req.push(null);

    const res = new http.ServerResponse(req);
    const resSocket = new PassThrough();
    resSocket.cork = () => {};
    resSocket.uncork = () => {};
    const chunks = [];
    resSocket.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    res.assignSocket(resSocket);

    res.on('finish', () => {
      const rawOutput = Buffer.concat(chunks).toString('utf8');
      const headerEnd = rawOutput.indexOf('\r\n\r\n');
      const textBody = headerEnd >= 0 ? rawOutput.slice(headerEnd + 4) : rawOutput;
      resolve({
        status: res.statusCode,
        headers: res.getHeaders(),
        text: textBody,
      });
    });

    app(req, res, (err) => {
      if (err) reject(err);
    });
  });
}

test('GET /api/config returns model routing policy without exposing secrets', async () => {
  const app = createApp({
    config: {
      geminiApiKey: 'super-secret-value',
      models: {
        planner: 'gemini-3.5-flash-lite',
        fast: 'gemini-3.5-flash-lite',
        quality: 'gemini-4-hydrogen',
        fallback: 'gemini-3.8-flash',
      },
      maxGoalLength: 500,
      port: 0,
      maxReplans: 2,
      retryDelayMs: 0,
    },
  });

  const res = await invokeApp(app, { method: 'GET', url: '/api/config' });
  assert.equal(res.status, 200);
  assert.equal(res.text.includes('super-secret-value'), false);

  const data = JSON.parse(res.text);
  assert.equal(data.apiKeyConfigured, true);
  assert.equal(data.maxGoalLength, 500);
  assert.equal(data.models.quality, 'gemini-4-hydrogen');
});

test('POST /api/run validates goal input and streams SSE events with mocked Gemini client', async () => {
  const mockClient = {
    async generate(req) {
      if (req.responseMimeType === 'application/json') {
        return {
          text: JSON.stringify({
            steps: [
              { title: 'Search', instruction: 'Research topic', tool: 'search', reason: 'Facts' },
              {
                title: 'Summarize',
                instruction: 'Condense topic',
                tool: 'summarizer',
                reason: 'Brief',
              },
              {
                title: 'Write',
                instruction: 'Draft final answer',
                tool: 'writer',
                reason: 'Polish',
              },
            ],
          }),
        };
      }
      return { text: `Done for ${req.model}`, sources: [], searchQueries: [] };
    },
  };

  const app = createApp({
    config: {
      geminiApiKey: '',
      models: {
        planner: 'gemini-3.5-flash-lite',
        fast: 'gemini-3.5-flash-lite',
        quality: 'gemini-4-hydrogen',
        fallback: 'gemini-3.8-flash',
      },
      maxGoalLength: 100,
      port: 0,
      maxReplans: 1,
      retryDelayMs: 0,
    },
    geminiClient: mockClient,
  });

  const emptyRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/run',
    body: { goal: '   ' },
  });
  assert.equal(emptyRes.status, 400);

  const longRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/run',
    body: { goal: 'x'.repeat(101) },
  });
  assert.equal(longRes.status, 400);

  const sseRes = await invokeApp(app, {
    method: 'POST',
    url: '/api/run',
    body: { goal: 'Research and draft a concise brief.' },
  });
  assert.equal(sseRes.status, 200);
  assert.match(String(sseRes.headers['content-type']), /text\/event-stream/);
  assert.match(sseRes.text, /event: plan_created/);
  assert.match(sseRes.text, /event: step_updated/);
  assert.match(sseRes.text, /event: run_completed/);
  assert.match(sseRes.text, /Done for gemini-4-hydrogen/);
});

test('POST /api/run returns 503 when GEMINI_API_KEY is missing and no mock client is supplied', async () => {
  const app = createApp({
    config: {
      geminiApiKey: '',
      models: {
        planner: 'gemini-3.5-flash-lite',
        fast: 'gemini-3.5-flash-lite',
        quality: 'gemini-4-hydrogen',
        fallback: 'gemini-3.8-flash',
      },
      maxGoalLength: 500,
      port: 0,
      maxReplans: 1,
      retryDelayMs: 0,
    },
  });

  const res = await invokeApp(app, {
    method: 'POST',
    url: '/api/run',
    body: { goal: 'Valid goal string' },
  });
  assert.equal(res.status, 503);
  const data = JSON.parse(res.text);
  assert.match(data.error, /GEMINI_API_KEY/);
});
