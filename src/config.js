import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_MODELS = Object.freeze({
  FAST_MODEL: 'gemini-3.5-flash-lite',
  QUALITY_MODEL: 'gemini-4-hydrogen',
  FALLBACK_MODEL: 'gemini-3.8-flash',
});

export const DEFAULT_MAX_GOAL_LENGTH = 500;
export const MIN_GOAL_LENGTH = 3;
export const DEFAULT_PORT = 3000;
export const DEFAULT_MAX_REPLANS = 2;
export const DEFAULT_RETRY_DELAY_MS = 400;

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

export class ValidationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = statusCode;
  }
}

/**
 * Loads key=value pairs from a .env file into targetEnv without overwriting
 * variables that are already set and without logging any secret values.
 */
export function loadEnvFile(envPath = path.resolve(process.cwd(), '.env'), targetEnv = process.env) {
  if (!fs.existsSync(envPath)) {
    return;
  }
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const cleanLine = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIndex = cleanLine.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = cleanLine.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }
    if (targetEnv[key] !== undefined && targetEnv[key] !== '') {
      continue;
    }
    let value = cleanLine.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    targetEnv[key] = value;
  }
}

/**
 * Validates that a configured model identifier belongs to the Gemini model family.
 */
export function assertGeminiModelName(modelName, envVarName) {
  if (typeof modelName !== 'string' || !modelName.trim()) {
    throw new ConfigError(`${envVarName} must be a non-empty Gemini model name.`);
  }
  const normalized = modelName.trim();
  if (!/^(?:models\/)?gemini-[a-z0-9._-]+$/i.test(normalized)) {
    throw new ConfigError(
      `Invalid ${envVarName}="${normalized}". Only Gemini models (e.g., gemini-3.5-flash-lite, gemini-4-hydrogen) are allowed.`
    );
  }
  return normalized;
}

function parsePositiveInt(raw, fallback, name) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new ConfigError(`${name} must be a positive integer.`);
  }
  return parsed;
}

function parseNonNegativeInt(raw, fallback, name) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new ConfigError(`${name} must be a non-negative integer.`);
  }
  return parsed;
}

/**
 * Reads application configuration from environment variables with sensible defaults.
 */
export function loadConfig(env = process.env) {
  const fastModel = assertGeminiModelName(
    env.FAST_MODEL?.trim() || DEFAULT_MODELS.FAST_MODEL,
    'FAST_MODEL'
  );
  const plannerModel = assertGeminiModelName(
    env.PLANNER_MODEL?.trim() || fastModel,
    'PLANNER_MODEL'
  );
  const qualityModel = assertGeminiModelName(
    env.QUALITY_MODEL?.trim() || DEFAULT_MODELS.QUALITY_MODEL,
    'QUALITY_MODEL'
  );
  const fallbackModel = assertGeminiModelName(
    env.FALLBACK_MODEL?.trim() || DEFAULT_MODELS.FALLBACK_MODEL,
    'FALLBACK_MODEL'
  );

  const maxGoalLength = parsePositiveInt(
    env.MAX_GOAL_LENGTH,
    DEFAULT_MAX_GOAL_LENGTH,
    'MAX_GOAL_LENGTH'
  );
  const port = parsePositiveInt(env.PORT, DEFAULT_PORT, 'PORT');
  const maxReplans = parseNonNegativeInt(env.MAX_REPLANS, DEFAULT_MAX_REPLANS, 'MAX_REPLANS');
  const retryDelayMs = parseNonNegativeInt(
    env.STEP_RETRY_DELAY_MS,
    DEFAULT_RETRY_DELAY_MS,
    'STEP_RETRY_DELAY_MS'
  );

  return {
    geminiApiKey: (env.GEMINI_API_KEY || '').trim(),
    models: {
      planner: plannerModel,
      fast: fastModel,
      quality: qualityModel,
      fallback: fallbackModel,
    },
    maxGoalLength,
    port,
    maxReplans,
    retryDelayMs,
  };
}

/**
 * Validates and normalizes the user's goal input.
 */
export function validateGoal(rawGoal, maxGoalLength = DEFAULT_MAX_GOAL_LENGTH) {
  if (typeof rawGoal !== 'string') {
    throw new ValidationError('Goal must be a text string.');
  }

  // Reject excessive raw payload padding before trimming.
  if (rawGoal.length > maxGoalLength * 2) {
    throw new ValidationError(
      `Goal input exceeds maximum allowed length of ${maxGoalLength} characters.`
    );
  }

  const sanitized = rawGoal.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();

  if (sanitized.length === 0) {
    throw new ValidationError('Please enter a goal before running the agent.');
  }

  if (sanitized.length < MIN_GOAL_LENGTH) {
    throw new ValidationError(`Goal must be at least ${MIN_GOAL_LENGTH} characters long.`);
  }

  if (sanitized.length > maxGoalLength) {
    throw new ValidationError(
      `Goal must be ${maxGoalLength} characters or fewer (received ${sanitized.length}).`
    );
  }

  return sanitized;
}
