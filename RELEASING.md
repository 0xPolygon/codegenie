# Releasing

Pushing a version tag runs [`.github/workflows/release.yml`](.github/workflows/release.yml),
which checks the tag's SSH signature against `.github/release-allowed-signers`,
checks that the tag matches `package.json`, then typechecks and builds from a
clean checkout.

## Cutting a release

1. Bump `version` in `package.json` and update `CHANGELOG.md` on `master`
   through the normal PR flow.
2. Create a signed tag for the release commit and push it:

   ```bash
   git checkout master && git pull
   git tag -s v$(node -p "require('./package.json').version")
   git push origin v$(node -p "require('./package.json').version")
   ```

   The tag must be `v<version>` and match `package.json` exactly (e.g.
   `v0.13.0` for version `0.13.0`); the `Release` workflow fails otherwise.
3. Publish the tagged commit to npm:

   ```bash
   pnpm install --frozen-lockfile
   pnpm build
   pnpm publish-release   # pnpm login, then pnpm publish --access public
   ```

4. Check that npm shows the new version:
   `npm view @0xsequence/codegenie dist-tags`.

## Notes

- The full test suite is not re-run on tags (it needs actionlint and Foundry);
  CI on the PRs that land on `master` is the test gate.
- Maintain `.github/release-allowed-signers` through the normal reviewed PR
  process.
- The GitHub Action (`action.yml`) installs the npm package at the version
  pinned in `package.json` of the referenced tag, so action users only get a
  release once it is on npm and they reference the new tag.
