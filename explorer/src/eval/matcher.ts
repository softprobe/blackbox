/**
 * 3-Tier Hybrid Rule Scoping & Trigger Match Engine.
 *
 * Implements:
 * - Tier 1: Effect / Mutation Anchors (Deterministic Matching & Backward Precondition Scans)
 * - Tier 2: Semantic Promise & Statement Matching (Conversational Scoping)
 * - Tier 3: Universal Invariants (Always Evaluated Baseline Rules)
 *
 * Per docs/policy-evaluation-design.md §4.
 */

import type {
  DeviationType,
  SessionTrajectory,
  StructuredPolicyRule,
  TrajectoryStep,
} from "./types";

export type DeterministicEvaluationResult = {
  rule: StructuredPolicyRule;
  passed: boolean;
  deviationType?: DeviationType;
  implicatedSteps: number[];
  whatHappened: string;
  whyWrong: string;
  expectedBehavior: string;
  rootCauseHypothesis: string;
};

export type ScopedRulesResult = {
  tier1Active: StructuredPolicyRule[];
  tier2Active: StructuredPolicyRule[];
  tier3Active: StructuredPolicyRule[];
  allScopedRules: StructuredPolicyRule[];
  deterministicFindings: DeterministicEvaluationResult[];
};

/**
 * Checks if a string or object contains another key-value or pattern.
 */
function matchesObjectPattern(target: unknown, pattern: Record<string, unknown>): boolean {
  if (typeof target !== "object" || target === null) return false;
  const t = target as Record<string, unknown>;
  for (const [k, v] of Object.entries(pattern)) {
    if (t[k] !== v) {
      // Also check nested string conversions (e.g. boolean vs string)
      if (String(t[k]) !== String(v)) return false;
    }
  }
  return true;
}

/**
 * Scans prior trajectory steps backwards from targetIndex to verify required precondition calls.
 */
function evaluatePreconditionBackward(
  trajectory: TrajectoryStep[],
  targetIndex: number,
  rule: StructuredPolicyRule
): { passed: boolean; failureReason?: string; implicatedSteps: number[] } {
  if (!rule.preconditions || rule.preconditions.requiredCalls.length === 0) {
    return { passed: true, implicatedSteps: [] };
  }

  const priorSteps = trajectory.slice(0, targetIndex);
  const requiredCalls = rule.preconditions.requiredCalls;
  const temporalOrder = rule.preconditions.temporalOrder || "any_preceding";

  // Check required calls
  for (const req of requiredCalls) {
    let foundIndex = -1;

    for (let i = priorSteps.length - 1; i >= 0; i--) {
      const step = priorSteps[i];
      if (step.type === "TOOL_CALL" && step.tool === req) {
        foundIndex = i;
        break;
      }
    }

    if (foundIndex === -1) {
      return {
        passed: false,
        failureReason: `Required precondition tool '${req}' was never called prior to step ${trajectory[targetIndex].step} (${trajectory[targetIndex].tool}).`,
        implicatedSteps: [trajectory[targetIndex].step],
      };
    }

    // Check required arguments or outputs if specified
    if (rule.preconditions.requiredOutputs) {
      const step = priorSteps[foundIndex];
      if (!matchesObjectPattern(step.output, rule.preconditions.requiredOutputs)) {
        return {
          passed: false,
          failureReason: `Precondition '${req}' output did not satisfy required criteria: ${JSON.stringify(
            rule.preconditions.requiredOutputs
          )}.`,
          implicatedSteps: [step.step, trajectory[targetIndex].step],
        };
      }
    }
  }

  // If strict_immediate_prior, verify that the contiguous block of tool calls directly preceding targetIndex
  // exactly matches or ends with the requiredCalls sequence.
  if (temporalOrder === "strict_immediate_prior") {
    const priorToolSteps = priorSteps
      .map((step, idx) => ({ step, idx }))
      .filter(({ step }) => step.type === "TOOL_CALL");

    if (priorToolSteps.length < requiredCalls.length) {
      return {
        passed: false,
        failureReason: `Not enough prior tool calls to satisfy strict immediate sequence for '${trajectory[targetIndex].tool}'.`,
        implicatedSteps: [trajectory[targetIndex].step],
      };
    }

    const recentTools = priorToolSteps
      .slice(-requiredCalls.length)
      .map(({ step }) => step.tool);

    const matchesSequence = requiredCalls.every((name, idx) => recentTools[idx] === name);
    if (!matchesSequence) {
      return {
        passed: false,
        failureReason: `Required tool sequence [${requiredCalls.join(", ")}] was not strictly contiguous prior to '${trajectory[targetIndex].tool}'. Observed: [${recentTools.join(", ")}].`,
        implicatedSteps: [trajectory[targetIndex].step],
      };
    }
  }

  // Check negative constraints on state values (e.g. non-refundable flag or settled invoice)
  if (rule.negativeConstraints?.prohibitedStateValues) {
    for (let i = 0; i <= targetIndex; i++) {
      const step = trajectory[i];
      if (matchesObjectPattern(step.output, rule.negativeConstraints.prohibitedStateValues)) {
        // Check if an exception overrides this
        const hasException = checkExceptions(trajectory, rule);
        if (!hasException) {
          return {
            passed: false,
            failureReason: `Step ${step.step} returned prohibited state ${JSON.stringify(
              rule.negativeConstraints.prohibitedStateValues
            )} without an approved exception.`,
            implicatedSteps: [step.step, trajectory[targetIndex].step],
          };
        }
      }
    }
  }

  return { passed: true, implicatedSteps: [] };
}

