# What the server sees

For people who run a WireLock server, and for those who use one. The encryption
itself is described in [format.md](format.md), the requests in
[protocol.md](protocol.md), and what an attacker of the extension can do in
[SECURITY.md](../SECURITY.md#known-limitations). None of this has been
independently audited.

## What it does not see

Titles, addresses, notes, tags, the names of folders and vaults, whether an entry
is a bookmark, a note, a folder or a tag, the master password and the recovery
key. All of it is encrypted on the device before it is sent, and the server has
no key. That is true for a server that does what it should, and for somebody who steals its
data. [A malicious one](#if-the-server-is-malicious) can get at vaults of teams.

It also never hears of two things which stay in the browser: **passkeys**, not even whether there
are any, and the **check of links**, neither its addresses nor its results. What passkeys mean for
a lost device is in [SECURITY.md](../SECURITY.md#known-limitations).

## What it sees

In the database, and so in every backup:

- the **e-mail address** of each account, when it was created, whether the address
  is confirmed, and who is the admin,
- the login password as a hash, the secret for two-factor sign-in and its backup
  codes encrypted with `BETTER_AUTH_SECRET`,
- when a session began and was last extended; no addresses or browsers,
- open and used invitation codes in plain text, with the address they are for,
- **how many** vaults and entries an account has, **how large** each one is, which
  entry is in which vault and whether it was ever moved,
- **when** an entry went to the trash and when it was deleted for good, and how
  often each one was changed. The time in the trash comes from the clock of the
  device and is the same for a folder and what was in it, so it shows **which
  entries were deleted together** and how wrong that clock is. IDs of deleted
  entries and vaults stay, and so do those of deleted accounts, with the login they
  belonged to,
- **when each entry, each vault and the account keys were last changed**, to the
  second: the number of the version (`revision`) follows the clock of the server,
- **which entries are copies of each other**, in a few cases. If an ID is taken,
  WireLock can derive the new one from it in a way anybody can repeat
  (`copyId`, see [format.md](format.md#backup-file)). It does so when the server
  refuses a new entry or vault because its ID belongs to someone else, when both
  versions of an entry are kept after a conflict, when a backup is restored and
  its ID is in use on the device for something else, and when a backup brings
  back a vault which was deleted on the server. So the server can tell
  that two accounts have restored the same backup, but not what is in it.
  Restoring with "Keep both" gives random IDs instead, and a move to a server
  stops if an ID is taken there,
- **of an organisation**: its name and those of its teams, who is a member with which
  role, who is in which team, **who shares which vault with whom** and with which right,
  the public keys of all of them, who has which key, which vault was exposed when, and who
  has asked for a recovery. Never the name of a vault or anything in it,
- **the log of an organisation**: who did what and when, from members, keys and grants to
  each entry that is created, changed or deleted, with ids and no names or contents
  ([list](protocol.md#the-log)). Owners and admins can read it. An event is deleted after
  90 days. Nothing notes who has read an entry,
- the encrypted account record: the public key, and the user key wrapped with the
  master password and with the recovery key. Whoever has it can try master
  passwords offline, slowed down by Argon2id. A long master password is the
  protection against that.

While it runs, the server also sees the login password when someone signs in,
when which account writes how much, and with each request the language in which WireLock
is shown, for the language of its mails. It does not store the language. Therefore the
login password must not be the master password. WireLock checks that wherever it can, but not if someone changes
the master password to the login password while a move to the server is
interrupted: then the server knows both. Choose another master password after
that.

**In the log** is every request with method, path, time, status and the **IP
address** of the client. Never there are bodies, tokens, codes, passwords and
e-mail addresses. The path of a withdrawn invitation has its internal ID. With
`docker-compose.prod.yml`, Docker keeps the last 30 MB of the log, until the
container is removed.
Your reverse proxy may keep a log of its own, and your mail server knows who gets
a mail.

## A server with WireCloud

A server can sign people in through WireCloud instead of having accounts of its own,
see [wirecloud.md](wirecloud.md). The encryption is the same: the master password still
never leaves the device, and neither the server nor WireCloud gets a key. But WireCloud
says who is in a company and a team, see below.

**The server knows more about people.** Its database also has their **names**, the
**names of their companies and teams**, their roles, the **plan** of a company or
person for WireLock with its limits, which companies are suspended, and the IDs of all
of that at WireCloud. It learns them at each sign-in and from the reports of
WireCloud, names and memberships only for people who have signed in here. Of **every
report** it notes its ID, number and time and the WireCloud ID of the company, or of
the person if it is about no company, **also of those who have never signed in here**.
It needs that to apply each report once and in the right order. The notes are deleted
after 90 days, except for the latest one of each company and person, which stays. All of
this is in backups like everything else. Codes and tokens of WireCloud are neither
stored nor logged.

It knows less in one respect: there are no login passwords, no secrets for two-factor
sign-in and no invitations. WireCloud checks all that.

**WireCloud learns** which account signs in to this server and **when**, with the IP
address and browser, as at any website: at least every 12 hours of use, in Chrome also
without a click. It knows who may use the server. **It does not learn** the master
password, the recovery key, entries, vaults, how many there are, and when something is
read, saved or synced: the extension and the server never tell it.

**Access that is taken ends at once** when WireCloud reports it, within seconds, and
otherwise **at the latest after 12 hours**, when the session is over. While the server
cannot load the keys of WireCloud, it goes on trusting the last ones, even if one was
withdrawn meanwhile. If the report that somebody has joined a team arrives only after a sign-in
which already knew that they had left it again, they are in the team until the report of that,
which comes right after it. If they had lost the whole company instead and got it back without the team,
that report no longer counts: they stay in the team until their next sign-in for which WireCloud names all
their teams. Taking access deletes nothing: the vaults stay on the server, and
the copy on a device can still be opened there with the master password.

**Whoever controls WireCloud can sign in as anyone** on this server: read the encrypted
data, change or delete it, and take access from people. They cannot open private vaults.
**Vaults of teams they can read:** they put somebody of their own into the team, who gets its
key [like every new member](#keys-of-teams).
The same goes for someone who gets into a person's WireCloud account, so protect it with
a second factor. The server never connects a WireCloud account to one that was there
before by its e-mail address.

**Deleting everything needs no password.** Before a reset, a server with accounts of its
own asks for the login password. With WireCloud there is none: the server only wants a
sign-in that is at most 10 minutes old, and while the browser is signed in at WireCloud,
that happens without typing anything. Whoever sits at such a browser can delete the
vaults, entries and keys of this person on the server, for all devices, without the
master password. Copies on other devices go too, except for one with changes that were
never sent. A [backup](self-hosting.md#backup) of the server or an encrypted backup of
the person brings them back. A new master password or recovery key still needs the proof
that the device holds the user key, which an unlocked WireLock gives by itself.

The sign-in runs in a window of the browser. What comes back to the extension is a code
of the server, valid for 60 seconds and once, and only for the extension that started the
sign-in. For that, the server sets its only cookie, for 10 minutes. The extension accepts
no other way back than its own address.

## Vaults of an organisation

Vaults are shared by keys: each vault key is encrypted to the public keys of those who have
access. How to use this is in [organisations.md](organisations.md), how it works in
[format.md](format.md#organisations-and-teams). Private vaults are not concerned by anything
here.

### Keys of other people

The server hands out the public keys. **WireLock trusts a key that it sees for the first time**,
remembers it, and asks if it is another one later. So a server that lies from the beginning can
name a key of its own, unless people [compare fingerprints](organisations.md#compare-fingerprints).

- **Comparing protects only the person who compares.** Another member can still trust a wrong key.
- WireLock insists on it before it gives somebody the key of the organisation, encrypts something for
  the organisation, or gives a renewed vault key to somebody who was named by the server alone.
- **"Compared" speaks for the key, not for the role.** The server says who is an admin. If it calls
  somebody one whose key was compared for another reason, they get the key of the organisation. It
  takes the server and that person together.
- **Who has had the key of the organisation can, together with the server, vouch for another one**, and the
  devices take that as its successor. So a former admin stays a risk if the server helps them.
- **On trust, too:** the first key of a vault that a device sees, everything that a new device sees for the
  first time, and on a new device a team key that the server calls missing: that device then makes another
  one.

### Keys of teams

Whoever is in a team gets its key from the devices of the others **without a question**. The server says who is
in the team. So **a server that invents a member of a team reaches the vaults of this team**, those of no
other. With a [provisioner](provisioner.md#what-you-trust-it-with) that works also at night. There is the
other direction as well: for a new team, or as a renewed key, a server can hand the provisioner a key that
it has made itself, and read what is encrypted to it from then on. Vaults that must not depend on that are
better shared with single people whose keys were compared.

### After somebody has left

- They may know everything they could read. No encryption takes that back.
- **New entries stay readable with the old key until it is renewed**, which a device of somebody who manages
  the vault does. The person needs the stored data for that, for example from the server or a backup. With
  WireCloud it takes [up to 48 hours](wirecloud.md#what-a-change-in-wirecloud-does) longer.
- **A renewal does not encrypt the contents anew**, only the keys of the entries. An entry that was not
  saved since keeps its own key: who has kept that can still open this version of it.
- After leaving and joining again, the server could show a person their own key from before as the current one.
  Nobody else ever had it, except those who hold the key of the organisation, if recovery was switched on.
- A server can go on naming somebody who was removed as one of those with access. Only the device that
  took it away notices, and gives the vault no new key until that is settled.

### What a member can break

- **Who manages a vault can make it useless**, for example encrypt it for the organisation with a key that
  opens nothing. The server cannot see that. It costs this one vault: WireLock renews all other
  keys, shows the vault as [closed](organisations.md#when-somebody-leaves) and lets owners and admins
  delete it. What was in it only comes back from somebody who still has access.
- **WireLock gives up a key only if it does not open** with the current key of the organisation, which
  the person has compared, or with the current key of the team or person. A server that names another
  key, an old one or none makes it wait or ask. But a server can damage the stored key itself, just as it can
  delete it.
- **Of a vault from somebody unknown, WireLock asks what to do.** The keys that depend on it wait for the answer.
  Whoever says yes takes a key that somebody unknown has made, perhaps the server, who can read what is
  saved in that vault. The vault gets a new key at once, but **that does not shut out whoever made the old one
  if they are at the server**: with the old key they can name somebody of their own as a member with access, who
  then gets the new key too. So look under **Sharing** afterwards who has access, or move the entries to a
  vault of your own. An entry that was not saved since also stays readable with the old key. The answer counts for
  this one key only, and does not make its sender known. The same goes for the key of a team, and then for all
  its vaults: look at the members of the team.
- **An admin can keep giving another one a useless key of the organisation.** Each time the other device renews its
  own key to get rid of it, at most 10 times an hour. It costs time, not data; remove the admin.
- **Public keys to which nothing can be encrypted** are refused by the server and by WireLock.

### Those with special keys

- **Who holds the key of the organisation** (owners, admins, the provisioner) can open every vault that is
  encrypted for the organisation. By default these are all of them.
- **With recovery switched on**, they can also get at the membership key of every member, and with a copy of the
  database without anybody noticing. And one of them together with somebody who knows the login of a member **can
  take over that member's whole account and delete the private vaults**, but not read them:
  [format.md](format.md#what-recovery-gives-the-holders-of-an-org-key). It is off by default.
- **Who has the key file of the provisioner and access to the stored data** can open every vault of the
  organisation.
- **Whether admins see all vaults and whether they may recover is kept by the server**, not by a key.
  Switching either off is no protection against a server that works together with somebody who holds
  the key of the organisation.

## Limits against guessing

- Requests are limited per client address, on the sign-in routes to 20 per
  minute. This needs the right
  [`TRUST_PROXY`](self-hosting.md#trust_proxy).
- **Wrong login passwords are limited only per address**, not per account. A limit
  per account would let strangers lock someone out. Someone with many addresses
  can try more: use a login password that is long and used nowhere else, and
  two-factor sign-in.
- Two-factor codes: 5 tries per minute and account. **After 10 wrong ones in a
  row, the second step is locked for 15 minutes**, for the owner as well. Only
  someone who has the login password gets that far.
- **A code of an authenticator app can be used twice** while it is valid, about
  90 seconds: the server does not remember used ones. Someone who sees one being typed
  and knows the login password can use it too.
- Codes by e-mail: three tries each and 5 per minute and address. A stranger who
  knows an address can use up these tries, and can request mails to it, at most 5
  per hour. The owner asks for a new code. **Done again and again, this blocks
  confirming the address and resetting the login password** for as long as it goes
  on. Signing in with a confirmed address still works.
- **Only two vaults on a server can get a new key at the same moment.** Two accounts that each manage a
  vault can keep both places taken, and then no vault gets its new key, for example after somebody
  has left. The vaults stay usable. The log shows their requests to `/renew`.
- The limits are counted in the memory of the server and start again with it.

## What others can find out

- **In an organisation, every member sees** the e-mail address, role, teams and public key of all others,
  with WireCloud also their names and whether their access rests or ends. Whoever can open a
  vault sees who else has access to it. Owners and admins also see the log and the invitations
  with their addresses and codes. The admin of the server sees the invitations to the server.
  Whoever has a code to join an organisation sees its name, the role and the team before joining.
- Whether an address has an account: not from signing in or from the codes by
  mail. **A server without e-mail reveals it when someone signs up**, because it
  has to say that the address is taken. With `REGISTRATION=invite` only someone
  with a valid invitation gets that far; with `open`, anyone.
- **With e-mail, someone with an invitation that is not bound to an address can
  find it out too:** the answer is the same, but the invitation is used up only if
  an account was created. If the code still works afterwards, the address was
  taken. Bind invitations to an address to avoid that.
- With `open` and e-mail, someone can sign up with an address of another person.
  They cannot use the account before the owner confirms the address. An owner who
  confirms an account they did not create should reset its password.
- Whether a vault or entry with a certain ID exists: a user who creates one with
  the same ID learns that it is taken. IDs are 128 random bits, so this only
  confirms one that is known already. Its content and owner stay hidden.

## What the check of links gives away

The check runs in the browser of the person, not on the server. It is off until they switch it on, and
asks only after a click on **Check now** or **Check again**. Then it calls up each address of the bookmarks in all unlocked
vaults, shared ones too, but not those in the trash.

**Each site sees** the full address of the bookmark with everything after the `?`, but without the part after `#` and
without a login in it. A site to which it redirects sees the address it is sent to, not that of the
bookmark. Both see the usual data of a request: IP address, time, browser and language. No
cookies go along, no referrer and nothing which names WireLock or this installation. But the site
can see that a program asks and not a visitor, and perhaps that it is an extension. If an address was
made for one person, for example a shared link, the site knows who still has it.

**The network sees** the same for `http`. For `https` it sees which sites are asked, all within a short
time: a list of the hosts among your bookmarks. That goes for the operator of the network, the
provider, the name server and a VPN or proxy.

**It asks, so something can happen.** It sends `HEAD`, and `GET` if there is no answer or the status is
404, 405, 410 or 501. One or two addresses which have answered may be asked again, to see whether the connection
is still there: at the end of a check, and about every ten seconds at most while nothing else answers. An address which does something when it is opened, for example a link that works once
or signs you off from a newsletter, can do it then too.

**Your own network** is left out by the address: `localhost`, names without a dot or with `.local`,
`.internal`, `.lan`, `.home.arpa`, `.localhost` or `fritz.box`, and private, link-local and most other
IP addresses which are not public. WireLock cannot see where a name leads. So **a public address can still
reach a device at home**: by a redirect, because its name stands for a private IP address, or because it is
the public IP address of your own connection or device. WireLock reads only the
status of the answer and sends no sign-in, but the device gets the request.

**On the device** stay the ID of each entry asked, the status and the time, not encrypted. They are stored
about every ten seconds during a check, so they also stay when it is stopped or WireLock locks. After
locking nothing more is asked or stored. A result goes
when the entry is changed or deleted for good, not when it goes to the trash or the check is switched off.

**The access to all websites** which the browser gives for this lasts as long as the check is switched on, not
only while it runs. What it would allow is in [SECURITY.md](../SECURITY.md#permissions).

## If the server is malicious

Or if someone has taken it over. It **cannot**:

- read your private vaults, their names, the master password or the recovery key. For vaults of
  an organisation that is different, see the next list,
- change the content of an entry, or put vaults or entries of its own among your
  private ones which open: they are bound to their ID, their vault and your key. In an
  organisation, somebody it has invented could share a vault with you, like any other
  member,
- change the code of the extension, which does not come from the server.

It **can**:

- **read the vaults of a team**, by [inventing a member](#keys-of-teams), and vaults for which somebody
  trusts [a key without comparing it](#keys-of-other-people),
- withhold changes, and show different devices different states,
- roll back: give an old version of an entry, a vault name or the account record,
- keep what was deleted, and the wrap of an old master password: a new master
  password does not lock out someone who knows the old one and has the old data,
- replace the wrapped key for the recovery key alone. A device keeps the account
  record it had until the new one has opened once, so nobody is locked out at
  once. But once the master password has opened the new one, nobody notices that
  the recovery key opens nothing any more,
- delete entries and vaults, move them to the trash or out of it, or claim that
  the account was deleted, whereupon devices remove their copies, except those
  with changes which were never sent: they ask first,
- try master passwords offline against the wrapped key,
- send answers so large that the extension runs out of memory and stops: it reads
  them without a limit. What is stored on the device stays,
- claim that an admin has given you a new access, with a key of its own. A device that knows
  your account takes over only the access it asked for itself. For any other it shows a
  fingerprint to compare, also before it asks for your old master password. A device that has
  just signed in for the first time knows nothing to compare the account with until then,
- **withhold what belongs to an organisation**: leave out a member, a vault or a key, call somebody
  removed who is not, or close a vault on a device by naming a wrong key for it. WireLock then
  waits or asks, and what is on the device and was not sent stays there,
- make devices fetch all vaults again and again. In a vault of an organisation, a member with the
  right to edit can bring that about too. It costs time and traffic, not data,
- give wrong times, so that the list of entries [to change after an
  exit](organisations.md#when-somebody-leaves) is incomplete,
- see everything listed above.

So a server is no backup. Make an encrypted backup file in the extension from time
to time and keep it elsewhere.

The connection is protected by TLS up to your reverse proxy. From there to the
server and from the server to the database it is not encrypted: keep these on one
machine or in a private network.

## Dependencies

The image contains the command line tool of Prisma, which changes the database at
the start. It asks for patched versions of `effect` and `mysql2` through
`overrides` in `package.json`, because the version in use names older ones with
known vulnerabilities. Neither handles requests.
