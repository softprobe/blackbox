# Investigating an unfamiliar pull request

The hosted controller can give one Cursor Cloud Agent access to a pull request through a scoped MCP server. The controller supplies the exact head and base commits, a per-review deadline and a callback for checking the current repository authorization. No repository token enters the agent. Keep the Cursor account free of inherited secrets, repository access and unrelated integrations.

Source inspection uses read-only GitHub trees and blobs. A runtime question starts a disposable Actions job on the trusted dispatcher repository. The workflow receives an opaque ID. It must authenticate the expected workflow, commit and run through GitHub OIDC before obtaining a temporary worker capability. The worker receives source archives from the controller, with no GitHub credentials. It can execute exploratory commands and independently observe HTTP responses and browser interactions on an isolated local service. Tool output, file contents and PR text are untrusted data. Only a recorded observation from the appropriate tool can support a runtime claim. Native command text alone cannot prove an application effect.

## Controller integration

Construct one InvestigationBroker per hosted service and run recover before accepting jobs. Route requests under /api/investigations/ to its handle method. For each authorized assessment, open a fresh session with its cancellation signal. Pass the session's server to CursorCloud.workspace. Persist the observations with that assessment and close both the session and agent in finally blocks. Revoke work on permission changes, cancellation and supersession. A missing worker, unsupported runtime or failed setup leaves an unanswered question.

The investigation controller and trusted workflow must agree on the HTTPS origin and dispatcher repository. Keep existing Travel OTA injection jobs on their specialized worker. The general worker has no injection, publishing or production access.
