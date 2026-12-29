#!/usr/bin/env bash
# For the disposable x64 Ubuntu planner only. Never run this step with the API key.
set -euo pipefail
version=2026.12.23-045d656
sha256=a3e30342107d18925ec8f0caaddfdaea187ea05b7d8498259c34e3bbb5635094
work=$(mktemp -d "${RUNNER_TEMP:?}/cursor.XXXXXXXX")
cd "$work"
curl --fail --silent --show-error --location --retry 3 \
  "https://downloads.cursor.com/lab/$version/linux/x64/agent-cli-package.tar.gz" -o cli.tgz
echo "$sha256  cli.tgz" | sha256sum -c -
tar -xzf cli.tgz
if ! command -v bwrap >/dev/null; then
  sudo apt-get update -qq
  sudo apt-get install -y bubblewrap
fi
printf '{"sandbox":{"type":"workspace_readonly","cwd":"%s"},"cwd":"%s"}\n' "$work" "$work" >policy.json
dist-package/cursorsandbox --policy policy.json --preflight-only -- /bin/true
dist-package/cursor-agent --version
echo "$work/dist-package" >>"${GITHUB_PATH:?}"
