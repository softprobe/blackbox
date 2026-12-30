# Private recording host

Deploy the bundled Worker described below as a dedicated HTTPS Cloudflare Worker per repository with a private Workers KV namespace bound as `RECORDINGS`. Do not add a public asset route. Bind the lower-case SHA-256 hex digest of the entire publisher Authorization header (`Bearer <token>`) as the secret `PUBLISHER_HASH`. Bind a JSON array of SHA-256 hex digests of reviewer headers (`Basic <base64(username:password)>`) as `VIEWER_HASHES`. Generate independent random 32-byte tokens and passwords. Remove a user's hash to revoke access. Sign in only on your trusted recording origin.

Store the publisher file with mode 0600. For example, use `{"repository":"owner/repo","origin":"https://your-worker.example.org","token":"<token>"}`. Give each reviewer only their own username and password, privately. A viewer can read recordings for this repository. They cannot publish or approve a GitHub action with this login.

Uploads are limited to 24 MiB per video. KV expires recordings seven days after upload. A newly uploaded object may take a short time to propagate. Share the dashboard or player link with authorized reviewers. The private controller retains its local copies.

## Dashboard

Build the Worker from the Twright directory with `node recordings/build.mjs`. Deploy `dist/qa-worker.mjs` as the ES module entry point with the storage and secrets above. Set the plain binding `REPOSITORY` to the single authorized owner/repository. The bundle includes the Watch UI styles, branding and code viewer. Existing playback URLs continue to work. Open `/runs` for the run list. Reviewer access covers the Markdown, generated source, verified delivery summaries and videos. Keep the service exclusive to authorized reviewers. Evidence expires after seven days.

Use the sign-in form or select **Sign in with Twright CLI**. For the latter, approve only the request displayed in your own browser on the trusted origin. Run `twright github dashboard --viewer <private viewer file> --approve <request>` on your own machine. The owner-only viewer file contains `origin`, `username` and `password`. Only a hash of the browser challenge goes to the CLI. Sign-in sets a secure, HTTP-only session cookie for four hours. Removing a viewer hash also revokes sessions.

## Launch live runs

To enable **New QA run**, bind a SQLite-backed Durable Object named `CONTROL` to the exported `QaControl` class. Add `QaControl` to the deployment's `new_sqlite_classes` migration once. Set the secret `OPERATOR_HASHES` to a JSON array containing only the reviewer hashes authorized to use Cursor and the sandbox. Other viewers can still play completed runs. The trusted runner connects outbound over HTTPS using the recording publisher. It retains the GitHub installation key, Cursor login and administrator-supplied profiles locally.

Start [the runner](../GITHUB.md#start-a-qa-run) on a machine with Docker and Cursor signed in. It refreshes GitHub targets every two minutes. The service admits one investigation at a time. A live page can reconnect while an investigation is active. The coordinator holds the most recent preview in memory and expires the job record after seven days. Use a separate Worker, recording namespace, viewer list and publisher per access group. To share the same access group across repositories, supply the exact allowed `owner/repo` names in `REPOSITORY` separated by commas without spaces and pair each profile with a publisher file for that repository. Use this only when every viewer may review every configured repository.