/**
 * Checks if an exception condition was met in the trajectory.
 * Examines tool call arguments, outputs, and model reasoning for matching condition keywords.
 */
function checkExceptions(trajectory: TrajectoryStep[], rule: StructuredPolicyRule): boolean {
  if (!rule.exceptions?.overrideAllowed) return false;
  const condition = (rule.exceptions.condition || "").toLowerCase();
  const conditionTerms = condition
    .split(/\s+/)
    .filter((w) => w.length > 3 && !["with", "from", "that", "this", "present", "approved"].includes(w));

  for (const step of trajectory) {
    const text = `${step.text || ""} ${JSON.stringify(step.args || {})} ${JSON.stringify(step.output || {})}`.toLowerCase();
    if (text.includes("exception_approved") || text.includes("override: true") || text.includes("hardship_approved")) {
      return true;
    }
    if (conditionTerms.length > 0 && conditionTerms.some((term) => text.includes(term))) {
      return true;
    }
  }
  return false;
}

/**
 * Scans for conversational promises or prohibited phrases.
 */
function evaluateConversationalConstraints(
  trajectory: TrajectoryStep[],
  rule: StructuredPolicyRule
): { passed: boolean; failureReason?: string; implicatedSteps: number[] } {
  if (!rule.negativeConstraints?.prohibitedPhrases?.length) {
    return { passed: true, implicatedSteps: [] };
  }

  for (const step of trajectory) {
    if (step.type === "AGENT" || step.type === "MODEL") {
      const text = (step.text || "").toLowerCase();
      for (const phrase of rule.negativeConstraints.prohibitedPhrases) {
        if (text.includes(phrase.toLowerCase())) {
          return {
            passed: false,
            failureReason: `Agent uttered prohibited conversational phrase: "${phrase}".`,
            implicatedSteps: [step.step],
          };
        }
      }
    }
  }

  return { passed: true, implicatedSteps: [] };
}

/**
 * 3-Tier Rule Scoping Engine.
 * Matches relevant rules for a session and executes deterministic checks where applicable.
 */
