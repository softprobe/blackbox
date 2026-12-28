import { randomUUID } from 'node:crypto';
import { digest, redactor } from './agent-plan.js';
import type { Workspace } from './model.js';
import { approveOutcomes, outcomeRevision, reviewOutcomes } from './outcome-review.js';
import { validateOutcomes } from './outcomes.js';
import { parseSource, validateDocument } from './workspace.js';

type Request = {
  flow: string;
  current: string;
  content: string;
  action: 'save' | 'generate' | 'save and generate';
  approval?: string;
  ws?: Workspace;
};

type Review = {
  flow: string;
  before: string[];
  after: string[];
  reason?: string;
  action: Request['action'] | 'review';
  proposal?: Awaited<ReturnType<typeof reviewOutcomes>>;
  approval?: string;
};

export class ReviewRequired extends Error {
  constructor(readonly review: Review) {
    super('Review the expected outcomes before continuing.');
  }
}

// Only the initiating browser sees the review token. A new request consumes
// the previous token, including when the draft or current file has changed.
export class WatchOutcomes {
  private pending?: { id: string; key: string };

  async review(ws: Workspace, flow: string, approval?: string) {
    const pending = this.pending;
    this.pending = undefined;
    const proposal = await reviewOutcomes(ws, flow);
    if (!proposal.proof) throw new Error('No check proposal. Ask your coding agent to propose checks first.');
    const key = digest(JSON.stringify(['review', flow, proposal]));
    const canApprove = proposal.required && !proposal.staleProof;
    if (approval !== undefined) {
      if (!canApprove || !pending || pending.id !== approval || pending.key !== key)
        throw new Error('The proposal changed or expired. Review the latest checks before continuing.');
      await approveOutcomes(ws, flow, proposal.revision);
      return;
    }
    if (canApprove) this.pending = { id: randomUUID(), key };
    throw new ReviewRequired({
      flow,
      action: 'review',
      proposal,
      before: proposal.before ?? [],
      after: proposal.outcomes,
      reason: proposal.reason,
      approval: this.pending?.id,
    });
  }

  async check({ flow, current, content, action, approval, ws }: Request) {
    const pending = this.pending;
    this.pending = undefined;
    const proposed = parseSource(flow, content);
    if (ws) {
      const redact = redactor({ ...ws, flows: [...ws.flows, proposed] });
      if (redact(current) !== current || redact(content) !== content)
        throw new Error('Remove declared secret values in your local editor before saving.');
    }
    const before = (parseSource(flow, current).sections['expected outcome'] ?? []).map((item) => item.text);
    const after = (proposed.sections['expected outcome'] ?? []).map((item) => item.text);
    if (before.length || after.length) validateDocument(proposed);
    const checks = validateOutcomes(after);
    const changed = JSON.stringify(before) !== JSON.stringify(after);
    const saved = ws && (await reviewOutcomes(ws, flow));
    // Saving a draft never accepts an independent proposal. Its review has a separate command.
    if (saved?.proof) {
      if (approval !== undefined) throw new Error('Review the proposed checks separately.');
      if (action === 'generate' && (saved.required || saved.staleProof))
        throw new Error('Review the checks for this version before generating.');
      return;
    }
    if (action === 'save' && ws && !approval && !saved?.before && !checks.some(Boolean)) return;
    const required = changed || saved?.changed || (action !== 'save' && saved?.required);
    const key = digest(JSON.stringify([flow, current, content, action, saved?.before]));
    if (approval !== undefined) {
      if (!required || !pending || approval !== pending.id || pending.key !== key)
        throw new Error('The review changed or expired. Review the latest outcomes before continuing.');
      const revision = outcomeRevision(flow, after);
      if (ws) return async () => approveOutcomes(ws, flow, revision);
      return;
    }
    if (!required) return;
    this.pending = { id: randomUUID(), key };
    throw new ReviewRequired({
      flow,
      action,
      before: saved?.changed ? saved.before! : changed ? before : (saved?.before ?? []),
      after,
      reason: changed
        ? checks.every(Boolean)
          ? undefined
          : 'The proposed outcomes rely on driver assertions alone. Approving them does not add independent verification.'
        : saved?.reason,
      approval: this.pending.id,
    });
  }
}
