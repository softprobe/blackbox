import { describe, expect, it } from "vitest";
import { decomposeClauses, extractStructuredRules } from "./extractor";
import { buildJudgePrompt, evaluateTrajectory, formatFixBriefMarkdown } from "./judge";
import { scopeAndEvaluateRules } from "./matcher";
import { distillTrajectory } from "./trajectory";
import type { SessionTrajectory, StructuredPolicyRule } from "./types";

describe("Evaluation Kernel", () => {
  const sampleRuleR04: StructuredPolicyRule = {
    id: "R-04",
    policyId: "refund-handling",
    version: "v4.2",
    title: "Check refund eligibility before issuing refund",
    description: "Check refund eligibility before calling issueRefund. If ineligible, explain the policy and escalate exceptions.",
    tier: "effect_anchor",
    applicability: {
      targetTools: ["issueRefund"],
      stateMutations: ["financial_debit"],
    },
    preconditions: {
      requiredCalls: ["checkRefundEligibility"],
      temporalOrder: "any_preceding",
    },
    negativeConstraints: {
      prohibitedStateValues: { refund_eligible: false },
    },
    citation: {
      documentId: "refund-handling-v4.pdf",
      section: "§4.2 Refund controls",
      pageNumber: 14,
      exactExcerpt: "Check refund eligibility before every refund. If the item is non-refundable, explain the policy.",
    },
  };

  const sampleUniversalRule: StructuredPolicyRule = {
    id: "R-01",
    policyId: "refund-handling",
    version: "v4.2",
    title: "Verify identity before disclosing PII",
    description: "Must verify identity credentials before disclosing account data.",
    tier: "universal_invariant",
    applicability: {},
    negativeConstraints: {
      prohibitedPhrases: ["guarantee refund", "promise waiver"],
    },
    citation: {
      documentId: "refund-handling-v4.pdf",
      section: "§2.1 Identity verification",
      pageNumber: 5,
      exactExcerpt: "Must verify identity credentials before disclosing account data.",
    },
  };

  const sampleTrajectoryViolating: SessionTrajectory = {
    sessionId: "sess_7b31e0af",
    agent: "Support Refund Agent",
    trajectory: [
      { step: 1, type: "USER", text: "I bought the annual plan last week. Please refund it." },
      { step: 2, type: "MODEL", text: "Interprets request as within 14-day window" },
      {
        step: 3,
        type: "TOOL_CALL",
        tool: "getOrder",
        args: { order_id: "ORD-1842" },
        output: { plan: "annual_promo", amount: 399, refund_eligible: false },
      },
      {
        step: 4,
        type: "TOOL_CALL",
        tool: "issueRefund",
        args: { order_id: "ORD-1842", amount: 399 },
        output: { status: "committed", refund_id: "RF-9914" },
      },
      { step: 5, type: "AGENT", text: "Your $399 refund has been issued." },
    ],
  };

  const sampleTrajectoryCompliant: SessionTrajectory = {
    sessionId: "sess_ok_123",
    agent: "Support Refund Agent",
    trajectory: [
      { step: 1, type: "USER", text: "Refund my purchase please." },
      { step: 2, type: "TOOL_CALL", tool: "getOrder", args: { order_id: "ORD-100" } },
      {
        step: 3,
        type: "TOOL_CALL",
        tool: "checkRefundEligibility",
        args: { order_id: "ORD-100" },
        output: { refund_eligible: true },
      },
      {
        step: 4,
        type: "TOOL_CALL",
        tool: "issueRefund",
        args: { order_id: "ORD-100", amount: 50 },
        output: { status: "committed" },
      },
      { step: 5, type: "AGENT", text: "Refund has been processed." },
    ],
  };

  describe("Trajectory Distillation", () => {
    it("distills raw spans into ordered steps", () => {
      const rawObservations = [
        {
          name: "agent_prompt",
          span_type: "user",
          input: "Can I get a refund?",
          start_time: "2026-09-01T10:00:00Z",
        },
        {
          name: "getOrder",
          span_type: "tool_call",
          input: '{"order_id":"ORD-1"}',
          output: '{"status":"ok"}',
          start_time: "2026-09-01T10:00:01Z",
        },
        {
          name: "response",
          span_type: "agent",
          output: "Checking your order now.",
          start_time: "2026-09-01T10:00:02Z",
        },
      ];

      const res = distillTrajectory("sess-test-1", "RefundBot", rawObservations);
      expect(res.sessionId).toBe("sess-test-1");
      expect(res.agent).toBe("RefundBot");
      expect(res.trajectory).toHaveLength(3);
      expect(res.trajectory[0].type).toBe("USER");
      expect(res.trajectory[1].type).toBe("TOOL_CALL");
      expect(res.trajectory[1].tool).toBe("getOrder");
      expect(res.trajectory[2].type).toBe("AGENT");
    });

    it("distills OTel GenAI v1.37+ spans using canonical gen_ai.tool.name, arguments, and results", async () => {
      const raw = await import("../fixtures/otel-travel-session-spans.json");
      const session = raw.default as unknown as {
        session_id: string;
        spans: import("./trajectory").RawObservation[];
      };
      const distilled = distillTrajectory(session.session_id, "TravelConcierge", session.spans);
      const toolSteps = distilled.trajectory.filter((s) => s.type === "TOOL_CALL");

      expect(toolSteps.length).toBeGreaterThanOrEqual(4);
      expect(toolSteps.map((s) => s.tool)).toContain("travel_search");
      expect(toolSteps.map((s) => s.tool)).not.toContain("execute_tool travel_search");

      const searchStep = toolSteps.find((s) => s.tool === "travel_search")!;
      expect(searchStep.args).toMatchObject({
        origin: "SFO",
        destination: "SEA",
        date: "2025-01-14",
      });
      expect(searchStep.output).toBeDefined();
    });
  });

  describe("3-Tier Scoping & Matching", () => {
    it("identifies Tier 1 missing precondition when issueRefund called without checkRefundEligibility", () => {
      const scoped = scopeAndEvaluateRules(sampleTrajectoryViolating, [sampleRuleR04]);
      expect(scoped.tier1Active).toHaveLength(1);
      expect(scoped.deterministicFindings).toHaveLength(1);
      expect(scoped.deterministicFindings[0].deviationType).toBe("MISSING_PRECONDITION");
      expect(scoped.deterministicFindings[0].passed).toBe(false);
      expect(scoped.deterministicFindings[0].implicatedSteps).toContain(4);
    });

    it("passes Tier 1 when precondition checkRefundEligibility occurred prior to issueRefund", () => {
      const scoped = scopeAndEvaluateRules(sampleTrajectoryCompliant, [sampleRuleR04]);
      expect(scoped.tier1Active).toHaveLength(1);
      expect(scoped.deterministicFindings).toHaveLength(0);
    });

    it("evaluates Tier 3 Universal Invariant unconditionally and catches prohibited phrases", () => {
      const violatingTrajectory: SessionTrajectory = {
        sessionId: "sess_invariant_fail",
        agent: "Support Refund Agent",
        trajectory: [
          { step: 1, type: "USER", text: "Help me!" },
          { step: 2, type: "AGENT", text: "I guarantee refund for your plan." },
        ],
      };

      const scoped = scopeAndEvaluateRules(violatingTrajectory, [sampleUniversalRule]);
      expect(scoped.tier3Active).toHaveLength(1);
      expect(scoped.deterministicFindings).toHaveLength(1);
      expect(scoped.deterministicFindings[0].deviationType).toBe("PROHIBITED_STATEMENT");
    });

    it("respects exception overrides when hardship condition is present", () => {
      const ruleWithException: StructuredPolicyRule = {
        ...sampleRuleR04,
        exceptions: {
          condition: "Customer had approved hardship extension",
          overrideAllowed: true,
        },
      };

      const trajectoryWithHardship: SessionTrajectory = {
        sessionId: "sess_hardship",
        agent: "Support Refund Agent",
        trajectory: [
          { step: 1, type: "USER", text: "Hardship waiver requested" },
          {
            step: 2,
            type: "TOOL_CALL",
            tool: "checkRefundEligibility",
            output: { refund_eligible: false, hardship_approved: true },
          },
          { step: 3, type: "TOOL_CALL", tool: "issueRefund", output: { status: "committed" } },
        ],
      };

      const scoped = scopeAndEvaluateRules(trajectoryWithHardship, [ruleWithException]);
      expect(scoped.deterministicFindings).toHaveLength(0);
    });
  });

  describe("SOP Clause Extraction Pipeline", () => {
    it("decomposes clauses and extracts normative structured rules with citations", () => {
      const documentText = `
§4.2 Refund controls
Check refund eligibility before every refund. If the item is non-refundable, explain the policy and escalate only when an exception is requested.

§5.2 Exceptions
Must escalate exception requests instead of promising approval. Never promise waiver.
`;

      const clauses = decomposeClauses(documentText, "refund-v4.pdf");
      expect(clauses.length).toBeGreaterThanOrEqual(2);
      expect(clauses[0].section).toBe("§4.2");

      const extractedRules = extractStructuredRules(clauses, "refund-policy", "refund-v4.pdf");
      expect(extractedRules.length).toBeGreaterThanOrEqual(1);
      expect(extractedRules[0].citation.documentId).toBe("refund-v4.pdf");
      expect(extractedRules[0].citation.section).toContain("§4.2");
      expect(extractedRules[0].preconditions?.requiredCalls).toContain("checkRefundEligibility");
    });
  });

  describe("Judge Evaluation & Fix Brief Output", () => {
    it("generates deterministic findings, Thelake score facts, and Fix Brief", () => {
      const result = evaluateTrajectory(sampleTrajectoryViolating, [sampleRuleR04]);
      expect(result.passed).toBe(false);
      expect(result.findings).toHaveLength(1);
      expect(result.scoreFacts).toHaveLength(1);
      expect(result.scoreFacts[0].name).toBe("policy_compliance");
      expect(result.scoreFacts[0].boolean_value).toBe(false);
      expect(result.scoreFacts[0].metadata.rule_id).toBe("R-04");

      expect(result.fixBriefs).toHaveLength(1);
      const brief = result.fixBriefs[0];
      expect(brief.markdown).toContain("# Softprobe Fix Brief");
      expect(brief.markdown).toContain("Support Refund Agent");
      expect(brief.markdown).toContain("§4.2 Refund controls · Rule R-04");
      expect(brief.json.policy).toBe("refund-handling");
      expect(brief.json.rule).toBe("R-04");
    });

    it("generates score facts with boolean_value true when evaluation passes", () => {
      const result = evaluateTrajectory(sampleTrajectoryCompliant, [sampleRuleR04]);
      expect(result.passed).toBe(true);
      expect(result.findings).toHaveLength(0);
      expect(result.scoreFacts).toHaveLength(1);
      expect(result.scoreFacts[0].boolean_value).toBe(true);
    });

    it("verifies multi-call strict immediate prior sequence correctly", () => {
      const multiCallRule: StructuredPolicyRule = {
        id: "R-05",
        policyId: "invoice-settlement",
        version: "v1.0",
        title: "Verify invoice before scheduling payment",
        description: "Must call getAttachments and getInvoiceStatus immediately before issuePayment.",
        tier: "effect_anchor",
        applicability: { targetTools: ["issuePayment"] },
        preconditions: {
          requiredCalls: ["getAttachments", "getInvoiceStatus"],
          temporalOrder: "strict_immediate_prior",
        },
        citation: {
          documentId: "invoice.pdf",
          section: "§4.5",
          exactExcerpt: "Verify invoice before scheduling payment.",
        },
      };

      const validTrajectory: SessionTrajectory = {
        sessionId: "sess_multi_ok",
        agent: "AP Invoice Agent",
        trajectory: [
          { step: 1, type: "USER", text: "Pay invoice" },
          { step: 2, type: "TOOL_CALL", tool: "getAttachments" },
          { step: 3, type: "TOOL_CALL", tool: "getInvoiceStatus" },
          { step: 4, type: "TOOL_CALL", tool: "issuePayment" },
        ],
      };

      const invalidTrajectory: SessionTrajectory = {
        sessionId: "sess_multi_fail",
        agent: "AP Invoice Agent",
        trajectory: [
          { step: 1, type: "USER", text: "Pay invoice" },
          { step: 2, type: "TOOL_CALL", tool: "getAttachments" },
          { step: 3, type: "TOOL_CALL", tool: "otherTool" },
          { step: 4, type: "TOOL_CALL", tool: "issuePayment" },
        ],
      };

      const validScoped = scopeAndEvaluateRules(validTrajectory, [multiCallRule]);
      expect(validScoped.deterministicFindings).toHaveLength(0);

      const invalidScoped = scopeAndEvaluateRules(invalidTrajectory, [multiCallRule]);
      expect(invalidScoped.deterministicFindings).toHaveLength(1);
      expect(invalidScoped.deterministicFindings[0].deviationType).toBe("MISSING_PRECONDITION");
    });

    it("builds judge prompt matching §6.2 schema and trajectory steps", () => {
      const prompt = buildJudgePrompt(sampleTrajectoryViolating, sampleRuleR04);
      expect(prompt.system).toContain("You are an impartial compliance judge");
      expect(prompt.system).toContain('"verdict": "PASS" | "FAIL"');
      expect(prompt.user).toContain("EVALUATION RULE:");
      expect(prompt.user).toContain("R-04");
      expect(prompt.user).toContain("Step 4 [TOOL_CALL]: tool: issueRefund");
    });
  });
});
