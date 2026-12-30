# Release Twright

## Install the executable

Each [Twright GitHub Release](https://github.com/softprobe/blackbox/releases) includes a native executable with the editor, Watch UI, integrated QA dashboard, browser drivers, JavaScript runtime and MCP server. Choose a `twright-v*` release and an archive matching your OS and CPU. For example, after the first release, install version 0.1.4 on Apple Silicon with the following commands.

```sh
gh release download --repo softprobe/blackbox twright-v0.1.4 --pattern 'twright-v0.1.4-darwin-arm64.tar.gz*'
shasum -a 256 -c twright-v0.1.4-darwin-arm64.tar.gz.sha256
mkdir -p "$HOME/.local/bin"
tar -xzf twright-v0.1.4-darwin-arm64.tar.gz -C "$HOME/.local/bin"
export PATH="$HOME/.local/bin:$PATH"
twright --help
```

Run `twright init` and `twright watch` from your project. The executable unpacks bundled resources on first use to a private, content-addressed directory under `~/.cache/twright`. You may remove old directories when all running sessions have stopped. Browser downloads use Playwright's own cache.

## Build locally

Use Node.js 26.15.1 for Intel Macs and 26.7.x for Apple Silicon and Linux. Intel executables built with Node.js 26.7.0 crash during startup. Run these commands in `twright/` with npm. The build only needs this directory.

```sh
npm ci
npx playwright install chromium
npm run verify
npm run build:binary
npm run test:binary
dist/bin/twright --help
```

The build uses Node.js single executable applications. The archive smoke verifies both the local Watch editor and the bundled QA dashboard. Hosted reviews use the [Blackbox image and a trusted adapter](recordings/README.md). The package manifest is private build metadata. Public JavaScript SDKs live in [softprobe-js](https://github.com/softprobe/softprobe-js).

## Publish from GitHub Actions

Update the private project version and lockfile together, review the changes and merge them. Tag the tested commit `twright-vX.Y.Z` with the matching version and push that tag. The [Twright release workflow](../.github/workflows/twright-release.yml) publishes native archives and SHA-256 checksums independently of Blackbox. Check each archive and checksum before sharing the download link.
