import test from 'node:test';
import assert from 'node:assert/strict';
import { GeminiApiError } from '../src/geminiClient.js';
import { runTaskRouter } from '../src/runner.js';

const TEST_CONFIG = {
  geminiApiKey: 'test-key',
  models: {
    planner: 'gemini-3.5-flash-lite',
    fast: 'gemini-3.5-flash-lite',
    quality: 'gemini-4-hydrogen',
    fallback: 'gemini-3.8-flash',
  },
  maxGoalLength: 500,
  port: 3000,
  maxReplans: 2,
  retryDelayMs: 0,
};

function makePlanJson(steps) {
  return JSON.stringify({ steps });
}

test('runTaskRouter executes search -> summarizer -> writer sequentially and passes outputs forward', async () => {
  const calls = [];
  const events = [];

  const mockClient = {
    async generate(req) {
      calls.push(req);
      if (calls.length === 1) {
        return {
          text: makePlanJson([
            {
              title: 'Search facts',
              instruction: 'Look up current WebGPU facts.',
              tool: 'search',
              reason: 'Needs live web grounding.',
            },
            {
              title: 'Summarize facts',
              instruction: 'Condense the retrieved facts.',
              tool: 'summarizer',
              reason: 'Distills findings.',
            },
            {
              title: 'Write brief',
              instruction: 'Write a final team memo.',
              tool: 'writer',
              reason: 'High quality prose needed.',
            },
          ]),
          sources: [],
          searchQueries: [],
        };
      }
      if (calls.length === 2) {
        assert.equal(req.model, 'gemini-3.5-flash-lite');
        assert.equal(req.useGoogleSearch, true);
        return {
          text: 'WebGPU is supported across modern Chromium, Firefox, and Safari.',
          sources: [{ title: 'Can I use WebGPU', url: 'https://caniuse.com/webgpu' }],
          searchQueries: ['WebGPU browser support'],
        };
      }
      if (calls.length === 3) {
        assert.equal(req.model, 'gemini-3.5-flash-lite');
        assert.equal(req.useGoogleSearch, false);
        assert.match(req.prompt, /modern Chromium, Firefox, and Safari/);
        return {
          text: 'Key takeaway: Broad support across major browsers.',
          sources: [],
          searchQueries: [],
        };
      }
      assert.equal(req.model, 'gemini-4-hydrogen');
      assert.equal(req.useGoogleSearch, false);
      assert.match(req.prompt, /Broad support across major browsers/);
      return {
        text: 'Team Memo: Adopt WebGPU with graceful fallback.',
        sources: [],
        searchQueries: [],
      };
    },
  };

  const result = await runTaskRouter({
    goal: 'Create a WebGPU adoption memo',
    config: TEST_CONFIG,
    geminiClient: mockClient,
    emit: (name, data) => events.push({ name, data }),
  });

  assert.equal(result.status, 'done');
  assert.equal(result.finalOutput, 'Team Memo: Adopt WebGPU with graceful fallback.');
  assert.equal(result.steps.length, 3);
  assert.deepEqual(
    result.steps.map((s) => s.status),
    ['done', 'done', 'done']
  );

  // Verify streamed status transitions include pending, running, and done
  const planEvent = events.find((e) => e.name === 'plan_created');
  assert.ok(planEvent);
  assert.deepEqual(
    planEvent.data.steps.map((s) => s.status),
    ['pending', 'pending', 'pending']
  );

  const stepStatuses = events
    .filter((e) => e.name === 'step_updated')
    .map((e) => `${e.data.id}:${e.data.status}`);
  assert.ok(stepStatuses.includes('step-1:running'));
  assert.ok(stepStatuses.includes('step-1:done'));
  assert.ok(stepStatuses.includes('step-3:running'));
  assert.ok(stepStatuses.includes('step-3:done'));
});

test('runTaskRouter retries once on rate-limit and succeeds on primary model', async () => {
  let step1Attempts = 0;
  const mockClient = {
    async generate(req) {
      if (req.responseMimeType === 'application/json') {
        return {
          text: makePlanJson([
            { title: 'Search', instruction: 'Find data', tool: 'search', reason: 'Search' },
            { title: 'Summarize', instruction: 'Condense', tool: 'summarizer', reason: 'Sum' },
            { title: 'Write', instruction: 'Write output', tool: 'writer', reason: 'Write' },
          ]),
        };
      }
      if (req.useGoogleSearch) {
        step1Attempts += 1;
        if (step1Attempts === 1) {
          throw new GeminiApiError('429 Too Many Requests', { status: 429, isRateLimit: true });
        }
        return { text: 'Search recovered on retry', sources: [], searchQueries: [] };
      }
      return { text: `Output from ${req.model}`, sources: [], searchQueries: [] };
    },
  };

  const result = await runTaskRouter({
    goal: 'Test retry recovery',
    config: TEST_CONFIG,
    geminiClient: mockClient,
  });

  assert.equal(result.status, 'done');
  assert.equal(step1Attempts, 2);
  assert.equal(result.steps[0].attempts, 2);
  assert.equal(result.steps[0].fallbackUsed, false);
  assert.equal(result.steps[0].model, 'gemini-3.5-flash-lite');
});

