# Privacy policy of WireLock

For the WireLock browser extension, published by WireCore GmbH. As of version 0.3.0.

WireLock keeps bookmarks and notes. It encrypts them in your browser before it stores them. **WireCore
does not get your data**: there are no analytics, no telemetry, no advertising and no tracking, neither in
the extension nor in the server. The only exception is the [sign-in through WireCloud](#wirecloud), if your
server uses it.

How the encryption works and what it cannot do is in [SECURITY.md](../SECURITY.md). It has not been
independently audited.

## What WireLock handles

- **What you save:** titles, addresses, notes, tags, and the names of folders and vaults.
- **The page you are on:** its address and title, when you open the popup or save the page. For
  _Save tabs_, those of all tabs of the window. WireLock stores only what you save. It does not read the
  content of pages and keeps no list of the pages you visit. It also looks through the addresses of open tabs
  to find its own page and its own sign-in window, and keeps nothing of that.
- **Your browser's bookmarks,** only when you import them and the browser has asked you.
- **Your master password and your recovery key.** They are never sent anywhere, and never stored in a
  readable form.
- **With a server of your own:** its address, your e-mail address, your login password and, if you use
  them, codes for signing in.
- **In an organisation:** the e-mail addresses, roles and teams of the other members, with WireCloud also
  their names, and the e-mail addresses of people who are invited.

WireLock uses all this only to keep, find, sync and share your entries.

## Where it is stored

You choose the place. In all three, what you save is encrypted.

- **Only in this browser:** on your device.
- **Browser cloud:** in the sync storage of your browser. The maker of the browser, for example Google or
  Microsoft, keeps the encrypted data and syncs it through your browser account.
- **WireLock server:** on the server of WireCloud or the one whose address you enter, with an encrypted copy on each of your
  devices.

After you unlock, the key is in the memory of the browser until WireLock locks.

### What is not encrypted

On your device:

- your settings, such as language, colours and the time until WireLock locks, and the internal IDs of your
  default vault and folder,
- how many accounts, vaults and entries there are, how large each one is, which entry is in which vault,
  and since when an entry has been in the trash,
- the names you gave your passkeys, and when you set them up,
- the results of the link check: which entry, by its internal ID, answered when and with which status,
- with a server: its address, your e-mail address, the token of your session, the state of the sync, and when
  entries and vaults were last changed,
- in an organisation: its name and those of all its teams, your role, which vaults belong to it and what you may
  do in them, and, by internal IDs without names, who is in which team, who is an owner or admin, whose keys
  need a look, and where you have asked for a new access.

The list of members with their names and e-mail addresses is only in memory, not stored on your device.

In the browser cloud, the maker of the browser sees the numbers, sizes and times of the second point.

Files you make yourself: the HTML export and the file with the recovery key are readable by anybody who
has them. An encrypted backup shows only its size and when it was made.

## When WireLock contacts something

There are no content scripts, and WireLock loads no code from the internet.

### Your server

Only if you choose _WireCloud_ or _Own server_. _WireCloud_ is the server which WireCore runs, at
`https://wirelock.wirecore.net`; with _Own server_ you enter the address. The browser asks you first for
access to this one address. WireLock
then signs you in and syncs changes, also at regular times in the background and while it is locked. The
server gets your entries only encrypted. It never gets the master password or the recovery key.

It does see your e-mail address and login password, when you sign in and write, your IP address, the language
WireLock is set to, how many entries you have and how large they are. The login password is stored there as a
hash. The full list is in [security-notes.md](security-notes.md#what-it-sees).

Whoever runs the server is responsible for it, and can tell you how long its logs and backups are kept.

#### In an organisation

On a server, people can share vaults in an organisation. Then others learn more about you. Your private vaults
stay closed to all of them.

- **The server** gets, readable, the names of the organisation and its teams, the e-mail addresses of people who
  are invited, who is a member with which role and in which team, and who shares which vault with whom. Never the
  name of a vault or what is in it.
- **Every member** sees the e-mail address, role, teams and public key of all other members, with WireCloud also
  their names and whether their access rests or ends. Whoever can open a vault also sees who else has access
  to it and with which right.
- **Owners and admins can read every vault of the organisation,** also if nobody has shared it with them. An
  organisation starts like this. They can switch it off, and then read only what is shared with them or their
  teams. What they have read before stays known to them.
- **A provisioner,** a service which owners and admins can set up to hand out keys, can open all these vaults too.
- **Owners and admins can read a log** of who changed members, roles, teams, vaults and shares, and who created,
  changed or deleted which entry, and when. It names entries by their internal ID, never says who has read
  something, and is deleted after 90 days.
- **Owners and admins also see the invitations** with e-mail address and code. If they may restore access and you
  ask for it, those who can help see that, and get an e-mail with your address if the server sends mail.

If a server is in the wrong hands, it can invent a member of a team and read the vaults of that team. What
this and restoring access mean is in [security-notes.md](security-notes.md#vaults-of-an-organisation).

### WireCloud

Only at a server that signs people in through WireCloud, the account service of WireCore. A window of the
browser opens the sign-in page of WireCloud. WireCloud then learns which account signs in to which server and
when, with the IP address and the browser, at least every 12 hours of use. In Chrome this can happen without
a click. WireCloud learns nothing about your vaults and entries. The server also learns your name, your
companies and your teams.

What WireCloud itself stores is not described here.
[More about such a server](security-notes.md#a-server-with-wirecloud).

### The link check

It is off until you switch it on, and it asks only after you click. Your browser then calls up the address of
each bookmark in your unlocked vaults, except those which clearly lead into your own network. **Each site sees
your IP address, your browser and language, and the full address of the bookmark,** and the sites to which it
redirects see a request too. Your network sees which sites are asked. For bookmarks with `http` instead of
`https`, it sees the full address.

No cookies, no sign-in data and nothing that names WireLock are sent. Your WireLock server is not involved.
WireLock looks only at the status of the answer.
[More about the link check](security-notes.md#what-the-check-of-links-gives-away).

### Nothing else

- **Website icons:** in Chrome and Edge, WireLock shows the icons which the browser has already. It does not
  ask a website or a service for them. In Firefox you see the first letter of the title.
- **Spell check:** WireLock asks the browser not to check what you type in its fields. The enhanced spell check of
  Chrome, if you have switched it on, would send that text to Google, and Microsoft Editor in Edge to Microsoft.
- **Text prediction:** WireLock also asks the browser not to suggest how your text goes on. The text prediction of
  Edge, if it is on, would send what you type to Microsoft.
- **Passkeys:** your browser, device or security key keeps the passkey, and may sync it with an account of its
  own. WireLock stores its name and your key encrypted for it, in this browser only. No server hears of it.
- **Updates:** WireLock does not look for updates itself. If you installed it from a store, your browser asks
  that store for updates, as for every extension.
- **Opening a bookmark** calls up the page like any other link, and the page is in the history of your browser
  afterwards.

## Who gets your data

WireLock passes data on only as described above: to the maker of your browser if you choose the browser
cloud, to your server, to WireCloud if your server uses it, and to the sites of your bookmarks if you check
links. In an organisation, a vault can be read by the people and teams it is shared with and, unless that is
switched off, by all owners and admins and a provisioner, and the other members see
[some data about you](#in-an-organisation). Nothing is sold, and nothing
is used for advertising or for judging whether somebody is creditworthy.

The use of information received from Google APIs will adhere to the
[Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/policies#protecting_user_privacy),
including the Limited Use requirements.

## How to delete it

- Deleted entries stay in the trash for 30 days, or until you empty it.
- **Reset vaults** in the settings deletes your vaults, entries and keys from the place you use. With a server,
  they are deleted there for all your devices. Vaults of an organisation stay, with what you have saved in them,
  and so does your membership, but you lose the access to them until others give it to you again.
- **Signing out** of a server removes the copy, the token and your passkeys from the device. If the server cannot be reached
  at that moment, the session ends there after 30 days at the latest.
- On a server, a small record without content stays for each deleted entry and vault, and so does your account
  with your e-mail address. WireLock cannot delete that account itself: ask whoever runs the server.
- **Removing the extension** makes the browser delete what WireLock has stored on this device. It deletes
  nothing on a server. For the browser cloud, reset your vaults first.

## Questions and changes

Ask in the [issues](https://github.com/WireCore/WireLock/issues), which everybody can read. Report security
problems [privately](https://github.com/WireCore/WireLock/security/advisories/new).

If this policy changes, the new text is on this page, and
[its history](https://github.com/WireCore/WireLock/commits/main/docs/privacy.md) shows every earlier one.
