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

- Every entry is encrypted on its own with AES-256-GCM and a random 256-bit
  vault key, using a fresh IV.
- The vault key is stored only wrapped: once with a key derived from the master
  password and once with a key derived from the recovery key (160 random bits),
  both with PBKDF2-SHA256, 100,000 iterations and a random salt.
- With a lock timer above 0, the vault key is kept in the browser's session
  storage (memory only) until the timer expires or you lock.

The design has **not been independently audited**. A new encryption format is
planned.

## Known limitations

These are known; a report that goes beyond them is welcome.

- **Website icons come from Google.** The extension loads them from
  `www.google.com/s2/favicons`, which sends the domain of each displayed
  bookmark to Google, also in local mode. This is planned to change.
- 100,000 PBKDF2 iterations are low by current recommendations, and the master
  password only has to be 8 characters long. Whoever obtains the stored data
  can try passwords offline; choose a long one.
- Changing the master password or recovering the vault does not replace the
  vault key. Someone who has an old copy of the stored data and the old
  password can obtain that key.
- Entry IDs and the list of entries are not encrypted: the number of entries
  and their approximate size are visible. An entry is not cryptographically
  bound to its ID, so someone who can write to the storage can swap, restore or
  delete entries unnoticed.
- The recovery key file that you can download is plain text.
