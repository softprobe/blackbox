# Investigating an unfamiliar pull request

The hosted controller can give one Cursor Cloud Agent access to a pull request through a scoped MCP server. The controller supplies the exact head and base commits, a per-review deadline and a callback for checking the current repository authorization. No repository token enters the agent. Keep the Cursor account free of inherited secrets, repository access and unrelated integrations.

Source inspection uses read-only GitHub trees and blobs. A runtime question starts a disposable Actions job on the trusted dispatcher repository. The workflow receives an opaque ID. It must authenticate the expected workflow, commit and run through GitHub OIDC before obtaining a temporary worker capability. The worker receives source archives from the controller, with no GitHub credentials. It can execute exploratory commands and independently observe HTTP responses and browser interactions on an isolated local service. Tool output, file contents and PR text are untrusted data. Only a recorded observation from the appropriate tool can support a runtime claim. Native command text alone cannot prove an application effect.

Before asserting that text is absent in a browser, finish with a `wait` action on
a visible result that identifies the completed view. Error documents and
missing focus evidence leave a gap. For HTTP, check an expected error with
`field: "status"`. Body assertions require a successful response. To exclude
text, select a populated JSON field with `path` or supply a known positive
substring of the response in `context`. Twright checks that marker independently.

## Controller integration

Construct one InvestigationBroker per hosted service and run recover before accepting jobs. Route requests under /api/investigations/ to its handle method. For each authorized assessment, open a fresh session with its cancellation signal. Pass the session's server to CursorCloud.workspace. Persist the observations with that assessment and close both the session and agent in finally blocks. Revoke work on permission changes, cancellation and supersession. A missing worker, unsupported runtime or failed setup leaves an unanswered question.

The investigation controller and trusted workflow must agree on the HTTPS origin and dispatcher repository. Keep existing Travel OTA injection jobs on their specialized worker. The general worker has no injection, publishing or production access.

## Review a pull request

The hosted reviewer accepts signed pull request events for connected repositories.
Open a ready pull request from the same repository. No custom workflow or prompt
is required. The GitHub App needs read access to Actions and contents, access to
pull request comments, and permission to publish Checks. Subscribe to pull
request and issue comment events. The App posts one summary per pull request.
The linked private report retains earlier observations when a new push arrives.

The agent identifies risks, reads the existing CI jobs and chooses an investigation.
A judgment about the running application requires an authenticated observation.
Twright evaluates concrete assertions against a recorded HTTP response, browser
state or reviewed CI command. Shell output helps discovery. An unavailable tool
or missing observation leaves an explicit gap. A fix must answer the original
question again at the new revision. A matching passing base provides evidence
that the change introduced a failure.

Sign in to the private review with the GitHub account you use to comment.
Workspace owners and admins with repository write access can request a
closer look with `@twright check …`, a full regression with
`@twright full regression`, or a test proposal with `@twright propose tests`.
Only a fresh, unedited comment on the current review counts. After a new
push, sign-out or expired session, open the latest review and send a new
command. Twright rechecks the linked identity and permissions before work
and publication. Changing a requirement never authorizes a write.
A stopped or interrupted review requires an explicit new request before it can
spend more. The publisher reconciles uncertain GitHub writes by reading back
the App's check and comment. It never regenerates evidence to retry a write.

The controller may submit a frozen Twright bundle to the isolated worker for
regression verification. This operation requires a head revision and a verified
worker lease. It is private to the controller and unavailable through MCP.
