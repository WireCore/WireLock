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
  `#duplicates`, `#conflicts`, `#org`, `#invites`, `#keys`, `#exposed`, `#links`;
  while locked `#recover`, `#setup` and `#passkey`, which starts nothing by its
  address alone),
  `background.ts` (locks on the session alarm, clears the expired trash, context
  menu, shortcut, the page or tabs waiting to be saved, the tab for a passkey,
  dropping the results of changed links, and the sync with the server; it sees
  ciphertext only).
- `components/popup`, `components/page` (`server/` for sign-in and account,
  `settings/`), shared ones in `components/`. The master password and the passwords
  of files go into `SecretInput`, never into a password field, which Firefox offers to
  save; login passwords go into `PasswordInput` or `LoginPassword.vue`.
- Every field for private text needs `autocomplete="off"` and `spellcheck="false"`, or the browser
  writes private text into its files or sends it away. `writingsuggestions="false"`
  stands once on `<html>` of both pages, as does `translate="no"`.
  `components/autocomplete.test.ts` guards it.
- `composables/`: `useApp` state, `useAuth` accounts, session and passkeys, `useItems`
  vaults and entries (one store per page, its state in `itemStore.ts`),
  `useStorageMove`, `useSearch`, `useTrashList`, `useImport`, `useTransfer`,
  `useDuplicates`, `usePlace` (vault and folder of a form), `useRowLimit` (100
  rows at first), `useDragMove`, `usePageView`, `useTabs` (the tabs of a window into
  a new folder), `useLinkCheck` (its switch and its run). For the server: `useServer`,
  `useSync`, `useSyncNotice`, `useConflicts`, `useFresh`. For organisations:
  `useOrg` (the only way of the views to them), `useExposed` (what to change after
  somebody left), `useRecovery`.
- `utils/`: `records.ts` is the only writer of `wl1:` records, `transfer.ts`
  plans imports and restores, `trash.ts` has the 30 days, `passkey.ts` the records
  and prompts of passkeys, `linkCheck.ts` what is asked and the results.
  `open.ts` remembers what a page has opened. It counts only while `v`, `k`, `d`,
  `kv` and the source of the vault key are the same, and only for keys which
  `openVaults` has opened: a key from elsewhere (recovery) must never read it.
  `forget` runs in the same tick as the lists are emptied. `openItems` can end with
  `StorageError('locked')`. For the server:
  `serverArea.ts` (the copy on the device and its `srv:` keys), `syncRunner.ts`,
  `afterSync.ts` (merging in an unlocked page), `serverMove.ts`, `movePlan.ts`,
  `cancelMove.ts`, `server.ts`, `account.ts`, `serverErrors.ts`, `enter.ts` (the
  end of every sign-in), `wirecloud.ts` (the sign-in window and the silent
  renewal). Texts are in `locales/{de,en}.json`.
- `utils/` for organisations: `orgKeys.ts` (the pass over the keys after a sync),
  `renew.ts` (new keys for stale ones), `sharedKeys.ts` (opens shared vaults),
  `anchors.ts` (the last accepted key of each vault), `rights.ts`, `orgs.ts`
  (requests), `orgVaults.ts`, `orgTeams.ts`, `orgSettings.ts`, `orgLog.ts`,
  `recovery.ts`, `provisioner.ts`.
- The popup never opens the sign-in window, which would close it: it leads to the
  full page. "Sign in with another WireCloud account" sends `prompt=select_account`, never
  `prompt=login`, which strands people in WireCloud.
- Nothing in a row (`EntryRow.vue`, the sidebar) may go through all entries: the
  list works it out once.
- `e2e/` Playwright (`cloud.ts` for the fake WireCloud), `test/` setup and helpers of the unit tests, which replace
  Argon2id by a fast function. Unit tests can render views with
  `vue/server-renderer`; `e2e/passkey.spec.ts` uses a virtual authenticator.
  `e2e/profile.spec.ts` searches the files of the browser for private text,
  `e2e/combined.spec.ts` covers what several parts do together.
  `e2e/measure.ts` measures large vaults, only with `MEASURE=1`, about 35 minutes. A
  browser test which writes `srv:orgReport` calls `passEnded` first or holds
  `wirelock-orgs`.

