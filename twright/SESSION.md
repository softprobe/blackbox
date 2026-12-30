# Fork a captured session into a test

Use `forkSession` from a trusted application that already has a scoped
Blackbox MCP client. It adds an approved Markdown case to an open
[suite](SUITES.md). There is no public import endpoint. Keep access to
Blackbox, the coding agent and the approval prompt in separate host code.

## Example

An operator selects a checkout session and the trace from pressing Pay.
The normal payment succeeded. Ask the author to propose a retry scenario
that a user can review. Supply the session and trace IDs privately, after
checking access to this workspace. Only approved, explicitly caused traces
will be read.

```js
import { createInterface } from 'node:readline/promises'
import { forkSession, watchSuite } from '@softprobe/e2e/twright'

export async function proposeRetry(client, sessionId, paymentTraceId, author) {
  const suite = await watchSuite({ driver: 'playwright' })
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const result = await forkSession({
      suite, client, sessionId,
      traceIds: [paymentTraceId],
      operations: {
        '/api/flights/payandissue': 'pay',
        '/v1/payments/authorize': 'authorize',
      },
      context: 'A failed authorization leaves the booking pending. Use a synthetic traveler.',
      change: 'Make the first authorization unavailable. Retry and verify exactly one payment.',
      flow: 'twright/flows/payments/retry.flow.md',
      author,
      async review({ flow, change, markdown }) {
        console.log(flow, change, markdown)
        return (await prompt.question('Create this test? Type yes to approve. ')) === 'yes'
      },
    })
    if (result) console.log('Review the new case in Watch', suite.url)
    return suite // Call await suite.close() when finished.
  } catch (error) {
    await suite.close()
    throw error
  } finally {
    prompt.close()
  }
}
```

Pass a connected `Client` from `@modelcontextprotocol/sdk` scoped to one
workspace. It stays open under host control. The operator chooses the trace
IDs. The keys in `operations` match exact Blackbox span names. Values are
safe business labels. Use names from your own application. Never put
personal details or secrets in the context, change request or labels.

The author receives `{ context, change, traces }`. Each trace includes the
action kinds that caused it, matching calls as operation labels, span
kinds, numeric HTTP statuses when present and optional attributed coverage. Provide a coding agent that writes
a complete Markdown case with explicit behavior and expected outcomes. It
can propose a dependency override such as

```js
{
  markdown: '---\nname: Retry payment\n---\n## Steps\n1. Pay while authorization is unavailable.\n2. Retry the same booking.\n## Expected Outcome\n- Exactly one payment succeeds.\n',
  overrides: [{ operation: 'authorize', attempt: 1, outcome: 503 }]
}
```

Only a matched client operation can have an override. A proposal is a
review note, without executable code. The host shows the exact file,
including a parent digest and any proposed overrides, for independent
approval. Declining returns `null` without writing. Review for sensitive
data and unsafe instructions, use only synthetic test inputs and approve
only if the behavior is correct. Then open the new case, choose an author
and driver, generate its plan and inspect the actual injection source.
Run it with a **new** session and verify delivery and persisted effects.

## Evidence boundaries

The client calls `get_session_semantic_actions` with `format: 'json'` and
checks the selected IDs against `causedTraceIds` from explicit UI actions.
It calls `get_trace` with both IDs. A missing or foreign identity, inferred
network call alone, incomplete result or unmatched trace blocks creation.
The author receives no captured payloads, URLs, input values, identity
fields or unapproved traces. The parent digest identifies the source for
the host. Keep the private mapping outside the suite. A digest remains
linkable and must be treated as private.

An optional host-supplied `coverage` object has `build`, `service` and
`samples`. Supply only independently attributed measurements. Each sample
has `build`, `service`, `sessionId`, `traceId`, `coveredLines` and
`totalLines`. A unique matching sample contributes its two line counts to
the author only if an approved span names that service. Missing, ambiguous or unrelated measurements give `null`.
No Java probe collection, fingerprint inference or claim of coverage gain
occurs during a fork.