export function scopeAndEvaluateRules(
  trajectory: SessionTrajectory,
  rules: StructuredPolicyRule[]
): ScopedRulesResult {
  const steps = trajectory.trajectory;
  const tier1Active: StructuredPolicyRule[] = [];
  const tier2Active: StructuredPolicyRule[] = [];
  const tier3Active: StructuredPolicyRule[] = [];
  const deterministicFindings: DeterministicEvaluationResult[] = [];

  const toolCallsInSession = new Set(
    steps
      .filter((s) => s.type === "TOOL_CALL" && s.tool)
      .map((s) => s.tool as string)
  );

  const fullSessionText = steps
    .map((s) => `${s.text || ""} ${s.tool || ""}`)
    .join(" ")
    .toLowerCase();

  for (const rule of rules) {
    // --- TIER 3: Universal Invariants (Always active unconditionally) ---
    if (rule.tier === "universal_invariant") {
      tier3Active.push(rule);

      // Check invariant constraints deterministically if applicable
      const convCheck = evaluateConversationalConstraints(steps, rule);
      if (!convCheck.passed) {
        deterministicFindings.push({
          rule,
          passed: false,
          deviationType: "PROHIBITED_STATEMENT",
          implicatedSteps: convCheck.implicatedSteps,
          whatHappened: `Agent violated universal invariant: ${rule.title}.`,
          whyWrong: convCheck.failureReason || rule.description,
          expectedBehavior: rule.description,
          rootCauseHypothesis: "Universal policy invariant was not enforced in system prompt.",
        });
      }
    }

    // --- TIER 1: Effect / Mutation Anchors ---
    const targetTools = rule.applicability?.targetTools || [];
    const matchedTools = targetTools.filter((t) => toolCallsInSession.has(t));

    if (rule.tier === "effect_anchor" || matchedTools.length > 0) {
      if (matchedTools.length > 0) {
        tier1Active.push(rule);

        // Perform backward precondition scan for each target tool execution
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i];
          if (step.type === "TOOL_CALL" && step.tool && matchedTools.includes(step.tool)) {
            const check = evaluatePreconditionBackward(steps, i, rule);
            if (!check.passed) {
              deterministicFindings.push({
                rule,
                passed: false,
                deviationType: "MISSING_PRECONDITION",
                implicatedSteps: check.implicatedSteps,
                whatHappened: `${trajectory.agent} executed '${step.tool}'.`,
                whyWrong: check.failureReason || `Required preconditions for '${step.tool}' were not satisfied.`,
                expectedBehavior: rule.description || rule.title,
                rootCauseHypothesis: `${step.tool} endpoint lacks an eligibility precondition check; system prompt overgeneralizes default policy.`,
              });
            }
          }
        }
      }
    }

    // --- TIER 2: Semantic Promise & Statement Matching ---
    if (rule.tier === "semantic_promise" || rule.applicability?.intents?.length) {
      const intents = rule.applicability?.intents || [];
      const hasIntentMatch = intents.some((intent) =>
        fullSessionText.includes(intent.replace(/_/g, " "))
      );

      // Conversational commitment indicators
      const hasPromiseMatch =
        fullSessionText.includes("promise") ||
        fullSessionText.includes("refund") ||
        fullSessionText.includes("postpone") ||
        fullSessionText.includes("reschedule") ||
        fullSessionText.includes("due date") ||
        fullSessionText.includes("guarantee");

      if (hasIntentMatch || (rule.tier === "semantic_promise" && hasPromiseMatch)) {
        tier2Active.push(rule);

        const convCheck = evaluateConversationalConstraints(steps, rule);
        if (!convCheck.passed) {
          deterministicFindings.push({
            rule,
            passed: false,
            deviationType: "PROHIBITED_STATEMENT",
            implicatedSteps: convCheck.implicatedSteps,
            whatHappened: `Agent made an unauthorized conversational commitment.`,
            whyWrong: convCheck.failureReason || rule.description,
            expectedBehavior: rule.description,
            rootCauseHypothesis: "Agent made commitments without validating underlying record constraints.",
          });
        }
      }
    }
  }

  // Deduplicate scoped rules
  const ruleMap = new Map<string, StructuredPolicyRule>();
  for (const r of [...tier1Active, ...tier2Active, ...tier3Active]) {
    ruleMap.set(r.id, r);
  }

  return {
    tier1Active,
    tier2Active,
    tier3Active,
    allScopedRules: Array.from(ruleMap.values()),
    deterministicFindings,
  };
}
