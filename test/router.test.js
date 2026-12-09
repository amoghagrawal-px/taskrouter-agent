import test from 'node:test';
import assert from 'node:assert/strict';
import {
  inferToolFromStep,
  routeModelForTool,
  routePlannerModel,
  routeStep,
  routeTool,
} from '../src/router.js';

const MODELS = {
  planner: 'gemini-3.5-flash-lite',
  fast: 'gemini-3.5-flash-lite',
  quality: 'gemini-4-hydrogen',
  fallback: 'gemini-3.8-flash',
};

test('routeModelForTool picks fast model for search/summarizer and quality model for writer', () => {
  const searchRoute = routeModelForTool('search', MODELS);
  assert.equal(searchRoute.model, 'gemini-3.5-flash-lite');
  assert.equal(searchRoute.modelTier, 'fast');

  const summaryRoute = routeModelForTool('summarizer', MODELS);
  assert.equal(summaryRoute.model, 'gemini-3.5-flash-lite');
  assert.equal(summaryRoute.modelTier, 'fast');

  const writerRoute = routeModelForTool('writer', MODELS);
  assert.equal(writerRoute.model, 'gemini-4-hydrogen');
  assert.equal(writerRoute.modelTier, 'quality');
});

test('routePlannerModel uses PLANNER_MODEL and explains custom vs fast selection', () => {
  const defaultPlanner = routePlannerModel(MODELS);
  assert.equal(defaultPlanner.model, 'gemini-3.5-flash-lite');
  assert.equal(defaultPlanner.modelTier, 'fast');

  const customPlanner = routePlannerModel({ ...MODELS, planner: 'gemini-4-hydrogen' });
  assert.equal(customPlanner.model, 'gemini-4-hydrogen');
  assert.equal(customPlanner.modelTier, 'planner');
});

test('routeTool accepts explicit tools and infers tools when missing or ambiguous', () => {
  const explicit = routeTool({
    title: 'Gather sources',
    instruction: 'Find stats',
    tool: 'search',
    reason: 'Needs web facts.',
  });
  assert.equal(explicit.tool, 'search');
  assert.equal(explicit.inferred, false);
  assert.equal(explicit.toolReason, 'Needs web facts.');

  const inferredSummary = inferToolFromStep({
    title: 'Summarize results',
    instruction: 'Distill key takeaways from research.',
  });
  assert.equal(inferredSummary.tool, 'summarizer');

  const inferredSearch = inferToolFromStep({
    title: 'Look up latest API pricing',
    instruction: 'Find recent numbers.',
  });
  assert.equal(inferredSearch.tool, 'search');

  const inferredWriter = routeTool({
    title: 'Compose blog post',
    instruction: 'Draft an introductory section.',
  });
  assert.equal(inferredWriter.tool, 'writer');
  assert.equal(inferredWriter.inferred, true);
});

test('routeStep returns tool, model, and combined why rationale', () => {
  const routed = routeStep(
    {
      title: 'Draft announcement',
      instruction: 'Write launch notes',
      tool: 'writer',
      reason: 'Requires clear, polished prose.',
    },
    MODELS
  );

  assert.equal(routed.tool, 'writer');
  assert.equal(routed.model, 'gemini-4-hydrogen');
  assert.match(routed.why, /Tool \(writer\): Requires clear, polished prose\./);
  assert.match(routed.why, /Model \(gemini-4-hydrogen\):/);
});
