import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ConfigError,
  DEFAULT_MAX_GOAL_LENGTH,
  DEFAULT_MODELS,
  ValidationError,
  assertGeminiModelName,
  loadConfig,
  loadEnvFile,
  validateGoal,
} from '../src/config.js';

test('loadConfig provides sensible Gemini defaults and inherits PLANNER_MODEL from FAST_MODEL', () => {
  const config = loadConfig({});
  assert.equal(config.models.fast, DEFAULT_MODELS.FAST_MODEL);
  assert.equal(config.models.planner, DEFAULT_MODELS.FAST_MODEL);
  assert.equal(config.models.quality, DEFAULT_MODELS.QUALITY_MODEL);
  assert.equal(config.models.fallback, DEFAULT_MODELS.FALLBACK_MODEL);
  assert.equal(config.maxGoalLength, DEFAULT_MAX_GOAL_LENGTH);

  const customFast = loadConfig({ FAST_MODEL: 'gemini-3.8-flash' });
  assert.equal(customFast.models.fast, 'gemini-3.8-flash');
  assert.equal(customFast.models.planner, 'gemini-3.8-flash');

  const explicitPlanner = loadConfig({
    FAST_MODEL: 'gemini-3.5-flash-lite',
    PLANNER_MODEL: 'gemini-4-hydrogen',
  });
  assert.equal(explicitPlanner.models.planner, 'gemini-4-hydrogen');
  assert.equal(explicitPlanner.models.fast, 'gemini-3.5-flash-lite');
});

test('assertGeminiModelName rejects non-Gemini models', () => {
  assert.equal(assertGeminiModelName('gemini-4-hydrogen', 'QUALITY_MODEL'), 'gemini-4-hydrogen');
  assert.equal(
    assertGeminiModelName('models/gemini-3.5-flash-lite', 'FAST_MODEL'),
    'models/gemini-3.5-flash-lite'
  );

  assert.throws(() => assertGeminiModelName('gpt-4o', 'QUALITY_MODEL'), ConfigError);
  assert.throws(() => assertGeminiModelName('claude-sonnet-4', 'FAST_MODEL'), ConfigError);
  assert.throws(() => assertGeminiModelName('', 'PLANNER_MODEL'), ConfigError);
});

test('loadEnvFile reads variables into target object without overwriting existing env values', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taskrouter-env-'));
  const envPath = path.join(tmpDir, '.env.test');
  fs.writeFileSync(
    envPath,
    [
      '# comment line',
      'GEMINI_API_KEY="test-key-from-file"',
      "FAST_MODEL='gemini-3.5-flash-lite'",
      'PORT=4123',
    ].join('\n')
  );

  try {
    const target = { PORT: '9999' };
    loadEnvFile(envPath, target);
    assert.equal(target.GEMINI_API_KEY, 'test-key-from-file');
    assert.equal(target.FAST_MODEL, 'gemini-3.5-flash-lite');
    assert.equal(target.PORT, '9999');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('validateGoal enforces non-empty, min length, max length, and sanitizes control chars', () => {
  assert.equal(validateGoal('  Build a study plan\u0000  '), 'Build a study plan');

  assert.throws(() => validateGoal(null), ValidationError);
  assert.throws(() => validateGoal('   '), ValidationError);
  assert.throws(() => validateGoal('hi'), ValidationError);
  assert.throws(() => validateGoal('a'.repeat(501), 500), ValidationError);
  assert.throws(() => validateGoal(' '.repeat(1200), 500), ValidationError);
});
