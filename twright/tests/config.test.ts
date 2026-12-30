import { describe, expect, it } from 'vitest';
import { configSchema } from '../src/model.js';

const target = { baseUrl: 'https://example.test' };

describe('execution configuration', () => {
  it('defaults the whole section and omitted fields to e2e and heal', () => {
    for (const execution of [undefined, {}, { defaultTimeoutMs: 1000 }]) {
      expect(configSchema.parse({ target, execution }).execution).toMatchObject({ runtime: 'e2e', mode: 'heal' });
    }
  });

  it('preserves explicit runtime and mode choices while defaulting the other field', () => {
    expect(configSchema.parse({ target, execution: { runtime: 'legacy' } }).execution).toMatchObject({
      runtime: 'legacy',
      mode: 'heal',
    });
    expect(configSchema.parse({ target, execution: { mode: 'strict' } }).execution).toMatchObject({
      runtime: 'e2e',
      mode: 'strict',
    });
  });
});

describe('model provider configuration', () => {
  it('defaults to OpenAI and resolves the model for every role', () => {
    expect(configSchema.parse({ target }).ai).toMatchObject({
      provider: 'openai',
      defaultModel: 'gpt-6-luna',
      compilerModel: 'gpt-6-luna',
      explorerModel: 'gpt-6-luna',
      judgeModel: 'gpt-6-luna',
    });
  });

  it('defaults Gemini to API key auth and Gemini 4 Hydrogen for every role', () => {
    expect(configSchema.parse({ target, ai: { provider: 'gemini' } }).ai).toMatchObject({
      provider: 'gemini',
      geminiAuth: 'api-key',
      defaultModel: 'gemini-4-hydrogen',
      compilerModel: 'gemini-4-hydrogen',
      explorerModel: 'gemini-4-hydrogen',
      judgeModel: 'gemini-4-hydrogen',
    });
  });

  it('accepts Gemini ADC and independent model overrides', () => {
    expect(
      configSchema.parse({
        target,
        ai: {
          provider: 'gemini',
          geminiAuth: 'adc',
          defaultModel: 'gemini-custom',
          compilerModel: 'gemini-compiler',
          explorerModel: 'gemini-explorer',
          judgeModel: 'gemini-judge',
        },
      }).ai,
    ).toMatchObject({
      geminiAuth: 'adc',
      defaultModel: 'gemini-custom',
      compilerModel: 'gemini-compiler',
      explorerModel: 'gemini-explorer',
      judgeModel: 'gemini-judge',
    });
  });
});
