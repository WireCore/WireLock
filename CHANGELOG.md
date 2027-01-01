# Changelog

All notable changes to WireLock. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org).

## [Unreleased]

## [0.3.0] - 2027-01-01

The first public version. The extension is new from the ground up, and there is a server for it.

**Coming from 0.2.0 or older:** vaults of these versions are not read. There is no migration and no export.
Before you update, copy what you need out of the old version and reset it there, then set up the new one from
scratch. Without that reset the old data stays where it is, and in the browser cloud it takes up part of the
100 KB.

### Added

**Entries**

- Bookmarks with a note, notes with a title, nested folders, and several vaults which one master password
  opens. Entries and folders can be moved between them.
- Tags in ten colours, and a search in titles, addresses, notes and tag names, in the popup and, as a
  dialog (Ctrl+K), on the full page.
- A trash: deleted entries can be restored for 30 days, with an undo right after deleting.
- Quick save from the context menu of a page or link and with Alt+Shift+L, with a default folder and a question
  when the address is saved already.
- Saving all tabs of a window into a new folder.
- Finding bookmarks which are saved twice, to merge or keep them.
- **Check links** finds bookmarks whose page is gone or does not answer. It is off until you allow the access
  to all websites, and deletes nothing.
- Import of bookmarks from an HTML file or from the browser, with a preview, and export as an HTML file, which
  is **not encrypted**.
- An encrypted backup of all unlocked vaults of your own in one file with a password of its own.

**Interface**

- A full page with sidebar, folder tree, list, details and settings, beside the popup.
- English and German, light and dark.
- Unlocking with a passkey in Chrome and Edge, beside the master password and for this browser only. It takes
  an authenticator with the PRF extension of WebAuthn.
- Printing the recovery key, and _Create a new vault_ on the lock screen, beside vaults which are there already.
- Messages for a full browser cloud, with how much is used, and entries which cannot be decrypted are shown and
  can be deleted.

**Server**

- A third place for your vaults: a server, either the one which WireCore runs in WireCloud or one which you
  [run yourself](docs/self-hosting.md). It syncs several
  devices, gets only encrypted entries, and every device goes on working offline.
- If two devices changed the same entry, WireLock merges what it can and asks for the rest.
- Sign-in with e-mail and login password, two-factor sign-in with an authenticator app and backup codes, and
  invitation codes. Or sign-in [through WireCloud](docs/wirecloud.md), with the companies, teams and roles from
  there.
- Moving all vaults to a server and back, which can be continued or cancelled after an interruption.

**Organisations,** on a server

- Invite members, group them into teams and share vaults with people or teams, to read, edit or manage. Vault
  keys are encrypted for each of them on the device. See [docs/organisations.md](docs/organisations.md).
- When somebody loses the access, WireLock renews the keys by itself and lists the entries that person could
  know.
- **Check keys** shows fingerprints to compare, and asks when a key is suddenly another one.
- If an organisation allows it, admins can restore the access of a member who has lost master password and
  recovery key. Private vaults stay closed to them.
- A log for owners and admins, kept for 90 days.
- For operators: a [provisioner](docs/provisioner.md) hands out the keys of teams while no admin is online.

### Changed

- New encryption format `wl1` ([docs/format.md](docs/format.md)): Argon2id instead of PBKDF2, and a key for
  each vault and each entry.
- Chrome or Edge 133, or Firefox 153, or newer is needed.
- WireLock stays unlocked until you have not used it for 15 minutes. 5 minutes, 1 hour and until the browser
  closes can be chosen. _Ask every time_ and free numbers of minutes are gone.
- New permissions `contextMenus`, `unlimitedStorage` (Chrome otherwise allows 10 MB on a device) and `identity`
  (the window for signing in through WireCloud). Asked for only when needed: `bookmarks` for an import, the
  address of your server, and access to all websites for the check of links.
- Each device keeps its own choice of the storage location. Moving to another one checks the copy before it
  switches.
- The source is public under the AGPL.

### Removed

- Website icons are no longer loaded from Google. Chrome shows the icons it has itself (new permission
  `favicon`), Firefox the first letter of the title.

### Fixed

- A failed save shows a message and keeps your input, for example when the browser cloud is full.
- Addresses which would run script (`javascript:`, `data:`, `vbscript:`) are not saved or opened. An address
  without a scheme gets `https://`.
- Two devices which set up the browser cloud separately no longer overwrite each other's data.
- Saving in two places at the same time no longer drops entries from the list.

## [0.3.0-rc.1]

A candidate for 0.3.0, mainly to try the release itself. It is not in the Chrome Web Store. To try it, load the
zip as described in the [README](README.md#install). It does not touch an installed WireLock. What is new is in
the [changelog](CHANGELOG.md) under 0.3.0. Please report what does not work in the
[issues](https://github.com/WireCore/WireLock/issues).
