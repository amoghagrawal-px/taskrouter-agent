import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GeminiApiError,
  createGeminiClient,
  extractGroundingInfo,
  normalizeGeminiError,
} from '../src/geminiClient.js';

test('extractGroundingInfo extracts search queries and deduplicates valid http/https sources', () => {
  const info = extractGroundingInfo({
    candidates: [
      {
        groundingMetadata: {
          webSearchQueries: ['gemini api grounding', ''],
          groundingChunks: [
            { web: { title: 'Google AI Docs', uri: 'https://ai.google.dev/docs' } },
            { web: { title: 'Duplicate URL', uri: 'https://ai.google.dev/docs' } },
            { web: { title: 'Bad scheme', uri: 'javascript:alert(1)' } },
            { web: { title: '', uri: 'http://example.com/ref' } },
          ],
        },
      },
    ],
  });

  assert.deepEqual(info.searchQueries, ['gemini api grounding']);
  assert.deepEqual(info.sources, [
    { title: 'Google AI Docs', url: 'https://ai.google.dev/docs' },
    { title: 'http://example.com/ref', url: 'http://example.com/ref' },
  ]);
});

test('normalizeGeminiError flags 429 and quota errors as rate limits', () => {
  const err429 = normalizeGeminiError({ status: 429, message: 'Too Many Requests' });
  assert.ok(err429 instanceof GeminiApiError);
  assert.equal(err429.status, 429);
  assert.equal(err429.isRateLimit, true);

  const errQuota = normalizeGeminiError(new Error('RESOURCE_EXHAUSTED: quota exceeded'));
  assert.equal(errQuota.isRateLimit, true);

  const errServer = normalizeGeminiError({ status: 500, message: 'Internal error' });
  assert.equal(errServer.isRateLimit, false);

  const errJson = normalizeGeminiError(
    new Error(
      JSON.stringify({
        error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded.' },
      })
    )
  );
  assert.equal(errJson.isRateLimit, true);
  assert.equal(errJson.message, '429 RESOURCE_EXHAUSTED: Quota exceeded.');
});

test('createGeminiClient passes googleSearch tool and extracts grounding metadata via mocked sdkClient', async () => {
  let capturedParams = null;
  const mockSdk = {
    models: {
      async generateContent(params) {
        capturedParams = params;
        return {
          text: 'Grounded facts about Gemini.',
          candidates: [
            {
              groundingMetadata: {
                webSearchQueries: ['Gemini 4 Hydrogen specs'],
                groundingChunks: [
                  { web: { title: 'Gemini Models', uri: 'https://ai.google.dev/gemini-api/docs/models' } },
                ],
              },
            },
          ],
        };
      },
    },
  };

  const client = createGeminiClient({ sdkClient: mockSdk });
  const result = await client.generate({
    model: 'gemini-3.5-flash-lite',
    prompt: 'Look up Gemini 4 Hydrogen',
    useGoogleSearch: true,
  });

  assert.equal(capturedParams.model, 'gemini-3.5-flash-lite');
  assert.deepEqual(capturedParams.config.tools, [{ googleSearch: {} }]);
  assert.equal(result.text, 'Grounded facts about Gemini.');
  assert.equal(result.sources.length, 1);
  assert.deepEqual(result.searchQueries, ['Gemini 4 Hydrogen specs']);
});