## Structure (`packages/core`)

`@wirelock/core`, the only place with cryptography: the `wl1` format of
`docs/format.md`. Consumed as TypeScript source (no build), so it runs in
browsers and Node: WebCrypto and `hash-wasm` only, relative imports with
`.ts`. A format change needs new vectors: `node
packages/core/test/vectors/generate.mjs`.

## Structure (`packages/client`, `apps/server`, `apps/cli`)

- `docs/protocol.md` is the contract between both. A change of it goes into the
  document, the server and the client together.
- `packages/client`: `@wirelock/client`, requests and the rules of syncing and
  merging, without browser APIs. `sync.ts` and its neighbours decide, the
  extension stores. `shared.ts`, `moves.ts` and `pins.ts` are for vaults of
  organisations.
- `apps/cli`: the provisioner, a service of its own which gives new members of a
  team its key. Guide: `docs/provisioner.md`. Its session reaches only the
  routes of `SERVICE_ROUTES` (`lib/fresh.ts`).
- `apps/server`: Fastify, Prisma and better-auth. `routes/` check the input,
  `services/` do the work, `scripts/` are commands for the operator.
- The server never gets plaintext, the master password or the recovery key.
  Nothing a user has sent goes into the log, error messages neither.
- Errors are `ApiError` (`lib/errors.ts`) with a code of `docs/protocol.md`.
  `lib/fresh.ts` checks for a recent sign-in. `lib/format.ts` repeats forms and
  limits of the core; a test ties them together.
- A body may have 64 KiB; a route which needs more says so with `large` from
  `lib/body.ts` (guarded by `bodies.test.ts`). A request has 2 minutes to arrive.
- `routes/auth.route.ts` has the closed list of better-auth routes with their
  exact fields. A new one is added there on purpose, never by a wildcard.
- Private vaults and entries change only inside `withKeys` (`KeyService`) or
  `withVaults` (`ChangeService`): one writer per account. Inside of it, never enter
  `inTurn` again, it would wait for itself.
- `AUTH_MODE` is `local` (default, own accounts) or `wirecloud`: the server signs
  people in at WireCloud as an OpenID Connect client and hands the extension a
  one-time code for a session of at most 12 hours. Tokens of WireCloud are never
  stored, logged or passed on. People are matched by issuer and `sub`, never by
  email. Events of WireCloud take away access, never data. The code is in
  `wirecloud/`, the guide for operators is `docs/wirecloud.md`.
- Events lock in this order: `inTurn` for the events, people, companies (only the
  second pass of `org.deleted` differs, see its comment).
- For organisations the server locks in this order: keys of the person, people
  (`lockUser`), organisation (`lockOrg`). Whoever changes members, rights or teams
  takes `lockOrg`; whoever writes into shared vaults takes `shareOrgs` and reads
  the access only then. `lockProvisioner` comes before `lockOrg` wherever the
  provisioner may end.
- IDs are `ascii_bin` in the migrations, edited by hand: check a new
  migration for it.

## Organisations, teams and shared vaults

The rules are in `docs/format.md` and `docs/protocol.md`, the guide for operators
in `docs/organisations.md`. What is easy to break:

- The server may lie. It can name any member, key or right, so nothing it says
  replaces a pin, deletes something on the device or gives more than the device
  already knows. A key is sealed only to a pinned public key; the org key goes to a
  new admin only after a confirmation by click.
- Keys of vaults are opened only through `openShared` (`sharedKeys.ts`), rights are
  decided only in `rights.ts`, and again under the lock before each write.
- Whoever loses access makes the keys they could open stale. Nothing new is
  wrapped for a stale key, it is renewed first. On the server `dropOrgKey` comes
  before `dropTeamKeys`.
- A renewal is one request, stored as a whole or not at all, with exactly the
  recipients the server has (`requireSet`, under the lock).
- Whoever stops managing takes the unused access of a provisioner along
  (`managersGone`), also when the membership only rests.
