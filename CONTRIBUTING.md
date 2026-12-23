# Contributing

Report bugs and suggest features in [issues](https://github.com/jeykang/nPicsur/issues/new/choose). Follow [SECURITY.md](SECURITY.md) to report vulnerabilities privately.

## Making a change

Follow the README’s [development setup](README.md#development). Start the development database and install Chromium as described there. Before opening a pull request, run these checks from the repository root.

```sh
pnpm exec prettier --check .
pnpm exec eslint .
pnpm build
pnpm --filter picsur-backend typecheck:test
pnpm --filter picsur-backend test:unit
pnpm --filter picsur-backend test:e2e
pnpm --filter picsur-backend test:browser
```

The end-to-end and browser tests create temporary databases. CI also tests S3-compatible storage and the Docker image on amd64 and arm64. To check filesystem storage and a path prefix locally, run the following command.

```sh
E2E_SERVER_ENV='{"PICSUR_STORAGE_DRIVER":"filesystem","PICSUR_BASE_PATH":"/picsur"}' pnpm --filter picsur-backend test:e2e
```

For changes to the image worker, run these checks in `worker`.

```sh
cargo fmt --check
cargo clippy --locked --all-targets
cargo test --locked
```

Use `pnpm format` and `pnpm lint` to apply formatting and lint fixes.

- Document user-visible changes under `## Unreleased` in [CHANGELOG.md](CHANGELOG.md). Add the heading if needed. Describe the effect on users.
- Add database migrations to `backend/src/database/migrations` and register them in its `index.ts`. Name them after the target release, such as `V_0_8_0_a`.
- Add end-to-end tests in `backend/test/e2e` for API changes, and browser tests in `backend/test/browser` for frontend changes.

Contributions use the project’s [AGPL-3.0 license](LICENSE).

## Dependencies

[Dependabot](.github/dependabot.yml) checks npm packages, Rust crates, GitHub Actions, and the Dockerfile’s Node image weekly. Dependabot can also propose security updates between scheduled runs. CI checks each pull request.

Dependabot groups routine minor and patch npm updates together. NestJS packages and `@fastify/multipart` have their own group, including major releases. Other major upgrades get individual pull requests unless excluded. Minor and patch npm security fixes share a separate group.

To enable Dependabot in a fork, go to Settings → Advanced Security and enable the dependency graph, alerts, security updates, and version updates.

Some dependencies require manual updates.

- For **Angular** major releases, run `ng update` for migrations. Update TypeScript and zone.js alongside Angular.
- For **Node.js** major releases, update `.nvmrc`, `@types/node`, and the three `FROM` lines that reference `node` in the Dockerfile.
- For **Alpine**, change the Node image tag (such as `-alpine3.24`) and digest in each `FROM` line that references `node`. Find the digest with `docker buildx imagetools inspect node:<tag>`.
- For **libvips**, update `VIPS_VERSION` and set `VIPS_SHA256` to the release archive’s `sha256sum` (`vips-<version>.tar.xz`).
- For **zlib-ng**, update `ZLIB_NG_VERSION` and set `ZLIB_NG_SHA256` to the `sha256sum` of the archive the Dockerfile downloads.

### Known vulnerabilities

Run `pnpm vulnerabilities` to check the JavaScript lockfile with `pnpm audit`. It tries updates within the declared version ranges on a copy of the lockfile, then prints commands to apply them in order.

Use it when a Dependabot alert stays open without a pull request. Dependabot cannot always update indirect dependencies, such as follow-redirects through axios.

Remaining fixes may require widening a version range, upgrading a major version, or waiting for a parent dependency to update. If you add a temporary override in `pnpm-workspace.yaml`, document why it is needed and when to remove it.

The report shows where each package is used and whether it runs in the Docker backend. Read each advisory’s affected conditions. Issues limited to unused features, such as Angular server rendering or a Windows development server, can wait for a regular update.

## Releasing

1. Rename `## Unreleased` in the changelog to the new version, such as `## 0.8.0`.
2. Set the version with `pnpm setversion 0.8.0`.
3. After merging, tag the release on `master` and push the tag.

   ```sh
   git fetch origin
   git tag v0.8.0 origin/master
   git push origin v0.8.0
   ```

CI tests the tag, publishes Docker tags `0.8.0`, `0.8`, and `latest`, then creates a GitHub release from the changelog. CI requires the same version in all four `package.json` files and a nonempty changelog entry. A prerelease such as `v0.8.0-rc.1` publishes only its exact version tag.

To regenerate a release after correcting its notes, run the Release workflow manually.
