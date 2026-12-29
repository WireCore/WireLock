# Contributing

Thank you for helping with WireLock. Bug reports, ideas and pull requests are
welcome.

## Before you start

- For anything bigger than a small fix, open an issue first so we can agree on
  the approach before you spend time on it.
- Security problems go through the private channel in [SECURITY.md](SECURITY.md),
  not through issues.

## Development

Everything runs in Docker; see [README.md](README.md#development) for the
quickstart.

```bash
docker compose exec wirelock_dev sh -c 'cd /workspace && npm test'
docker compose exec wirelock_dev sh -c 'cd /workspace && npm run lint && npm run typecheck && npm run format:check'
docker compose --profile e2e run --rm wirelock_e2e sh -c 'cd /workspace && npm run e2e -w @wirelock/extension'
```

Every pull request must pass lint (which allows no warnings), Prettier, the
type check, the tests and the browser tests (the CI runs them). Add or adjust
tests for what you change.

## Guidelines

- Code, comments and commit messages are in English; commit messages are
  short lowercase sentences.
- Every text of the user interface is in `apps/extension/locales/de.json` and
  `en.json`.
- Cryptography lives in `packages/core` only. A change to the storage format
  ([docs/format.md](docs/format.md)) needs new test vectors
  (`docker compose exec wirelock_dev sh -c 'cd /workspace && node packages/core/test/vectors/generate.mjs'`).
- Vaults written by earlier versions must stay readable, from the `wl1` format
  on.
- A lint warning which cannot be fixed is disabled where it occurs, with the
  reason.
- `npm audit` names 5 packages with high severity. They have one cause, `domutils` under `linkedom`, for which
  there is no fix yet. Only the build and the tests use it, to read our own pages. For what we ship,
  `npm audit --omit=dev` finds nothing, and the CI checks that.
- The build of the extension collects the licences of what it bundles in
  `licences.txt`. Add by hand what it cannot see: packages which only the
  stylesheet imports to `STYLES` in `apps/extension/wxt.config.ts`, work which
  is inside of other packages to `apps/extension/notices.txt`. The build stops at
  a package without a licence file: find its text, add it to `notices.txt` and the
  package to `WITHOUT_TEXT`. It also stops at a module of a build tool it does not
  know: add it to `TOOLS`. A browser test fails for a new kind of
  licence: check first that it fits the AGPL.
- The extension's permissions are `storage`, `tabs`, `alarms`,
  `contextMenus`, `unlimitedStorage` and `identity`, plus `favicon` in Chrome, the optional
  `bookmarks`, which is asked for on import and given back right after reading, and no
  `host_permissions`. The optional ones are `http://*/*` and `https://*/*`: only the address
  of the user's server is asked for when connecting, and all of them only when the check of
  links is switched on. A change that needs more has to be discussed first.

## License

By contributing you agree that your contribution is licensed under the
[GNU AGPL v3](LICENSE), like the rest of the project.

Every commit carries a `Signed-off-by` line (`git commit -s`). With it you
confirm the [Developer Certificate of Origin](https://developercertificate.org):
you wrote the change yourself, or it is based on work under a compatible open
source license, and you have the right to contribute it under the AGPL. To add
it afterwards: `git commit --amend -s` for the last commit,
`git rebase --signoff <base>` for several, then push with `--force-with-lease`.
