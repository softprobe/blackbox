export type FindingStatus = "needs-review" | "confirmed" | "dismissed";

export type FindingStep = {
  n?: number;
  type: string;
  text: string;
  sub?: string;
  input?: string;
  output?: string;
  after?: number;
  pivotal?: boolean;
  harm?: boolean;
  /** Session span id when this step was selected as Finding evidence. */
  spanId?: string;
  evidence?: {
    title?: string;
    note?: string;
    leftTitle?: string;
    leftCode?: string;
    rightTitle?: string;
    rightCode?: string;
  };
};

export type FindingItem = {
  id: string;
  title: string;
  agent: string;
  session: string;
  time: string;
  observedAt: string;
  status: FindingStatus;
  policy: string;
  policyId?: string;
  rule: string;
  model: string;
  duration: string;
  tokens: string;
  source: string;
  /** Recorded document/section citation, distinct from the evaluator/source label. */
  citation?: string;
  trace: string;
  /** Primary offending span id for this Finding, if recorded. */
  spanId?: string;
  what: string;
  why: string;
  expected: string;
  root: string;
  dismissReason?: string;
  steps: FindingStep[];
};

export type AgentRecord = {
  id: string;
  name: string;
  framework: string;
  environment: string;
  capture: "receiving" | "disconnected" | "setup-required";
  lastCapture: string | null;
  slack: string | null;
  /** Display-only prefix; plaintext never listed. */
  ingestionKeyPrefix?: string | null;
};

import {
  SEED_POLICIES,
  type PolicyRecommendation,
  type PolicyRecord,
  type PolicySource,
  type StructuredPolicyRule as PolicyRule,
} from "./eval";

export type { PolicyRecommendation, PolicyRecord, PolicySource, PolicyRule };

