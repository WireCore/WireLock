<p align="center">
    <img src="assets/wirelock.svg" alt="" width="160" height="160" />
</p>

<h1 align="center">WireLock</h1>

<p align="center">
    Encrypted bookmarks and notes in the browser, behind one master password.<br />
    WXT · Vue 3 · Web Crypto
</p>

<p align="center">
    <a href="#development"><b>Development</b></a> ·
    <a href="#documentation">Documentation</a> ·
    <a href="CONTRIBUTING.md">Contributing</a> ·
    <a href="SECURITY.md">Security</a>
</p>

## About

WireLock is a browser extension that keeps bookmarks and short notes encrypted.
You choose a master password; titles, addresses, folder names and notes are
encrypted in the browser before they are stored. You decide whether they stay
on this device or go into the browser's own sync storage. Syncing between
devices is untested for self-built installs and not to be relied on; it is no
backup. Keep the build folder where it is: loaded from another folder, the
extension shows an empty vault.

There is no WireLock server and no account today. The extension is not publicly
listed in a browser store; to use it, build it yourself (see
[Development](#development)). Its user interface is in German only; English is
planned.

**Please note:** the encryption has not been independently audited, and the
website icons next to bookmarks are loaded from Google. Read
[Privacy](#privacy) and [SECURITY.md](SECURITY.md) before you rely on it.

### Why WireLock

- **Encrypted before it is stored.** The vault data the extension stores does
  not reveal titles, addresses or note texts without your password or recovery
  key. Traces the browser keeps itself are not covered, see
  [Privacy](#privacy).
- **No account.** Once it is loaded, you only set a password.
- **Small and open.** The extension asks for few permissions (`storage`,
  `tabs`, `alarms`, plus `favicon` in Chrome) and no host permissions, and its
  source is here.

## Contents

- [Features](#features)
- [Privacy](#privacy)
- [Development](#development)
- [Tests](#tests)
- [Planned](#planned)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [License](#license)

## Features

- **Bookmarks, notes and folders** – save the current tab or any address,
  nest folders, move entries by drag and drop, edit and delete them.
- **Opening** – a bookmark in a new tab, or a bookmark or a whole folder in
  tabs, a new window or a private window (a whole folder in a private window
  needs the extension to be allowed there).
- **Two places to store** – _Local_ (this device only) or _Browser cloud_, the
  browser's sync storage (`storage.sync`), where the browser vendor holds the
  encrypted data. Syncing between devices is untested for self-built installs:
  do not rely on it or treat it as a backup. You can switch later in the settings. The browser limits sync
  storage tightly: expect room for about 200 entries at most, fewer with long
  notes. The settings show a higher number (412), which is a known bug. In
  browser sync storage a note longer than about 5,900 characters is currently not
  saved and the extension shows no message.
- **Recovery key** – shown when the vault is created, to set a new master
  password if you forget yours. Without password and recovery key the data is
  lost.
- **Lock timer** – by default the password is asked every time the popup
  opens; you can stay unlocked for a number of minutes after closing it, and
  lock at once with one click.

## Privacy

- **Vault data** is stored encrypted, either on this device or in the
  browser's sync storage. The preference which of the two you use is itself
  kept in sync storage.
- **Website icons:** to show the icon of a bookmark, the extension asks
  `www.google.com/s2/favicons` for it. **This sends the domain of each
  displayed bookmark to Google**, also when you store locally. This is a known
  limitation and is planned to change.
- **Traces in the browser:** the domains of your bookmarks can also remain in
  the browser's cache in clear text, and opened bookmarks land in the browser
  history.
- WireCore receives nothing: there is no WireCore server, no analytics and no
  telemetry in the extension.

## Development

Everything runs in Docker; nothing needs Node on the host. The containers run
as user id 1000.

```bash
docker compose up -d --build
docker compose exec wirelock_dev sh -c 'cd /workspace && npm ci'
docker compose exec wirelock_dev sh -c 'cd /workspace && npm run build -w @wirelock/extension'
```

To try the extension in Chrome or Chromium, open `chrome://extensions`, turn on
developer mode and load `apps/extension/.output/chrome-mv3` as an unpacked
extension. `npm run build:firefox -w @wirelock/extension` builds
`apps/extension/.output/firefox-mv2`; the Firefox build does not work yet: loaded
as a temporary add-on it stops at the loading screen, because the manifest has no
add-on ID, which `storage.sync` needs.

For development with reloading, run
`npm run dev -w @wirelock/extension` in the container and load
`apps/extension/.output/chrome-mv3-dev` instead. `docker compose up` also
starts MariaDB, phpMyAdmin and a mail catcher; the extension does not use them,
they are there for the planned server.

| Port | Service                   |
| ---- | ------------------------- |
| 8100 | server (planned)          |
| 8101 | phpMyAdmin                |
| 8102 | maildev UI (SMTP on 1027) |
| 8103 | WXT dev server            |

| Folder           | Content                                         |
| ---------------- | ----------------------------------------------- |
| `apps/extension` | The browser extension (WXT, Vue 3, Tailwind)    |
| `scripts`        | `version.mjs`: check and set the version number |

## Tests

```bash
docker compose exec wirelock_dev sh -c 'cd /workspace && npm test'
docker compose exec wirelock_dev sh -c 'cd /workspace && npm run lint && npm run typecheck && npm run format:check'
```

The browser tests (Playwright) build the extension and drive it in Chromium,
in a container of their own:

```bash
docker compose --profile e2e run --rm wirelock_e2e sh -c 'cd /workspace && npm run e2e -w @wirelock/extension'
```

## Planned

Not available today: a server with synchronisation between devices, sharing
with teams, sign-in with WireCloud, import and export, search and tags, an
English user interface, and a new encryption format.

## Documentation

| Document                           | Content                                  |
| ---------------------------------- | ---------------------------------------- |
| [SECURITY.md](SECURITY.md)         | Reporting, encryption, known limitations |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How to contribute                        |
| [CHANGELOG.md](CHANGELOG.md)       | What changed in each release             |

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).
Please report security vulnerabilities privately as described in
[SECURITY.md](SECURITY.md), not in a public issue.

## License

[AGPL-3.0-only](LICENSE). Whoever runs a modified version of WireLock for
others has to offer them its source code.
