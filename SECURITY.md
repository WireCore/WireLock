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
and reveals data.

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
  which also proves that it came from your user key. So nobody can plant a
  vault whose key they know. Vault names are encrypted with the vault key.
- Every entry is encrypted on its own with AES-256-GCM and its own key, a new
  one on every save, which is stored encrypted with the vault key. Entries are
  cryptographically bound to their ID and vault.
- A recovery key which you have not confirmed yet is kept, encrypted to your
  user key, so that it can be shown again.
- After unlocking, the private user key is kept in the browser's session
  storage (memory only) until the lock time expires, you lock, or the browser
  closes.

The design has **not been independently audited**.

## Known limitations

These are known; a report that goes beyond them is welcome.

- The master password only has to be 8 characters long. Whoever obtains the
  stored data can try passwords offline; choose a long one.
- Changing the master password, recovering or creating a new recovery key does
  not renew the user key or the vault keys. Someone who has an old copy of the
  stored data and the old password or recovery key can obtain the user key, and
  with it read what is stored later, if they get hold of that too, or, with
  write access, add entries which look like yours.
- Someone who can write to the storage (in the browser cloud, for example) can
  delete, hide or bring back old versions of single records unnoticed, or move
  a vault out of your account. Without your password or recovery key they
  cannot read your entries or add readable vaults or entries of their own.
- Not everything is hidden: the number of vaults and entries, their approximate
  size, and which entry belongs to which vault are visible.
- The browser cloud can hold several accounts side by side, for example of two
  devices which were set up separately. The password or recovery key you enter
  decides which one opens. Resetting an open WireLock deletes only that
  account; a reset without the password deletes everything in the `wl1` format
  in that place.
- The recovery key file that you can download is plain text.
- Data written by versions up to 0.2.0 is neither read nor deleted, also not by
  a reset. It stays in the browser with its weaker protection (PBKDF2-SHA256,
  100,000 iterations) until you reset in the old version or remove the
  extension.
