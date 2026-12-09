import { GoogleGenAI } from '@google/genai';

export class GeminiApiError extends Error {
  constructor(message, { status = null, isRateLimit = false, cause = null } = {}) {
    super(message);
    this.name = 'GeminiApiError';
    this.status = status;
    this.isRateLimit = isRateLimit;
    if (cause) {
      this.cause = cause;
    }
  }
}

/**
 * Extracts deduplicated web citations and search queries from Gemini grounding metadata.
 */
export function extractGroundingInfo(response) {
  const metadata = response?.candidates?.[0]?.groundingMetadata;
  if (!metadata) {
    return { searchQueries: [], sources: [] };
  }

  const searchQueries = Array.isArray(metadata.webSearchQueries)
    ? metadata.webSearchQueries.filter((q) => typeof q === 'string' && q.trim())
    : [];

  const seenUrls = new Set();
  const sources = [];
  const chunks = Array.isArray(metadata.groundingChunks) ? metadata.groundingChunks : [];

  for (const chunk of chunks) {
    const uri = chunk?.web?.uri;
    if (typeof uri !== 'string') {
      continue;
    }
    const trimmed = uri.trim();
    if (!/^https?:\/\//i.test(trimmed) || seenUrls.has(trimmed)) {
      continue;
    }
    seenUrls.add(trimmed);
    sources.push({
      title:
        typeof chunk.web.title === 'string' && chunk.web.title.trim()
          ? chunk.web.title.trim()
          : trimmed,
      url: trimmed,
    });
  }

  return { searchQueries, sources };
}

/**
 * Extracts generated text safely from a @google/genai response object.
 */
export function extractResponseText(response) {
  if (typeof response?.text === 'string') {
    return response.text;
  }
  const parts = response?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    return parts.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
  }
  return '';
}

export function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

function extractCleanErrorMessage(rawMessage) {
  if (typeof rawMessage !== 'string' || !rawMessage.trim()) {
    return 'Gemini API call failed.';
  }
  const trimmed = rawMessage.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const apiErr = parsed?.error || parsed;
      const msg = typeof apiErr?.message === 'string' ? apiErr.message.trim() : '';
      const statusText = typeof apiErr?.status === 'string' ? apiErr.status.trim() : '';
      const code = apiErr?.code ? `${apiErr.code} ` : '';
      if (msg) {
        return statusText ? `${code}${statusText}: ${msg}` : `${code}${msg}`;
      }
    } catch {
      // Keep original string if not valid JSON
    }
  }
  return trimmed;
}

export function normalizeGeminiError(error) {
  if (isAbortError(error)) {
    return error;
  }
  if (error instanceof GeminiApiError) {
    return error;
  }

  const rawStatus = error?.status ?? error?.statusCode ?? error?.response?.status ?? null;
  const status = typeof rawStatus === 'number' ? rawStatus : null;
  const rawMessage = typeof error?.message === 'string' && error.message ? error.message : 'Gemini API call failed.';
  const cleanMessage = extractCleanErrorMessage(rawMessage);
  const isRateLimit =
    status === 429 ||
    /rate.?limit|quota|resource_exhausted|too many requests|\b429\b/i.test(rawMessage);

  return new GeminiApiError(cleanMessage, { status, isRateLimit, cause: error });
}

/**
 * Creates a thin, testable Gemini client wrapper using @google/genai.
 */
export function createGeminiClient({ apiKey = '', sdkClient = null } = {}) {
  let client = sdkClient;

  function ensureClient() {
    if (client) {
      return client;
    }
    if (!apiKey || !apiKey.trim()) {
      throw new GeminiApiError(
        'GEMINI_API_KEY is not configured. Add it to your environment or .env file.',
        { status: 503 }
      );
    }
    client = new GoogleGenAI({ apiKey: apiKey.trim() });
    return client;
  }

  return {
    async generate({
      model,
      prompt,
      systemInstruction,
      responseMimeType,
      responseSchema,
      useGoogleSearch = false,
      abortSignal,
    }) {
      if (abortSignal?.aborted) {
        const abortErr = new Error('Operation aborted.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const ai = ensureClient();
      const config = {};

      if (systemInstruction) {
        config.systemInstruction = systemInstruction;
      }
      if (responseMimeType) {
        config.responseMimeType = responseMimeType;
      }
      if (responseSchema) {
        config.responseSchema = responseSchema;
      }
      if (useGoogleSearch) {
        config.tools = [{ googleSearch: {} }];
      }
      if (abortSignal) {
        config.abortSignal = abortSignal;
      }

      try {
        const response = await ai.models.generateContent({
          model,
          contents: prompt,
          config,
        });

        const text = extractResponseText(response).trim();
        if (!text) {
          throw new GeminiApiError(`Model "${model}" returned an empty response.`);
        }

        const grounding = extractGroundingInfo(response);
        return {
          text,
          searchQueries: grounding.searchQueries,
          sources: grounding.sources,
          raw: response,
        };
      } catch (error) {
        throw normalizeGeminiError(error);
      }
    },
  };
}
