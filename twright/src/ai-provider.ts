import { google } from '@ai-sdk/google';
import { createGoogleVertex } from '@ai-sdk/google-vertex';
import { openai } from '@ai-sdk/openai';
import type { Config } from './model.js';

type AIConfig = Config['ai'];

export function modelFor(ai: AIConfig, modelId: string) {
  switch (ai.provider) {
    case 'openai':
      return openai(modelId);
    case 'gemini':
      switch (ai.geminiAuth) {
        case 'api-key':
          return google(modelId);
        case 'adc':
          // An empty key disables the SDK's GOOGLE_VERTEX_API_KEY Express-mode fallback.
          return createGoogleVertex({ apiKey: '' })(modelId);
        default: {
          const exhaustive: never = ai.geminiAuth;
          return exhaustive;
        }
      }
    default: {
      const exhaustive: never = ai.provider;
      return exhaustive;
    }
  }
}

export function providerOptionsFor(ai: AIConfig) {
  return ai.provider === 'openai' ? { openai: { strictJsonSchema: false } } : undefined;
}
