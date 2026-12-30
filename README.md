<p align="center">
    <img src="assets/wirelock.svg" alt="" width="160" height="160" />
</p>

<h1 align="center">WireLock</h1>

<p align="center">
    Encrypted bookmarks and notes in the browser, behind one master password.
</p>

<p align="center">
    <a href="#install"><b>Install</b></a> ·
    <a href="#self-hosting">Server</a> ·
    <a href="#documentation">Documentation</a> ·
    <a href="CONTRIBUTING.md">Contributing</a> ·
    <a href="SECURITY.md">Security</a>
</p>

## About

WireLock is a browser extension that keeps bookmarks and short notes encrypted.
You choose a master password. Titles, addresses, notes and the names of folders
and vaults are encrypted in the browser before they are stored. It is for people who do not
want to leave their bookmarks readable, on their own or in a team.

You decide where they are stored: only on this device, in the browser's own sync storage, or on a
server which you [run yourself](docs/self-hosting.md). The server is in this repository too. It syncs
several devices, lets people share vaults, and stores entries only encrypted.

![The full page: folders and tags on the left, the list, and the selected bookmark with its note](docs/images/en-page.png)

![The popup: folders and entries, and the details of a bookmark](docs/images/en-popup.png)

**Please note:** the encryption has not been independently audited. Read
[Privacy](#privacy) and [SECURITY.md](SECURITY.md) before you rely on it.

### Why WireLock

- **Encrypted before it is stored.** The vault data the extension stores does
  not reveal titles, addresses or note texts without your password or recovery
  key. Traces the browser keeps itself are not covered, see
  [Privacy](#privacy).
- **No account needed.** Once it is installed, you only set a password. Only a
  server of your own asks for a sign-in.
- **Small and open.** The extension asks for few permissions (`storage`,
  `tabs`, `alarms`, `contextMenus`, `unlimitedStorage`, `identity`, plus
  `favicon` in Chrome). It asks for `bookmarks` only when you import from the browser,
  for the address of your server only when you connect to one, and for access to
  all websites only when you switch on the check of your links. Its source is
  here.

## Contents

- [Install](#install)
- [Features](#features)
- [Known limits](#known-limits)
- [Locked out](#locked-out)
- [Privacy](#privacy)
- [Development](#development)
- [Tests](#tests)
- [Self-hosting](#self-hosting)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [License](#license)

## Install

### Chrome, Edge and other browsers based on Chromium

Version 133 or newer is needed. Open
[WireLock in the Chrome Web Store](https://chromewebstore.google.com/detail/kbfhfaiogldnljcdnbfbahdmadnckfob)
and add it. Edge asks first whether it may install extensions from other stores.

If the store does not find it, the entry is not open to everybody yet. Then load WireLock by hand:

1. Download `wirelock-extension-X.Y.Z-chrome.zip` from the
   [list of releases](https://github.com/WireCore/WireLock/releases) and unpack it into a folder which you keep.
2. Open `chrome://extensions` and turn on _Developer mode_.
3. Choose _Load unpacked_ and pick that folder.

Loaded this way, WireLock does not update itself: replace the content of the folder and click the reload
button on `chrome://extensions`. Keep the folder where it is, because from another folder the extension starts
empty. The one from the store is another extension for the browser and starts empty too. To take your
vaults along, make an encrypted backup under _Import and export_ and restore it there.

### Firefox

WireLock is not in the Firefox store, and Firefox installs only signed extensions for good. To try it
in Firefox 153 or newer, download `wirelock-extension-X.Y.Z-firefox.zip`, open
`about:debugging#/runtime/this-firefox`, choose _Load Temporary Add-on_ and pick the file. **Firefox removes it
when it closes.** Load it again after each start, and do not rely on the vault there surviving that.

### Check a download

Each release has a file `SHA256SUMS`. Put it beside the zip:

```bash
sha256sum --check --ignore-missing SHA256SUMS
```

## Features

- **Bookmarks, notes and folders** – save the current tab or any address, add
  a note to a bookmark or a title to a note, nest folders, move entries by drag
  and drop, edit and delete them.
- **Search and tags** – give bookmarks and notes coloured tags. The search in
  the popup and on the full page finds words in titles, addresses, note texts
  and tag names across all unlocked vaults, and a filter shows what has all
  chosen tags. It runs only in the open page; nothing about it is stored.
- **Trash** – what you delete goes to the trash, with an undo right after; a
  folder with something in it asks first and comes back as a whole. In the popup
  and on the full page you can restore it, delete it for good or empty the
  trash. After 30 days it is removed for good; with several accounts in one
  browser, that of another one once it has been opened. With a server, the
  server counts the days. An unreadable entry, and what does not
  fit into the trash because the browser cloud is full or the entry too large
  for it, is deleted for good after a question.
- **Several vaults** – one master password opens all of them, and they are
  stored in the same place. Create, rename and delete them on the full page,
  and move entries and folders between them. Every vault has its own key;
  deleting one asks you to type its name, and the last one stays.
- **Quick save** – _Save to WireLock_ in the context menu of a page or a link,
  or the shortcut Alt+Shift+L, saves into your default folder or asks for
  another one. While WireLock is locked it asks for the password first, and an
  address which is saved already asks before it is saved again. The settings
  choose the default folder, hide the context menu and lead to the shortcut.
- **Save all tabs** – _Save tabs_ in the popup, or _Save all tabs_ in the context
  menu, puts the tabs of the window into a new folder, in their order. You choose
  the name, the vault and the tabs; those saved already are marked. Either all of
  them are saved or, if they do not fit, none. The tabs stay open.
- **Import and export** – take over bookmarks with their folders, notes and
  tags from the HTML file every browser can export, or folders you choose from
  this browser. A preview shows what is new; addresses which are saved already
  are skipped. The export writes the bookmarks of all unlocked vaults into an
  HTML file other browsers can read, after asking for the master password. This
  file is **not encrypted**, and notes of their own are not in it.
- **Duplicates** – _Import and export_ says when addresses are saved twice, in
  any unlocked vault. Choose the entry which stays: it gets the notes and tags
  of the others, which go to the trash. Or keep them all, and WireLock does not
  ask again until another one is added.
- **Check links** – finds bookmarks whose page is gone or does not answer. It is
  off until you switch it on, asks the pages only when you click, and deletes
  nothing. Pages which want a sign-in or refuse programs count as reachable. It
  leaves out addresses which are recognisably in your own network, and the few sites the browser closes
  to extensions. The pages and your network see the requests, see
  [Privacy](#privacy).
- **Encrypted backup** – all unlocked vaults of your own with folders, tags and the trash in
  one file, protected with a password of its own. Restoring it needs only the
  file and this password, also after a reset or on another device, and you
  choose whether entries which are there already are kept, kept twice or
  replaced. Without its password a backup **cannot be opened**, not even with
  the master password or the recovery key. Unreadable entries are not in it. If
  two devices restore the same backup of a deleted vault before they have synced,
  two vaults of that name appear, and each entry in both asks which one to keep;
  nothing is lost.
- **Popup** – your folders and the entries without one, saving the current
  page, new notes, and the details of an entry. A click on a bookmark opens it.
- **Full page** – a sidebar with all entries, bookmarks, notes and the folder
  tree, the list, the selected entry next to it, and the settings. The popup
  opens it with _Open full page_ or the settings button.
- **Opening** – by right-click, a bookmark or a whole folder in tabs, a new
  window or a private window (a private window needs the extension to be
  allowed there). The popup and the folder actions of the full page also open
  all links of a folder in tabs. From 11 links on, WireLock asks first.
- **Three places to store** – _Only in this browser_ (this device only),
  _Browser cloud_ or _WireLock server_. You can move all your open vaults later
  in the settings. The old copy goes only when everything has arrived and was
  checked, and an interrupted move can be continued or cancelled. Each device
  keeps its own choice.
- **Your own server** – sign in on every device with an e-mail address and a
  login password, if you like with an authenticator app and backup codes. The
  master password never goes to the server. Every device has an encrypted copy:
  offline everything goes on, and the changes are sent later. A device sends a change after
  seconds and asks for those of others when you open WireLock, and every five minutes while the
  browser runs. If two devices
  changed different fields of an entry, WireLock merges them; if they changed the
  same one, it asks which version stays, or keeps both. The settings lead to the
  login password, two-factor sign-in, invitation codes for the admin, and
  signing out, which removes the copy and your passkeys from the device and says
  beforehand what would be lost. A server can also sign people in through WireCloud, the account
  service of WireCore, see [docs/wirecloud.md](docs/wirecloud.md). If another device deletes the vaults on the server, the copies
  go too; a device with changes which were never sent keeps its copy and asks.
  An account holds 50,000 entries and 200 vaults, and a single entry about
  750 KB. If the server is gone for good, create a backup, sign out, set up a new
  vault and restore the backup. After a move away from the server, this device
  counts the 30 days of the trash from the time of deletion, so older entries can
  be removed at once.
- **Organisations** – on a server, share vaults with other people. Invite members,
  put them into teams, and give a person or a team the right to read, edit or manage
  a vault. Every vault key is encrypted for each of them on your device, so neither the
  server nor somebody who steals its data can read shared vaults. **A malicious server
  can**, for vaults of a team: it says who is in the team, and
  [can invent somebody](docs/security-notes.md#keys-of-teams). Your private vaults stay
  closed to it. When somebody leaves, WireLock renews the
  keys and lists what that person could know. If you allow it, admins can give a
  member back the access to the vaults of the organisation; private vaults stay
  closed to them. A small service, the [provisioner](docs/provisioner.md), can hand
  out the keys of teams while nobody is online. See
  [docs/organisations.md](docs/organisations.md).
- **Browser cloud** – the browser's sync storage (`storage.sync`), where the
  browser vendor holds the encrypted data. We have not tested the sync between two
  devices yet: do not rely on it or treat it as a backup. To use
  your vaults on a second device, choose the browser cloud there too.
  Devices which were set up separately do not merge: their vaults lie side by
  side and share the space, and the password decides which ones open. _Create a
  new vault_ on the lock screen sets up one of your own beside those which are
  there, with a password which opens none of them yet. If both
  have the same password, WireLock opens the ones this device opened last. To
  open the others, change the password of the open ones in the settings, lock
  and enter the old password, or use the recovery key of the others. The
  settings say when there are other vaults.
  The browser limits sync storage tightly: 100 KB in all and 8 KB per entry.
  That is about 200 bookmarks: 206 with a title of 40 and an address of 80
  characters each, 172 if each of them also has two of ten tags, fewer with long
  notes. What is in the trash counts too. WireLock keeps 1 KB of the 100 KB
  free, so that you can still recover or change your password when it is full.
  The settings show how much is used, including that 1 KB. A save which does not
  fit shows a message, and your input stays.
- **Damaged data** – an entry which cannot be decrypted is listed as unreadable
  and kept until you delete it or its vault. A vault which cannot be opened is
  not listed.
- **Recovery key** – shown when you set WireLock up, to set a new master
  password if you forget yours; you can copy, save or print it and create a new
  one in the settings. If you have lost both, see [Locked out](#locked-out) first.
- **Passkey** – in Chrome and Edge, unlock with fingerprint, face, device PIN or a
  security key instead of typing the master password, which goes on working. A
  passkey counts in one browser only. WireLock neither syncs it nor puts it into a backup. Setting
  one up takes the master password; up to ten are possible. From the popup it leads
  into a tab, because the question of the browser would close the popup. The
  authenticator has to support the PRF extension of WebAuthn; WireLock says so if
  it does not. Not in Firefox. What it means for a lost device is in
  [SECURITY.md](SECURITY.md#known-limitations).
- **Master password from a password manager** – you can keep the master password as an
  entry in WireVault or another password manager and copy it from there. An extension
  cannot fill in the page of another one, so you paste it yourself. Other programs can
  read the clipboard, and your system may keep it or sync it to other devices. In Chrome
  and Edge a passkey is more convenient. **Firefox offers to save the master password itself**
  when you type it into WireLock, though WireLock asks it not to. Say no: anyone who can open the
  passwords saved in Firefox could then open your vaults. If Firefox syncs passwords, it also
  takes the saved one to the other devices of your Mozilla account.
- **Locking** – WireLock stays unlocked until you have not used it for 15
  minutes (also 5 minutes, 1 hour, or until the browser closes). The popup and
  the full page share this session, and _Lock_ ends it at once.
- **Appearance** – language (as the browser, German or English) and colours (as
  the system, light or dark).

## Known limits

- **Browser cloud:** a browser has no lock across devices. If you change the
  master password or the recovery key on two devices before they have synced,
  one change undoes the other. And if two devices write at the same time while
  the browser cloud is almost full, both can find enough room, though together
  they do not fit.
- **Interrupted move to a server:** if the account there existed before the move
  or another device has used it since, what you delete here before you continue
  can be back afterwards. Delete it again.
- **A vault whose key on the server does not open on a device** cannot be
  settled or deleted on that device.
- **The check of links can be wrong.** A page which says "not found" without the
  status for it, or a domain which is for sale, counts as reachable. "No answer"
  can also mean a wrong certificate, a redirect without an end, a port the browser
  blocks, a redirect to a site it closes to extensions, or a connection which was
  lost for a moment. Look before you delete. Many bookmarks at one host take long,
  as they are asked one after the other. A check ends when WireLock locks or the page is
  closed. What was stored by then stays, and a new check asks every link again.
- **Very many entries make it slow.** With 5,000 entries, unlocking took about 2
  seconds and saving 0.4, and a new device showed the entries after 3.5. With
  50,000, unlocking took 11 to 12 seconds and saving 4, and a new device showed
  the entries after 33. After a change, WireLock stood still for about 0.1
  seconds with 5,000 entries and 0.7 with 50,000. Measured on 2026-12-29 in
  Chromium on a computer with an Intel Core i5-8600T, with the server on the same
  machine.

## Locked out

Do not delete anything before you have gone through this in order. Unless you have your latest recovery
key, do not lock WireLock or sign out before that either:

1. **You have your latest recovery key:** choose _Use recovery key_ on the lock screen,
   enter it and choose a new master password. Each new key and each use of one replaces
   the key before it. With a server this needs the connection, and WireLock may ask for
   your login password, or open the sign-in window of WireCloud if your server uses that.
2. **You do not, but WireLock is still unlocked somewhere, or a passkey opens it:** do not
   lock it, do not sign out and do not reset anything: signing out of a server and a reset
   remove the passkeys too. Choose _Settings → Recovery key → Create new_ there,
   store the new key, and only then go on with step 1. That does not take the old master
   password. With a server it needs the connection too, and perhaps a sign-in as in
   step 1. Create an encrypted backup as well, as a second net.
3. **You are in an organisation on a server:** ask an admin before you delete anything. They
   can give you back what is shared with you there, not your private vaults, and only if the
   organisation [has allowed it](docs/organisations.md#when-somebody-has-lost-master-password-and-recovery-key)
   and you had compared its key before.
4. **None of this helps:** then nobody can open these vaults, not even the admin of a server,
   and you start again. If you have an encrypted backup, you can restore it into the new
   vault with the password of the backup.
    - In this browser and in the browser cloud, _Create a new vault_ on the lock screen
      deletes nothing. The reset deletes **all** vaults stored in that place, also those with
      another password, and in the browser cloud on all devices.
    - With a server, only the reset leads to a new vault there. It deletes all your vaults there, for
      all devices, and your keys. With them you lose the access to vaults shared with you,
      until others give it to you again.

**Login password of a server forgotten, or the authenticator app lost:** this is not
your master password, and your vaults stay as they are. See
[Locked out](docs/self-hosting.md#locked-out) in the guide for the server. A login
at WireCloud is reset at WireCloud.

## Privacy

In short: nobody but you can read the entries in your private vaults, apart from the
[known limitations](SECURITY.md#known-limitations). Vaults of an organisation can be read by those they are
shared with and, unless that is switched off, by all its owners and admins and by a
[provisioner](docs/provisioner.md), if there is one. The privacy policy is
[docs/privacy.md](docs/privacy.md). In more detail:

- **Vault data** is stored encrypted: on this device, in the browser's sync
  storage or on your server, with a copy on each device. How many vaults and
  entries there are and how large they are is not hidden, see
  [SECURITY.md](SECURITY.md#known-limitations). The preference which of the
  places you use is kept on this device only.
- **Your own server** sees more than that, for example your e-mail address,
  when you write and with whom you share which vault, see [docs/security-notes.md](docs/security-notes.md). WireLock
  sends requests to the address you entered, and only after you have
  allowed it. Apart from the check of links and the sign-in through WireCloud it
  calls up nothing else.
- **Check links:** while it runs, your browser calls up the address of each
  bookmark in the unlocked vaults that it can check. Each site learns that
  somebody with your IP address, browser and language asks for this very address.
  A site to which it redirects learns the same, but sees the address it is sent to, not
  that of the bookmark. Your network sees at least which sites. No cookies, no sign-in and nothing which
  names WireLock go along. Your WireLock server is not involved. The results stay on this
  device, unencrypted, by the internal ID of the entry and without its address or
  title. Details are in
  [docs/security-notes.md](docs/security-notes.md#what-the-check-of-links-gives-away).
- **Passkeys:** your browser, device or security key keeps the passkey, and some browsers sync
  it with their own account. WireLock keeps its name
  and your key encrypted for it, on this device only. Your WireLock server never hears of it.
- **A server with WireCloud** opens the sign-in page of WireCloud in a window of
  the browser. Then WireCloud learns who signs in to which server and when, but
  nothing about your vaults, and the server also knows your name, your companies
  and teams, see
  [docs/security-notes.md](docs/security-notes.md#a-server-with-wirecloud).
- **Website icons:** in Chrome, the icon of a bookmark comes from the icons the
  browser already has (`favicon` permission); the extension contacts no server
  for it. Firefox has no such source, so there you see the first letter of the
  title.
- **Traces in the browser:** opened bookmarks land in the browser history, and
  what you copy lands in the clipboard.
- **Permissions:** `storage` for the vault, `tabs` to read the address and
  title of the page or the tabs you save and to find an open WireLock tab, `alarms` to
  lock on time and to clear the trash after 30 days, `contextMenus` for _Save
  to WireLock_ on right-click, `unlimitedStorage` because Chrome otherwise
  stops at 10 MB on this device, `identity` for the window in which you sign in
  through WireCloud, only at a server that uses it, and in Chrome `favicon`. `bookmarks` is optional:
  the browser asks you when you import from it, WireLock only reads, and gives
  the permission back right after reading. Access to a website is optional too:
  the browser asks for the address of your server when you connect, and signing
  out gives that back. It asks for all websites when you switch on the check of
  links, and switching it off gives that back. Chrome and Edge ask only the first time
  for something you have allowed once.
- **HTML export:** the exported file is not encrypted. Whoever has it can read
  titles, addresses, notes and tags; delete it when you no longer need it.
- **Encrypted backup:** without its password, the file shows when it was made and
  how large it is, but no titles, addresses or names. WireLock does not store
  this password.
- **Quick save:** until you unlock, the title and address of the page are only
  in memory. The context menu never shows the names of your folders or vaults,
  because the browser stores its texts.
- WireCore receives nothing unless you sign in through WireCloud: there are no
  analytics and no telemetry, neither in the extension nor in the server.

## Development

Everything runs in Docker; nothing needs Node on the host. You need `git`, Docker with
its Compose plugin, about 8 GB of disk space and 6 GB of free memory. The containers run as user id 1000:
if `id -u` prints another number, they cannot write into your clone.

Do not copy `.env.example` to `.env` in a folder you develop in: it switches every
`docker compose` command there to the production server
(`docker-compose.prod.yml`). To build a [server](docs/self-hosting.md#building-it-yourself) too, use a
second clone.

```bash
git clone https://github.com/WireCore/WireLock.git && cd WireLock
docker compose up -d --build
docker compose exec wirelock_dev sh -c 'cd /workspace && npm ci'
docker compose exec wirelock_dev sh -c 'cd /workspace && npm run build -w @wirelock/extension'
```

To try the extension in Chrome or Chromium (133 or newer), open
`chrome://extensions`, turn on developer mode and load
`apps/extension/.output/chrome-mv3` as an unpacked extension.

For Firefox, run `npm run build:firefox -w @wirelock/extension` in the container and load
`apps/extension/.output/firefox-mv3/manifest.json` as described under [Firefox](#firefox).

`npm run zip -w @wirelock/extension` in the container builds both and packs them, like those of a release,
into `apps/extension/.output`.

For development with reloading, run
`npm run dev -w @wirelock/extension` in the container and load
`apps/extension/.output/chrome-mv3-dev` instead.

`docker compose up` also starts MariaDB, phpMyAdmin and a mail catcher for the
server. Create its tables once, then start it with reloading:

```bash
docker compose exec wirelock_dev sh -c 'cd /workspace/apps/server && npx prisma migrate deploy'
docker compose exec wirelock_dev sh -c 'cd /workspace && npm run dev -w @wirelock/server'
```

| Port | Service                   |
| ---- | ------------------------- |
| 8100 | server                    |
| 8101 | phpMyAdmin                |
| 8102 | maildev UI (SMTP on 1027) |
| 8103 | WXT dev server            |

In the extension, connect to it with `http://localhost:8100`.

Ports and container names are fixed in `docker-compose.yml`. If one is taken already, or for a second clone,
change them there: the left number is the port on your computer. With another port for the server, change
`PUBLIC_URL` too. Docker takes clones whose folders have the same name for one project: give the folder of
the second one a name of its own.

| Folder            | Content                                      |
| ----------------- | -------------------------------------------- |
| `apps/extension`  | The browser extension (WXT, Vue 3, Tailwind) |
| `apps/server`     | The sync server (Fastify, Prisma, MariaDB)   |
| `apps/cli`        | The provisioner of an organisation           |
| `packages/client` | Sync with the server and merging of changes  |
| `packages/core`   | The cryptography and the storage format      |
| `scripts`         | Version, packing and checking a release      |

## Tests

```bash
docker compose exec wirelock_dev sh -c 'cd /workspace && npm test'
docker compose exec wirelock_dev sh -c 'cd /workspace && npm run lint && npm run typecheck && npm run format:check'
```

The browser tests (Playwright) build the extension, start a server with a
database of its own and drive both in Chromium, in a container of their own:

```bash
docker compose --profile e2e run --rm wirelock_e2e sh -c 'cd /workspace && npm run e2e -w @wirelock/extension'
```

`sh scripts/prod-smoke.sh` on the host builds the production image of the server
and tries it out, with accounts of its own and with WireCloud. It removes only what it has started itself.

## Self-hosting

A server is only needed to sync several devices without the browser cloud, or to share vaults. It takes a
Linux machine with Docker, a domain and a reverse proxy with TLS. The images are `wirecore/wirelock` on Docker
Hub and `ghcr.io/wirecore/wirelock`, for Intel, AMD and ARM with 64 bits.

The server keeps the encrypted vaults of several devices and accounts, and gets neither
a master password nor readable entries. [docs/self-hosting.md](docs/self-hosting.md)
leads from the first start to backups and updates. The server has accounts of its own,
or signs people in through WireCloud: [docs/wirecloud.md](docs/wirecloud.md).

## Documentation

| Document                                         | Content                                   |
| ------------------------------------------------ | ----------------------------------------- |
| [SECURITY.md](SECURITY.md)                       | Reporting, encryption, known limitations  |
| [docs/format.md](docs/format.md)                 | The encrypted storage format              |
| [docs/organisations.md](docs/organisations.md)   | Sharing vaults, for owners and admins     |
| [docs/self-hosting.md](docs/self-hosting.md)     | Running the server                        |
| [docs/provisioner.md](docs/provisioner.md)       | Running a provisioner                     |
| [docs/wirecloud.md](docs/wirecloud.md)           | A server with accounts of WireCloud       |
| [docs/security-notes.md](docs/security-notes.md) | What the server sees and what it does not |
| [docs/protocol.md](docs/protocol.md)             | How a client talks to the server          |
| [docs/privacy.md](docs/privacy.md)               | Privacy policy                            |
| [CONTRIBUTING.md](CONTRIBUTING.md)               | How to contribute                         |
| [docs/releasing.md](docs/releasing.md)           | Making a release, for maintainers         |
| [docs/store.md](docs/store.md)                   | The entry in the Chrome Web Store         |
| [CHANGELOG.md](CHANGELOG.md)                     | What changed in each release              |

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).
Please report security vulnerabilities privately as described in
[SECURITY.md](SECURITY.md), not in a public issue.

## License

[AGPL-3.0-only](LICENSE). Whoever runs a modified version of WireLock for
others has to offer them its source code.
