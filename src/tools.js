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
}) {
  const systemInstruction = TOOL_SYSTEM_INSTRUCTIONS[step.tool] || TOOL_SYSTEM_INSTRUCTIONS.writer;
  const prompt = buildStepPrompt({ goal, step, priorResults });
  const useGoogleSearch = step.tool === 'search';

  const request = { model, systemInstruction, prompt, abortSignal };
  const canDegrade = (e) =>
    e?.isRateLimit === true ||
    e?.status === 429 ||
    /429|RESOURCE_EXHAUSTED|quota|empty response/i.test(String(e?.message || e));

  try {
    return await geminiClient.generate({ ...request, useGoogleSearch });
  } catch (err) {
    if (!useGoogleSearch || abortSignal?.aborted || !canDegrade(err)) throw err;
    // Live search failed (quota or empty answer): answer without grounding instead of failing the step.
    const result = await geminiClient.generate({ ...request, useGoogleSearch: false });
    const note = "Live search was unavailable, so this answer uses the model's own knowledge.";
    return {
      ...result,
      text: note + '\n\n' + result.text,
      degraded: true,
      degradedReason: note,
    };
  }
}
