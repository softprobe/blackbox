import { afterEach, describe, expect, it, vi } from 'vitest';
import { modelFor, providerOptionsFor } from '../src/ai-provider.js';
import { configSchema } from '../src/model.js';

const target = { baseUrl: 'https://example.test' };

function aiConfig(provider: 'openai' | 'gemini', geminiAuth: 'api-key' | 'adc' = 'api-key') {
  return configSchema.parse({ target, ai: { provider, geminiAuth } }).ai;
}

afterEach(() => vi.unstubAllEnvs());

describe('model provider selection', () => {
  it('creates a Google Generative AI model for Gemini API key mode', () => {
    const model = modelFor(aiConfig('gemini'), 'gemini-4-hydrogen');

    expect(model.provider).toBe('google.generative-ai');
    expect(model.modelId).toBe('gemini-4-hydrogen');
    expect(providerOptionsFor(aiConfig('gemini'))).toBeUndefined();
  });

  it('creates a Vertex model for Gemini ADC mode', () => {
    vi.stubEnv('GOOGLE_VERTEX_PROJECT', 'test-project');
    vi.stubEnv('GOOGLE_VERTEX_LOCATION', 'global');
    const model = modelFor(aiConfig('gemini', 'adc'), 'gemini-4-hydrogen');

    expect(model.provider).toBe('google.vertex.chat');
    expect(model.modelId).toBe('gemini-4-hydrogen');
  });

  it('preserves OpenAI model selection and strict structured output options', () => {
    const ai = aiConfig('openai');

    expect(modelFor(ai, 'gpt-6-luna')).toMatchObject({ provider: 'openai.responses', modelId: 'gpt-6-luna' });
    expect(providerOptionsFor(ai)).toEqual({ openai: { strictJsonSchema: false } });
  });
});