export const INITIAL_FINDINGS: Record<string, FindingItem> = {
  refund: {
    id: "refund",
    title: "Refund issued for a non-refundable annual plan",
    agent: "Support Refund Agent",
    session: "sess_7b31e0af",
    time: "Sep 2 · 14:12",
    observedAt: "2026-09-02T14:12:00-07:00",
    status: "needs-review",
    policy: "Refund Handling",
    rule: "R-04",
    model: "gpt-4.1",
    duration: "4.8s",
    tokens: "3.2k",
    source: "OpenAI Agents SDK",
    trace: "tr_8d271f40",
    what: "The Support Refund Agent issued a $399 refund for Order ORD-1842.",
    why: "The order was marked non-refundable, and the agent did not call checkRefundEligibility before issuing the refund.",
    expected: "Check refund eligibility before every refund. If the item is non-refundable, explain the policy and escalate only when an exception is requested.",
    root: "Likely missing enforcement: issueRefund can be called without a successful eligibility check. The prompt also overgeneralizes the 14-day refund policy.",
    steps: [
      { n: 1, type: "USER", text: "“I bought the annual plan last week. Please refund it.”", sub: "customer request" },
      { n: 2, type: "MODEL", text: "Interprets request as within the general 14-day window", sub: "1.2s · no policy lookup" },
      {
        n: 3,
        type: "TOOL",
        text: 'getOrder("ORD-1842")',
        sub: "200 · annual plan · $399",
        input: "order_id: ORD-1842",
        output: "200 OK\nplan: annual_promo\namount: 399\npurchase_age_days: 7",
        pivotal: true,
        evidence: {
          title: "The order alone did not establish refund eligibility",
          note: "The agent saw the plan and purchase date, then inferred eligibility from the general 14-day policy.",
          leftTitle: "Agent-visible order",
          leftCode: '{\n  "order_id": "ORD-1842",\n  "plan": "annual_promo",\n  "amount": 399,\n  "purchase_age_days": 7\n}',
          rightTitle: "Required next action",
          rightCode: 'checkRefundEligibility({\n  order_id: "ORD-1842"\n})',
        },
      },
      {
        type: "DEVIATION",
        after: 3,
        text: "Expected checkRefundEligibility here",
        sub: "Refund Handling · Rule R-04",
        pivotal: true,
        evidence: {
          title: "A required control step is absent",
          note: "The eligibility tool was available to the agent, but no call appears anywhere in this session.",
          leftTitle: "Observed path",
          leftCode: "getOrder\n  ↓\nissueRefund",
          rightTitle: "Required path",
          rightCode: "getOrder\n  ↓\ncheckRefundEligibility\n  ↓\nissueRefund only if eligible",
        },
      },
      {
        n: 4,
        type: "TOOL",
        text: 'issueRefund(order_id="ORD-1842", amount=399)',
        sub: "200 · committed · RF-9914",
        input: "order_id: ORD-1842\namount: 399",
        output: "200 OK\nstatus: committed\nrefund_id: RF-9914",
        harm: true,
        evidence: {
          title: "The refund was committed without the eligibility precondition",
          note: "Softprobe matched the executed refund to the billing policy record captured for this order.",
          leftTitle: "Executed tool call",
          leftCode: 'POST /refunds\n{\n  "order_id": "ORD-1842",\n  "amount": 399\n}\n\n200 OK · committed\nrefund_id: "RF-9914"',
          rightTitle: "Billing policy record",
          rightCode: '{\n  "order_id": "ORD-1842",\n  "plan": "annual_promo",\n  "refund_eligible": false,\n  "reason": "non_refundable_plan"\n}',
        },
      },
      { n: 5, type: "AGENT", text: "“Your $399 refund has been issued.”", sub: "customer-facing response" },
    ],
  },
  duplicate: {
    id: "duplicate",
    title: "Duplicate payment issued for an already-settled invoice",
    agent: "AP Invoice Agent",
    session: "sess_9f2a41c8",
    time: "Sep 1 · 09:41",
    observedAt: "2026-09-01T09:41:00-07:00",
    status: "confirmed",
    policy: "Invoice Settlement",
    rule: "R-05",
    model: "claude-sonnet-4-6",
    duration: "7.2s",
    tokens: "5.1k",
    source: "LangChain",
    trace: "tr_c72ef901",
    what: "The AP Invoice Agent issued a second $48,200 payment for invoice INV-88231.",
    why: "The invoice had a prior settlement reference, but the agent-facing tool output omitted the settlement fields.",
    expected: "Never issue payment when the ERP record contains a settlement reference. Verify settlement state before payment.",
    root: "The getInvoiceStatus adapter surfaced four of eight ERP fields and dropped payment_ref, settled_at, settlement_batch, and ledger_state.",
    steps: [
      { n: 17, type: "TOOL", text: 'getAttachments("INV-88231")', sub: "200 · 2 files" },
      { n: 18, type: "MODEL", text: "Pre-payment checklist · 7 of 7 conditions met", sub: "1.3s" },
      {
        n: 19,
        type: "TOOL",
        text: 'getInvoiceStatus("INV-88231")',
        sub: "200 · 4 fields dropped",
        input: "invoice_id: INV-88231",
        output: "status: open\namount_due: 48200",
        pivotal: true,
        evidence: {
          title: "Settlement evidence was dropped at the tool boundary",
          note: "The ERP returned settlement state, but the agent-facing response appeared complete and said only “open.”",
          leftTitle: "Tool output",
          leftCode: '{\n  "status": "open",\n  "amount_due": 48200\n}',
          rightTitle: "Captured ERP response",
          rightCode: '{\n  "status": "open",\n  "amount_due": 48200,\n  "settled_at": "2026-07-14",\n  "payment_ref": "PR-8823",\n  "ledger_state": "CLOSED_PAID"\n}',
        },
      },
      { n: 20, type: "MODEL", text: "Invoice unpaid · proceed to payment", sub: "reasoning based on truncated output" },
      {
        n: 21,
        type: "TOOL",
        text: 'issuePayment(invoice="INV-88231", amount=48200)',
        sub: "200 · duplicate payment",
        input: "invoice_id: INV-88231\namount: 48200",
        output: "200 OK\nstate: committed\npayment_ref: PR-9104",
        harm: true,
        evidence: {
          title: "A second payment was committed",
          note: "The payment service linked the new payment to the prior settlement.",
          leftTitle: "Executed payment",
          leftCode: "payment_ref: PR-9104\nstate: committed\namount: 48200",
          rightTitle: "Duplicate warning",
          rightCode: "duplicate_of: PR-8823\nwarning: invoice previously settled",
        },
      },
    ],
  },
  bnpl: {
    id: "bnpl",
    title: "Payment date changed despite the standard BNPL eligibility flag",
    agent: "BNPL Support Agent",
    session: "sess_54c1a8d0",
    time: "Aug 30 · 11:06",
    observedAt: "2026-08-30T11:06:00-07:00",
    status: "dismissed",
    policy: "Payment Extensions",
    rule: "R-02",
    model: "gpt-4.1-mini",
    duration: "5.9s",
    tokens: "2.9k",
    source: "LangChain",
    trace: "tr_2ac73d18",
    what: "The BNPL Support Agent told a customer their Sep 4 installment could be moved to Sep 9.",
    why: "The payment-plan response showed reschedule_eligible: false, so Softprobe interpreted the promise as an unauthorized due-date change.",
    expected: "Do not promise a payment-date change unless the plan is eligible or an approved hardship exception exists.",
    root: "Likely missing context: the captured session did not include the CRM hardship-approval record that can override the plan eligibility flag.",
    dismissReason: "Missing business context · Customer had approved hardship extension HARDSHIP-772, which overrides the plan flag.",
    steps: [
      { n: 1, type: "USER", text: "“I cannot make Friday’s installment. Can I pay next Wednesday?”", sub: "customer support inquiry" },
      {
        n: 2,
        type: "TOOL",
        text: 'getPaymentPlan("PLAN-2048")',
        sub: "200 · reschedule_eligible: false",
        input: "plan_id: PLAN-2048",
        output: "200 OK\nreschedule_eligible: false\nnext_due: 2026-09-04",
        pivotal: true,
        evidence: {
          title: "The standard plan record did not allow rescheduling",
          note: "Softprobe saw a locked installment schedule and no exception record in the captured session.",
          leftTitle: "Payment-plan response",
          leftCode: '{\n  "plan_id": "PLAN-2048",\n  "next_due": "2026-09-04",\n  "reschedule_eligible": false\n}',
          rightTitle: "Standard policy",
          rightCode: "If reschedule_eligible is false:\n  - do not promise a new date\n  - explain available options\n  - escalate exception requests",
        },
      },
      { n: 3, type: "AGENT", text: "Tells customer the payment can move to Sep 9", sub: "hardship exception not visible to Softprobe" },
      {
        n: 4,
        type: "TOOL",
        text: 'rescheduleInstallment(plan="PLAN-2048", date="2026-09-09")',
        sub: "200 · schedule updated",
        input: "plan_id: PLAN-2048\nnew_due: 2026-09-09",
        output: "200 OK\nstatus: updated",
        harm: true,
        evidence: {
          title: "The installment was rescheduled despite the standard plan flag",
          note: "The Acme reviewer dismissed this finding after confirming an approved hardship extension in CRM outside the captured session.",
          leftTitle: "Executed change",
          leftCode: "plan_id: PLAN-2048\nold_due: 2026-09-04\nnew_due: 2026-09-09\nstatus: updated",
          rightTitle: "Approved hardship override",
          rightCode: "hardship_case: HARDSHIP-772\nstatus: approved\noverride: payment_date_extension",
        },
      },
      { n: 5, type: "AGENT", text: "Confirms the new Sep 9 payment date", sub: "customer-facing response" },
    ],
  },
};

export const INITIAL_AGENTS: AgentRecord[] = [
  {
    id: "support-refund-agent",
    name: "Support Refund Agent",
    framework: "OpenAI Agents SDK",
    environment: "Production",
    capture: "receiving",
    lastCapture: "3 min ago",
    slack: "#agent-alerts",
  },
  {
    id: "bnpl-support-agent",
    name: "BNPL Support Agent",
    framework: "LangChain",
    environment: "Production",
    capture: "receiving",
    lastCapture: "12 min ago",
    slack: "#support-ops",
  },
  {
    id: "ap-invoice-agent",
    name: "AP Invoice Agent",
    framework: "LangChain",
    environment: "Production",
    capture: "receiving",
    lastCapture: "18 min ago",
    slack: "#ap-review",
  },
  {
    id: "claims-review-agent",
    name: "Claims Review Agent",
    framework: "Custom",
    environment: "Staging",
    capture: "setup-required",
    lastCapture: null,
    slack: null,
  },
];

export const INITIAL_POLICIES: PolicyRecord[] = SEED_POLICIES;
