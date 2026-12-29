# Release Uwright

The release workflow publishes a public npm package when you push a tag such as `v0.1.2`. The tag must match the version in `package.json`. The workflow runs the checks before it publishes.

## Configure npm publishing

An npm organization member with package publishing access must publish the first version before configuring a trusted publisher. From a checked-out, tested release commit, run `npm login`, `npm ci`, `npm run build`, and `npm publish --access public`. npm may request two-factor authentication. The published version cannot be reused.

Then add a [trusted publisher](https://docs.npmjs.com/trusted-publishers/) in the package settings for `uwright`:

- Owner: `softprobe`
- Repository: `uwright`
- Workflow filename: `release.yml`
- Allowed action: `npm publish`
- Environment: leave empty

The workflow uses GitHub Actions OIDC. It does not require an npm token in GitHub. npm requires a newly configured trusted publisher to complete its first successful publish within two days. If the configuration expires, create it again before the next release.

## Publish a version

1. Update the package and lockfile version with `npm version 0.1.2 --no-git-tag-version`.
2. Commit and push the version change to `main`.
3. Tag that commit and push the tag:

   ```sh
   git tag v0.1.2
   git push origin v0.1.2
   ```

4. Check the Release workflow in GitHub Actions and confirm the version on npm.

npm versions cannot be overwritten. If a publish succeeds but a later step fails, inspect npm before retrying.
