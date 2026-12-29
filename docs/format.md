# The `wl1` format

The encryption format of WireLock, implemented in `packages/core`.

Every change to the format needs new test vectors
(`packages/core/test/vectors`). The vectors are written by `generate.mjs` with
`node:crypto` only, independently of the implementation.

## Encoding

- Binary parts are base64url without padding.
- IDs are 16 random bytes in base64url (22 characters).
- Numbers in AAD fields are u32 big-endian (4 bytes), texts are UTF-8.
- Ciphers come from WebCrypto, Argon2id from `hash-wasm`. Randomness comes
  from `crypto.getRandomValues` and `generateKey` only.

## Envelopes

Anything that does not match exactly is rejected.

| Envelope                      | Layout                                                          |
| ----------------------------- | --------------------------------------------------------------- |
| symmetric                     | `wl1.a256gcm.<nonce 12>.<ciphertext+tag>`                       |
| from a sender to a public key | `wl1.x25519a-hkdf-a256gcm.<epk 32>.<nonce 12>.<ciphertext+tag>` |

Both use AES-256-GCM with a 16-byte tag. The AAD is authenticated, not stored.

The key of the second envelope is 32 bytes of HKDF-SHA256 with an empty salt
and

```
ikm  = X25519(eph_private, recipient_public) || X25519(sender_private, recipient_public)
info = "wirelock/wrap/v1" || epk || sender_public || recipient_public
```

The recipient computes the same `ikm` as
`X25519(recipient_private, epk) || X25519(recipient_private, sender_public)`.
An envelope is rejected if either half is all zeros.

**A public key of low order** makes every half with it all zeros, so nothing can be sealed to it.
There are seven such values, 14 with the highest bit, which X25519 ignores; the test vectors have
them all. No client makes one, seals anything to one or pins one, whoever names it, and the server
stores none.

Apart from the recipient, only the holder of the sender's private key can make
an envelope which opens. The expected sender comes from trusted context,
**never from the record**. For the user's own vault keys and the pending
recovery key, sender and recipient are the user's own key. So nobody without
that key can plant a vault whose key they know.

