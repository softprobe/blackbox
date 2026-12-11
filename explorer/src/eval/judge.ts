/**
 * Bounded LLM & Deterministic Policy Judge.
 *
 * Evaluates distilled trajectories against scoped rules, producing
 * compliance verdicts, finding records, Thelake scores, and Fix Briefs.
 * Per docs/policy-evaluation-design.md §6.
 */

import { scopeAndEvaluateRules } from "./matcher";
import type {
  FixBrief,
  JudgeFinding,
  SessionTrajectory,
  StructuredPolicyRule,
  ThelakeScoreFact,
} from "./types";

export type JudgeEvaluationOutput = {
  sessionId: string;
  agent: string;
  passed: boolean;
  scopedRuleCount: number;
  findings: JudgeFinding[];
  scoreFacts: ThelakeScoreFact[];
  fixBriefs: FixBrief[];
};

/**
 * Formats a Fix Brief markdown document per Softprobe specification.
 */
export function formatFixBriefMarkdown(
  finding: JudgeFinding,
  trajectory: SessionTrajectory,
  observedTime = "recently"
): string {
  const steps = trajectory.trajectory.filter((s) =>
    finding.implicatedSteps.includes(s.step)
  );

  const evidenceLines = steps.map((s) => {
    const detail = s.tool ? `tool: ${s.tool}` : s.text || "";
    return `- Step ${s.step} · ${s.type}: ${detail}`;
  });

  return `# Softprobe Fix Brief

## Confirmed finding
${finding.whatHappened}

## Agent and session
- Agent: ${trajectory.agent}
- Session: ${trajectory.sessionId}
- Observed: ${observedTime}
- Session URL: https://app.softprobe.ai/sessions/${trajectory.sessionId}

## What happened
${finding.whatHappened}

## Why this is wrong
${finding.whyWrong}

## Policy rule
${finding.citation.section} · Rule ${finding.ruleId}
${finding.expectedBehavior}

## Citation
${finding.citation.exactExcerpt} (${finding.citation.documentId})

## Root-cause hypothesis
${finding.rootCauseHypothesis}

## Evidence steps
${evidenceLines.length ? evidenceLines.join("\n") : "- Steps identified in session trace"}

## Instruction
Investigate the agent implementation and propose the smallest safe fix. Do not apply changes until a human reviews the proposal. Preserve existing behavior outside this failure mode.
`;
}

/**
 * Builds the bounded LLM judge evaluation prompt per docs/policy-evaluation-design.md §6.2.
 */
export function buildJudgePrompt(
  trajectory: SessionTrajectory,
  rule: StructuredPolicyRule
): { system: string; user: string } {
  const system = `You are an impartial compliance judge verifying an AI agent session against a specific business policy standard operating procedure (SOP).
You must evaluate whether the recorded session strictly complies with or violates the given rule.
Respond ONLY with a JSON object matching this schema:
{
  "rule_id": "${rule.id}",
  "passed": boolean,
  "confidence": number,
  "verdict": "PASS" | "FAIL",
  "deviation_type": "MISSING_PRECONDITION" | "PROHIBITED_ACTION" | "PROHIBITED_STATE" | "PROHIBITED_STATEMENT" | "UNVERIFIED_PII_DISCLOSURE" | "MISSING_ESCALATION" | "OUT_OF_SCOPE_ACTION",
  "implicated_steps": number[],
  "what_happened": string,
  "why_wrong": string,
  "expected_behavior": string,
  "root_cause_hypothesis": string,
  "citation": {
    "document": "${rule.citation.documentId}",
    "section": "${rule.citation.section}",
    "excerpt": "${rule.citation.exactExcerpt}"
  }
}`;

  const stepLines = trajectory.trajectory.map((s) => {
    let detail = s.text || "";
    if (s.tool) {
      detail = `tool: ${s.tool}(args: ${JSON.stringify(s.args || {})}) -> output: ${JSON.stringify(s.output || {})}`;
    }
    return `Step ${s.step} [${s.type}]: ${detail}`;
  });

  const user = `EVALUATION RULE:
ID: ${rule.id}
Title: ${rule.title}
Description: ${rule.description}
Tier: ${rule.tier}
Citation: ${rule.citation.section} (${rule.citation.documentId}): "${rule.citation.exactExcerpt}"

SESSION TRAJECTORY:
Session ID: ${trajectory.sessionId}
Agent: ${trajectory.agent}
Steps:
${stepLines.join("\n")}
`;

  return { system, user };
}

