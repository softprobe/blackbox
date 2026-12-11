/**
 * Policy Evaluation Type Definitions.
 *
 * Implements the itemized rule specification, distilled trajectory model,
 * and bounded judge finding schemas per docs/policy-evaluation-design.md.
 */

export type RuleTier = "universal_invariant" | "effect_anchor" | "semantic_promise";

export type RuleApplicability = {
  targetTools?: string[];
  targetApis?: string[];
  stateMutations?: string[];
  intents?: string[];
};

export type RulePreconditions = {
  requiredCalls: string[];
  temporalOrder: "strict_immediate_prior" | "any_preceding";
  requiredArguments?: Record<string, unknown>;
  requiredOutputs?: Record<string, unknown>;
};

export type RuleNegativeConstraints = {
  prohibitedActions?: string[];
  prohibitedStateValues?: Record<string, unknown>;
  prohibitedPhrases?: string[];
};

export type RuleExceptions = {
  condition: string;
  overrideAllowed: boolean;
};

export type RuleCitation = {
  documentId: string;
  section: string;
  pageNumber?: number;
  exactExcerpt: string;
};

export type StructuredPolicyRule = {
  id: string;
  policyId: string;
  version: string;
  title: string;
  description: string;
  tier: RuleTier;
  applicability: RuleApplicability;
  preconditions?: RulePreconditions;
  negativeConstraints?: RuleNegativeConstraints;
  exceptions?: RuleExceptions;
  citation: RuleCitation;
  origin?: string;
  status?: "draft" | "active" | "archived";
  /** Compatibility fields for Explorer table display */
  text?: string;
  source?: string;
  findings?: number;
};

export type PolicySource = {
  id: string;
  policyId: string;
  name: string;
  type: string;
  uploadedBy?: string;
  uploadedAt?: string;
  size?: number;
  status?: string;
  excerpt?: string;
  rawText?: string;
};

export type PolicyRecommendation = {
  id: string;
  policyId: string;
  text: string;
  citation: string;
  origin: string;
  status?: "pending" | "approved" | "dismissed";
  ruleDraft?: StructuredPolicyRule;
  approvedRuleId?: string;
};

export type PolicyRecord = {
  id: string;
  name: string;
  description?: string;
  version?: string;
  agents: string[];
  updated: string;
  status?: "draft" | "active" | "archived";
  snapshotHash?: string;
  source?: PolicySource | null;
  sources: PolicySource[];
  rules: StructuredPolicyRule[];
  recommendations: PolicyRecommendation[];
};

export type TrajectoryStepType = "USER" | "MODEL" | "TOOL_CALL" | "AGENT";

export type TrajectoryStep = {
  step: number;
  type: TrajectoryStepType;
  text?: string;
  tool?: string;
  args?: Record<string, unknown>;
  output?: Record<string, unknown> | string;
  sub?: string;
  timestamp?: string;
};

export type SessionTrajectory = {
  sessionId: string;
  agent: string;
  trajectory: TrajectoryStep[];
};

export type DeviationType =
  | "MISSING_PRECONDITION"
  | "PROHIBITED_ACTION"
  | "PROHIBITED_STATE"
  | "PROHIBITED_STATEMENT"
  | "UNVERIFIED_PII_DISCLOSURE"
  | "MISSING_ESCALATION"
  | "OUT_OF_SCOPE_ACTION";

export type JudgeVerdict = "PASS" | "FAIL" | "ERROR";

export type JudgeFinding = {
  ruleId: string;
  policyId: string;
  passed: boolean;
  confidence: number;
  verdict: JudgeVerdict;
  deviationType?: DeviationType;
  implicatedSteps: number[];
  whatHappened: string;
  whyWrong: string;
  expectedBehavior: string;
  rootCauseHypothesis: string;
  citation: RuleCitation;
};

export type ThelakeScoreFact = {
  score_id: string;
  name: "policy_compliance";
  data_type: "boolean";
  source: "evaluator";
  boolean_value: boolean;
  session_id: string;
  timestamp: string;
  metadata: {
    policy_id: string;
    rule_id: string;
    finding_id?: string;
    verdict: string;
    deviation_type?: string;
    snapshot_hash?: string;
  };
};

export type FixBrief = {
  title: string;
  agent: string;
  session: string;
  time: string;
  whatHappened: string;
  whyWrong: string;
  policyRule: string;
  expectedBehavior: string;
  rootCauseHypothesis: string;
  evidenceSteps: Array<{
    step: number;
    type: string;
    summary: string;
    detail?: string;
  }>;
  markdown: string;
  json: Record<string, unknown>;
};

export type SOPClause = {
  section: string;
  title: string;
  pageNumber?: number;
  text: string;
  normativeKeywords: string[];
};
