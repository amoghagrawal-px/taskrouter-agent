const TOOL_SYSTEM_INSTRUCTIONS = Object.freeze({
  search: `You are TaskRouter Agent's Search tool using Google Search grounding.
Retrieve accurate, up-to-date facts, figures, and references to address the step instruction.
Present concrete findings clearly in structured sections or bullet points so downstream steps can build on them.`,

  summarizer: `You are TaskRouter Agent's Summarizer tool.
Synthesize and distill the provided context and prior step outputs into a concise, high-signal summary.
Focus on key takeaways, structured facts, and clear conclusions without inventing unsupported claims.`,

  writer: `You are TaskRouter Agent's Writer tool.
Produce a polished, well-structured, comprehensive response that directly fulfills the step instruction and incorporates all relevant context from previous steps.`,
});

/**
 * Formats sequential context from prior step outputs to pass forward into the next step.
 */
export function buildStepPrompt({ goal, step, priorResults = [] }) {
  const sections = [`User Goal:\n${goal}`];

  if (priorResults.length > 0) {
    const contextBlocks = priorResults.map((prev) => {
      const lines = [
        `--- Step ${prev.stepNumber}: ${prev.title} [tool: ${prev.tool}] ---`,
        prev.output,
      ];
      if (Array.isArray(prev.sources) && prev.sources.length > 0) {
        const sourceLines = prev.sources
          .slice(0, 8)
          .map((src) => `- ${src.title}: ${src.url}`)
          .join('\n');
        lines.push(`Verified Sources:\n${sourceLines}`);
      }
      return lines.join('\n');
    });

    sections.push(`Prior Step Results (passed forward sequentially):\n${contextBlocks.join('\n\n')}`);
  }

  sections.push(
    `Current Step (Step ${step.stepNumber}): ${step.title}\nTool Assigned: ${step.tool}\nInstruction:\n${step.instruction}`
  );

  return sections.join('\n\n');
}

/**
 * Executes a single routed step using the Gemini client and appropriate tool settings.
 */
export async function executeToolStep({
  step,
  goal,
  priorResults = [],
  geminiClient,
  model,
  abortSignal,
  allowSearch = true,
}) {
  const systemInstruction = TOOL_SYSTEM_INSTRUCTIONS[step.tool] || TOOL_SYSTEM_INSTRUCTIONS.writer;
  const prompt = buildStepPrompt({ goal, step, priorResults });
  const useGoogleSearch = allowSearch && step.tool === 'search';

  const request = { model, systemInstruction, prompt, abortSignal };

  if (!useGoogleSearch) {
    return geminiClient.generate({ ...request, useGoogleSearch: false });
  }
  return generateWithTimeout(geminiClient, { ...request, useGoogleSearch: true }, SEARCH_TIMEOUT_MS);
}

export const DEGRADED_NOTE = "Live search was unavailable, so this answer uses the model's own knowledge.";
const SEARCH_TIMEOUT_MS = 10000;

// Calls the model and cancels the request itself if it runs past `ms`.
async function generateWithTimeout(geminiClient, request, ms) {
  const parent = request.abortSignal;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (parent?.aborted) controller.abort();
  else parent?.addEventListener('abort', onParentAbort, { once: true });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);

  try {
    return await geminiClient.generate({ ...request, abortSignal: controller.signal });
  } catch (err) {
    if (timedOut && !parent?.aborted) throw new Error('Search timed out');
    throw err;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onParentAbort);
  }
}
