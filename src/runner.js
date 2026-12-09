import crypto from 'node:crypto';
import { isAbortError } from './geminiClient.js';
import { generatePlan, generateReplan } from './planner.js';
import { routePlannerModel, routeStep } from './router.js';
import { executeToolStep, DEGRADED_NOTE } from './tools.js';

export class ResilienceExhaustedError extends Error {
  constructor(message, { attemptLog = [], lastError = null } = {}) {
    super(message);
    this.name = 'ResilienceExhaustedError';
    this.attemptLog = attemptLog;
    this.lastError = lastError;
  }
}

function sleep(ms, abortSignal) {
  if (!ms || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      const err = new Error('Operation aborted.');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      const err = new Error('Operation aborted.');
      err.name = 'AbortError';
      reject(err);
    }
    abortSignal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Resilience policy:
 * 1. Try primary model
 * 2. If failed or rate-limited, retry once on primary model
 * 3. If still failing, fall back to FALLBACK_MODEL
 */
export async function executeWithRetryAndFallback({
  primaryModel,
  fallbackModel,
  retryDelayMs = 400,
  abortSignal,
  onStatusUpdate,
  invoke,
}) {
  const attemptLog = [];

  const phases = [
    { attempt: 1, phase: 'primary', model: primaryModel },
    { attempt: 2, phase: 'retry', model: primaryModel },
    { attempt: 3, phase: 'fallback', model: fallbackModel },
  ];

  let lastError = null;

  for (let i = 0; i < phases.length; i++) {
    const current = phases[i];

    if (current.phase === 'retry') {
      await sleep(retryDelayMs, abortSignal);
      onStatusUpdate?.({
        phase: 'retry',
        attempt: current.attempt,
        model: current.model,
        message: `Primary call failed (${lastError?.message || 'error'}). Retrying once with ${current.model}.`,
        attemptLog: [...attemptLog],
      });
    } else if (current.phase === 'fallback') {
      onStatusUpdate?.({
        phase: 'fallback',
        attempt: current.attempt,
        model: current.model,
        message: `Retry failed (${lastError?.message || 'error'}). Falling back to ${current.model}.`,
        attemptLog: [...attemptLog],
      });
    }

    try {
      const result = await invoke(current.model);
      attemptLog.push({
        attempt: current.attempt,
        phase: current.phase,
        model: current.model,
        success: true,
      });

      return {
        result,
        modelUsed: current.model,
        attempts: current.attempt,
        fallbackUsed: current.phase === 'fallback',
        attemptLog,
      };
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      lastError = error;
      attemptLog.push({
        attempt: current.attempt,
        phase: current.phase,
        model: current.model,
        success: false,
        isRateLimit: Boolean(error?.isRateLimit),
        error: error?.message || 'Unknown error',
      });
    }
  }

  throw new ResilienceExhaustedError(
    `All attempts failed (primary, retry, and fallback ${fallbackModel}): ${lastError?.message || 'Unknown error'}`,
    { attemptLog, lastError }
  );
}

function buildRoutedSteps(rawSteps, models, startIndex = 1, { isReplanned = false } = {}) {
  return rawSteps.map((rawStep, idx) => {
    const stepNumber = startIndex + idx;
    const routed = routeStep(rawStep, models);
    return {
      id: `step-${stepNumber}`,
      stepNumber,
      title: rawStep.title,
      instruction: rawStep.instruction,
      tool: routed.tool,
      toolReason: routed.toolReason,
      model: routed.model,
      modelTier: routed.modelTier,
      modelReason: routed.modelReason,
      why: routed.why,
      status: 'pending',
      attempts: 0,
      fallbackUsed: false,
      attemptLog: [],
      statusDetail: null,
      output: null,
      sources: [],
      searchQueries: [],
      error: null,
      durationMs: null,
      isReplanned,
    };
  });
}

function formatModelNotes(baseModelReason, execMeta, primaryModel) {
  if (!execMeta.fallbackUsed && execMeta.attempts === 1) {
    return baseModelReason;
  }
  const notes = [];
  if (execMeta.attempts >= 2) {
    notes.push(`Retried once on ${primaryModel}`);
  }
  if (execMeta.fallbackUsed) {
    notes.push(`Fell back to FALLBACK_MODEL (${execMeta.modelUsed}) after primary failure/rate limit`);
  }
  return `${baseModelReason} [${notes.join('; ')}.]`;
}

/**
 * Runs the full TaskRouter Agent pipeline for a validated goal and streams step updates.
 */
export async function runTaskRouter({
  goal,
  config,
  geminiClient,
  emit = () => {},
  abortSignal,
}) {
  const runId = crypto.randomUUID();
  const startedAt = Date.now();
  const plannerRoute = routePlannerModel(config.models);

  emit('run_started', {
    runId,
    goal,
    models: config.models,
    maxReplans: config.maxReplans,
  });

  emit('planning_started', {
    model: plannerRoute.model,
    modelTier: plannerRoute.modelTier,
    modelReason: plannerRoute.modelReason,
  });

  // 1. Plan into 3-5 structured JSON steps (with retry, fallback, and re-plan recovery if needed).
  let planExecution;
  let initialReplanUsed = false;

  try {
    planExecution = await executeWithRetryAndFallback({
      primaryModel: config.models.planner,
      fallbackModel: config.models.fallback,
      retryDelayMs: config.retryDelayMs,
      abortSignal,
      onStatusUpdate: (info) => emit('planning_status', info),
      invoke: (model) =>
        generatePlan({
          goal,
          geminiClient,
          model,
          minSteps: 3,
          maxSteps: 5,
          simplified: false,
          abortSignal,
        }),
    });
  } catch (planErr) {
    if (isAbortError(planErr)) {
      throw planErr;
    }

    if (config.maxReplans > 0) {
      initialReplanUsed = true;
      emit('planning_status', {
        phase: 'replan',
        model: config.models.fallback,
        message: 'Initial planning failed after fallback. Attempting simplified re-plan.',
      });
      try {
        const simplifiedSteps = await generatePlan({
          goal,
          geminiClient,
          model: config.models.fallback,
          minSteps: 3,
          maxSteps: 5,
          simplified: true,
          abortSignal,
        });
        planExecution = {
          result: simplifiedSteps,
          modelUsed: config.models.fallback,
          attempts: 4,
          fallbackUsed: true,
          attemptLog: [...(planErr.attemptLog || []), { attempt: 4, phase: 'replan', model: config.models.fallback, success: true }],
        };
      } catch (recoveryErr) {
        if (isAbortError(recoveryErr)) {
          throw recoveryErr;
        }
        const failurePayload = {
          runId,
          status: 'failed',
          error: `Planning failed: ${recoveryErr.message}`,
          steps: [],
          finalOutput: '',
          totalDurationMs: Date.now() - startedAt,
          replansUsed: 1,
        };
        emit('run_completed', failurePayload);
        return failurePayload;
      }
    } else {
      const failurePayload = {
        runId,
        status: 'failed',
        error: `Planning failed: ${planErr.message}`,
        steps: [],
        finalOutput: '',
        totalDurationMs: Date.now() - startedAt,
        replansUsed: 0,
      };
      emit('run_completed', failurePayload);
      return failurePayload;
    }
  }

  let steps = buildRoutedSteps(planExecution.result, config.models, 1);

  emit('plan_created', {
    runId,
    model: planExecution.modelUsed,
    modelReason: formatModelNotes(plannerRoute.modelReason, planExecution, config.models.planner),
    attempts: planExecution.attempts,
    fallbackUsed: planExecution.fallbackUsed,
    initialReplanUsed,
    attemptLog: planExecution.attemptLog,
    steps: steps.map((s) => ({ ...s })),
  });

  // 2. Execute steps sequentially, passing prior outputs forward.
  const completedResults = [];
  let replansUsed = initialReplanUsed ? 1 : 0;
  let idx = 0;

  while (idx < steps.length) {
    const step = steps[idx];
    if (step.status !== 'pending') {
      idx += 1;
      continue;
    }

    const stepStart = Date.now();
    const primaryModel = step.model;
    step.status = 'running';
    step.statusDetail = `Running ${step.tool} with ${primaryModel}...`;
    emit('step_updated', { ...step });

    try {
      const execMeta = await executeWithRetryAndFallback({
        primaryModel,
        fallbackModel: config.models.fallback,
        retryDelayMs: config.retryDelayMs,
        abortSignal,
        onStatusUpdate: (update) => {
          step.statusDetail = update.message;
          step.model = update.model;
          step.attemptLog = update.attemptLog;
          emit('step_updated', { ...step });
        },
        invoke: (modelToUse) =>
          executeToolStep({
            step,
            goal,
            priorResults: completedResults,
            geminiClient,
            model: modelToUse,
            abortSignal,
          }),
      });

      step.status = 'done';
      step.model = execMeta.modelUsed;
      step.modelReason = formatModelNotes(step.modelReason, execMeta, primaryModel);
      step.why = `Tool (${step.tool}): ${step.toolReason} Model (${step.model}): ${step.modelReason}`;
      step.attempts = execMeta.attempts;
      step.fallbackUsed = execMeta.fallbackUsed;
      step.attemptLog = execMeta.attemptLog;
      step.statusDetail = execMeta.fallbackUsed
        ? `Completed via fallback (${execMeta.modelUsed})`
        : execMeta.attempts > 1
          ? `Completed after retry (${execMeta.modelUsed})`
          : `Completed (${execMeta.modelUsed})`;
      step.output = execMeta.result.text;
      step.sources = execMeta.result.sources || [];
      step.searchQueries = execMeta.result.searchQueries || [];
      step.durationMs = Date.now() - stepStart;

      completedResults.push({
        id: step.id,
        stepNumber: step.stepNumber,
        title: step.title,
        tool: step.tool,
        output: step.output,
        sources: step.sources,
      });

      emit('step_updated', { ...step });
      idx += 1;
    } catch (stepErr) {
      if (isAbortError(stepErr)) {
        throw stepErr;
      }

      if (step.tool === 'search') {
        try {
          const degraded = await executeToolStep({
            step,
            goal,
            priorResults: completedResults,
            geminiClient,
            model: config.models.fallback,
            abortSignal,
            allowSearch: false,
          });
          step.status = 'done';
          step.degraded = true;
          step.model = config.models.fallback;
          step.attempts = stepErr.attemptLog?.length || 3;
          step.fallbackUsed = true;
          step.attemptLog = stepErr.attemptLog || [];
          step.statusDetail = 'Live search unavailable; answered without search';
          step.output = DEGRADED_NOTE + '\n\n' + degraded.text;
          step.sources = [];
          step.searchQueries = [];
          step.durationMs = Date.now() - stepStart;
          delete step.error;
          completedResults.push({
            id: step.id,
            stepNumber: step.stepNumber,
            title: step.title,
            tool: step.tool,
            output: step.output,
            sources: step.sources,
          });
          emit('step_updated', { ...step });
          idx += 1;
          continue;
        } catch (degradeErr) {
          if (isAbortError(degradeErr)) throw degradeErr;
        }
      }
      step.status = 'failed';
      step.error = stepErr.lastError?.message || stepErr.message;
      step.attempts = stepErr.attemptLog?.length || 3;
      step.fallbackUsed = Boolean(stepErr.attemptLog?.some((a) => a.phase === 'fallback'));
      step.attemptLog = stepErr.attemptLog || [];
      step.statusDetail = `Failed after primary, retry, and fallback (${config.models.fallback})`;
      step.durationMs = Date.now() - stepStart;

      emit('step_updated', { ...step });

      // 3. Re-plan remaining work if still failing and re-plan budget remains.
      if (replansUsed < config.maxReplans) {
        replansUsed += 1;
        emit('replan_started', {
          replanNumber: replansUsed,
          failedStepId: step.id,
          failedStepTitle: step.title,
          error: step.error,
          model: config.models.planner,
        });

        try {
          const replanExec = await executeWithRetryAndFallback({
            primaryModel: config.models.planner,
            fallbackModel: config.models.fallback,
            retryDelayMs: config.retryDelayMs,
            abortSignal,
            invoke: (model) =>
              generateReplan({
                goal,
                completedSteps: completedResults,
                failedStep: step,
                failureError: step.error,
                geminiClient,
                model,
                abortSignal,
              }),
          });

          const nextNumber = step.stepNumber + 1;
          const newSteps = buildRoutedSteps(replanExec.result, config.models, nextNumber, {
            isReplanned: true,
          });
          steps = [...steps.slice(0, idx + 1), ...newSteps];

          emit('replan_created', {
            replanNumber: replansUsed,
            failedStepId: step.id,
            reason: step.error,
            plannerModel: replanExec.modelUsed,
            newSteps: newSteps.map((s) => ({ ...s })),
            steps: steps.map((s) => ({ ...s })),
          });

          idx += 1;
          continue;
        } catch (replanErr) {
          if (isAbortError(replanErr)) {
            throw replanErr;
          }
          const failurePayload = {
            runId,
            status: 'failed',
            error: `Step "${step.title}" failed (${step.error}), and re-planning failed (${replanErr.message}).`,
            finalOutput: completedResults.at(-1)?.output || '',
            steps: steps.map((s) => ({ ...s })),
            totalDurationMs: Date.now() - startedAt,
            replansUsed,
          };
          emit('run_completed', failurePayload);
          return failurePayload;
        }
      }

      const failurePayload = {
        runId,
        status: 'failed',
        error: `Step "${step.title}" failed after retry, fallback, and ${replansUsed} re-plan(s): ${step.error}`,
        finalOutput: completedResults.at(-1)?.output || '',
        steps: steps.map((s) => ({ ...s })),
        totalDurationMs: Date.now() - startedAt,
        replansUsed,
      };
      emit('run_completed', failurePayload);
      return failurePayload;
    }
  }

  const finalPayload = {
    runId,
    status: 'done',
    finalOutput: completedResults.at(-1)?.output || '',
    steps: steps.map((s) => ({ ...s })),
    totalDurationMs: Date.now() - startedAt,
    replansUsed,
  };
  emit('run_completed', finalPayload);
  return finalPayload;
}
