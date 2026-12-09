import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import {
  MIN_GOAL_LENGTH,
  ValidationError,
  loadConfig,
  loadEnvFile,
  validateGoal,
} from './config.js';
import { createGeminiClient, isAbortError } from './geminiClient.js';
import { runTaskRouter } from './runner.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');

function sendSseEvent(res, eventName, data) {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

/**
 * Builds the Express application with injectable config, Gemini client, and runner for testability.
 */
export function createApp({
  config = loadConfig(),
  geminiClient = null,
  runAgent = runTaskRouter,
} = {}) {
  const app = express();
  const hasInjectedClient = Boolean(geminiClient);
  const client = geminiClient || createGeminiClient({ apiKey: config.geminiApiKey });

  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));
  app.use(express.static(PUBLIC_DIR));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/config', (_req, res) => {
    res.json({
      models: config.models,
      maxGoalLength: config.maxGoalLength,
      minGoalLength: MIN_GOAL_LENGTH,
      maxReplans: config.maxReplans,
      apiKeyConfigured: hasInjectedClient || Boolean(config.geminiApiKey),
    });
  });

  app.post('/api/run', async (req, res) => {
    let goal;
    try {
      goal = validateGoal(req.body?.goal, config.maxGoalLength);
    } catch (err) {
      const statusCode = err instanceof ValidationError ? err.statusCode : 400;
      res.status(statusCode).json({ error: err.message });
      return;
    }

    if (!hasInjectedClient && !config.geminiApiKey) {
      res.status(503).json({
        error: 'GEMINI_API_KEY is not configured. Set it in your environment or .env file.',
      });
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(': heartbeat\n\n');
      }
    }, 15000);
    heartbeat.unref?.();

    try {
      await runAgent({
        goal,
        config,
        geminiClient: client,
        abortSignal: abortController.signal,
        emit: (eventName, payload) => sendSseEvent(res, eventName, payload),
      });
    } catch (err) {
      if (!isAbortError(err)) {
        sendSseEvent(res, 'run_completed', {
          status: 'failed',
          error: err?.message || 'Unexpected execution error.',
          steps: [],
          finalOutput: '',
        });
      }
    } finally {
      clearInterval(heartbeat);
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  app.use((err, _req, res, _next) => {
    if (err?.type === 'entity.too.large') {
      res.status(413).json({ error: 'Request payload is too large.' });
      return;
    }
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      res.status(400).json({ error: 'Invalid JSON request body.' });
      return;
    }
    res.status(500).json({ error: 'Internal server error.' });
  });

  return app;
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  loadEnvFile();
  const config = loadConfig();
  const app = createApp({ config });

  app.listen(config.port, () => {
    console.log(`TaskRouter Agent listening on http://localhost:${config.port}`);
    console.log(
      `Models -> planner: ${config.models.planner}, fast: ${config.models.fast}, quality: ${config.models.quality}, fallback: ${config.models.fallback}`
    );
  });
}
