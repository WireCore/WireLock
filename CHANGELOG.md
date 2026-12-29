# Changelog

All notable changes to WireLock. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org).

## [Unreleased]

### Changed

- The extension moved into a new open source repository under the AGPL, as
  `apps/extension` of a monorepo with a dev container, lint, type check, unit
  and browser tests and CI.
- New encryption format `wl1` ([docs/format.md](docs/format.md)): Argon2id
  instead of PBKDF2, a key per vault and per entry.
- **Vaults of versions up to 0.2.0 are not read.** There is no migration and no
  export. Before you replace the old version, copy what you need out of it and
  reset it there; then set up the new version from scratch. Without that reset
  the old data stays where it is, and in the browser cloud it takes up part of
  the 100 KB.
- Chrome 133 or newer is needed.
- New WireLock icon in the browser toolbar, on the unlock screen and in the
  README.
- New interface for popup and full page, built with WireLayer.
- WireLock now stays unlocked until you have not used it for 15 minutes; 5
  minutes, 1 hour and until the browser closes can be chosen. _Ask every time_
  and free numbers of minutes are gone: a stored value outside these choices
  counts as 15 minutes.
- Deleting moves entries and folders to the trash and offers an undo, instead of
  removing them at once. A folder with something in it asks first.
- Lists show 100 entries at a time, so that thousands of them stay usable.
- New permissions `contextMenus`, `unlimitedStorage` (Chrome otherwise allows
  10 MB on a device) and `identity` (the window for signing in through WireCloud). Optional, asked for only when needed: `bookmarks` for an
  import from the browser, the address of your server, and access to all websites for
  the check of links.
- Moving to the other storage location checks the copy before it switches, and
  never overwrites a different version of your vaults there.
- Each device keeps its own choice of the storage location. It used to be
  synced, so that a setup or move on one device switched the others too.

### Added

- A third place for your vaults: a server which you
  [run yourself](docs/self-hosting.md). It syncs several devices, gets only
  encrypted entries, and every device goes on working offline.
- Sign-in with e-mail and login password, two-factor sign-in with an
  authenticator app and backup codes, and invitation codes for a server.
- A server can sign people in through WireCloud instead of having accounts of its
  own: with the companies, teams and roles from there, and access that ends when it is
  taken away there. See [docs/wirecloud.md](docs/wirecloud.md).
- **Organisations**, on a server: invite members, group them into teams and share vaults
  with people or teams, to read, edit or manage. Vault keys are encrypted for each of them
  on the device. See [docs/organisations.md](docs/organisations.md).
- When somebody loses the access, WireLock renews the keys by itself and lists the entries
  that person could know.
- **Check keys** shows fingerprints to compare, and asks when a key is suddenly another one.
- If an organisation allows it, admins can restore the access of a member who has lost master
  password and recovery key. Private vaults stay closed to them.
- A log of the organisation for owners and admins, kept for 90 days.
- With WireCloud, companies can share vaults too. A plan can limit how many.
- For operators: a [provisioner](docs/provisioner.md) hands out the keys of teams while no
  admin is online. The server changes its database for organisations at the first start:
  make a [backup](docs/self-hosting.md#updates) before, as an older server cannot use it
  afterwards.
- If two devices changed the same entry, WireLock merges what it can and asks for
  the rest: choose a version field by field, or keep both.
- Moving all vaults to a server and back, which can be continued or cancelled
  after an interruption.
- A full page with sidebar, folder tree, list, details and settings.
- Several vaults, opened by one master password; entries and folders can be
  moved between them.
- Notes on bookmarks and titles on notes.
- Messages for a full browser cloud, with how much is used, and for an entry
  which is too large for it.
- Entries which cannot be decrypted are shown as unreadable and can be deleted.
- English user interface, and settings for language and colours.
- Printing the recovery key.
- A trash: deleted entries can be restored for 30 days, then they are removed.
- Tags in ten colours for bookmarks and notes, with a view to manage them.
- Search in titles, addresses, notes and tag names, and a filter by tags, in the
  popup and on the full page.
- Quick save from the context menu of a page or link and with Alt+Shift+L, with
  a default folder and a question when the address is saved already.
- Import of bookmarks from an HTML file or from the browser, with a preview.
- Export of the bookmarks as an HTML file, which is **not encrypted**.
- Encrypted backup of all unlocked vaults in one file with a password of its
  own, and restoring it.
- Finding bookmarks which are saved twice, to merge or keep them.
- Saving all tabs of a window into a new folder, from the popup or the context menu.
- Unlocking with a passkey in Chrome and Edge, beside the master password and for this
  browser only. It takes an authenticator with the PRF extension of WebAuthn.
- **Check links** finds bookmarks whose page is gone or does not answer. It is off until you
  allow the access to all websites, and deletes nothing. Results are kept while it runs, also
  those of sites which do not answer.
- _Create a new vault_ on the lock screen, beside vaults which are there already.
- Firefox build that starts (Firefox 153 or newer).

### Removed

- Website icons are no longer loaded from Google. Chrome shows the icons it has
  itself (new permission `favicon`), Firefox the first letter of the title.

### Fixed

- A failed save shows a message and keeps your input, for example when the
  browser cloud is full or a note is too long for it.
- Addresses which would run script (`javascript:`, `data:`, `vbscript:`) are
  not saved or opened; an address without a scheme gets `https://`.
- Two devices which set up the browser cloud separately no longer overwrite
  each other's data.
- Saving in two places at the same time, for example in the popup and on the
  full page, no longer drops entries from the list.
