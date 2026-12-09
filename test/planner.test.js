import test from 'node:test';
import assert from 'node:assert/strict';
import { PlannerParseError, generatePlan, generateReplan, parsePlanResponse } from '../src/planner.js';

const VALID_THREE_STEP_JSON = JSON.stringify({
  steps: [
    {
      title: 'Research current benchmarks',
      instruction: 'Search for the latest benchmark comparisons.',
      tool: 'search',
      reason: 'Needs live factual data.',
    },
    {
      title: 'Summarize key findings',
      instruction: 'Condense the benchmark results into bullet takeaways.',
      tool: 'summarizer',
      reason: 'Distills retrieved notes.',
    },
    {
      title: 'Draft executive report',
      instruction: 'Write a structured recommendation memo.',
      tool: 'writer',
      reason: 'Requires polished long-form writing.',
    },
  ],
});

test('parsePlanResponse parses valid 3-5 step structured JSON and strips markdown fences', () => {
  const fenced = '```json\n' + VALID_THREE_STEP_JSON + '\n```';
  const steps = parsePlanResponse(fenced);

  assert.equal(steps.length, 3);
  assert.deepEqual(steps[0], {
    title: 'Research current benchmarks',
    instruction: 'Search for the latest benchmark comparisons.',
    tool: 'search',
    reason: 'Needs live factual data.',
  });
});

test('parsePlanResponse normalizes tool aliases', () => {
  const raw = JSON.stringify({
    steps: [
      { title: 'Step 1', instruction: 'Look up docs', tool: 'google_search', reason: 'Search' },
      { title: 'Step 2', instruction: 'Distill notes', tool: 'summarize', reason: 'Condense' },
      { title: 'Step 3', instruction: 'Compose guide', tool: 'write', reason: 'Draft' },
    ],
  });
  const steps = parsePlanResponse(raw);
  assert.deepEqual(
    steps.map((s) => s.tool),
    ['search', 'summarizer', 'writer']
  );
});

test('parsePlanResponse rejects malformed JSON, invalid step counts, and unknown tools', () => {
  assert.throws(() => parsePlanResponse('not json'), PlannerParseError);
  assert.throws(() => parsePlanResponse('[]'), PlannerParseError);
  assert.throws(() => parsePlanResponse('{}'), PlannerParseError);

  // Too few steps (< 3)
  assert.throws(
    () =>
      parsePlanResponse(
        JSON.stringify({
          steps: [
            { title: 'A', instruction: 'Do A', tool: 'search', reason: 'r' },
            { title: 'B', instruction: 'Do B', tool: 'writer', reason: 'r' },
          ],
        })
      ),
    PlannerParseError
  );

  // Too many steps (> 5)
  assert.throws(
    () =>
      parsePlanResponse(
        JSON.stringify({
          steps: Array.from({ length: 6 }, (_, i) => ({
            title: `Step ${i}`,
            instruction: `Do ${i}`,
            tool: 'writer',
            reason: 'r',
          })),
        })
      ),
    PlannerParseError
  );

  // Unsupported tool
  assert.throws(
    () =>
      parsePlanResponse(
        JSON.stringify({
          steps: [
            { title: '1', instruction: 'Do 1', tool: 'calculator', reason: 'r' },
            { title: '2', instruction: 'Do 2', tool: 'search', reason: 'r' },
            { title: '3', instruction: 'Do 3', tool: 'writer', reason: 'r' },
          ],
        })
      ),
    PlannerParseError
  );
});

test('generatePlan invokes mocked Gemini client with JSON schema and returns parsed steps', async () => {
  const calls = [];
  const mockGemini = {
    async generate(req) {
      calls.push(req);
      return { text: VALID_THREE_STEP_JSON, sources: [], searchQueries: [] };
    },
  };

  const steps = await generatePlan({
    goal: 'Compare top JS runtimes',
    geminiClient: mockGemini,
    model: 'gemini-3.5-flash-lite',
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'gemini-3.5-flash-lite');
  assert.equal(calls[0].responseMimeType, 'application/json');
  assert.ok(calls[0].responseSchema);
  assert.equal(steps.length, 3);
});

test('generateReplan passes completed steps and failure details into Gemini prompt', async () => {
  let capturedPrompt = '';
  const mockGemini = {
    async generate(req) {
      capturedPrompt = req.prompt;
      return {
        text: JSON.stringify({
          steps: [
            {
              title: 'Summarize gathered notes',
              instruction: 'Condense prior research directly.',
              tool: 'summarizer',
              reason: 'Avoid failing tool.',
            },
          ],
        }),
      };
    },
  };

  const steps = await generateReplan({
    goal: 'Write report',
    completedSteps: [{ title: 'Search stats', tool: 'search', output: 'Growth was 14%.' }],
    failedStep: { title: 'Draft deep dive', tool: 'writer', instruction: 'Write 2000 words' },
    failureError: '429 Rate limit',
    geminiClient: mockGemini,
    model: 'gemini-3.5-flash-lite',
  });

  assert.match(capturedPrompt, /Growth was 14%/);
  assert.match(capturedPrompt, /429 Rate limit/);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].tool, 'summarizer');
});