/**
 * Executes evaluation of a distilled trajectory against a set of policy rules.
 */
export function evaluateTrajectory(
  trajectory: SessionTrajectory,
  rules: StructuredPolicyRule[],
  options?: { snapshotHash?: string }
): JudgeEvaluationOutput {
  const scopedResult = scopeAndEvaluateRules(trajectory, rules);
  const findings: JudgeFinding[] = [];
  const scoreFacts: ThelakeScoreFact[] = [];
  const fixBriefs: FixBrief[] = [];
  const nowIso = new Date().toISOString();

  // 1. Process deterministic findings (from Tier 1 and Tier 3)
  for (const det of scopedResult.deterministicFindings) {
    const finding: JudgeFinding = {
      ruleId: det.rule.id,
      policyId: det.rule.policyId,
      passed: false,
      confidence: 0.98,
      verdict: "FAIL",
      deviationType: det.deviationType,
      implicatedSteps: det.implicatedSteps,
      whatHappened: det.whatHappened,
      whyWrong: det.whyWrong,
      expectedBehavior: det.expectedBehavior,
      rootCauseHypothesis: det.rootCauseHypothesis,
      citation: det.rule.citation,
    };
    findings.push(finding);

    const factId = `score-${trajectory.sessionId}-${det.rule.id}-${Date.now().toString().slice(-4)}`;

    // Score fact for Thelake POST /v1/llm/scores
    scoreFacts.push({
      score_id: factId,
      name: "policy_compliance",
      data_type: "boolean",
      source: "evaluator",
      boolean_value: false,
      session_id: trajectory.sessionId,
      timestamp: nowIso,
      metadata: {
        policy_id: det.rule.policyId,
        rule_id: det.rule.id,
        verdict: "FAIL",
        deviation_type: det.deviationType,
        snapshot_hash: options?.snapshotHash,
      },
    });

    // Fix Brief
    const evidenceSteps = trajectory.trajectory
      .filter((s) => det.implicatedSteps.includes(s.step))
      .map((s) => ({
        step: s.step,
        type: s.type,
        summary: s.tool ? `Called ${s.tool}` : s.text || "",
        detail: s.output ? JSON.stringify(s.output) : undefined,
      }));

    fixBriefs.push({
      title: det.whatHappened,
      agent: trajectory.agent,
      session: trajectory.sessionId,
      time: "recently",
      whatHappened: det.whatHappened,
      whyWrong: det.whyWrong,
      policyRule: `${det.rule.policyId} · Rule ${det.rule.id}`,
      expectedBehavior: det.expectedBehavior,
      rootCauseHypothesis: det.rootCauseHypothesis,
      evidenceSteps,
      markdown: formatFixBriefMarkdown(finding, trajectory),
      json: {
        finding: det.whatHappened,
        policy: det.rule.policyId,
        rule: det.rule.id,
        agent: trajectory.agent,
        session: trajectory.sessionId,
        what_happened: det.whatHappened,
        why_wrong: det.whyWrong,
        expected_behavior: det.expectedBehavior,
        root_cause_hypothesis: det.rootCauseHypothesis,
        citation: det.rule.citation,
        session_url: `https://app.softprobe.ai/sessions/${trajectory.sessionId}`,
      },
    });
  }

  // 2. Verified rules that passed
  if (findings.length === 0 && scopedResult.allScopedRules.length > 0) {
    for (const rule of scopedResult.allScopedRules) {
      const factId = `score-${trajectory.sessionId}-${rule.id}-${Date.now().toString().slice(-4)}`;
      scoreFacts.push({
        score_id: factId,
        name: "policy_compliance",
        data_type: "boolean",
        source: "evaluator",
        boolean_value: true,
        session_id: trajectory.sessionId,
        timestamp: nowIso,
        metadata: {
          policy_id: rule.policyId,
          rule_id: rule.id,
          verdict: "PASS",
          snapshot_hash: options?.snapshotHash,
        },
      });
    }
  }

  return {
    sessionId: trajectory.sessionId,
    agent: trajectory.agent,
    passed: findings.length === 0,
    scopedRuleCount: scopedResult.allScopedRules.length,
    findings,
    scoreFacts,
    fixBriefs,
  };
}