test('runTaskRouter falls back to FALLBACK_MODEL when primary + retry both fail', async () => {
  const modelsTriedForWriter = [];

  const mockClient = {
    async generate(req) {
      if (req.responseMimeType === 'application/json') {
        return {
          text: makePlanJson([
            { title: 'Search', instruction: 'Find info', tool: 'search', reason: 'Web lookup' },
            { title: 'Summarize', instruction: 'Condense info', tool: 'summarizer', reason: 'Summary' },
            { title: 'Write', instruction: 'Write article', tool: 'writer', reason: 'Drafting' },
          ]),
        };
      }
      if (req.prompt.includes('Write article')) {
        modelsTriedForWriter.push(req.model);
        if (req.model === 'gemini-4-hydrogen') {
          throw new GeminiApiError('503 Service Unavailable', { status: 503 });
        }
        return { text: 'Draft written by fallback model', sources: [], searchQueries: [] };
      }
      return { text: 'Step ok', sources: [], searchQueries: [] };
    },
  };

  const result = await runTaskRouter({
    goal: 'Test fallback model',
    config: TEST_CONFIG,
    geminiClient: mockClient,
  });

  assert.equal(result.status, 'done');
  assert.deepEqual(modelsTriedForWriter, [
    'gemini-4-hydrogen',
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
  ]);
  assert.equal(result.steps[2].fallbackUsed, true);
  assert.equal(result.steps[2].model, 'gemini-3.8-flash');
  assert.match(result.steps[2].why, /FALLBACK_MODEL \(gemini-3\.8-flash\)/);
});

test('runTaskRouter re-plans remaining steps if primary, retry, and FALLBACK_MODEL all fail', async () => {
  const events = [];
  let planCallCount = 0;

  const mockClient = {
    async generate(req) {
      if (req.responseMimeType === 'application/json') {
        planCallCount += 1;
        if (planCallCount === 1) {
          return {
            text: makePlanJson([
              { title: 'Gather context', instruction: 'Search topic', tool: 'search', reason: 'Search' },
              { title: 'Problematic write', instruction: 'Failing write step', tool: 'writer', reason: 'Write' },
              { title: 'Polish', instruction: 'Final edit', tool: 'writer', reason: 'Edit' },
            ]),
          };
        }
        // Re-plan call
        return {
          text: makePlanJson([
            {
              title: 'Direct summary output',
              instruction: 'Summarize gathered context cleanly.',
              tool: 'summarizer',
              reason: 'Safer recovery step',
            },
          ]),
        };
      }

      if (req.prompt.includes('Failing write step')) {
        throw new GeminiApiError('Persistent model failure', { status: 500 });
      }
      if (req.prompt.includes('Summarize gathered context cleanly')) {
        assert.match(req.prompt, /Initial facts collected/);
        return { text: 'Recovered final summary', sources: [], searchQueries: [] };
      }
      return { text: 'Initial facts collected', sources: [], searchQueries: [] };
    },
  };

  const result = await runTaskRouter({
    goal: 'Test replan on exhausted step failure',
    config: TEST_CONFIG,
    geminiClient: mockClient,
    emit: (name, data) => events.push({ name, data }),
  });

  assert.equal(result.status, 'done');
  assert.equal(result.replansUsed, 1);
  assert.equal(result.finalOutput, 'Recovered final summary');
  assert.equal(result.steps.length, 3);
  assert.equal(result.steps[0].status, 'done');
  assert.equal(result.steps[1].status, 'failed');
  assert.equal(result.steps[2].status, 'done');
  assert.equal(result.steps[2].isReplanned, true);

  assert.ok(events.some((e) => e.name === 'replan_started'));
  assert.ok(events.some((e) => e.name === 'replan_created'));
});

test('runTaskRouter fails cleanly when re-plan budget is exhausted', async () => {
  const mockClient = {
    async generate(req) {
      if (req.responseMimeType === 'application/json') {
        return {
          text: makePlanJson([
            { title: 'Step 1', instruction: 'Always fails', tool: 'search', reason: 'Search' },
            { title: 'Step 2', instruction: 'Two', tool: 'summarizer', reason: 'Sum' },
            { title: 'Step 3', instruction: 'Three', tool: 'writer', reason: 'Write' },
          ]),
        };
      }
      throw new GeminiApiError('Upstream outage', { status: 503 });
    },
  };

  const result = await runTaskRouter({
    goal: 'Total failure test',
    config: { ...TEST_CONFIG, maxReplans: 1 },
    geminiClient: mockClient,
  });

  assert.equal(result.status, 'failed');
  assert.equal(result.replansUsed, 1);
  assert.match(result.error, /failed after retry, fallback/i);
});

test('runTaskRouter retries and falls back when initial planner returns invalid JSON then succeeds', async () => {
  const plannerModels = [];
  let plannerAttempt = 0;

  const mockClient = {
    async generate(req) {
      if (req.responseMimeType === 'application/json') {
        plannerAttempt += 1;
        plannerModels.push(req.model);
        if (plannerAttempt <= 2) {
          return { text: '{broken json', sources: [], searchQueries: [] };
        }
        return {
          text: makePlanJson([
            { title: 'Search', instruction: 'Find details', tool: 'search', reason: 'Search' },
            { title: 'Summarize', instruction: 'Summarize details', tool: 'summarizer', reason: 'Sum' },
            { title: 'Write', instruction: 'Draft final', tool: 'writer', reason: 'Write' },
          ]),
        };
      }
      return { text: 'Completed step output', sources: [], searchQueries: [] };
    },
  };

  const result = await runTaskRouter({
    goal: 'Test planner retry and fallback',
    config: TEST_CONFIG,
    geminiClient: mockClient,
  });

  assert.equal(result.status, 'done');
  assert.deepEqual(plannerModels, [
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-3.8-flash',
  ]);
});
