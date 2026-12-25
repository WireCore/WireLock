# Security policy

WireLock holds people's bookmarks and notes, which they expect nobody else to
read. We take reports about its security seriously and are grateful for them.

## Reporting a vulnerability

Please **do not open a public issue**. Report it privately through GitHub:
**Security → Report a vulnerability** in this repository. Include what is
affected, how to reproduce it and what an attacker gains.

We confirm receipt within a few working days, keep you informed while we work
on a fix and credit you in the release notes unless you prefer otherwise.

## Scope

In scope is this repository: the browser extension and how it encrypts, stores
and reveals data, and the server in `apps/server`. The extension cannot connect to
the server yet. What a server sees, its known limits and what a malicious one
could do are in [docs/security-notes.md](docs/security-notes.md).

## Supported versions

Security fixes go into the latest version. Please update before reporting.

## How the data is protected today

The storage format, `wl1`, is specified in [docs/format.md](docs/format.md) and
implemented in `packages/core`.

- The master password and the recovery key (160 random bits) each go through
  Argon2id (64 MiB, 3 passes, 1 lane, a random 16-byte salt).
- The result opens your user key, an X25519 key pair. Its private half is
  stored only encrypted, once for the password and once for the recovery key.
- Every vault has its own random 256-bit key, sealed to your user key in a way
  which also proves that it came from your user key. So nobody without your user
  key can plant a vault whose key they know. Vault names are encrypted with the
  vault key.
- Every entry is encrypted on its own with AES-256-GCM and its own key, a new
  one on every save, which is stored encrypted with the vault key. Entries are
  cryptographically bound to their ID and vault.
- A recovery key which you have not confirmed yet is kept, encrypted to your
  user key, so that it can be shown again.
- An encrypted backup is one file under AES-256-GCM, with a key which Argon2id
  derives from a password of its own (same values, a random salt per file). It
  holds no keys of your account. When it is restored, its content is checked like
  any foreign file and encrypted anew.
- Entries in the trash stay encrypted in the storage until they are deleted for
  good: when you empty the trash, or after 30 days, also while WireLock is
  locked. The latter covers only the account opened last on this device; the
  trash of another account is cleared once that one has been opened.
- After unlocking, the private user key is kept in the browser's session
  storage (memory only) until the lock time expires, you lock, or the browser
  closes.

The design has **not been independently audited**.

### Permissions

There are no host permissions. [README.md](README.md#privacy) lists all
permissions; three of them deserve a closer look:

- `contextMenus` adds _Save to WireLock_ to the menu of pages and links. The
  browser stores the texts of the menu, so they never name a vault or folder.
  The menu gives WireLock the address of the page or link only when you click,
  and WireLock keeps it only in memory until you save it.
- `tabs` lets the popup read the address and title of the current page when it
  opens, without a click in the menu.
- `bookmarks` is optional. The browser asks you when you import from it.
  WireLock only reads the bookmarks and gives the permission back right after.

## Known limitations

These are known; a report that goes beyond them is welcome.

- The master password only has to be 8 characters long. Whoever obtains the
  stored data can try passwords offline; choose a long one.
- Changing the master password, recovering or creating a new recovery key does
  not renew the user key or the vault keys. Someone who has an old copy of the
  stored data and the old password or recovery key can obtain the user key, and
  with it read what is stored later, if they get hold of that too, or, with
  write access, add vaults and entries which look like yours.
- Account changes made on two devices before they have synced can undo each
  other, for example a new recovery key on one and a new password on the other:
  the account is one record, and the browser keeps only one version of it. After
  such changes, check that your recovery key still works, or create a new one
  once the devices have synced.
- Someone who can write to the storage (in the browser cloud, for example) can
  delete, hide or bring back old versions of single records unnoticed, or move
  a vault out of your account. The deletion time of an entry is neither
  encrypted nor authenticated: they can also put entries into the trash, take
  them out, or have WireLock delete them for good with a time long ago. Without
  your current or an earlier password or recovery key they cannot read your
  entries or add readable vaults or entries of their own.
- Whoever can read the storage sees the number of accounts, vaults and entries,
  the exact length of each encrypted entry and vault name, which entry belongs
  to which vault and account, and which entries are in the trash since when.
  Settings are not encrypted either, among them the internal IDs, but not the
  names, of the default vault and folder for quick save.
- The browser cloud can hold several accounts side by side, for example of two
  devices which were set up separately. The password or recovery key you enter
  decides which one opens. If two accounts have the same password, WireLock
  opens the one this device opened last. To open the other one, use its recovery
  key, or change the password of the open one, lock and enter the old password.
  The settings say when there are other accounts, without telling how many.
- A reset while WireLock is unlocked deletes only your account with its vaults
  and their entries. Entries whose vault is not known stay, for example damaged
  ones. A reset from the lock screen deletes every account there, in the browser
  cloud also those of other devices. Both act only on the storage location which
  this device uses.
- The recovery key file that you can download is plain text.
- The HTML file with exported bookmarks is plain text too: titles, addresses,
  notes, tags and the names of folders and vaults. WireLock asks for the master
  password before it writes one, but cannot protect or delete the file.
- A backup cannot be opened without its password: neither the master password nor
  the recovery key helps. That password also only has to be 8 characters long,
  and whoever gets the file can try passwords offline. The file shows when it was
  made and its size. A new master password does not change backups made before,
  and entries you delete stay in them.
- Vaults of versions up to 0.2.0 are not read, and there is no migration and no
  export. Their data is not deleted either, also not by a reset in the new
  version: it stays with its weaker protection (PBKDF2-SHA256, 100,000
  iterations), and in the browser cloud it takes up part of the 100 KB. Before
  you replace the old version, copy what you need out of it and reset it there;
  then set up the new version from scratch.
