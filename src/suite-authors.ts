import { FlowError } from './model.js';
import type { SuiteAuthor } from './suite.js';

export function cliAuthors(names: string[]): Record<string, SuiteAuthor> {
  throw new FlowError('CONFIG_ERROR', 'Unavailable coding agents: ' + names.join(', '));
}