- Changes of organisation keys need a proof of the user key (`withProof`).
- `wrap: ''` is a closed vault, `wrap: null` in a renewal a wrap which did not
  open. Public keys are checked in one place, `publicKey` in `lib/format.ts`.
- When WireCloud takes access, it ends at once, but keys and grants stay for 48
  hours in case it was a mistake.
- Every action of the log (`AuditService`) needs words in `utils/orgLog.ts` and in
  both languages. Titles never get into it.

## Passkeys and the check of links

Limits are described in `SECURITY.md` and `docs/security-notes.md`. What is easy to
break:

- Passkeys are in the Chrome build only (`import.meta.env.CHROME`); the Firefox build
  shows nothing of them. A prompt runs in a tab, never in the popup, each with an
  `AbortSignal`. No lock is held during it, everything is checked again after it.
- Records are in `local:passkeys`, for this browser only, and not trusted: one counts
  only if its `publicKey` equals that of its account (`readUsable`). They are written
  only inside `wirelock-vault`. Whoever removes an account for good calls
  `dropPasskeys` there; a move never does.
- Setting up a passkey takes the master password. No passkey step changes a password
  or recovery wrap.
- What waits to be saved is given out once, lives in memory for 60 seconds before and
  after a prompt, and goes on locking. If it is dropped, the user is told.
- The check of links never starts by itself, deletes nothing and never extends the
  session. `canCheck` decides what is asked, not `isPublic`; its lists of sites closed
  to extensions are copied from the browsers and can age.
- It asks with `mode: 'same-origin'`, never `cors`, which sends the ID of the extension
  to sites without access. Results are kept by entry ID, never with an address or title.
  No answer counts only once something has answered after it.
- If a step brings only silence, one or two addresses which have answered are asked
  again (`prove`), one question at a time, never at a busy host; their own silence is
  no result. If none answers, no silence counts whose request began before the
  question ended, and the run ends as `lost`.
- The list keeps its rows in place until the next visit or run (`places` in
  `LinksView.vue`), also a row which answers again.
- `dropResults` compares only the sealed content (`d`): a field outside of it which
  changes the address would leave an old result.
- `turnOff` asks for the server again in the same click, never after an `await`:
  Chromium takes that access along. The browser tests replace the permission API, so
  check this by hand in Chrome, Edge and Firefox before a release. The whole list is
  in `docs/releasing.md`.
- Chromium asks only once for what was allowed before: a granted request is no
  confirmation by the user.

## Data that must not get lost

- `writeRecords` runs only inside `wirelock-items`. No network call while that
  lock is held.
- A copy with unsent changes or open conflicts is never removed without a
  question. `stopped` in `srv:status`: nothing syncs until the user keeps the
  vaults here or signs out.
- Every form passes what it knew when it opened (`utils/changes.ts`,
  `OtherValue.vue`), so that only changed fields are written.
- A typed login password goes through `useFresh` or `MasterWarning` before it is
  sent: it could be the master password.

## Interface

- UI from `@wirecore/wirelayer-vue` (exact versions), icons from `@lucide/vue`;
  own plain markup where WireLayer has no component.
- No visible text in code: every text is in `locales/de.json` and
  `locales/en.json`. `utils/i18n.test.ts` checks the Vue templates for fixed
  text (not the script code) and that every key is used; a key built in code
  (``t(`prefix.${value}`)``) has to be listed there with its values.
- Locks in this order only: `wirelock-sync`, `wirelock-vault`,
  `wirelock-items`, `wirelock-session` (`utils/syncRunner.ts`, `utils/vault.ts`,
  `utils/session.ts`). `wirelock-attempt` and `wirelock-window`
  (`utils/wirecloud.ts`) belong to the sign-in window: never open it while
  holding one of the four. `wirelock-orgs` (`utils/orgKeys.ts`) comes before the
  vault lock and is never held together with `wirelock-sync`; `wirelock-restore`
  (`utils/recovery.ts`) comes before all others, `wirelock-anchors` after all.
  `wirelock-linkrun` is held during a whole check of links. `wirelock-links` comes
  before `wirelock-items`; no new address is asked while it is held, and its holder
  never waits for a request.
