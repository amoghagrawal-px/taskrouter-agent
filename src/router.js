export const VALID_TOOLS = Object.freeze(['search', 'writer', 'summarizer']);

export const TOOL_DESCRIPTIONS = Object.freeze({
  search: {
    label: 'Search',
    description: 'Uses Gemini with Google Search grounding to retrieve up-to-date facts and citations.',
    modelTier: 'fast',
  },
  writer: {
    label: 'Writer',
    description: 'Drafts polished, structured, high-quality prose, plans, or deliverables.',
    modelTier: 'quality',
  },
  summarizer: {
    label: 'Summarizer',
    description: 'Distills gathered material into concise takeaways, briefs, or executive summaries.',
    modelTier: 'fast',
  },
});

const TOOL_ALIASES = new Map([
  ['search', 'search'],
  ['web_search', 'search'],
  ['google_search', 'search'],
  ['research', 'search'],
  ['lookup', 'search'],
  ['writer', 'writer'],
  ['write', 'writer'],
  ['draft', 'writer'],
  ['compose', 'writer'],
  ['author', 'writer'],
  ['summarizer', 'summarizer'],
  ['summarize', 'summarizer'],
  ['summary', 'summarizer'],
  ['condense', 'summarizer'],
  ['distill', 'summarizer'],
]);

/**
 * Normalizes a tool identifier or alias into one of: search, writer, summarizer.
 * Returns null if the value cannot be recognized.
 */
export function normalizeToolName(rawTool) {
  if (typeof rawTool !== 'string') {
    return null;
  }
  const key = rawTool.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return TOOL_ALIASES.get(key) || null;
}

/**
 * Infers the best tool from a step's title and instruction when no explicit tool is given.
 */
export function inferToolFromStep(step) {
  const text = `${step?.title || ''} ${step?.instruction || ''}`.toLowerCase();

  if (
    /\b(summariz\w*|summary|tl;dr|tldr|distill|condense|synthesize|extract key|takeaways|brief)\b/.test(
      text
    )
  ) {
    return {
      tool: 'summarizer',
      reason: 'Inferred summarizer because the step focuses on condensing or extracting key points.',
    };
  }

  if (
    /\b(search|research|find|look up|lookup|latest|current|recent|verify|fact-check|news|sources|statistics|compare prices)\b/.test(
      text
    )
  ) {
    return {
      tool: 'search',
      reason: 'Inferred search because the step requires external facts or up-to-date information.',
    };
  }

  return {
    tool: 'writer',
    reason: 'Inferred writer because the step focuses on composing or structuring output content.',
  };
}

/**
 * Routes a step to one of the 3 allowed tools (search, writer, summarizer).
 */
export function routeTool(step) {
  const normalized = normalizeToolName(step?.tool);
  if (normalized) {
    const plannerReason =
      typeof step?.reason === 'string' && step.reason.trim()
        ? step.reason.trim()
        : typeof step?.toolReason === 'string' && step.toolReason.trim()
          ? step.toolReason.trim()
          : TOOL_DESCRIPTIONS[normalized].description;

    return {
      tool: normalized,
      toolReason: plannerReason,
      inferred: false,
    };
  }

  const inferred = inferToolFromStep(step);
  return {
    tool: inferred.tool,
    toolReason: inferred.reason,
    inferred: true,
  };
}

/**
 * Routes the planning step to PLANNER_MODEL (defaulting to FAST_MODEL).
 */
export function routePlannerModel(models) {
  const isCustomPlanner = models.planner !== models.fast;
  return {
    model: models.planner,
    modelTier: isCustomPlanner ? 'planner' : 'fast',
    modelReason: isCustomPlanner
      ? `Selected PLANNER_MODEL (${models.planner}) for structured multi-step planning.`
      : `Selected fast model (${models.planner}) for low-latency structured planning.`,
  };
}

/**
 * Picks the Gemini model for a step tool:
 * - FAST_MODEL for search and summarizer
 * - QUALITY_MODEL for writer
 */
export function routeModelForTool(tool, models) {
  if (tool === 'writer') {
    return {
      model: models.quality,
      modelTier: 'quality',
      modelReason: `Selected QUALITY_MODEL (${models.quality}) for high-quality writing and synthesis.`,
    };
  }

  if (tool === 'search') {
    return {
      model: models.fast,
      modelTier: 'fast',
      modelReason: `Selected FAST_MODEL (${models.fast}) for low-latency Google Search grounded retrieval.`,
    };
  }

  if (tool === 'summarizer') {
    return {
      model: models.fast,
      modelTier: 'fast',
      modelReason: `Selected FAST_MODEL (${models.fast}) for fast, concise summarization.`,
    };
  }

  throw new Error(`Unsupported tool "${tool}". Expected one of: ${VALID_TOOLS.join(', ')}.`);
}

/**
 * Computes full routing metadata (tool, model, and combined explanation) for a step.
 */
export function routeStep(step, models) {
  const { tool, toolReason, inferred } = routeTool(step);
  const { model, modelTier, modelReason } = routeModelForTool(tool, models);

  return {
    tool,
    toolReason,
    inferredTool: inferred,
    model,
    modelTier,
    modelReason,
    why: `Tool (${tool}): ${toolReason} Model (${model}): ${modelReason}`,
  };
}
