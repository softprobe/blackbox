# Release Twright

Twright publishes to npm from [twright-release.yml](../.github/workflows/twright-release.yml) in `softprobe/blackbox`. Run the commands below from `twright/`. The tag must match this package’s version. Publishing Twright leaves Blackbox versions, artifacts and GitHub Releases alone.

## Configure npm publishing

For the initial publication, a maintainer with npm access can run `npm login`, `npm ci`, `npx playwright install chromium`, `npm run verify` and `npm publish --access public` on the tested commit. The published version cannot be reused.

Configure an [npm trusted publisher](https://docs.npmjs.com/trusted-publishers/) on the `twright` package. Select GitHub Actions, owner `softprobe`, repository `blackbox`, workflow filename `twright-release.yml` and action `npm publish`. Leave the environment empty. The workflow uses GitHub Actions OIDC and publishes provenance without a saved npm token.

## Publish a subsequent version

1. Update the package and lockfile with `npm version 0.1.5 --no-git-tag-version`, substituting the intended version.
2. Commit the change and merge the reviewed PR into `main`.
3. From the tested merge commit, run `git tag twright-v0.1.5` and `git push origin twright-v0.1.5` using the matching version.
4. Check the Twright release workflow and confirm the version on npm. Check npm before retrying any failed publication.