- An `Alert` never goes inside a `role="status"`: it is a live region itself.

## Environment

Node and npm run in containers only, never on the host:

```bash
docker compose exec wirelock_dev sh -c 'cd /workspace && npm test'
```

## Ports

| Port | Service                     |
| ---- | --------------------------- |
| 8100 | server                      |
| 8101 | phpMyAdmin                  |
| 8102 | maildev UI                  |
| 1027 | maildev SMTP                |
| 8103 | WXT dev server              |
| 8104 | server (e2e)                |
| 8105 | server with WireCloud (e2e) |
| 8106 | fake WireCloud (e2e)        |

## Database

`docker compose up -d` also starts MariaDB (`wirelock_db`), phpMyAdmin and
maildev for `apps/server`.
`.docker/db/init.sql` creates the test databases (`wirelock_test`,
`wirelock_e2e_test`, both emptied by the tests) and the shadow-database grant
for `prisma migrate dev`; it runs only when `db-data/` is empty.
`npm test` needs the running database, whose memory grows with each run: restart
`wirelock_db` before and after it.

The production images are checked with `sh scripts/prod-smoke.sh` (own project
`wirelock-smoke`, images with the tag `smoke`, removed at the end), in both modes.
`docker-compose.prod.yml` only names images. The build stage runs on the platform of
the build machine, so no native module may get into `dist/`. `overrides` in the root `package.json` hold patched versions
of indirect dependencies.

## Browser test (e2e)

Playwright builds the extension and drives it in Chromium, in its own
container, with a real server beside it (`first.setup.ts` makes
its first account). Not started by `docker compose up`; never run it next to heavy jobs
(memory):

```bash
docker compose --profile e2e run --rm wirelock_e2e sh -c 'cd /workspace && npm run e2e -w @wirelock/extension'
```

The browser tests run in Chromium only. Firefox is checked by hand.

The `@playwright/test` version must match `PLAYWRIGHT_VERSION` in
`.docker/e2e/Dockerfile`.

## Version and release

`node scripts/version.mjs check` and `node scripts/version.mjs set X.Y.Z[-rc.N]`
(in the container). The extension manifest takes the version from
`apps/extension/package.json`. `node scripts/release-notes.mjs X.Y.Z` prints the
section of the changelog, without which no release starts; a final version also needs
its date in the heading. `npm run zip -w @wirelock/extension` packs both browsers and
checks them. A pushed tag starts `.github/workflows/release.yml`, in which no `if` may
use `always()`, `failure()` or `cancelled()`, and no job that may write runs `npm ci`
or a build outside of Docker. Guide: `docs/releasing.md`.

`licences.txt` is made in `wxt.config.ts`. The build stops at a package without a
licence text and at an unknown virtual module. What to add is in `CONTRIBUTING.md`.

## Rules

- Package scope `@wirelock/*`, license `AGPL-3.0-only`, author `WireCore GmbH`.
- Manifest permissions are exactly `storage`, `tabs`, `alarms`, `contextMenus`,
  `unlimitedStorage`, `identity` (the sign-in window of WireCloud), plus `favicon` in Chrome only, and the optional `bookmarks`. No
  `host_permissions`; `optional_host_permissions` are exactly `http://*/*` and
  `https://*/*`: only the origin of the user's own server is requested when
  connecting, both only by the switch of the check of links. Never add a manifest `key`.
- The list of permissions is also in `scripts/extension-check.mjs`. A test compares it
  with the point above, so keep its form and add no other name in backticks there.
- Whoever changes permissions, requests or stored data also changes `docs/privacy.md`
  and `docs/store.md`.
- Vaults in the `wl1` format must stay readable. Data of versions before it is
  neither read nor deleted.
- Commits: short lowercase English sentences, signed off (`git commit -s`).
- Code, identifiers and docs are English.

## Memory

- vitest `--maxWorkers=2`; never run a Docker build, vitest and Playwright at
  the same time.
- The dev container has `mem_limit: 4g`, the one of the browser tests `5g`. Check `free -h` before heavy steps.
