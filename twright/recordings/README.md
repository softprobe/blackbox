# Private recording host

Deploy `worker.mjs` as a dedicated HTTPS Cloudflare Worker per repository with a private Workers KV namespace bound as `RECORDINGS`. Do not add a public asset route. Bind the lower-case SHA-256 hex digest of the entire publisher Authorization header (`Bearer <token>`) as the secret `PUBLISHER_HASH`. Bind a JSON array of SHA-256 hex digests of reviewer headers (`Basic <base64(username:password)>`) as `VIEWER_HASHES`. Generate independent random 32-byte tokens and passwords. Remove a user's hash to revoke access. Use the browser's sign-in dialog only on your trusted recording origin.

Store the publisher file with mode 0600. For example, use `{"repository":"owner/repo","origin":"https://your-worker.example.org","token":"<token>"}`. Give each reviewer only their own username and password, privately. A viewer can read recordings for this repository. They cannot publish or approve a GitHub action with this login.

Uploads are limited to 24 MiB per video. KV expires recordings seven days after upload. A newly uploaded object may take a short time to propagate. Only share the player URL. The private controller retains its local copies.
