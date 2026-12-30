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
and reveals data, the server in `apps/server` and the provisioner in `apps/cli`. What a server sees, its known
limits and what a malicious one could do are in
[docs/security-notes.md](docs/security-notes.md).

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
  trash of another account is cleared once that one has been opened. With a
  server, the server counts the days and deletes them.
- With a server, everything is encrypted as above before it is sent, and what
  comes back is checked as strictly as a foreign file. WireLock never sends the
  master password or the recovery key by itself. Never type the master password
  as the login password: WireLock warns you where it can, but it cannot notice
  while it is locked or at the first sign-in on a new device. Changing the master
  password or the recovery key needs a sign-in which is at most 10 minutes old,
  and a proof that the device holds your user key.
- In an organisation, each member, the organisation and each team have an X25519 key pair of
  their own. The key of a shared vault is sealed to those who have access, on the device of
  the person who shares it, and proves who has sealed it. The server is given no key, but a
  malicious one [can get at vaults of teams](#known-limitations). When somebody loses the
  access, the vault gets a new key as soon as somebody who manages it has WireLock open.
- In Chrome and Edge, a passkey can open the user key too, in one browser. The authenticator
  gives a secret of 32 bytes after it has checked the person (the PRF extension of WebAuthn).
  A key derived from it encrypts the private user key once more, in a record which stays in
  this browser. A record whose key, account or passkey was swapped opens nothing; its name and
  date are not protected. Setting one up takes the master password.
- After unlocking, the private user key is kept in the browser's session
  storage (memory only) until the lock time expires, you lock, or the browser
  closes. **A browser can keep running after its last window is closed**, on macOS
  and where background apps are allowed. Then WireLock stays unlocked until the lock
  time is up, and with "When the browser closes" until the browser really quits.

The design has **not been independently audited**.

### Permissions

[README.md](README.md#privacy) lists all permissions; five of them deserve a
closer look:

- `contextMenus` adds _Save to WireLock_ to the menu of pages and links. The
  browser stores the texts of the menu, so they never name a vault or folder.
  The menu gives WireLock the address of the page or link only when you click,
  and WireLock keeps it only in memory until you save it.
- `tabs` lets the popup read the address and title of the current page when it
  opens, and of all tabs of the window when you choose _Save tabs_ or _Save all tabs_.
  WireLock stores only those you save. It also looks through the addresses of the open tabs to
  find its own page, and keeps nothing of that.
- `bookmarks` is optional. The browser asks you when you import from it.
  WireLock only reads the bookmarks and gives the permission back right after.
- `identity` opens the window in which you sign in through WireCloud, only at a server
  that uses it. WireLock looks only at the address in new windows while it waits, to
  tell this one from its own, and keeps nothing of it. It does not read the page. At the
  end it gets the address to which the window leads back, with a code of your server. It
  does not see your browser's own account.
- Access to websites is optional, for two purposes.
    - **A server of your own:** the browser asks you for its address when you connect.
      WireLock accepts only `https`, or `http` on `localhost` and `127.0.0.1`, and gives the
      permission back when you sign out.
    - **The check of links** needs access to **all** websites, `http` and `https`. The browser
      asks when you switch it on. While it is on, the browser would let WireLock call up nearly
      any site with your cookies and read the answers, also in your own network. WireLock does
      not use that: it asks only after a click, only for the addresses of your bookmarks and
      where these redirect, without cookies, and looks at nothing but the status. But a flaw in
      WireLock, or a manipulated version, would have this access too.
    - **Switching the check off ends this access**, and so does taking it back in the settings of
      the browser. In Firefox, getting it back takes a new question. **Chrome and Edge do not ask
      again** for what you have allowed once, `bookmarks` and your server included: there a
      manipulated version could take the access back at your next click in WireLock, without a
      question.

## Known limitations

These are known; a report that goes beyond them is welcome.

- The master password only has to be 8 characters long. Whoever obtains the
  stored data can try passwords offline; choose a long one.
- Changing the master password, recovering or creating a new recovery key does
  not renew the user key or the vault keys. Someone who has an old copy of the
  stored data and the old password or recovery key can obtain the user key, and
  with it read what is stored later, if they get hold of that too, or, with
  write access, add vaults and entries which look like yours.
- **With a server, an old master password still opens WireLock on your other devices**, until the
  one which counts now has opened it there once. A device keeps what it has until then, so that a
  false answer of the server cannot lock you out. **An old recovery key** also still works there
  until then, but only together with the server: it sets a new master password for all devices, and that
  needs your login password or a sign-in which is at most 10 minutes old, with WireCloud only
  that the browser is signed in. After a change, sync every other device and unlock it once with the
  master password, not with a passkey.
- **For the browser, the master password is typed into a text field,** whose characters WireLock
  hides. Otherwise Firefox would offer to save it. The same goes for the passwords of files.
    - A screen reader may read out what you type, as in any text field: use headphones if others can
      hear it. In Chrome and Edge it can also read the whole password while it is hidden, and so can
      other programs which your system lets use its accessibility features.
    - An input method or an on-screen keyboard takes it for normal text, and may learn from it.
    - If you agreed to save it in Firefox with an earlier version, delete it there: anyone who can
      open the passwords saved in Firefox can open your vaults.
- **A passkey is a second way in** (Chrome and Edge only), beside the master password and as strong
  as what guards it:
    - Whoever has your device and gets past the question for the passkey opens the vaults of that
      account in this browser without the master password. Often the PIN of the device or of the
      security key is enough for that. Then this PIN guards your vaults, not the length of
      your master password. If your browser or password manager syncs the
      passkey, its account counts too, but the record in this browser is needed as well.
    - On a stolen device which is switched off, or in a copy of its data, WireLock's storage has
      the record, but not the secret. The secret is with the authenticator, and how well it is kept
      there is up to that, also if it is a program on the same device. The master password can
      still be guessed as described above.
    - **A locked screen does not lock WireLock**, with or without a passkey: until its own time is up,
      the user key stays in memory.
    - WireLock sets up no passkey without the master password, also while it is unlocked. But
      whoever is at an unlocked WireLock can read everything, remove passkeys, and with the
      developer tools of the browser get at the user key itself, which is a lasting way in too.
    - **Whoever is at an unlocked WireLock can also create a new recovery key** without the master
      password. With it they can set a new master password, so they keep a way in and lock you out:
      your old recovery key and then your old master password no longer work, except for a while on
      your other devices, as described above. With a server they also
      need your login password, or a sign-in which is at most 10 minutes old. **With WireCloud there is
      no login password:** while the browser is still signed in there, they need nothing more.
    - **A new master password or recovery key does not end a passkey.** If somebody could use one,
      remove it as well. An old copy of its record still opens with it, as the user key stays.
      A new access from an admin comes with a new user key, but it ends the passkeys from before
      only in a browser which has taken it over, that is, where you have entered the new password.
      **On a lost device they still open what is stored there.**
    - Removing one in WireLock deletes only the record. The passkey itself stays in the browser or on
      the security key until you delete it there; it opens nothing here any more. A reset deletes the
      records of the accounts it deletes, and signing out those of your account if your vaults are on
      the server, both in this browser only.
    - It belongs to the ID of the extension. One which you have built yourself has another ID than one
      from a store, or from another folder, and cannot use its passkeys.
    - So never rely on a passkey alone: keep the master password and the recovery key.
- **The check of links tells others about your bookmarks**, and calls up addresses which may do
  something. What the sites and your network see, and which requests can still reach your own
  network, is in
  [docs/security-notes.md](docs/security-notes.md#what-the-check-of-links-gives-away).
- If an admin gives you a new access, somebody else could be behind it. WireLock takes over
  by itself only what this device asked for. On any other device it first shows a fingerprint:
  go on only if the device where you asked shows the same one in its settings. If you confirm
  a wrong one and then enter your old master password, somebody else could read your private
  vaults.
- **In an organisation, a public key is trusted at first sight** unless people compare
  fingerprints. The server says who is in a team, so **a malicious one can invent a member and
  read the vaults of that team**. Who leaves may know what they could read.
  Admins see all vaults of the organisation by default. All limits of sharing are in
  [docs/security-notes.md](docs/security-notes.md#vaults-of-an-organisation).
- In the browser cloud, account changes made on two devices before they have
  synced can undo each other, for example a new recovery key on one and a new password on the other:
  the account is one record, and the browser keeps only one version of it. After
  such changes, check that your recovery key still works, or create a new one
  once the devices have synced. A server refuses the second change instead.
- With a server, the device keeps its address, your e-mail address and the token
  of the session unencrypted in the browser's storage. For an
  organisation it also keeps its name, those of its teams, your role and rights, and
  by internal IDs who is in which team and who is owner or admin. The token gives
  access to the encrypted entries, and lets someone change or delete them. It also lets them
  delete whole vaults, those of an organisation too if you may manage them, without any
  further proof. It does not give
  the login password, the master password or a readable entry. The token of an
  admin also lets someone list the invitation codes with the e-mail addresses
  they are for, create codes and withdraw them. In an organisation, a
  token shows the members with their e-mail addresses, and that of an owner or admin
  also the log and the invitations. **On a server with accounts of its own, the token of an
  owner or admin can also change the organisation:** rename it, invite and remove members, change
  roles, rename and delete teams and change who is in them. The other devices give the key of a team to
  whoever is put into it, so that person can then read its vaults. The token of an owner
  can also delete the organisation, once nobody has access to a vault in it any more. Making a team,
  and giving, changing or withdrawing access to a vault, need a proof of your user key as well. It
  counts for 10 minutes in the session in which your device gave it, also for somebody else with
  the token. Whether admins see all vaults, whether they may restore access, and setting up or
  removing a provisioner need a sign-in which is at most 10 minutes old. Signing out
  first removes it and the copy from the device and only then ends the session on
  the server. If the server cannot be reached at that moment, or the page is closed
  before, the session stays valid there for up to 30 days, with WireCloud for up to
  12 hours. Signing out does not sign the browser out of WireCloud.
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
  names, of the default vault and folder for quick save. On the device it also sees the
  names you gave your passkeys and when they were set up, and of a check of links which
  entries were asked, when and with which status, also after it was switched off.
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
  this device uses. With a server, a reset deletes the vaults, entries and keys
  there, for all devices. A server with accounts of its own asks for the login
  password before. The sign-in itself stays.
- With WireCloud there is no login password, and a reset opens the window of
  WireCloud instead. While the browser is still signed in there, this window
  closes by itself. So whoever sits at your unlocked browser can delete all your
  vaults, entries and keys on the server **without your master password**, also
  while WireLock is locked. They cannot read anything that way. Lock your
  computer when you leave it, and keep an encrypted backup.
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
