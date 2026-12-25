# Working instructions

## Formatting

Every file you edit or create is formatted with Prettier (`.prettierrc`,
exceptions in `.prettierignore`). Before a task is finished,
`npm run format:check` and `npm run lint` must pass; lint allows no warnings.

## Line endings

All text files use LF, see `.gitattributes`.

## Structure (`apps/extension`)

- `entrypoints/popup` (`popup.html`) and `entrypoints/app` (`app.html`, the
  full page: entries, `#settings`, `#tags`, `#trash`, `#transfer`,
  `#duplicates`; while locked `#recover` and `#setup`), `background.ts` (locks
  on the session alarm, clears the expired trash, context menu, shortcut and
  the page waiting to be saved).
- `components/popup`, `components/page`, shared ones in `components/`.
- `composables/`: `useApp` state, `useAuth` accounts and session, `useItems`
  vaults and entries (one store per page), `useStorageMove`, `useSearch`,
  `useTrashList`, `useImport`, `usePlace` (vault and folder of a form),
  `useRowLimit` (100 rows at first), `useDragMove`.
- `utils/`: `records.ts` is the only writer of `wl1:` records, `transfer.ts`
  plans imports and restores, `trash.ts` has the 30 days. Texts are in
  `locales/{de,en}.json`.
- `e2e/` Playwright, `test/` setup and helpers of the unit tests, which replace
  Argon2id by a fast function.

## Structure (`packages/core`)

`@wirelock/core`, the only place with cryptography: the `wl1` format of
`docs/format.md`. Consumed as TypeScript source (no build), so it runs in
browsers and Node: WebCrypto and `hash-wasm` only, relative imports with
`.ts`. A format change needs new vectors: `node
packages/core/test/vectors/generate.mjs`.

## Interface

- UI from `@wirecore/wirelayer-vue` (exact versions), icons from `@lucide/vue`;
  own plain markup where WireLayer has no component.
- No visible text in code: every text is in `locales/de.json` and
  `locales/en.json`. `utils/i18n.test.ts` checks the Vue templates for fixed
  text (not the script code) and that every key is used; a key built in code
  (``t(`prefix.${value}`)``) has to be listed there with its values.
- Locks in this order only: `wirelock-vault`, `wirelock-items`,
  `wirelock-session` (`utils/vault.ts`, `utils/session.ts`).

## Environment

Node and npm run in containers only, never on the host:

```bash
docker compose exec wirelock_dev sh -c 'cd /workspace && npm test'
```

## Ports

Never use 8080, 8081, 8082, 1025.

| Port | Service        |
| ---- | -------------- |
| 8100 | server         |
| 8101 | phpMyAdmin     |
| 8102 | maildev UI     |
| 1027 | maildev SMTP   |
| 8103 | WXT dev server |

## Database

`docker compose up -d` also starts MariaDB (`wirelock_db`), phpMyAdmin and
maildev for `apps/server`.
`.docker/db/init.sql` creates the test database and the shadow-database grant
for `prisma migrate dev`; it runs only when `db-data/` is empty.

## Browser test (e2e)

Playwright builds the extension and drives it in Chromium, in its own
container. Not started by `docker compose up`; never run it next to heavy jobs
(little RAM):

```bash
docker compose --profile e2e run --rm wirelock_e2e sh -c 'cd /workspace && npm run e2e -w @wirelock/extension'
```

The browser tests run in Chromium only. Firefox is checked by hand.

The `@playwright/test` version must match `PLAYWRIGHT_VERSION` in
`.docker/e2e/Dockerfile`.

## Version

`node scripts/version.mjs check` and `node scripts/version.mjs set X.Y.Z[-rc.N]`
(in the container). The extension manifest takes the version from
`apps/extension/package.json`.

## Rules

- Package scope `@wirelock/*`, license `AGPL-3.0-only`, author `WireCore GmbH`.
- Manifest permissions are exactly `storage`, `tabs`, `alarms`, `contextMenus`,
  `unlimitedStorage`, plus `favicon` in Chrome only, and the optional `bookmarks`. No
  `host_permissions`; `optional_host_permissions` are exactly `https://*/*`,
  `http://localhost/*` and `http://127.0.0.1/*`, and only the origin of the
  user's own server is requested. Never add a manifest `key`.
- Vaults in the `wl1` format must stay readable. Data of versions before it is
  neither read nor deleted.
- Commits: short lowercase English sentences, signed off (`git commit -s`).
- Code, identifiers and docs are English; the local `BAUPLAN.md` (not in git)
  stays German.

## Low RAM

- Start agents one at a time, never several in parallel.
- vitest `--maxWorkers=2`; never run a Docker build, vitest and Playwright at
  the same time. Stop containers that are no longer needed.
- The dev container has `mem_limit: 4g`. Check `free -h` before heavy steps.
