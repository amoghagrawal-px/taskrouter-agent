import { Type } from '@google/genai';
import { VALID_TOOLS, normalizeToolName } from './router.js';

export class PlannerParseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PlannerParseError';
  }
}

export function buildPlanSchema({ minSteps = 3, maxSteps = 5 } = {}) {
  return {
    type: Type.OBJECT,
    description: `Structured execution plan containing ${minSteps} to ${maxSteps} sequential steps.`,
    properties: {
      steps: {
        type: Type.ARRAY,
        description: `Ordered list of ${minSteps} to ${maxSteps} steps to accomplish the goal.`,
        minItems: String(minSteps),
        maxItems: String(maxSteps),
        items: {
          type: Type.OBJECT,
          properties: {
            title: {
              type: Type.STRING,
              description: 'Short, clear step title (3-10 words).',
            },
            instruction: {
              type: Type.STRING,
              description: 'Concrete instruction telling the tool what to accomplish in this step.',
            },
            tool: {
              type: Type.STRING,
              format: 'enum',
              enum: [...VALID_TOOLS],
              description: 'Best tool for this step: search, writer, or summarizer.',
            },
            reason: {
              type: Type.STRING,
              description: 'Short explanation of why this tool is appropriate for this step.',
            },
          },
          required: ['title', 'instruction', 'tool', 'reason'],
        },
      },
    },
    required: ['steps'],
  };
}

function stripJsonCodeFences(rawText) {
  const trimmed = rawText.trim();
  const fencedMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fencedMatch ? fencedMatch[1].trim() : trimmed;
}

/**
 * Parses and validates structured JSON plan output from Gemini.
 */
export function parsePlanResponse(rawOutput, { minSteps = 3, maxSteps = 5 } = {}) {
  let parsed = rawOutput;

  if (typeof rawOutput === 'string') {
    const cleaned = stripJsonCodeFences(rawOutput);
    if (!cleaned) {
      throw new PlannerParseError('Planner returned an empty response.');
    }
    try {
      parsed = JSON.parse(cleaned);
    } catch (error) {
      throw new PlannerParseError(`Planner output is not valid JSON: ${error.message}`);
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PlannerParseError('Planner output must be a JSON object with a "steps" array.');
  }

  if (!Array.isArray(parsed.steps)) {
    throw new PlannerParseError('Planner JSON is missing a "steps" array.');
  }

  if (parsed.steps.length < minSteps || parsed.steps.length > maxSteps) {
    throw new PlannerParseError(
      `Planner must produce between ${minSteps} and ${maxSteps} steps (received ${parsed.steps.length}).`
    );
  }

  const normalizedSteps = parsed.steps.map((step, index) => {
    const stepNum = index + 1;
    if (!step || typeof step !== 'object') {
      throw new PlannerParseError(`Plan step ${stepNum} must be an object.`);
    }

    const title = typeof step.title === 'string' ? step.title.trim() : '';
    if (!title) {
      throw new PlannerParseError(`Plan step ${stepNum} is missing a non-empty "title".`);
    }

    const instruction = typeof step.instruction === 'string' ? step.instruction.trim() : '';
    if (!instruction) {
      throw new PlannerParseError(`Plan step ${stepNum} is missing a non-empty "instruction".`);
    }

    const normalizedTool = normalizeToolName(step.tool);
    if (!normalizedTool) {
      throw new PlannerParseError(
        `Plan step ${stepNum} has unsupported tool "${String(step.tool)}". Expected one of: ${VALID_TOOLS.join(', ')}.`
      );
    }

    const reason =
      typeof step.reason === 'string' && step.reason.trim()
        ? step.reason.trim()
        : `Selected ${normalizedTool} for "${title}".`;

    return {
      title,
      instruction,
      tool: normalizedTool,
      reason,
    };
  });

  return normalizedSteps;
}

const PLANNER_SYSTEM_INSTRUCTION = `You are TaskRouter Agent's Planner.
Break the user's goal into 3 to 5 clear, sequential steps and assign each step to exactly one tool:
- "search": for discovering current information, real-world facts, statistics, comparisons, or external references using Google Search grounding.
- "summarizer": for condensing, synthesizing, or extracting key takeaways from gathered context.
- "writer": for drafting polished deliverables (reports, guides, emails, plans, copy, or final structured answers).

Rules:
1. Produce 3 to 5 sequential steps where later steps build on earlier step outputs.
2. Output strictly valid JSON matching the requested schema.
3. Keep each step title concise and each instruction actionable.
4. Provide a brief "reason" explaining why the chosen tool fits that step.`;

/**
 * Generates an initial 3-5 step plan for a user goal using Gemini structured JSON output.
 */
export async function generatePlan({
  goal,
  geminiClient,
  model,
  minSteps = 3,
  maxSteps = 5,
  simplified = false,
  abortSignal,
}) {
  const prompt = simplified
    ? `Create a straightforward ${minSteps} to ${maxSteps} step plan to achieve this goal:\n\n${goal}\n\nKeep each step focused and reliable.`
    : `Create a ${minSteps} to ${maxSteps} step execution plan to accomplish this user goal:\n\n${goal}`;

  const result = await geminiClient.generate({
    model,
    systemInstruction: PLANNER_SYSTEM_INSTRUCTION,
    prompt,
    responseMimeType: 'application/json',
    responseSchema: buildPlanSchema({ minSteps, maxSteps }),
    abortSignal,
  });

  return parsePlanResponse(result.text, { minSteps, maxSteps });
}

/**
 * Generates a revised remaining plan after a step fails even after retry and fallback.
 */
export async function generateReplan({
  goal,
  completedSteps,
  failedStep,
  failureError,
  geminiClient,
  model,
  abortSignal,
}) {
  const completedSummary = completedSteps.length
    ? completedSteps
        .map(
          (step, idx) =>
            `Completed Step ${idx + 1} (${step.tool}): ${step.title}\nOutput excerpt: ${String(
              step.output || ''
            ).slice(0, 1200)}`
        )
        .join('\n\n')
    : 'None yet.';

  const prompt = `Original goal:
${goal}

Completed steps so far:
${completedSummary}

Failed step that could not complete even after retry and fallback:
- Title: ${failedStep.title}
- Tool: ${failedStep.tool}
- Instruction: ${failedStep.instruction}
- Failure reason: ${failureError}

Create 1 to 4 replacement remaining steps to still fulfill the original goal using the progress already made, avoiding the exact approach that failed (for example, if "search" failed due to quota or rate limits, switch to "writer" or "summarizer" instead of repeating "search").`;

  const result = await geminiClient.generate({
    model,
    systemInstruction: PLANNER_SYSTEM_INSTRUCTION,
    prompt,
    responseMimeType: 'application/json',
    responseSchema: buildPlanSchema({ minSteps: 1, maxSteps: 4 }),
    abortSignal,
  });

  return parsePlanResponse(result.text, { minSteps: 1, maxSteps: 4 });
}