Whoever holds the recipient's private key can also make an envelope which seems
to come from any sender. That is no matter for a user key, which only its person
has. But a wrap to a team key or an org key does not prove its sender to the other
holders of that key: each of them could have made it. The same goes for a wrap to a
membership key while [recovery](#what-recovery-gives-the-holders-of-an-org-key) is on:
the holders of the org key can open that key, and so make a wrap for this member that
seems to come from anybody.

Who sends the wraps of an organisation is in
[Organisations and teams](#organisations-and-teams).

## AAD domains

The AAD is `domain || 0x00`, followed by every field as
`u32 big-endian length || bytes`.

| Domain                            | Fields                                                                    | Used for                                              |
| --------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------- |
| `wirelock/user-key/v1`            | accountId, keyId, kind (`password` or `recovery`)                         | user key (pkcs8) under the Argon2id key               |
| `wirelock/user-key/v1`            | accountId, keyId, `passkey`, credentialId                                 | user key (pkcs8) under the key of a passkey           |
| `wirelock/recovery-pending/v1`    | accountId, keyId, salt of the recovery wrap (text)                        | recovery key not yet acknowledged, to the user key    |
| `wirelock/vault-key/v1`           | vaultId, vaultKeyVersion                                                  | vault key, to the user key or a grantee               |
| `wirelock/vault-name/v1`          | vaultId, vaultKeyVersion                                                  | vault name under the vault key                        |
| `wirelock/grant-proof/v1`         | vaultId, vaultKeyVersion, granteeType (`member` or `team`), granteeId     | proof of a grant, under the vault key                 |
| `wirelock/vault-lineage/v1`       | vaultId, vaultKeyVersion                                                  | hashes of the earlier vault keys, under the vault key |
| `wirelock/item-key/v1`            | vaultId, vaultKeyVersion, itemId                                          | item key under the vault key                          |
| `wirelock/item/v1`                | itemId, itemKeyVersion, schemaVersion                                     | content under the item key                            |
| `wirelock/backup/v1`              | version, `createdAt` as decimal text                                      | content of a backup under its Argon2id key            |
| `wirelock/membership-key/v1`      | userId, orgId, keyId                                                      | membership key (pkcs8), to the user key               |
| `wirelock/org-key/v1`             | orgId, keyId, memberId                                                    | org key (pkcs8), to a membership key                  |
| `wirelock/team-key/v1`            | teamId, keyId, granteeType (`member` or `org`), granteeId                 | team key (pkcs8), to a membership key or the org key  |
| `wirelock/membership-recovery/v1` | orgId, orgKeyId, memberId, membershipKeyId                                | membership key (pkcs8), to the org key                |
| `wirelock/membership-release/v1`  | userId, orgId, keyId of the membership key                                | membership key (pkcs8), to a new user key             |
| `wirelock/key-change/v1`          | orgId, subject (member id or `org`), new keyId, memberId of the recipient | a new public key (32 bytes), to a membership key      |
| `wirelock/pins/v1`                | userId, orgId                                                             | pins (JSON), to the own membership key                |
| `wirelock/vault-anchors/v1`       | userId, orgId                                                             | anchors (JSON), to the own membership key             |
| `wirelock/exposure-ticked/v1`     | accountId                                                                 | entries ticked off (JSON), to the own user key        |
| `wirelock/old-user-key/v1`        | accountId, keyId of the old key                                           | old user key (pkcs8), to the user key of today        |
| `wirelock/provisioner-secret/v1`  | orgId, memberId of the provisioner                                        | secret of an access (32 bytes), to the own user key   |

Key ids and versions are whole numbers from 1 to 2^32-1; anything else is
rejected. `itemKeyVersion`, `schemaVersion` and the version of a backup are 1.
The `keyId` of an account is 1 until a recovery raises it, and the
`vaultKeyVersion` of a private vault is always 1. Every save of an item uses a
new item key.

The user key is an X25519 key pair. The pending recovery key is sealed as its
text, including the dashes. When the private key is opened, the stored public
key has to belong to it.

A recovery by an organisation makes a new user key for the same account: the
record keeps its account ID and gets the next `keyId`. The caller says which
`keyId` it expects. A record with another one is rejected, and as the AAD holds
it too, neither record passes for the other, even with the same password.

### What recovery gives the holders of an org key

An organisation can switch recovery on. Each member then seals the own membership key
to the org key, so that a manager can give it back to somebody who has lost master
password and recovery key. **Whoever holds the org key can open every such wrap that
they get hold of.** With the membership key in it they can

- read whatever is shared with that member, and what is sealed to the key of a team or
  the org that the member has,
- make wraps, vouches and pins that seem to come from that member, and wraps for that
  member that seem to come from anybody else.

Which wraps a holder gets from the server, and when:

- that of one member, while this member has an open request for recovery,
- those of **all** members, while the org key is stale and has to be renewed. That is so
  after somebody who held it has gone, but also after any holder has renewed the own
  membership key, which everybody may do at any time. So a holder can bring it about
  alone. The log of the organisation shows the renewal of the membership key, but not
  who has fetched the wraps.

This is a rule of the server and not of the encryption. **A holder with a copy of the
database can open every membership key that has a recovery wrap, and nobody notices.**

**A holder together with anybody who can sign in as the member** (who has the login
password, or is that member's account at WireCloud) can replace the user key of the whole
account: one stores a new account record and asks, the other approves. That

- ends all other sessions of the member,
- closes the member's other organisations, until they are recovered there or the old
  password is used,
- lets the owner of the new key delete the sealed private vaults, though not read them.

The member sees a waiting request on every device and can cancel it with the master
password, and is told by mail if the server sends any.

Private vaults cannot be read by any of this: they are sealed to the user key, which
nobody else gets. After a recovery they stay closed until the old master password or the
old recovery key opens the old record.

**What the server names is never better than what a device already has.** Whoever works with
the server could make up a new record, and the old password, once typed, would then seal the
private vaults to it. So:

- The device that asks keeps the new record in `srv:next`: nothing in it opens without the new
  master password or recovery key. Without a question it takes over only exactly this one:
  public key, `keyId` and both wraps.
- Any other new record waits in `srv:offered`. A secret that opens it is not enough: the device
  shows the fingerprint of its public key, and the person compares it with the device that made
  the record, which shows that of its account in the settings. Until then the old record counts.
- `srv:trusted` is the public key that this device made or that was compared on it. The old
  password or recovery key is asked for only if it is the one of the active record. A device
  that has just signed in for the first time knows nothing to compare the record with: it opens
  it and uses what the organisations share, but it asks before the old password.
- The record that a device had itself stays beside those the server names, even if they have the
  same `keyId`. It goes, like `srv:old`, only once the user key of today has opened every private
  vault and every membership key here, tried one by one, also those which the server has and
  which are not merged yet. What the server calls sealed to an old key decides nothing about
  that: a mark that is known here stays as long as the wrap is the same, whatever number the
  server names or leaves out.
- Of the old records only those with a `keyId` below the active one count. `srv:mine` remembers
  the public key of each account that was in use here: under its `keyId` only that one counts.
- For an old record that this device never had, the typed secret proves nothing: the server can
  make one that the login password opens. The device first opens the vaults that hang on it
  without sealing anything, and shows their names, the number of their entries and up to five
  titles of each. Only if the person knows them it goes on. The answer counts for that key and
  exactly these wraps (`seen` in `srv:mine`): if the server adds one, the device seals nothing
  and asks again. A membership key without `from` is then taken only if no other own one is
  known here. If the record opens no vault, it is not used, unless the membership keys that
  hang on it are known here or were given back by an org key that the person has compared.
- The active record keeps its `keyId`: with the same public key and another number it is refused.
- A membership key with `from` counts as the own one only if its public key is the one known
  here and `from` is the pinned org key. Anything else asks first.

**What is left:** on the first sign-in on a new device the server can present any record that
the typed password opens, as before. It cannot read private vaults with that, unless the person
confirms a fingerprint that is not the right one. For an old record that the device never had,
the person has only the names, the numbers and the titles to judge by. The server knows how many
entries a vault has. It does not know the names or titles, but it can guess common ones, such as
those of websites which many people save. An empty vault has no titles, and nothing in it can be
recognised. Whoever types the login
password there and takes such a vault for the own one lets the server read what is saved in it
later, and what is shared with the membership keys that hang on it. What the real old vaults
hold stays closed even then. A server that was restored from a backup can give the same `keyId`
to another access than the one a device knows: the device does not take that one until the
person signs out there and in again.

The old secret opens the private vaults on the device at once and without the server. The old
user key then waits in `srv:old`, sealed to the user key of today, until the server has taken
the new wraps. Until then these vaults can only be read. A wrap that is damaged is sent back as
it is: the server wants the exact set, and one vault must not close the others.

The pins and the anchors on a device open again with the membership key. What is in
`srv:ticked` does not, and counts as empty.

A membership key that ever had such a wrap has to be renewed when somebody who held the
org key goes, also if recovery was switched off meanwhile.

Who approves a recovery seals the membership key to the public key that the server
names. The server could name one of its own, so the two people compare its fingerprint
face to face or on the phone first.

## Organisations and teams

Memberships, organisations and teams have X25519 key pairs like the user key.
Private keys are sealed as pkcs8. Whoever opens one names the public key it has
to belong to; any other is rejected.

| Wrap                              | Sender                                  | Recipient                              |
| --------------------------------- | --------------------------------------- | -------------------------------------- |
| membership key                    | the user key itself                     | the user key                           |
| org key                           | membership key of the member who shares | membership key of an owner or admin    |
| team key                          | membership key of the member who shares | membership key of a member, or org key |
| vault key                         | membership key of the member who shares | membership key, team key or org key    |
| membership key, for a recovery    | the membership key itself               | org key                                |
| membership key, after a recovery  | org key                                 | the new user key of the member         |
| new public key of a member        | the old membership key of that member   | membership key of each other member    |
| new public key of an organisation | the old org key                         | membership key of each other member    |
| pins                              | the membership key itself               | the membership key                     |

What a member has opened from someone else, they can seal again from their own
membership key to itself.

A record can name its sender (`from`), but that alone proves nothing: whoever
stores it could name themselves. The caller has to compare the public key of
the sender with its pin first, and passes only a pinned one, or for a vault key or team key one wrap
which the person has accepted [after a question](protocol.md#renewing-keys). A vault key comes
as `{ from, key, version }`, where `from` is that public key.

A new public key moves a pin without a question only if it comes from the sender
in the table, as pinned, and if its `keyId` is higher than the pinned one.
Otherwise an old one could be sent again to bring back an old key. For `org` too the
sender is the old key, never a member: a server can invent an owner or admin, and with an
org key of its own it could open the recovery wraps. **Whoever has held the org key can
still do so together with the server**: they can vouch for a key of their own to whoever has
the one they held pinned. When nobody holds the org key any more, its successor has no
vouch, and each person has to accept it. `openVouch` checks the sender it is given; the rest
is up to the caller. `org` is reserved and no valid member ID.

The pins are the public keys a person has seen of the other members and of the
organisation. The plaintext is JSON, by member ID and `org`:

```ts
Record<
	string,
	{ keyId: number; publicKey: string; was?: string[]; confirmed?: true }
>;
```

IDs must not be empty, and every public key is 32 bytes. Otherwise the whole
list is rejected. Unknown fields of a pin are dropped. IDs of users, members,
organisations and teams have no fixed form.

A pin whose public key is 32 zero bytes is **disputed**: two devices of the person have
seen different keys. No key exchange takes that value, so nothing can be sealed to it or
come from it, and no vouch moves it. Only the person can replace it.

`was` holds the public keys a pin came from, the newest first, at most 3 of 32 bytes each;
missing: none. A vouch that moves a pin puts the key before in front, and so does the person
when they accept another key. When they decide a dispute, these are the keys of both sides, as
far as the device knows them. With 3 of them for each of 500 members the sealed list has about
178,000 characters.

`confirmed` says that the person has compared the key, or one that it came from; missing: not
yet, any other value than `true` is rejected. A key that was only seen is enough to share with
a member and to read. **It is not enough for three things**, as a server can invent an owner,
an admin or a member with a grant, or show a new member an org key of its own:

- A member gets the org key only if the pin of that member is confirmed, also if it is an old
  one.
- Something is sealed to the org key, a recovery wrap or the key of a vault or a team, only if
  the pin of `org` is confirmed. Who makes an org key has it confirmed at once.
  With such a pin the sender of the own wrap of the org key does not matter, as the opened
  private key must belong to the pinned public key; this goes for no team key and no vault key.
- A new vault key is sealed to a member only if the pin of that member is confirmed, unless a
  [proof](#proofs-of-grants) names the pinned key, or one that it came from. Until then the
  vault keeps the old key. Somebody else who may manage it and has confirmed them all can renew
  it.

The mark speaks for the key, not for the role. A server can call a confirmed person an admin
who is none, and that person gets the org key, also after having left. This goes for everybody
who is confirmed, so also for a plain member who was confirmed because of a vault. In the same
way a server can name a confirmed person among those with a grant on another vault. It takes the
server and that person together to do so.

A vouched successor keeps the mark, and so does a merge if either side has it and one key is
the other or came from it. A disputed pin has none. Accepting another key sets it. An older
list from the server can only be without it.

**The keys of teams are passed on without that.** A server can put an invented member into a
team. A device that has the key of the team sees that member for the first time, gives them the
key, and with it the server opens every vault shared with this team. What is in any other vault
is not reached that way: see [proofs of grants](#proofs-of-grants). Members who are pinned
already must have the pinned key.

A new org key comes without a vouch to the person who has renewed it. Their devices take it as
the successor of the pinned one if its `keyId` is higher and it is sealed to them by their own
membership key: only a device of the person does that, and only for a key it has made or taken
itself. The mark stays, as after a vouch.

Another device of the person takes over a pin by that alone. A `keyId` never decides about
it, as a server can give an older list, or make up a key with any number. For one subject:

- The same key on both sides: `was` of both, one's own first, and one's own `keyId`.
- The key here is in `was` of the other pin: the other one is taken.
- The other key is in `was` of the pin here: the pin here stays.
- Neither, or both: the pin becomes disputed. Its `was` begins with the key this device
  trusted before, followed by that key's `was`.
- A dispute ends by itself only if the other device has the key trusted before, or one that
  came from it and is not itself in `was` here. Otherwise it takes a click. If the other pin is
  a dispute, the key it trusted before counts as the other key.

So a device that has missed more than 3 changes of a key asks the person once. After a
server was restored, they may accept a key with a lower `keyId`; a device that knows the
later one as its successor asks as well.

A server can answer with an older state. A device therefore keeps its own membership key
record and its pins as long as it has a copy, also when the organisation is missing in a
list. It makes no new membership key when the server has none any more, and opens nothing
with one whose `keyId` is lower, or the same with another public key, until the person
agrees. After a higher one it goes on with the pins it had. A device which finds a membership
key that it does not know, but no pins or an empty list, seals nothing until the person
agrees, whatever it had before: it may have made a key of its own only because the server hid
the real one. No device stores an empty list, and a renewal always carries the pins. When the
person agrees to go on with such a key, only the list of the server counts, and of the pins
here those that came from a key in it. Whoever is missing in it, or everybody without a list,
counts as seen for the first time. **A new device cannot notice an older list that was once
real**: whoever is missing in it counts as seen for the first time.

**There is no pin for the key of a team.** Something is sealed to a team key only by a
device that can open that key itself, by its own wrap or by the one for the
organisation with the org key, and whose public key is the one the server names. Both wraps
come from a pinned member.

**A team from WireCloud comes without a key.** The device of an owner or admin makes the first
one by itself, for the person if they are in the team, and for the organisation if it may seal
to the org key as above. That shares no vault with the team. A device remembers which teams had a
key until the user signs out. If the server names none for
such a team later, no other one is made by itself, only by a click, as for a key which nobody
holds any more. A new device, or one after signing out, has no such memory: if the server hides
the key, it makes another one. The vaults which are shared with the team already are sealed to
that at their next renewal, as the proof of a grant to a team names no key. An invented member
of the team then reads them, just as with the real key: see above.

### Proofs of grants

Whoever renews the key of a vault or a team has to seal it to all who have access, and only the
server names them. It could name others. But it does not have the vault key, so that tells: each
grant for a member or a team carries a **proof**, a symmetric envelope under the vault key,
bound to the vault, the version of its key, and the type and ID of the grantee. For a member it
holds the public key (32 bytes) that the vault key was sealed to, for a team nothing. The org
needs none, as nothing is sealed to it before its pin is confirmed.

Whoever makes a grant makes the proof with it. Before a renewal sends anything, it opens the
proofs with the old vault key:

- **A new vault key** goes to a member whose key is the pinned one, if the proof names that key
  or one of its `was`, or if the pin is confirmed. It goes to a team if this device can open the
  key of the team, and the proof opens.
- **A new team key** gets only the keys of vaults with a proof for this team that opens. A server
  could name other vaults there as well.

The new version of a vault key needs new proofs, which the renewal makes for all. With another
team key they stay as they are. A member who gets a new membership key makes new ones for the own
grants.

What a proof does not tell:

- **Whoever has the vault key can make one**, also somebody who may only read. Together with the
  server they can bring in anybody, as they could pass on the key itself.
- Who is in a team is not proven: see above. So a server which has kept the old wrap for a team can
  still open a vault that was taken from the team to an invented member of it, as it was then. It can
  have kept the entries of that time too, so the next key of the vault protects only what comes
  later. For members invented later it ends with the next key of the team: they never get the old
  one.
- A server can keep on naming somebody who was removed. Their old grant has a proof that opens, so
  they would get each new key, **for good**: a renewal does not end that. What tells is a device
  that remembers the withdrawal.

**A device remembers from whom it has taken a vault away**, a member or a team: beside the
[anchor](#lineage-of-a-vault-key) of the vault, and before the request goes out. If the server
names one of them for a new key of that vault, the device does not renew it and says why. This ends
when the person shares the vault with them again, or takes it away once more and the server
follows. A withdrawal is only known to the device that did it: another one, also of the same
person, renews as the server says. Somebody who is taken out of the organisation or out of a team
is not in it.

The same holds for the next key of a team, if the server names a vault for it that this device has
taken from that team: whoever has that key opens the vault. As long as the key of the team is
stale, the server takes no new grant for it (`R-ORD`). If the person then shares the vault with
the team again, the grant that the server names stays, with the right they choose, and only the
withdrawal is forgotten. Whoever does not manage the vault any more can do neither. They can only
let this device forget the withdrawal, with a click for this vault and this team.

### Lineage of a vault key

A wrap says who has sealed a vault key, but any pinned member can have done that, also one whom
the server has invented. So a server could plant a key that it knows, and a device would seal
everything that waits to it, and all entries after a new `epoch`. Two things prevent that.

**The lineage** goes with each version of a vault key after the first: a symmetric envelope under
that key, bound to the vault and the version. The plaintext is JSON, the hashes of the earlier
keys by version, the newest 64:

```ts
Record<string, string>; // { "1": "<43 characters>", "2": … }
```

Every version is lower than that of the vault key, and every hash is 32 bytes. Otherwise the whole
list is rejected. The hash of a vault key is

```
SHA-256("wirelock/vault-key-hash/v1" || 0x00 || fields)
```

with vaultId, version and the raw key (32 bytes) as the fields, encoded as in an AAD. Whoever
renews a vault key takes over the list that the own device has accepted, and adds the hash of the
old key.

**The anchor** of a vault is the last key that a device has accepted: version, hash and lineage. It
is stored on the device only, for each organisation in one list that is sealed from the own
membership key to itself (`wirelock/vault-anchors/v1`). It stays when the access is lost, the
`epoch` is another one, the organisation is missing in an answer, or the own membership key gets a
successor. It goes only with the whole copy.

Beside it is, as `name`, what the vault was called when the device last read its name with an
accepted key. It is optional: a list without it is valid. It only tells the person which vault a
question is about, as what this device has last read and not as what the server says now. It has no
part in the decision below, and a key that is refused never changes it.

Also beside it is, as `withdrawn`, from whom this device has taken the vault away: a list of
`member:<id>` and `team:<id>`. It is optional too, stays with every new key, and only a renewal
of the vault key or of a team key asks for it: see [proofs of grants](#proofs-of-grants). Without
an anchor there is no place for it: if the vault does not open on this device, the withdrawal is
not remembered, and the person is told so.

A device uses a vault key, to read or to seal, only if

1. it has no anchor for this vault: seen for the first time,
2. version and hash are those of the anchor, or
3. the version is higher, and the lineage opens with the new key and has the hash of the anchor at
   the version of the anchor.

After that it is the anchor. In any other case the vault is closed, and nothing is sealed to that
key, until the person accepts exactly this key. If it is in the lineage of the anchor, the server
has gone back to an older state, as after a restored backup. That takes the click as well: a
server can bring it about at any time. If the list of anchors is there but does not open, as after
giving up the membership key, each vault that was in it takes a click.

What this does not tell:

- **The first key that a device sees of a vault is on trust**, also on a new device of the same
  person. It does not ask the others.
- **Whoever has had a vault key knows its hash.** Together with the server they can make a lineage
  for a key of their own, also after they were removed.
- **A server can bring about that a device forgets its anchors.** They go with the copy, and an
  answer with `reset` removes that if nothing in it is unsent. Then the next key is the first one.
- A device that has missed more than 64 versions asks.

### The key of a shared vault

A shared vault has a random key like a private one, which is not bound to a
person. Its name and item keys are sealed as in a private vault, with the
version of its key. When the vault gets a new key, the version rises and every
item key is sealed anew under it; the item keys and the contents stay as they
are. So a new vault key alone does not shut out someone who was removed, has kept
item keys and works together with the server: they can still read those entries
as they are, and replace their content, until each one is saved again, which
gives it a new item key. They cannot read what is saved after the renewal.

The fingerprint of a public key, for people to compare, is the first 16 bytes of
`SHA-256("wirelock/fingerprint/v1" || 0x00 || public_key)`, shown as 32
upper-case hex digits in groups of 4 with spaces between them.

### The access of a provisioner

A provisioner is a service of the organisation that holds the org key and gives new members of a
team its key: [protocol.md](protocol.md#the-provisioner). An owner or admin carries its access
from the extension to it, as one text:

`wlp1.<orgId>.<memberId>.<token>.<secret>.<orgKeyHash>.<check>`

- `token`: 32 bytes from the server, for the setup only.
- `secret`: 32 random bytes which the device of the owner or admin makes. The server never gets
  it.
- `orgKeyHash`: `SHA-256(aad("wirelock/provisioner-org-key/v1", orgId, public org key))`. The
  provisioner takes only an org key with this hash, and later ones over vouches from there.
- `check`: the first 6 bytes of the SHA-256 of all text before the last dot. It finds a text which
  was not copied as a whole, and proves nothing.

`memberId` is made by the device as well, like the id of a vault, so that the server cannot name a
member that exists already. The provisioner has one X25519 key pair, which is its user key and its
membership key at once. With the setup it sends

`tag = HKDF-SHA256(secret, salt = "", info = aad("wirelock/provisioner/v1", orgId, memberId, its public key))`

with 32 bytes. Only who has the secret can make it, so a server which puts a key of its own in
place of that of the provisioner has no tag for it. The device keeps the secret, sealed from the
user key to itself, and compares: with the right tag the public key counts as confirmed there,
because the person has carried the secret over. With a wrong or missing one nothing is sealed to
that key and no click accepts it. If the server does not answer, the device waits, however long
that takes. The secret goes once the provisioner is recognised, when this device makes another
access or removes the provisioner, and when the server names another provisioner or none: then
the device asks for the fingerprint like all others. Of a provisioner which it has recognised it
remembers the member id and the public key. That key never changes, so another one is refused
without a question. For everybody else it is a key like any other, to compare by its
fingerprint.

### After an exit

`exposedAt` of a vault says when somebody last lost the access to it, `editedAt` of an entry
when its content was last changed. An entry is still the one which that person could read if its
`editedAt` is missing or not after `exposedAt`. An entry which was changed on the device has none
until the server has given it one.

Both times come from the server, and nothing proves them. A server which lies can hide that
somebody has left, or that an entry has not changed since. It can also name an exit that never
was. It gets no content that way, but a list made from these times is never complete for sure.

What a person has ticked off in that list stays on the device, in `srv:ticked`. It is sealed from
the user key to itself, as JSON by vault: `{ at, ids }`, the `exposedAt` for which it holds and the
ids of the entries. With another `exposedAt` it counts no more.

## Key derivation

Argon2id version 0x13, 32 bytes of output, 16 bytes of random salt. Parameters
and salt are stored with every wrap and in every backup.

| Parameter         | New wraps | Minimum | Maximum |
| ----------------- | --------- | ------- | ------- |
| `m` (memory, KiB) | 65536     | 19456   | 262144  |
| `t` (iterations)  | 3         | 2       | 10      |
| `p` (lanes)       | 1         | 1       | 8       |

Stored parameters are untrusted: they have to be whole numbers within these
bounds, checked **before** deriving.

- Master password and password of a backup: NFC.
- Recovery key: 160 bits in Crockford Base32, 8 groups of 4 characters. Before
  deriving, only letters and digits are kept, in upper case, with `I` and `L`
  read as `1` and `O` as `0`.

## Passkey of a device

A passkey opens the user key of an account in one browser, beside the master password and never
instead of it. The authenticator returns 32 bytes for a fixed salt (the `prf` extension of
WebAuthn), another value for each credential:

```
salt = SHA-256("wirelock/passkey-prf/v1")
key  = HKDF-SHA256(prf, salt = empty, info = "wirelock/passkey/v1"), 32 bytes
```

`key` seals the private user key (pkcs8) in a symmetric envelope, with the AAD
`wirelock/user-key/v1` over accountId, keyId, `passkey` and credentialId (base64url). A value of
another length than 32 bytes is rejected.

The records are in `storage.local` under `passkeys`, and only there. They are not synced, moved or
part of a backup:

```ts
'passkeys': {
	credentialId: string;
	name: string;
	createdAt: number;
	accountId: string;
	keyId: number;
	publicKey: string; // of the user key in `data`
	data: string;
}[]
```

- `name`, `createdAt` and `publicKey` are not authenticated. A record counts only while the account
  with this `accountId` and `publicKey` is there, and the opened private key has to belong to the
  public key in the record of that account. A damaged record is skipped.
- After an admin has restored the access, which makes a new user key, the records of the old one open nothing
  any more in a browser which has taken the new account record over. In any other browser, for example on a
  lost device, the old record is still there, and the passkey opens what is stored in that browser.
  A new master password or recovery key changes nothing for them.
- The credential belongs to the ID of the extension. Removing a record leaves the credential in the
  authenticator, where it opens nothing.
- Like an old password wrap, a copy of a removed record still opens with its passkey: the user key
  stays the same.

## Records

The records as they are kept in `storage.local` or `storage.sync`. With a server,
the copy on the device has the same records under `srv:wl1:…`:

```ts
'wl1:account:<accountId>': {
	keyId: number; // 1, raised by a recovery
	publicKey: string;
	password: SecretWrap; // { kdf: { m, t, p }, salt, data }
	recovery: SecretWrap;
	pending?: string; // recovery key until acknowledged
}
'wl1:vault:<vaultId>': { account: string; key: string; name: string }
'wl1:item:<itemId>': {
	v: string; // vaultId
	k: string; // item key
	d: string; // content
	t?: number; // deleted at, in ms; not in the trash without it
}
```

With a server, the records of a vault of an organisation have more fields. `org`
tells such a vault from a private one:

```ts
'wl1:vault:<vaultId>': {
	// … as above; `key` is sealed to a membership, team or org key
	org: string;
	right: 'read' | 'write' | 'manage';
	via: 'member' | 'team' | 'org'; // whose key opens `key`
	team?: string;
	from: string; // public key of the sender
	version: number; // of the vault key
	stale: boolean; // somebody lost the access since
	exposedAt?: number; // see "After an exit"
	lineage?: string; // from version 2 on
	nameVersion?: number; // the key of `name`, if not `version`
}
'wl1:item:<itemId>': {
	// … as above
	kv: number; // the version of the vault key which `k` is sealed with
	editedAt?: number;
}
```

A `kv` or `nameVersion` below 0 is of a key from before the server went back to a
backup. It exists only on the device, whose `srv:kept` has the grant for it. A private
vault from before a recovery has `sealed`, the `keyId` of the account record that opens
it.

The content of an item (the JSON in `d`) has `type`, `parentId` (a folder's ID
or `null`), `createdAt` and, per type:

| Type       | Fields                                    |
| ---------- | ----------------------------------------- |
| `bookmark` | `title`, `url`, `note?`, `tags?`, `keep?` |
| `note`     | `content`, `title?`, `tags?`              |
| `folder`   | `name`                                    |
| `tag`      | `name`, `color`                           |

`keep` is `true` or missing. It says that the user wants the bookmark beside
others with the same address: they count as duplicates only if one of them is
without it. It goes when the bookmark gets another address.

Two addresses are the same without regard to `http` or `https`, a leading
`www.`, a slash at the end, the part after `#` (unless it starts with `#/` or
`#!`) and the parameters `utm_*`, `fbclid` and `gclid`.

A tag belongs to one vault: entries of that vault name it by its ID in `tags`,
and its `parentId` is `null`. Names are at most 40 characters long. Two names
are the same if they match after trimming, NFC and lower case; devices which
have not synced yet can still create two tags of the same name. An entry which
moves into another vault gets the tags of the same names there. An ID without a
tag is one which was deleted or has not arrived yet: it is kept, but not shown,
and dropped when the entry moves into another vault. Tags never go to the trash.

`color` is one of `red`, `orange`, `amber`, `lime`, `green`, `teal`, `cyan`,
`blue`, `purple` and `pink`. Other values are kept and shown in a neutral
colour.

Readers check the type and these fields, and keep fields they do not know.

An entry with a `t` is in the trash. Deleting a folder gives it and everything
inside the same `t`; nothing else in the records changes. An entry whose folder
is not in the trash with the same `t` was deleted by itself. Restoring removes
`t`. 30 days after `t` the entry has expired. A device deletes what has expired
for good, without a key: this only needs the `account` of its vault. It does so
only for the account opened last on it; the trash of another one is cleared once
that one has been opened. With a server, only the server deletes what has expired
([protocol.md](protocol.md#the-trash)). A `t` in the future has not expired. One which is not
a finite number does not put an entry into the trash. One which is finite but no
date (beyond 8.64e15 in either direction) does, but never expires: the entry
stays there until it is restored or deleted. A backup holds it with 8.64e15. `t`
is the clock of the deleting device, so a clock which is far off can shorten or
lengthen the 30 days.

## Backup file

One JSON file in UTF-8 with everything of one account, named
`wirelock-backup-<YYYY-MM-DD>.json`:

```ts
{
	wirelock: 'backup';
	version: 1;
	createdAt: number; // ms, a whole number from 0 to 8.64e15
	kdf: {
		m: number;
		t: number;
		p: number;
	}
	salt: string; // 16 bytes
	data: string; // symmetric envelope
}
```

To open it, check `wirelock`, `version`, `createdAt`, the length of the salt and
the bounds of `kdf`, derive 32 bytes with Argon2id from the password of the
backup, and open `data` with them. The AAD is `wirelock/backup/v1` with the
fields 1 (u32) and `createdAt` as decimal text, for example `1700000000000`. The
plaintext is JSON in UTF-8:

```ts
{
	vaults: {
		id: string;
		name: string;
		items: { id: string; content: object; t?: number }[];
	}[];
}
```

`content` is the content of an item as above, tags included, and `t` its
deletion time. The file holds no keys and no account ID; entries which did not
open when it was made are missing.

The password of a backup is independent of the master password. Without it, the
file shows that it is a WireLock backup, when it was made (`createdAt`), the KDF
values with the salt, and its size, which tells roughly how much is in it.
Nothing tells a wrong password from a changed file. Neither the master password
nor the recovery key opens a backup, and a new master password does not change
older files.

Whoever knows the password can make such a file, so its content is untrusted:

- `vaults` has to be a list in which every vault has an ID of its own in the
  form above, a name which is not blank and a list `items`. Otherwise the whole
  file is rejected.
- A single entry is left out if its ID has another form or appeared before, its
  type or a field of it does not fit, `t` or `createdAt` is no date (a number
  from -8.64e15 to 8.64e15), its address cannot be saved or the name of a folder
  or tag is blank.
- An entry whose `t` is more than 30 days ago is left out, unless a server keeps
  the entries: it counts the days from when it receives them.
- Names of vaults are cut to 60 characters, those of tags to 40.
- Unknown fields are dropped. A folder which is missing, in another vault or in
  a ring counts as none, and folders are nested at most 50 deep.

Restoring seals everything anew with the keys of the open account. IDs stay
unless they are taken. What cannot keep its ID gets one derived from it, so that
restoring the same file again finds it there instead of adding it once more:
`copyId` in `packages/core/src/bytes.ts`. This tells whoever sees the IDs that
one entry is a copy of the other. Only restoring as copies on purpose ("keep
both") gives random ones. With a server in use, `copyId` also gives the ID of a new
entry or vault whose own one belongs to someone else there, and of the second entry if
both versions are kept after a conflict. A move into or out of a vault of an organisation
gives the entry `movedId`: the first 16 bytes of SHA-256 over its ID and that of the target
vault. The server sees which entry became which.

## Known limits of the browser cloud

`storage.sync` has no lock across devices and keeps one version of each record:

- Two changes of the same `wl1:account:` record on two devices which have not
  synced: one of them is lost, for example a new recovery key.
- WireLock checks the 100 KB before it writes, but sees only what has arrived on
  the device. Two devices which write at the same time into an almost full
  browser cloud can both find enough room, though together they do not fit.

A server has neither: it refuses a change which is based on an older revision,
and counts for all devices.

## What the format does not protect

Someone who can change the stored records cannot read them without a secret,
and cannot add vaults or entries of their own, but can:

- roll back or delete single records, each independently of the others,
- change what is not authenticated: the deletion time `t` of an entry and the
  `account` of a vault. So they can put entries into the trash, take them out
  and have them deleted,
- see the number and size of the entries,
- see which entry belongs to which vault, and which vault to which account.

A new password or recovery key does not revoke the old one: the user key stays
the same, so a copy of an old wrap still opens with the old secret.
