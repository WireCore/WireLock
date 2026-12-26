# The protocol of the server

How a client talks to the WireLock server (`apps/server`). The server stores what
[format.md](format.md) describes and cannot open any of it. What it sees is in
[security-notes.md](security-notes.md).

## Basics

- JSON over HTTPS. A field the server does not know makes the request invalid.
- IDs of accounts, vaults, entries and memberships are 22 characters, `^[A-Za-z0-9_-]{22}$`,
  and differ in upper and lower case.
- Binary values are base64url without padding.
- An error is `{ "code": "…" }` with a status other than 2xx.
- There are no CORS headers: a web page cannot use the server, an extension needs
  the permission for its address. No request is signed in by a cookie; the only
  one there is belongs to the window of
  [WireCloud](#signing-in-through-wirecloud).
- A client must not follow redirects, and must check everything the server sends.

```ts
type Id = string;

// The account of format.md: keyId, publicKey, password, recovery, pending?
interface AccountRecord { … }
```

### `GET /api/v1/instance`

Without a session. Tells a client that this is a WireLock server:

```ts
{
	wirelock: 'server';
	version: string;
	authMode: 'local' | 'wirecloud'; // own accounts, or those of WireCloud
	// setup: the next account becomes the admin; wirecloud: always closed
	registration: 'setup' | 'invite' | 'open' | 'closed';
	mail: boolean; // the server sends codes by e-mail; wirecloud: always false
	wirecloudUrl?: string; // only wirecloud: its app, for links
}
```

In the mode `wirecloud` people have no login password here and nobody is
invited: of the routes under `/api/auth/` there are only `get-session` and
`sign-out`. The others and `/api/v1/invites` are 404 `NF`.

### `GET /.well-known/wirecloud-tool.json`

Without a session, only in the mode `wirecloud`, else 404 `NF`. Tells WireCloud
what this server is:

```ts
{
	contract_version: 1;
	tool: 'wirelock';
	audience: string; // the address of the server, `aud` of the admin tokens
	role_keys: ['owner', 'admin', 'member'];
	capabilities: { teams: true; events: true; limits: false };
	project_shares: 'tool';
	admin_api: '/wc/v1';
	events: string[]; // the types of events the server understands
	wirecloud_url: string | null; // like `wirecloudUrl` above
}
```

### `GET /health`

200 `{ "status": "ok" }`, or 503 `{ "status": "error" }` without a database.

## Codes

| Code     | Status | Meaning                                                            |
| -------- | ------ | ------------------------------------------------------------------ |
| `A-UA`   | 401    | no valid session, or no valid token of WireCloud for its events    |
| `A-RA`   | 403    | needs a session younger than 10 minutes: sign in again             |
| `A-NATR` | 403    | only for the admin, or the role in the organisation is too weak    |
| `I-RQ`   | 403    | signing up needs an invitation                                     |
| `I-IV`   | 403    | the invitation is wrong, used, expired or for another address      |
| `O-LO`   | 409    | the organisation would have no owner left                          |
| `O-MB`   | 409    | the person is a member already                                     |
| `O-FL`   | 409    | the organisation has 500 members already                           |
| `O-MI`   | 409    | the organisation has 500 open invitations already                  |
| `O-MO`   | 409    | the person owns 20 organisations already                           |
| `O-LK`   | 409    | others would stay without anyone who holds the org key             |
| `O-KE`   | 409    | the organisation has an org key already                            |
| `O-NK`   | 409    | the organisation has no org key yet                                |
| `O-VER`  | 409    | the org key has another `keyId` by now                             |
| `M-KE`   | 409    | the membership has a key already                                   |
| `M-NF`   | 409    | the own membership has no key yet                                  |
| `M-VER`  | 409    | the membership key has, or has to have, another `keyId`            |
| `WC-MG`  | 403    | in the mode `wirecloud` this is changed in WireCloud only          |
| `WC-CD`  | 401    | the code of a sign-in through WireCloud is wrong, used or expired  |
| `K-NF`   | 404    | the user has no keys on the server                                 |
| `K-EX`   | 409    | the user has keys already                                          |
| `K-RS`   | 409    | this account was deleted on purpose, see [`reset`](#reset)         |
| `K-PR`   | 403    | needs a proof of possession first, or a newer one                  |
| `K-PF`   | 403    | the proof is wrong, used or expired                                |
| `S-CF`   | 409    | the stored `revision` (or `seq`) is another one                    |
| `V-IP`   | 400    | invalid request; also with 413 (too large) and 415 (not JSON)      |
| `RL`     | 429    | too many requests; `retry-after` says for how many seconds to wait |
| `NF`     | 404    | not found                                                          |
| `IE`     | 500    | error of the server                                                |

What belongs to someone else is answered like something that does not exist.
`S-CF`, `NF` and `V-IP` also occur as the result of a single
[change](#post-apiv1changes), together with `S-EP`, `S-FL` and `EX`.

## Limits

| What                                       | Limit                                     |
| ------------------------------------------ | ----------------------------------------- |
| Requests per client address                | 300 per minute                            |
| Each `POST /api/auth/…` per client address | 20 per minute                             |
| `auth/wirecloud/start`, per client address | 20 per minute                             |
| `auth/wirecloud/token`, per client address | 20 per minute                             |
| `GET org-invites/…`, per client address    | 20 per minute                             |
| Two-factor codes per account               | 5 per minute; 10 wrong ones in a row lock |
| Mailed codes tried per e-mail address      | 5 per minute, 3 per code                  |
| Mails per e-mail address                   | 5 per hour                                |
| `sync` and writing of one account at once  | 1 runs, 30 wait, then `RL`                |
| Body                                       | 1 MiB; `changes` 4 MiB; `auth` 16 KiB     |
| Body of `/wc/v1/events`                    | 64 MiB, at most 100 events                |
| Changes per request                        | 1 to 200                                  |
| `d` of an entry                            | 1,048,576 characters                      |
| Other envelopes (`k`, `key`, `name`, …)    | 4,096 characters                          |
| Pins of a membership                       | 262,144 characters                        |
| Requests per answer of `key-requests`      | 50                                        |
| Entries per account                        | 50,000, the trash included                |
| Vaults per account                         | 200                                       |
| Members per organisation                   | 500                                       |
| Open invitations per organisation          | 500                                       |
| Organisations a person owns, to create one | 20                                        |
| Name of an organisation                    | 1 to 255 characters                       |
| Events per answer of `audit`               | 100, kept for 90 days                     |

**Answers can be larger than requests.** An answer of `sync` has at most 1,000
entries and takes no further one once their `d` have 4 MiB. The entry which
passes that limit is still in it, so all `d` together stay below 5 MiB. `k`, keys
and names come on top. That makes about 5 MB with the entries of the extension
and up to about 12 MB in the worst case. `current` in an answer of `changes`
follows the same rule. A client must not cut answers off at 4 MB.

## Signing in

The routes under `/api/auth/` are those of
[better-auth](https://better-auth.com), but only the ones below and only with
these fields; every other one is 404. All are `POST` except `get-session`. In the
mode `wirecloud` there are only `get-session` and `sign-out`.

| Route                              | Body                                |
| ---------------------------------- | ----------------------------------- |
| `sign-up/email`                    | `email, password, inviteCode?`      |
| `sign-in/email`                    | `email, password`                   |
| `sign-out`                         | none                                |
| `get-session` (`GET`)              |                                     |
| `change-password` ¹                | `currentPassword, newPassword`      |
| `two-factor/enable` ¹              | `password`                          |
| `two-factor/disable` ¹             | `password`                          |
| `two-factor/verify-totp`           | `code`                              |
| `two-factor/verify-backup-code`    | `code`                              |
| `email-otp/send-verification-otp`  | `email, type: 'email-verification'` |
| `email-otp/verify-email`           | `email, otp`                        |
| `email-otp/request-password-reset` | `email`                             |
| `email-otp/reset-password`         | `email, otp, password`              |

¹ Needs a session younger than 10 minutes, else `A-RA`.

- **The token** of a session comes in the header `set-auth-token` and goes into
  `Authorization: Bearer <token>`, as it is. The `token` in the body is not
  signed and does not work. A session lasts 30 days and is extended when it is
  used; in the mode `wirecloud` it lasts 12 hours and is not extended.
- `change-password`, `two-factor/disable` and the first `verify-totp` after
  `two-factor/enable` replace the session: take the new `set-auth-token`, the old
  one is dead. `change-password` also ends all other sessions.
- `get-session` answers 200 with `null` if nobody is signed in.
- The login password has 8 to 128 characters. It must not be the master
  password: the server sees it when the user signs in.
- An invitation code is `XXXX-XXXX-XXXX` in Crockford's Base32. Lower case, other
  separators, `O` for `0` and `I` or `L` for `1` are accepted.

**Two-factor.** With a second factor, `sign-in/email` answers 200
`{ "twoFactorRedirect": true, … }` without a token, but with the header
`set-two-factor-token`. Send its value as `x-two-factor-token` with
`verify-totp` or `verify-backup-code` within 10 minutes; the answer has the
token. Do not send `Authorization` with it, which would take precedence. It is
good for 5 wrong codes; the next one is `INVALID_TWO_FACTOR_COOKIE`. After 10
wrong codes in a row the second step is locked for 15 minutes: `RL`, with the rest
of that time in `retry-after`.

**Codes by e-mail** have six digits and are valid for 10 minutes and three tries.
A new one replaces the one before. If the server sends mail, an account has to
confirm its address before it can sign in (`EMAIL_NOT_VERIFIED`, 403), and
`verify-email` does not sign in by itself. `send-verification-otp` and
`request-password-reset` always answer the same, whether there is such an
account or not, and also if the server sends no mail. The language of a mail,
German or English, follows `Accept-Language`.

These routes also have codes of better-auth:

| Code                                                          | Meaning                                                         |
| ------------------------------------------------------------- | --------------------------------------------------------------- |
| `INVALID_EMAIL_OR_PASSWORD`                                   | sign-in refused                                                 |
| `EMAIL_NOT_VERIFIED`                                          | confirm the address first                                       |
| `INVALID_OTP`                                                 | mailed code wrong, expired or tried too often                   |
| `INVALID_CODE`, `INVALID_BACKUP_CODE`                         | two-factor code wrong                                           |
| `INVALID_TWO_FACTOR_COOKIE`                                   | `x-two-factor-token` missing, expired or used up: sign in again |
| `INVALID_PASSWORD`, `PASSWORD_TOO_SHORT`, `PASSWORD_TOO_LONG` | login password wrong, below 8 or above 128 characters           |
| `USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL`                       | address taken; only if the server sends no mail                 |

## Signing in through WireCloud

Only in the mode `wirecloud`, else 404 `NF`. The server signs the person in at
WireCloud as an OpenID Connect client. The extension opens a window for it and gets
a code, never a token of WireCloud.

1. The extension makes a random `verifier` (43 to 128 characters) and a random
   `state`, and opens

    ```
    GET /api/v1/auth/wirecloud/start?redirect_uri=…&challenge=…&state=…
    ```

    `challenge` is the SHA-256 of `verifier` as base64url, `state` has 8 to 128
    characters of base64url. `redirect_uri` is the address the browser gives the
    extension, and has to be, character by character, one that the server knows:
    that of a published extension or one of `EXTENSION_REDIRECT_URIS`. The answer
    is a 302 to WireCloud with a cookie that ties the attempt to this browser. An
    attempt is valid for 10 minutes and works once. An invalid request is 400
    `V-IP` and leads nowhere.

    WireCloud does not ask who is signed in there already, if it is one account
    only. `prompt=select_account` makes it ask: for a person who wants another
    account. No other value is accepted, and an attempt without a window must not
    send it.

2. WireCloud sends the browser to `GET /api/v1/auth/wirecloud/callback`, which is
   a 302 to `redirect_uri` with `code` and `state`, or with `error` and `state`.
   If this browser has no such attempt (it is used, expired or was replaced by a
   later one in the same browser), it is 400 `V-IP` without a redirect.
3. The extension checks `state` and sends

    ```
    POST /api/v1/auth/wirecloud/token   { code, verifier }
    ```

    200 `{ id, email }`, with the session in `set-auth-token`, or 401 `WC-CD`. `id`
    is the person on this server and never changes. `email` is only to be shown:
    it can change and later belong to someone else. A code is valid for 60 seconds
    and for one try: a wrong `verifier` uses it up. It is also worthless once the
    access was withdrawn.

`start` too can lead back with `error=failed`, if WireCloud cannot be reached.

| `error`                 | Meaning                                                    | Ends the access |
| ----------------------- | ---------------------------------------------------------- | --------------- |
| `no_grant`              | the person may not use this server                         | yes             |
| `app_not_available`     | WireLock is not open to this person                        | yes             |
| `subscription_required` | there is no subscription                                   | yes             |
| `account_suspended`     | the account at WireCloud is suspended                      | yes             |
| `mfa_required`          | WireCloud asks for a second factor first                   | no              |
| `unknown_audience`      | WireCloud does not serve this server now                   | no              |
| `email_conflict`        | the address belongs to an account that is not of WireCloud | no              |
| `access_denied`         | refused at WireCloud, for example by the person            | no              |
| `failed`                | anything else: WireCloud unreachable, its answer not valid | no              |

Where the access ends, so do all sessions of the person. Keys, vaults and entries
stay, and are there again when the person may sign in again.

A person is known by the issuer and the `sub` of WireCloud only, never by the
e-mail address. Name and address follow WireCloud at each sign-in. If an address has
moved to another person there, the account that had it keeps everything, with
`<id>@wirecloud.invalid` as its address until its next sign-in.

### `POST /wc/v1/events`

Only in the mode `wirecloud`, else 404 `NF`. WireCloud reports here what has changed
since the last sign-in of a person. The request has no session but a token of
WireCloud itself as `Authorization: Bearer …`: signed with its keys, `typ`
`wc-admin`, `aud` the address of this server, `scope` with `events:write`, valid for
at most 5 minutes. It is checked before the body is read; without it the answer is
401 `A-UA`.

```ts
interface Event {
	id: string;
	type: string;
	sequence: number; // rises within a company, a person or the snapshots
	// and the fields below; others are ignored
}

{ events: Event[] } // at most 100
```

200 `{ applied, ignored, rejected }`, how many of each:

- `applied`, also if it is about someone or something this server does not know. It
  then changes and creates nothing.
- `ignored`: the `id` was applied before, or an event of the same company with a
  greater `sequence`. Events without `company` count for their `account`, snapshots
  for themselves.
- `rejected`: an unknown `type`, a missing field or an unknown role. It does not hold
  up the others.

The log of the server warns of each one that is rejected (`WC-EV`, or `WC-UR` for an
unknown role) or out of date (`WC-SQ`), with its type but nothing else of it.
[wirecloud.md](wirecloud.md#what-the-log-says) says what to do then.

Events are applied in the order of the list, each as a whole or not at all. If one
fails, the answer is 500 `IE`; those before it stay applied, and WireCloud sends the
request again.

| `type`                    | Fields                                    | Effect                                                        |
| ------------------------- | ----------------------------------------- | ------------------------------------------------------------- |
| `membership.revoked`      | `company`, `account`                      | the person leaves the company and its teams                   |
| `membership.role_changed` | `company`, `account`, `role`              | sets the role of a member                                     |
| `org.deleted`             | `company`                                 | everyone leaves the company and its teams                     |
| `org.suspended`           | `company` or `account`                    | company: marked as suspended; person: private access ends too |
| `org.resumed`             | `company` or `account`                    | the mark goes; person: private access begins                  |
| `account.suspended`       | `account`                                 | all companies, teams and private access end                   |
| `account.deleted`         | `account`                                 | the same                                                      |
| `team.deleted`            | `company`, `team`                         | the team goes                                                 |
| `team.member_added`       | `company`, `account`, `team`, `team_name` | a member of the company joins the team, which can be new      |
| `team.member_removed`     | `company`, `account`, `team`              | the person leaves the team                                    |
| `membership.snapshot`     | see below                                 | all memberships as they should be                             |

`company`, `account` and `team` are the ids of WireCloud, `account` is the `sub` of the
person. A snapshot has

```ts
{
	memberships: { company: string; account: string; role: string }[];
	// the companies that use this server, with their plan
	companies?: { company: string; plan?: { key: string; limits?: object } | null }[];
	private_accounts?: string[]; // who has private access
}
```

In the companies that it names, in either list, memberships that are not listed end
and roles are set; it adds no membership. Other companies stay as they are. Each of
`companies` gets its plan (`null`: none, so no limits) and is no longer suspended.
Whoever is in `private_accounts` keeps the sessions when this snapshot ends the last
membership. A snapshot neither gives nor takes private access. One invalid entry makes
the whole snapshot `rejected`.

Events take access, never data: keys, vaults, entries and the account stay.
`account.suspended` and `account.deleted` end all sessions of the person and codes not
yet redeemed. The others do so only if neither a company nor private access is left; a
suspended company still counts as one. The suspension of a person also ends with a
sign-in that has private access, that of a company only by an event.

A sign-in under way for which WireCloud issued its token before an event ends with
`failed` if the event took a company, a team or private access from the person or
changed the role, or if it deleted a company or team named in the token. Trying again
helps. What remains is a token that names something the event could not find here:

- a person, company or team that this server does not know yet;
- a company that a known person is just joining, if a snapshot does not list the
  membership or the role changes;
- a team that a known person is just joining, if the person is removed from it.

The older token then still counts, until the next sign-in at the latest, which is
needed after 12 hours.

## Invitations

Only for the admin, else `A-NATR`. Not in the mode `wirecloud`.

| Route                         | Answer                                         |
| ----------------------------- | ---------------------------------------------- |
| `GET /api/v1/invites`         | 200 `{ id, code, email, expiresAt, usedAt }[]` |
| `POST /api/v1/invites`        | body `{ email? }`; 201 with the new one        |
| `DELETE /api/v1/invites/<id>` | 204, or 404 `NF`, also if it was used          |

An invitation works once, for 14 days, and with `email` only for that address. The
list also has the used ones (`usedAt` is not `null`) and the expired ones, until 30
days after `expiresAt`. The codes of [organisations](#inviting) are neither listed
nor withdrawn here, but the invited address can sign up with them too.

## Organisations

All routes begin with `/api/v1` and need a session, except where noted. Someone who
is no member gets 404 `NF`, as for an organisation that does not exist; that goes
for the admin of the server too. A role that is too weak is 403 `A-NATR`.

```ts
type Role = 'owner' | 'admin' | 'member'; // owners and admins are managers

interface Joined {
	id: string; // of the organisation
	name: string;
	role: Role;
	memberId: Id; // of the own membership; who comes back gets another one
}

interface MemberDto {
	id: Id; // of the membership
	userId: string;
	name: string; // empty on a server with its own accounts
	email: string;
	role: Role;
	resting: boolean; // no access for now
	key: { keyId: number; publicKey: string } | null; // null: none yet
}

interface InviteDto {
	id: string;
	code: string;
	email: string;
	role: 'admin' | 'member';
	expiresAt: string;
	usedAt: string | null;
}
```

| Route                             | For                    | Body and answer                                    |
| --------------------------------- | ---------------------- | -------------------------------------------------- |
| `POST /orgs`                      | see below              | `{ name }`; 201 `Joined`, as `owner`, `O-MO`       |
| `PATCH /orgs/<id>`                | managers               | `{ name }`; 204                                    |
| `DELETE /orgs/<id>`               | owners                 | 204                                                |
| `GET /orgs/<id>/members`          | members                | 200 `MemberDto[]`, by address                      |
| `PATCH /orgs/<id>/members/<id>`   | managers ¹             | `{ role }`; 204, `O-LO`, `O-LK`                    |
| `DELETE /orgs/<id>/members/<id>`  | managers ¹, or oneself | 204, `O-LO`, `O-LK`                                |
| `GET /orgs/<id>/invites`          | managers               | 200 `InviteDto[]`                                  |
| `POST /orgs/<id>/invites`         | managers               | `{ email, role }`; 201 `InviteDto`, `O-MB`, `O-MI` |
| `DELETE /orgs/<id>/invites/<id>`  | managers               | 204, `NF` also if it was used                      |
| `GET /org-invites/<code>`         | anyone, no session     | 200 `{ orgName, role }`, `I-IV`                    |
| `POST /org-invites/<code>/accept` | the invited address    | no body; 200 `Joined`, `I-IV`, `O-MB`, `O-FL`      |
| `GET /orgs/<id>/audit`            | managers               | 200 `AuditEvent[]`, see [the log](#the-log)        |

¹ Only owners make somebody an owner, change the role of an owner or remove one.

- **Creating** is for the admin of the server; with `REGISTRATION=open` for everyone
  with an account. Else it is `A-NATR`. Whoever owns 20 organisations already gets
  `O-MO`; those that somebody else has created count too.
- Deleting an organisation deletes its memberships, teams and invitations. Its log is
  kept until it is 90 days old, but nobody can read it any more.
- The last owner can neither leave, nor be removed, nor get another role: `O-LO`.
  An owner whose membership rests does not count.
- Who leaves or is removed also leaves the teams of the organisation. What becomes of
  the keys is in [Keys of an organisation](#keys-of-an-organisation).
- **In the mode `wirecloud`** only `members` and `audit` work of these. The other
  routes above are 403 `WC-MG`: companies, members and roles come from WireCloud.

### Inviting

An invitation is for one address, works once and for 14 days. `role` is never
`owner`. The list keeps used and expired ones like that of the [server](#invitations).

- The code is typed like that of the server. With `REGISTRATION=invite` the invited
  address can sign up with it (`inviteCode`). That neither uses it up nor joins the
  organisation: `accept` does both, and works for an account that was there before
  as well.
- `I-IV` for a code that is wrong, used, withdrawn, expired or, in `accept`, for
  another address. A refused `accept` does not use the code up.
- Joining withdraws all other invitations of the address to this organisation. So
  whoever is removed needs a new one.
- **All open invitations of the organisation are withdrawn** when an owner or admin
  leaves, is removed or becomes `member`: they have seen the codes and could come back
  with one. Invite those people again. A change between `owner` and `admin`, or a
  `member` who goes, withdraws nothing.
- At most 500 can be open at once, else `O-MI`. Used and expired ones do not count.

### The log

`GET /orgs/<id>/audit?before=…&actor=…&action=…`, all three optional: the newest 100
events first. `before` is the `id` of the last event of the page before, `actor` a
`userId`, `action` one of the table. An unknown action is `V-IP`.

```ts
interface AuditEvent {
	id: number; // rises
	at: string;
	actorId: string | null; // the `userId` of who did it, null: the server
	action: string;
	data: object;
}
```

| `action`        | `data`                           | What happened                                                          |
| --------------- | -------------------------------- | ---------------------------------------------------------------------- |
| `org.create`    | `{}`                             | the organisation was created                                           |
| `org.rename`    | `{}`                             | it got another name                                                    |
| `org.delete`    | `{}`                             | it was deleted                                                         |
| `invite.create` | `{ inviteId, role }`             | somebody was invited                                                   |
| `invite.delete` | `{ inviteId }`                   | an invitation was withdrawn, also by joining or because a manager went |
| `member.join`   | `{ memberId, inviteId, role }`   | the actor joined                                                       |
| `member.role`   | `{ memberId, userId, from, to }` | a member got another role                                              |
| `member.leave`  | `{ memberId, role }`             | the actor left                                                         |
| `member.remove` | `{ memberId, userId, role }`     | a member was removed                                                   |
| `member.key`    | `{ memberId, keyId }`            | the actor made a membership key                                        |
| `orgkey.create` | `{ keyId }`                      | the actor made the org key                                             |
| `orgkey.give`   | `{ memberId, keyId }`            | the actor gave a member the org key                                    |
| `orgkey.lose`   | `{ memberId, keyId }`            | a member lost it: another role, gone, or the account reset             |
| `policy.change` | `{ adminsSeeAll }`               | managers see all vaults from now on, or no longer                      |

An event is stored together with what it tells of, or not at all, and deleted after
90 days. It has only ids, roles and rights, never a name, an address or a code. A
client adds the names it knows, and must accept actions it does not know.

### Keys of an organisation

What the keys are for and who seals what for whom is in
[format.md](format.md#organisations-and-teams). The server stores public keys and
envelopes, and checks their form, the rights and the key ids. It cannot check that an
envelope opens.

All these routes need a [proof of possession](#proof-of-possession) of the same session
that is at most 10 minutes old, else `K-PR`, and keys of the account, else `K-NF`. They
work in the mode `wirecloud` too. While a membership rests they are 404 `NF`, but its
keys stay.

| Route                             | For       | Body and answer                                                               |
| --------------------------------- | --------- | ----------------------------------------------------------------------------- |
| `PUT /orgs/<id>/membership-key`   | members   | `{ keyId, publicKey, wrap }`; 204, `M-KE`, `M-VER`                            |
| `PUT …/membership-key/pins`       | members   | `{ revision, pins }`; 200 `{ revision }`, `S-CF`, `M-NF`                      |
| `PUT /orgs/<id>/keys`             | managers  | `{ publicKey, from, wrap }`; 204, `O-KE`, `M-NF`                              |
| `PUT /orgs/<id>/keys/mine`        | managers  | `{ keyId, from, wrap }`; 204, `O-VER`, `M-NF`, `NF` without a wrap to replace |
| `GET /orgs/<id>/key-requests`     | members   | 200 `KeyRequest[]`, only those the caller can fulfil                          |
| `POST /key-requests/<id>/fulfill` | see below | `{ keyId, from, wrap }`; 204, `NF`, `A-NATR`, `O-VER`, `M-VER`                |
| `PATCH /orgs/<id>/policy`         | managers  | `{ adminsSeeAll }`; 204, `O-NK`, `A-RA` with a session older than 10 minutes  |

```ts
interface KeyRequest {
	id: string;
	kind: 'org_key'; // a client must skip kinds it does not know
	memberId: Id; // who needs the org key
	keyId: number; // of their membership key, and its public key
	publicKey: string;
	orgKeyId: number; // the org key to wrap
}
```

- **`from`** is the public key of who made the wrap. It has to be the current membership
  key of the caller, else `V-IP`.
- **Membership key.** `keyId` is 1 for the first one and always the next number after the
  highest one this membership has had, else `M-VER`. A reset of the account
  (`DELETE /api/v1/keys/me`) removes the key but not that number, so no wrap for an
  earlier key passes for the next one.
- **Pins** have a `revision` of their own: 0 before the first ones, then as with the
  [keys](#keys). They go with the membership key.
- **Org key.** The first one has `keyId` 1. Whoever makes it holds it. If two managers
  make one at once, the second gets `O-KE` and is given the first one like everybody else.
- **`keys/mine`** replaces the own wrap by one from the own membership key to itself, for
  the current org key.
- **The policy** `adminsSeeAll` begins as `true` with the org key.

**Requests.** The server asks for the org key for every manager who has a membership key
but not the org key: when the org key is made, when a manager makes a membership key and
when a member becomes a manager. Whoever holds the org key fulfils the requests:

1. Get the list after a sync, while unlocked. It has at most 50; ask again after
   fulfilling them.
2. Compare `publicKey` with the pin of `memberId`. If it is another one, wrap nothing and
   warn.
3. Wrap the org key `orgKeyId` for `memberId` to `publicKey`, and send that with the
   `keyId` of the request.
4. `NF`: somebody else was faster, or it is not needed any more. `O-VER`, `M-VER`: a key
   was replaced meanwhile. Get the list again. `A-NATR`: the caller does not hold the org
   key.

**Who goes.**

- A manager who becomes `member` loses the org key and an open request, but keeps the
  membership key. Who leaves or is removed loses all of them.
- If they held the org key it is stale from then on: it should be renewed, because they
  could have kept it.
- The only one who holds the org key can neither go nor become `member` while others stay:
  `O-LK`. Give it to another manager first. A resting membership counts as a holder.
- A reset of the account takes the membership key, the org key and the requests in all
  organisations; the memberships stay. This is never refused, so an org key can be left
  that nobody holds. It is not marked as stale then.

## Keys

The account record with the wrapped user key. All routes need a session.

```ts
interface KeysDto {
	accountId: Id;
	record: AccountRecord;
	revision: number;
}
```

| Route                         | Body                                | Answer                                             |
| ----------------------------- | ----------------------------------- | -------------------------------------------------- |
| `GET /api/v1/keys/me`         |                                     | 200 `KeysDto`, `K-NF`                              |
| `POST /api/v1/keys/me`        | `accountId, record, vaults, again?` | 201 `{ revision }`, `K-EX`, `K-RS`, `V-IP`         |
| `PUT /api/v1/keys/me`         | `revision, change`                  | 200 `{ revision }`, `A-RA`, `K-NF`, `K-PR`, `S-CF` |
| `PUT /api/v1/keys/me/pending` | `revision, pending: null`           | 200 `{ revision }`, `K-NF`, `S-CF`                 |
| `DELETE /api/v1/keys/me`      | `revision, vaults`, or none         | 204, `A-RA`, `K-NF`, `S-CF`                        |

- `POST` creates the keys together with 1 to 200 `vaults` of `{ id, key, name }`,
  or nothing at all. A vault ID which is taken is `V-IP`.
- `change` is `{ password }`, `{ recovery, pending? }` or both together, in the
  form of the account record. `recovery` without `pending` removes a stored
  `pending`. Only the named parts change: a new master password does not send the
  recovery key along, unless the server has [older keys](#sync). It needs a session
  younger than 10 minutes and a proof.
- `PUT …/pending` removes the recovery key which the user has confirmed.
- `DELETE` removes keys, vaults and entries, not the login, and the
  [keys in organisations](#keys-of-an-organisation), not the memberships. `K-NF` after a lost
  answer means that it was done. With a body, it removes only what the client
  has seen: the `revision` of the keys and, in `vaults`, `{ seq, epoch }` of every
  vault by its ID, as the last [sync](#sync) left them. If anything has changed
  since, it is `S-CF` and nothing is removed. A move away from the server uses
  that, so that no change of another device is lost.
- **The first `revision`** is the number of seconds since 2026-01-01 00:00 UTC.
  Every change sets it to that number, or adds 1 if that is more. So keys which
  are created again, or changed after a restored backup, are above those the
  devices have seen before, and no device takes old ones for current.

### Proof of possession

Before `PUT /api/v1/keys/me` and everything about the
[keys of an organisation](#keys-of-an-organisation), the client proves that it holds the private user
key, so that a stolen session is not enough to replace a password wrap.

1. `POST /api/v1/keys/me/proof/challenge`, no body: 201
   `{ id, serverPublicKey, nonce }`. Both values are 32 bytes. The challenge is
   valid for 2 minutes, for one answer and only for this session.
2. The client computes

    ```
    shared = X25519(user_private, server_public)
    info   = "wirelock/proof/v1" || server_public || user_public
    tag    = HKDF-SHA256(ikm = shared, salt = nonce, info, length = 32)
    ```

    `info` is 81 bytes: 17 of ASCII text without a terminator, then the two public
    keys of 32 raw bytes each. The salt is the 32 raw bytes of `nonce`. A shared
    secret of zeros is refused.

3. `POST /api/v1/keys/me/proof` with `{ id, tag }`: 204, or `K-PF`. A wrong answer
   uses the challenge up.

The proof counts for one successful `PUT` of the same session within 2 minutes. A
`PUT` refused with `S-CF` leaves it valid. For the keys of an organisation it counts any
number of times within 10 minutes and is not used up. A successful `PUT` ends it for them
too: prove again then. A reset of the account ends the proofs of all its sessions.
`packages/core/src/proof.ts` implements
the client's side; a test vector is `proof` in
`packages/core/test/vectors/vectors.json`.

## Sync

Every vault has

- a `revision`, which rises with every change of its own `key` and `name`,
- a `seq`, which counts every change of the vault and of its entries,
- an `epoch`, a random ID. **A `seq` or `revision` means something only within one
  `epoch`.** The server gives a vault a new one when its history is no longer the
  one the devices know, which happens after a restored backup.

The `revision` of vaults and entries follows the clock like that of the keys:
something new starts at the seconds since 2026-01-01 00:00 UTC, and every change
sets it to that number, or adds 1 if that is more. So whatever is created again,
or changed after a restored backup, is above what was there before, and a request
that comes late cannot fit it. A new entry also starts above those of all vaults
that were deleted, even within the same second.

Deleted entries and vaults stay as tombstones, without content, so that other
devices learn of the deletion.

### `POST /api/v1/sync`

The client says what it knows, the server answers with what is newer.

```ts
interface SyncRequest {
	accountId?: Id;
	keys: number; // the known revision of the keys, 0 without any
	vaults: Record<Id, { seq: number; epoch: Id }>; // every vault the device has
}

interface SyncAnswer {
	reset?: true;
	// missing: `keys` and `accountId` of the request are current; null: none stored
	keys?: KeysDto | null;
	vaults: {
		id: Id;
		key: string;
		name: string;
		revision: number;
		seq: number; // reached with this answer
		epoch: Id;
		items: ItemDto[];
		full: boolean;
	}[]; // only those with something newer
	deletedVaults: Id[]; // named by the client, deleted on purpose
	unknownVaults: Id[]; // named by the client, unknown to the server
	more: boolean; // ask again with the new seq and epoch; there are entries then
}

interface ItemDto {
	id: Id;
	v: Id; // vault
	k: string | null; // null: a tombstone, deleted for good
	d: string | null;
	t: number | null; // in the trash since, by the clock of the device
	revision: number;
}
```

- `full`: the client named no `epoch` or another one, so the vault comes from the
  beginning. Only its first page has `full: true`, the following ones do not.
- If a client names a higher `seq` than the server has, with the `epoch` of the
  server, the server has an older backup. It gives the vault a new `epoch`, and
  every device gets it in full.

### Reset

`reset: true` says that the user deleted the account with this `accountId` on
purpose (`DELETE /api/v1/keys/me`). It is the only sign that a device may remove
its copy. Its vaults are then in `unknownVaults` too, and `keys` can be `null`:
look at `reset` first.

A device removes its copy by itself only if nothing in it waits to be sent and no
merge is open. Otherwise the copy may have what exists nowhere else: the device
keeps all of it, stops syncing and asks the user, who keeps it without this server
or deletes it. Until then it sends nothing, also not after a new sign-in or if the
account has keys again.

Creating keys for such an account is `K-RS`, unless the body has `again: true`.
Send that only when the user has asked to move the account to the server, never
when a device creates missing keys by itself. Otherwise a device which has not
heard of the deletion would undo it.

### `POST /api/v1/changes`

```ts
interface ChangesRequest {
	epochs: Record<Id, Id>; // the known epoch of every vault concerned
	changes: Change[]; // 1 to 200
	keys?: number; // the revision of the keys the client has seen
}

type Change =
	| { kind: 'vault'; id: Id; revision: number; key: string; name: string }
	| {
			kind: 'item';
			id: Id;
			revision: number;
			v: Id;
			k: string;
			d: string;
			t: number | null;
	  }
	| { kind: 'deleteItem'; id: Id; revision: number }
	| { kind: 'deleteVault'; id: Id; revision: number; seq: number };

// 200 { results: ChangeResult[] }, in the order of the changes
type ChangeResult =
	| { id: Id; ok: true; revision: number; epoch?: Id } // epoch: only for kind 'vault'
	| { id: Id; ok: false; code: string; current?: ItemDto };
```

`revision` is the one the client has seen, 0 for something new. **Each change
stands for itself:** a refused one does not stop the others. The request as a
whole can fail with `V-IP`, `A-UA`, `K-NF` (no keys) or `RL`; then nothing was
written. So it does with 409 `S-CF` if it names `keys` and the keys have another
revision by now. A client which moves an account sends `keys` with everything it
deletes: another device which uses the account since has changed the keys.

| Code   | Meaning                                                                                        |
| ------ | ---------------------------------------------------------------------------------------------- |
| `S-EP` | the `epoch` of the vault is missing in `epochs` or another one: sync first                     |
| `S-CF` | the stored `revision` is another one; entries come with the stored state in `current`          |
| `S-FL` | the account is full                                                                            |
| `NF`   | the entry or its vault is unknown to the server or deleted                                     |
| `EX`   | the ID of something new is taken: by someone else or, for a vault, by one the user has deleted |
| `V-IP` | malformed, or `d` too long                                                                     |

- **A lost answer.** An `item` or `vault` with the content that is stored is `ok`,
  with the stored revision, whatever `revision` it names. Nothing is written then.
  So the same change can be sent again, as long as nothing else has changed the
  entry since.
- **Changing beats deleting.** An `item` with the revision of a tombstone brings
  the entry back. It counts for `S-FL` then.
- `deleteItem` leaves a tombstone. Deleting what is deleted is `ok`.
- Moving an entry is an `item` with another `v`. The `epoch` of both vaults is
  checked.
- `deleteVault` removes the vault with its entries. `seq` is the state the user
  has seen; with another one it is `S-CF`, because something was added since.
  Entries which were ever moved leave their tombstone in another vault of the
  account, for devices which still have them in the old one.
- A vault which is created in a request can be filled in the same request, without
  its `epoch`. The result names it. Sent again after a lost answer, without an
  `epoch`, the creation is `ok` too.
- `EX` for a vault does not tell which of the two reasons it is. Sync and name the
  ID: if it comes in `deletedVaults`, the user has deleted it on another device.
- `current` is missing for vaults, and when the answer is large already. Sync
  then.

### The trash

An `item` with a `t` is in the trash. The server counts 30 days by its own clock
from the moment it learned of that, not from `t`, and every change of the entry
that is written starts them again. After that it deletes the content and leaves a
tombstone, once a day. A client which uses a server deletes nothing expired by
itself.

The clock of the server must not be set back: until it has caught up, a change
after a restored backup can get a `revision` the devices have seen before.

## What a client has to do

Without these rules, entries can be lost or come back.

**Reading**

- One sync at a time per device. Name every vault the device has, also one whose
  creation was never confirmed: `deletedVaults` has only what was named.
- Look at `reset` before anything else. It removes a copy only if nothing in it is
  unsent, see [`reset`](#reset).
- Apply entries and tombstones by `id`, whatever vault the device has them in. An
  entry is deleted if `k` is `null`.
- Within one `epoch` the entry of the server counts, even with a lower
  `revision` than the one the device has.
- What the server lacks is known only after `more: false`, and by entry across all
  vaults, not per vault. Entries whose vault is in `deletedVaults` are not missing:
  do not upload them because of the comparison. Store `seq` and `epoch` of a `full` vault only once the
  pass is complete; start an interrupted one again.
- After a new `epoch`, compare the `revision` of the server with the last one the
  device knew. Lower: the server is older, and what the device has is uploaded
  again. Higher: another device wrote after the backup was restored, so both count.
  Equal: compare the content, different is a conflict. An entry the device still
  has is not dropped without a word because of a tombstone. And if the device had
  only put the entry into the trash or deleted it, and others could know of that,
  the older state counts: somebody may have restored the entry since, which looks
  just like the backup.
- A version of another device which waits for a merge stays, also if the server has
  an older one after a restored backup. No other device may still have it, so the
  result of the merge is sent even if it equals that version.
- If the keys of the server are older than those of the device, or missing, the
  device keeps its own. Missing ones it creates again, without `again`. Older ones
  it leaves and tells the user to change the master password once more, or to
  create a new recovery key. Only then does the `PUT` also carry the other part of
  the device (`recovery` with `pending`, or `password`), so that one change brings
  the server up to date, also if its answer is lost. The other part comes from a
  record which has opened on the device, never from one the server sent and nobody
  has opened yet. Until then the device confirms a recovery key only for itself.

**Writing**

- Sync before sending what has waited, and send nothing while a `full` comparison
  is open. Judge a waiting edit by the content it was based on, not only by its
  `revision`.
- Name each ID only once per request. If two versions of an entry were sent and
  the answer got lost, `S-CF` with the client's own later version in `current` is
  no conflict.
- After creating a vault, sync it with `seq: 0` and the `epoch` from the result.
  `changes` does not name the new `seq`; own changes come back with the next sync.
- After `EX` for a new vault, sync and name its ID. If it comes in
  `deletedVaults`, the user deleted it on another device: do not create it again
  without asking. This is different for a vault which a backup has just brought
  back and which was never sent: give it another ID by itself, always the same
  one, so that restoring again finds it.
- `NF` for `deleteItem` means done. `NF` for a changed entry: sync, and send it
  with revision 0 only if it is not known as deleted. Entries of `unknownVaults`
  go up with revision 0, after their vault.
- Send `deleteVault` in a request of its own, after every move out of the vault
  is confirmed, with a `seq` from a finished sync. Ask the user again if that sync
  brought entries or changes of another device. The client's own changes and
  tombstones are no reason to ask.
- Entries of a deleted vault which were never sent must not vanish.
- Keep everything that was refused. After `RL`, wait for `retry-after` and send
  again; after `S-FL`, tell the user that the account is full. Check the size of
  `d` before it is queued.
