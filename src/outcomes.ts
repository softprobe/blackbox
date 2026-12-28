import type { Page } from 'playwright';
import { z } from 'zod';
import type { FlowContext, FlowStep } from './lifecycle.js';
import { FlowError } from './model.js';

export const proofItem = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  outcomes: z.array(z.int().positive()),
  description: z.string().trim().min(1),
  afterStep: z.int().positive().optional(),
});

const text = z.string().trim().min(1);
export const assertionSchema = z.union([
  z.strictObject({ visible: text, selector: text.optional() }),
  z.strictObject({ check: text, args: z.json().optional() }),
]);
type Assertion = z.infer<typeof assertionSchema>;

export function parseAssertion(outcome: string): Assertion | undefined {
  const match = outcome.match(/\x60\s*(\{.*?\})\s*\x60\s*$/s);
  if (match) {
    try {
      return assertionSchema.parse(JSON.parse(match[1]!));
    } catch {}
  }
  if (/\x60\s*\{|\{\s*"(visible|check|selector)"\s*:/.test(outcome))
    throw new FlowError(
      'MARKDOWN_LINT_ERROR',
      'End each outcome with one valid inline JSON assertion using visible or check.',
    );
}

export function validateOutcomes(outcomes: string[]) {
  const checks = outcomes.map(parseAssertion);
  if (checks.some(Boolean) && !checks.every(Boolean))
    throw new FlowError('MARKDOWN_LINT_ERROR', 'Add an independent assertion to every Expected Outcome item.');
  return checks;
}

export type OutcomeResult = {
  status: 'passed' | 'failed' | 'unreviewed' | 'inconclusive';
  findings?: string[];
  expected: Assertion | null;
  observed?: string;
  error?: string;
};

type Observation = FlowContext & { page: Page; runDir: string; source: string; signal: AbortSignal };
const observationSchema = z.union([
  text,
  z.strictObject({ observed: text, findings: z.array(text).optional() }),
  z.strictObject({ inconclusive: text }),
]);
type CheckObservation = z.infer<typeof observationSchema>;
type Evidence = CheckObservation | Promise<CheckObservation>;
export type OutcomeInput = Observation & { id: string; args: unknown; observations: unknown };
export type OutcomeChecks = Record<string, (input: OutcomeInput) => Evidence>;
export type OutcomeOptions = {
  verifierHash?: string;
  checks?: OutcomeChecks;
  observe?: (input: Observation) => unknown;
  afterStep?: (input: Observation & { step: FlowStep; observations: unknown }) => void | Promise<void>;
};

function normalize(value: string) {
  return value.replace(/\s+/g, ' ').trim();
}

export async function assess(
  assertion: Assertion,
  input: Omit<OutcomeInput, 'args'>,
  checks?: OutcomeChecks,
): Promise<OutcomeResult> {
  const expected = structuredClone(assertion);
  let observed: string | undefined;
  try {
    input.signal.throwIfAborted();
    if ('visible' in expected) {
      const selector = expected.selector;
      const locator = selector
        ? input.page.locator('css=' + selector)
        : input.page.getByText(expected.visible, { exact: true });
      const target = locator.filter({ visible: true });
      const labels = (
        await target.evaluateAll((nodes) =>
          nodes
            .filter((node) => node.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
            .map((node) => (node as HTMLElement).innerText || ''),
        )
      ).map(normalize);
      const match = labels.find((value) => value === normalize(expected.visible));
      if (!match) {
        observed =
          labels.join(' | ').slice(0, 350) ||
          (!selector && normalize(await input.page.locator('body').innerText({ timeout: 1000 })).slice(0, 350)) ||
          'No visible text';
        throw new Error(
          'Expected visible ' +
            JSON.stringify(expected.visible) +
            (selector ? ' in ' + selector : '') +
            '. Observed ' +
            observed,
        );
      }
      observed = match;
    } else {
      const check = checks && Object.hasOwn(checks, expected.check) ? checks[expected.check] : undefined;
      if (typeof check !== 'function')
        return {
          status: 'inconclusive',
          expected,
          error:
            'Missing trusted outcome check ' + expected.check + '. Supply --checks or register checks with the host.',
        };
      const evidence = observationSchema.safeParse(await check({ ...input, args: structuredClone(expected.args) }));
      if (!evidence.success)
        return { status: 'inconclusive', expected, error: expected.check + ' did not return an observation.' };
      const value = evidence.data;
      if (typeof value === 'string') observed = value;
      else if ('inconclusive' in value) return { status: 'inconclusive', expected, error: value.inconclusive };
      else return { expected, status: 'passed', ...value };
    }
    return { expected, status: 'passed', observed };
  } catch (error) {
    return { expected, status: 'failed', observed, error: error instanceof Error ? error.message : String(error) };
  }
}
