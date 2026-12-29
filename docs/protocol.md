# The protocol of the server

How a client talks to the WireLock server (`apps/server`). The server stores what
[format.md](format.md) describes and has no key to open it. What it sees, and what a
malicious one could do, is in [security-notes.md](security-notes.md).

## Basics

- JSON over HTTPS. A field the server does not know makes the request invalid.
- IDs of accounts, vaults, entries, memberships and teams made here are 22 characters, `^[A-Za-z0-9_-]{22}$`,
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
	capabilities: { teams: true; events: true; limits: true };
	project_shares: 'tool';
	admin_api: '/wc/v1';
	events: string[]; // the types of events the server understands
	wirecloud_url: string | null; // like `wirecloudUrl` above
}
```

### `GET /health`

200 `{ "status": "ok" }`, or 503 `{ "status": "error" }` without a database.

## Codes

| Code      | Status | Meaning                                                              |
| --------- | ------ | -------------------------------------------------------------------- |
| `A-UA`    | 401    | no valid session, or no valid token of WireCloud for its events      |
| `A-RA`    | 403    | needs a session younger than 10 minutes: sign in again               |
| `A-NATR`  | 403    | only for the admin, or the role or the right to a vault is too weak  |
| `I-RQ`    | 403    | signing up needs an invitation                                       |
| `I-IV`    | 403    | the invitation is wrong, used, expired or for another address        |
| `O-LO`    | 409    | the organisation would have no owner left                            |
| `O-MB`    | 409    | the person is a member already                                       |
| `O-FL`    | 409    | the organisation has 500 members already                             |
| `O-LIM`   | 409    | the plan of the company at WireCloud allows no more vaults           |
| `O-MI`    | 409    | the organisation has 500 open invitations already                    |
| `O-MO`    | 409    | the person owns 20 organisations already                             |
| `O-LK`    | 409    | others would stay without anyone who holds the org key               |
| `O-KE`    | 409    | the organisation has an org key already, which somebody holds        |
| `O-NK`    | 409    | the organisation has no org key yet                                  |
| `O-VER`   | 409    | the org key has another `keyId` by now, or the policy is another one |
| `O-LM`    | 409    | nobody could manage these vaults any more, see `vaultIds`            |
| `O-VE`    | 409    | the organisation still has vaults                                    |
| `G-EX`    | 409    | the member or team has a grant for this vault already                |
| `RC-OFF`  | 409    | the organisation does not offer recovery                             |
| `RC-D36`  | 409    | recovery needs that managers see all vaults                          |
| `RC-NW`   | 409    | the membership key has no recovery wrap for the current org key      |
| `RC-NK`   | 409    | there is no new user key that the membership key could be sealed to  |
| `RC-NH`   | 409    | nobody else could approve the request                                |
| `RC-SELF` | 403    | nobody approves the own recovery                                     |
| `RC-GONE` | 409    | the request is not what the admin has seen any more                  |
| `PV-D36`  | 409    | a provisioner needs that managers see all vaults                     |
| `PV-EX`   | 409    | the organisation has a provisioner already                           |
| `PV-IV`   | 403    | the token of a provisioner is wrong, used or expired                 |
| `PV-SVC`  | 403    | not for a provisioner                                                |
| `T-LK`    | 409    | nobody would hold the key of these teams, see `teamIds`              |
| `T-VG`    | 409    | the team still has these vaults, see `vaultIds`                      |
| `T-KE`    | 409    | the team has a key already, which somebody holds                     |
| `T-VER`   | 409    | the team key has, or has to have, another `keyId`, or there is none  |
| `T-FL`    | 409    | the organisation has 200 teams already                               |
| `V-VER`   | 409    | the key of the vault has another version by now                      |
| `R-VER`   | 409    | a renewed key does not have the number after the current one         |
| `R-NS`    | 409    | the org key is not stale and needs no renewal                        |
| `R-SET`   | 409    | a renewal does not name exactly the current recipients or entries    |
| `R-ORD`   | 409    | a key is stale and gets nothing new, or vouches are not read yet     |
| `EX`      | 409    | the ID of a new vault or team is taken                               |
| `S-FL`    | 409    | the organisation has 200 vaults already                              |
| `M-KE`    | 409    | the membership has a key already                                     |
| `M-NF`    | 409    | the own membership has no key yet                                    |
| `M-VER`   | 409    | the membership key has, or has to have, another `keyId`              |
| `M-SL`    | 409    | the own membership key is still sealed to an old user key            |
| `WC-MG`   | 403    | in the mode `wirecloud` this is changed in WireCloud only            |
| `WC-CD`   | 401    | the code of a sign-in through WireCloud is wrong, used or expired    |
| `K-NF`    | 404    | the user has no keys on the server                                   |
| `K-EX`    | 409    | the user has keys already                                            |
| `K-RS`    | 409    | this account was deleted on purpose, see [`reset`](#reset)           |
| `K-VER`   | 409    | the new record is not the next one of this account                   |
| `K-PR`    | 403    | needs a proof of possession first, or a newer one                    |
| `K-PF`    | 403    | the proof is wrong, used or expired                                  |
| `S-CF`    | 409    | the stored `revision` (or `seq`) is another one                      |
| `V-IP`    | 400    | invalid request; also with 413 (too large) and 415 (not JSON)        |
| `RL`      | 429    | too many requests; `retry-after` says for how many seconds to wait   |
| `NF`      | 404    | not found                                                            |
| `IE`      | 500    | error of the server                                                  |

`O-LM` and `T-VG` are `{ "code": …, "vaultIds": Id[] }`, `T-LK` is
`{ "code": "T-LK", "teamIds": string[] }`; no other error has more than `code`.

What belongs to someone else is answered like something that does not exist.
`S-CF`, `NF`, `V-IP`, `A-NATR`, `S-FL` and `EX` also occur as the result of a single
[change](#post-apiv1changes), together with `S-EP`, `S-KV` and `S-SL`. `S-EP` is a 409 of its own when
a vault is [renewed](#renewing-keys).

## Limits

| What                                       | Limit                                     |
| ------------------------------------------ | ----------------------------------------- |
| Requests per client address                | 300 per minute                            |
| Each `POST /api/auth/…` per client address | 20 per minute                             |
| `auth/wirecloud/start`, per client address | 20 per minute                             |
| `auth/wirecloud/token`, per client address | 20 per minute                             |
| `GET org-invites/…`, per client address    | 20 per minute                             |
| Each `POST /service/…`, per client address | 20 per minute                             |
| Two-factor codes per account               | 5 per minute; 10 wrong ones in a row lock |
| Mailed codes tried per e-mail address      | 5 per minute, 3 per code                  |
| Mails per e-mail address                   | 5 per hour                                |
| `POST …/membership-key/renew`              | 10 per hour, account and organisation     |
| `PUT /keys/me/next`                        | 5 per hour and account                    |
| `POST …/recovery-requests`                 | 5 per hour, account and organisation      |
| A new record or a request for recovery     | 7 days, then it ends                      |
| `sync` and writing of one account at once  | 1 runs, 30 wait, then `RL`                |
| Body                                       | 64 KiB; `/api/auth/…` 16 KiB              |
| Body of `sync`, `POST /keys/me`, `restore` | 1 MiB                                     |
| Body of `PUT …/pins`, `POST …/renew`       | 1 MiB, but that of a vault 16 MiB         |
| Body of `changes`                          | 4 MiB                                     |
| Renewals of vault keys at once             | 1 per account, 2 in all, or `RL`          |
| Time until a request has arrived           | 2 minutes, then the connection is closed  |
| Body of `/wc/v1/events`                    | 64 MiB, at most 100 events                |
| Changes per request                        | 1 to 200                                  |
| `d` of an entry                            | 1,048,576 characters                      |
| Other envelopes (`k`, `key`, `name`, …)    | 4,096 characters                          |
| Pins of a membership                       | 262,144 characters                        |
| Requests per answer of `key-requests`      | 50                                        |
| Entries per account                        | 50,000, the trash included                |
| Vaults per account                         | 200                                       |
| Entries per organisation                   | 50,000, the trash included                |
| Vaults per organisation                    | 200                                       |
| Members per organisation                   | 500                                       |
| Teams per organisation                     | 200                                       |
| Open invitations per organisation          | 500                                       |
| Organisations a person owns, to create one | 20                                        |
| Name of an organisation or a team          | 1 to 255 characters                       |
| Events per answer of `audit`               | 100, kept for 90 days                     |

Where a body can be larger than 64 KiB, the server checks the session, or the token of WireCloud, before it
reads it: without one the answer is `A-UA`, whatever the body is.

Vaults of organisations and their entries do not count for the account. Two members who
write at the same moment can exceed the entries of an organisation a little.

**Answers can be larger than requests.** An answer of `sync` has at most 1,000
entries and takes no further one once their `d` have 4 MiB. The entry which
passes that limit is still in it, so all `d` together stay below 5 MiB. `k`, keys
and names come on top. That makes about 5 MB with the entries of the extension
and up to about 12 MB in the worst case. `current` in an answer of `changes`
follows the same rule. The [teams](#teams) of an organisation come on top when they
changed: 200 with 20 members each make about 230 KB, with all 500 members in each of them
2.6 MB. A client must not cut answers off at 4 MB.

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

**A membership rests** when a sign-in does not name the company, or ends the access as
above, and when WireCloud suspends the account (`account.suspended`). The reason can be a
second factor that is missing, so nothing is lost: role, teams, keys and grants stay, the
vaults of the company get no mark, and the next sign-in that names it brings all back.
Until then the membership gives no access, see [keys](#keys-of-an-organisation), and keeps
no session. Only an event ends it: `account.deleted` and `org.deleted` at once,
`membership.revoked` and a snapshot without the person [48 hours
later](#before-a-membership-ends).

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
	at?: string; // when it happened, ISO 8601 in UTC, by the clock of WireCloud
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

| `type`                    | Fields                                    | Effect                                                                  |
| ------------------------- | ----------------------------------------- | ----------------------------------------------------------------------- |
| `membership.revoked`      | `company`, `account`                      | takes the access; the membership ends 48 hours later                    |
| `membership.role_changed` | `company`, `account`, `role`              | sets the role of a member                                               |
| `org.deleted`             | `company`                                 | all memberships in the company end                                      |
| `org.suspended`           | `company` or `account`                    | company: suspended, no membership ends; person: private access ends too |
| `org.resumed`             | `company` or `account`                    | the mark goes; person: private access begins                            |
| `account.suspended`       | `account`                                 | all memberships rest, private access ends                               |
| `account.deleted`         | `account`                                 | all memberships and private access end                                  |
| `team.deleted`            | `company`, `team`                         | the team goes, also while vaults are shared with it                     |
| `team.member_added`       | `company`, `account`, `team`, `team_name` | a member of the company joins the team, which can be new                |
| `team.member_removed`     | `company`, `account`, `team`              | the person leaves the team                                              |
| `membership.snapshot`     | see below                                 | all memberships as they should be                                       |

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

In the companies that it names, in either list, memberships that are not listed end like
after `membership.revoked`, and roles are set; it adds no membership. Other companies stay
as they are, but nothing [ends](#before-a-membership-ends) in them. Each of `companies`
gets its plan (`null`: none, so no limits) and is no longer suspended. Of the `limits`
only `vaults` counts, see [Vaults of an organisation](#vaults-of-an-organisation). Whoever
is in `private_accounts` keeps the sessions when this snapshot ends the last membership. A
snapshot neither gives nor takes private access, and a membership that rests goes on
resting; if it was about to end and is listed, it no longer ends. A suspended company that
is only in `memberships` stays suspended. One invalid entry makes the whole snapshot
`rejected`.

Events take access, never data: vaults, entries, the account and its keys stay.
`account.suspended` and `account.deleted` end all sessions of the person and codes not
yet redeemed. The others do so only if neither a company nor private access is left; a
suspended company still counts as one, a membership that rests does not. The suspension of
a person also ends with a sign-in that has private access, that of a company only by an
event.

#### Before a membership ends

`membership.revoked`, or a snapshot without the person, takes the access and the sessions at
once: the membership rests. With its keys, places in teams and grants it ends 48 hours later,
because at the end of a booking WireCloud takes the access of each person first and only then
reports `org.suspended`. The server looks for memberships that are due every 15 minutes, the
first time 15 minutes after it has started. Another such event does not put the end off. The
time is longer than that between two daily snapshots, so one still comes if an event was lost.

- **It does not end after all** if within that time a sign-in names the company, a snapshot
  lists the person (who still has to sign in), or the company is suspended. Nor if a snapshot
  names the company in neither list: it has no booking any more, and `org.suspended` got lost.
  Its members just rest, and it is not marked as suspended. In a suspended company nothing
  ends, and when it is resumed all memberships in it just rest. Who is really gone is missing
  in the next snapshot, and the 48 hours begin then.
- **Until the end** the person is `ending` in `members` and gets no new key: no request of
  theirs is listed, fulfilling one or sharing a vault with them is `NF`, and they are no
  recipient of a renewed org key, team key or vault. Only vouches and recovery wraps are still
  made for them. Whoever holds the org key alone still counts as its holder (`O-KE`).
- **If a key is renewed meanwhile**, their wrap of an old org key or team key goes, with the
  marks of [Who goes](#keys-of-an-organisation), and they wait for the new one. A grant for a
  vault stays with its right, but its old wrap opens nothing and is not given out; the vault is
  exposed. If the membership goes on, that vault is `stale`, and whoever renews it includes them
  again.
- [The log](#the-log) has `member.remove` when the membership ends, not when the access was
  taken, and nothing if it does not end.

**An event older than the last sign-in** does not count for that membership:
`membership.revoked`, `membership.role_changed` and a snapshot leave it alone if a sign-in
named the company in a token that WireCloud issued after `at`. WireCloud dates a snapshot when it
is ready, so for this one also a sign-in of the 15 minutes before counts. Without a valid `at`
an event always counts.

#### Keys, suspension and sign-ins under way

**What an event does to keys** of the company is what the same step does in an organisation
of the server's own: see [Who goes](#keys-of-an-organisation) and [Teams](#teams). When a
membership has ended, its keys and grants go, and a new one starts without them. But an event is
**never refused**: where a person would get `O-LK`, `T-LK`, `O-LM` or `T-VG`, the key is
stale and the vaults are marked, and a key can be left that nobody holds. Another manager
replaces it with `PUT …/keys`. A vault that nobody can manage any more stays. A team that
WireCloud deletes and names again later has another `id` here, and starts without a key.

**While a company is suspended**, all routes for it, its teams, its vaults and their grants
answer 404 `NF`, also `members`, `audit` and `policy`. Everything stays as it is.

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
	ending: boolean; // rests, and ends within 48 hours; only in the mode `wirecloud`
	key: { keyId: number; publicKey: string } | null; // null: none yet
	service?: true; // the provisioner, no person: without a name and an address
}

interface InviteDto {
	id: string;
	code: string;
	email: string;
	role: 'admin' | 'member';
	teamId?: string; // the team that the person joins too
	expiresAt: string;
	usedAt: string | null;
}
```

| Route                             | For                    | Body and answer                                             |
| --------------------------------- | ---------------------- | ----------------------------------------------------------- |
| `POST /orgs`                      | see below              | `{ name }`; 201 `Joined`, as `owner`, `O-MO`                |
| `PATCH /orgs/<id>`                | managers               | `{ name }`; 204                                             |
| `DELETE /orgs/<id>`               | owners                 | 204, `O-VE`                                                 |
| `GET /orgs/<id>/members`          | members                | 200 `MemberDto[]`, by address                               |
| `PATCH /orgs/<id>/members/<id>`   | managers ¹             | `{ role }`; 204, `O-LO`, `O-LK`, `O-LM`                     |
| `DELETE /orgs/<id>/members/<id>`  | managers ¹, or oneself | 204, `O-LO`, `O-LK`, `T-LK`, `O-LM`                         |
| `GET /orgs/<id>/invites`          | managers               | 200 `InviteDto[]`                                           |
| `POST /orgs/<id>/invites`         | managers               | `{ email, role, teamId? }`; 201 `InviteDto`, `O-MB`, `O-MI` |
| `DELETE /orgs/<id>/invites/<id>`  | managers               | 204, `NF` also if it was used                               |
| `GET /org-invites/<code>`         | anyone, no session     | 200 `{ orgName, role, teamName?, recovery? }`, `I-IV`       |
| `POST /org-invites/<code>/accept` | the invited address    | no body; 200 `Joined`, `I-IV`, `O-MB`, `O-FL`               |
| `GET /orgs/<id>/audit`            | managers               | 200 `AuditEvent[]`, see [the log](#the-log)                 |

¹ Only owners make somebody an owner, change the role of an owner or remove one.

- **Creating** is for the admin of the server; with `REGISTRATION=open` for everyone
  with an account. Else it is `A-NATR`. Whoever owns 20 organisations already gets
  `O-MO`; those that somebody else has created count too.
- Deleting an organisation deletes its memberships, teams and invitations. Its log is
  kept until it is 90 days old, but nobody can read it any more. It is `O-VE` while there
  is a vault that somebody has a grant for: delete those first. A vault without any grant,
  which nobody can open, is deleted along.
- The last owner can neither leave, nor be removed, nor get another role: `O-LO`.
  An owner whose membership rests does not count.
- Who leaves or is removed also leaves the teams of the organisation. What becomes of
  the keys is in [Keys of an organisation](#keys-of-an-organisation) and [Teams](#teams),
  and of the vaults in [Vaults of an organisation](#vaults-of-an-organisation).
- **In the mode `wirecloud`** only `members` and `audit` work of these. The other
  routes above are 403 `WC-MG`: companies, members and roles come from WireCloud. Its
  changes are in [the log](#the-log) too, except names and the end of a company.

### Inviting

An invitation is for one address, works once and for 14 days. `role` is never
`owner`. The list keeps used and expired ones like that of the [server](#invitations).

- The code is typed like that of the server. With `REGISTRATION=invite` the invited
  address can sign up with it (`inviteCode`). That neither uses it up nor joins the
  organisation: `accept` does both, and works for an account that was there before
  as well.
- Whoever has the code sees before joining what it leads into: `teamName` is there if the
  invitation names a team, and `recovery` is `true` while that policy of the organisation
  is on.
- `I-IV` for a code that is wrong, used, withdrawn, expired or, in `accept`, for
  another address. A refused `accept` does not use the code up.
- With `teamId`, which has to be a team of the organisation (else `NF`), `accept` puts the
  person into that team too. They get its key like [everyone else](#teams). If the team was
  deleted since, the invitation works without it.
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
	actorId: string | null; // the `userId` of who did it, null: the server, or WireCloud
	action: string;
	data: object;
}
```

| `action`             | `data`                                      | What happened                                                                 |
| -------------------- | ------------------------------------------- | ----------------------------------------------------------------------------- |
| `org.create`         | `{}`                                        | the organisation was created                                                  |
| `org.rename`         | `{}`                                        | it got another name                                                           |
| `org.delete`         | `{}`                                        | it was deleted                                                                |
| `org.suspend`        | `{}`                                        | WireCloud suspended it                                                        |
| `org.resume`         | `{}`                                        | WireCloud ended that                                                          |
| `invite.create`      | `{ inviteId, role, teamId? }`               | somebody was invited                                                          |
| `invite.delete`      | `{ inviteId }`                              | an invitation was withdrawn, also by joining or because a manager went        |
| `member.join`        | `{ memberId, inviteId, role }`              | the actor joined; from WireCloud with `userId` instead of `inviteId`          |
| `member.role`        | `{ memberId, userId, from, to }`            | a member got another role                                                     |
| `member.leave`       | `{ memberId, role }`                        | the actor left                                                                |
| `member.remove`      | `{ memberId, userId, role }`                | a member was removed                                                          |
| `member.key`         | `{ memberId, keyId }`                       | the actor made a membership key                                               |
| `member.renew`       | `{ memberId, keyId }`                       | the actor renewed their membership key                                        |
| `orgkey.create`      | `{ keyId }`                                 | the actor made the org key, or another one after nobody held it               |
| `orgkey.renew`       | `{ keyId }`                                 | the actor renewed it, for all managers                                        |
| `orgkey.give`        | `{ memberId, keyId }`                       | the actor gave a member the org key                                           |
| `orgkey.lose`        | `{ memberId, keyId }`                       | a member lost it: another role, gone, or the account reset                    |
| `policy.change`      | `{ adminsSeeAll?, recovery? }`              | what was switched on or off: managers see all vaults, recovery                |
| `provisioner.create` | `{ memberId }`                              | the actor made an access for a provisioner                                    |
| `provisioner.setup`  | `{ memberId, keyId }`                       | the provisioner, which is the actor, used it and made its key                 |
| `provisioner.remove` | `{ memberId }`                              | it was removed, or its unused access withdrawn                                |
| `recovery.request`   | `{ memberId, keyId }`                       | the actor asked for their membership key                                      |
| `recovery.withdraw`  | `{ memberId }`                              | they withdrew it, also by a new record, cancelling it, `mine` or `restore`    |
| `recovery.deny`      | `{ memberId }`                              | the actor denied it to a member                                               |
| `recovery.approve`   | `{ memberId, keyId }`                       | the actor gave a member the membership key again                              |
| `team.create`        | `{ teamId, keyId? }`                        | the actor made a team with its first key; from WireCloud without one          |
| `team.rename`        | `{ teamId }`                                | it got another name                                                           |
| `team.delete`        | `{ teamId }`                                | it was deleted                                                                |
| `team.add`           | `{ teamId, memberId }`                      | a member came into the team, also by an invitation                            |
| `team.remove`        | `{ teamId, memberId }`                      | a member was taken out of it or left it; not when they leave the organisation |
| `teamkey.create`     | `{ teamId, keyId }`                         | the actor made a key for a team that had none, or none that somebody held     |
| `teamkey.renew`      | `{ teamId, keyId }`                         | the actor renewed the key of a team, for all in it                            |
| `teamkey.give`       | `{ teamId, granteeType, granteeId, keyId }` | the actor gave a member or the org the key of the team                        |
| `teamkey.lose`       | `{ teamId, memberId, keyId }`               | a member lost it: out of the team, gone, or the account reset                 |
| `teamkey.unopened`   | `{ teamId, granteeType, granteeId }`        | the wrap of a member or the org did not open when the actor renewed a key     |
| `vault.create`       | `{ vaultId }`                               | the actor made a vault, which they manage                                     |
| `vault.rename`       | `{ vaultId }`                               | it got another name                                                           |
| `vault.renew`        | `{ vaultId, version }`                      | the actor gave it a new key                                                   |
| `vault.cleared`      | `{ vaultId }`                               | the actor noted that nothing is left to do after somebody's exit              |
| `vault.delete`       | `{ vaultId }`                               | it was deleted with its entries, which have no events of their own            |
| `grant.give`         | grantee, `right`                            | somebody got access to a vault                                                |
| `grant.change`       | grantee, `from`, `to`                       | a member or team got another right                                            |
| `grant.withdraw`     | grantee                                     | a grant was withdrawn or given up, or went with the member or the keys        |
| `grant.unopened`     | grantee                                     | the same for the wrap in a grant, which went, or stays without one            |
| `entry.create`       | `{ vaultId, entryId }`                      | an entry is new                                                               |
| `entry.change`       | the same                                    | it was changed                                                                |
| `entry.trash`        | the same                                    | it was put into the trash                                                     |
| `entry.restore`      | the same                                    | it was taken out of the trash, or brought back after its deletion             |
| `entry.delete`       | the same                                    | it was deleted for good, not by the 30 days                                   |

A grantee is `{ vaultId, granteeType, granteeId }`, see
[Vaults of an organisation](#vaults-of-an-organisation). A change that is sent again and
changes nothing has no event, nor has a membership that rests, comes back or is about to
end. The grants for the org and its wraps of team keys that come with a new vault or team or go
with the policy have none of their own.

An event is stored together with what it tells of, or not at all, and deleted after
90 days. It has only ids, roles and rights, never a name, an address or a code. A
client adds the names it knows, and must accept actions it does not know.

### Keys of an organisation

What the keys are for and who seals what for whom is in
[format.md](format.md#organisations-and-teams). The server stores public keys and
envelopes, and checks their form, the rights and the key ids. It cannot check that an
envelope opens. A public key to which
[nothing can be sealed](format.md#envelopes) is `V-IP` in every route, or its owner would stop
each renewal in which they are a recipient. A client which is shown one all the same pins it
nowhere, sends nothing for it, and names whose it is.

All these routes need a [proof of possession](#proof-of-possession) of the same session
that is at most 10 minutes old, else `K-PR`, and keys of the account, else `K-NF`. They
work in the mode `wirecloud` too. While a membership rests they are 404 `NF`, but its
keys stay. **The others go on as if it did not rest**: it is among the recipients of what
they renew, and they can give it keys and grants, which count once it is back. It also still
holds what it has: while it is the only one with the org key, nobody else can replace that
(`O-KE`), and what needs a new one stays `R-ORD`. That lasts until the person signs in with
access again or the membership ends. One that is [about to end](#before-a-membership-ends) gets
no new keys.

| Route                             | For       | Body and answer                                                                                                                  |
| --------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `PUT /orgs/<id>/membership-key`   | members   | `{ keyId, publicKey, wrap }`; 204, `M-KE`, `M-VER`                                                                               |
| `PUT …/membership-key/pins`       | members   | `{ revision, pins }`; 200 `{ revision }`, `S-CF`, `M-NF`                                                                         |
| `PUT /orgs/<id>/keys`             | managers  | `{ keyId?, publicKey, from, wrap }`; 204, `O-KE`, `O-VER`, `M-NF`, `R-ORD`                                                       |
| `PUT /orgs/<id>/keys/mine`        | managers  | `{ keyId, from, wrap }`; 204, `O-VER`, `M-NF`, `NF` without a wrap to replace                                                    |
| `GET /orgs/<id>/key-requests`     | members   | `?after=<id>`; 200 `KeyRequest[]`, only those the caller can fulfil                                                              |
| `POST /key-requests/<id>/fulfill` | see below | see below; 204, `NF`, `A-NATR`, `O-VER`, `M-VER`, `V-VER`, `T-VER`, `R-ORD`                                                      |
| `PATCH /orgs/<id>/policy`         | managers  | `{ adminsSeeAll?, recovery? }`, at least one; 204, `O-NK`, `RC-D36`, `T-LK`, `O-LM`, `A-RA` with a session older than 10 minutes |

The routes for [recovery](#recovery) are there. While the own membership key is sealed to
an old user key, whatever uses it is `M-SL`.

```ts
// A client must skip kinds it does not know
type KeyRequest =
	| {
			id: string;
			kind: 'org_key';
			memberId: Id; // who needs the org key
			keyId: number; // of their membership key, and its public key
			publicKey: string;
			orgKeyId: number; // the org key to wrap
	  }
	| {
			id: string;
			kind: 'vault_org';
			vaultId: Id; // the vault whose key the org needs
			keyVersion: number; // of that key
			keyId: number; // of the org key, and its public key
			publicKey: string;
	  }
	| {
			id: string;
			kind: 'team_key';
			teamId: string;
			memberId: Id; // who needs the key of the team
			keyId: number; // of their membership key, and its public key
			publicKey: string;
			teamKeyId: number; // the team key to wrap
	  }
	| {
			id: string;
			kind: 'team_org';
			teamId: string; // the team whose key the org needs
			keyId: number; // of the org key, and its public key
			publicKey: string;
			teamKeyId: number; // the team key to wrap
	  };
```

- **`from`** is the public key of who made the wrap. It has to be the current membership
  key of the caller, else `V-IP`.
- **Membership key.** `keyId` is 1 for the first one and always the next number after the
  highest one this membership has had, else `M-VER`. A reset of the account
  (`DELETE /api/v1/keys/me`) removes the key but not that number, so no wrap for an
  earlier key passes for the next one.
- **Pins** have a `revision` of their own: 0 before the first ones, then as with the
  [keys](#keys). They go with the membership key.
- **Org key.** The first one has `keyId` 1, which counts if it is missing. Whoever makes it
  holds it. If two managers make one at once, the second gets `O-KE` and is given the first one
  like everybody else.
- **An org key that nobody [holds](#keys-of-an-organisation)** any more, after a reset or because
  those with a wrap cannot open their own membership key, is replaced the same way by any
  manager with a membership key: `keyId` is the next number, else `O-VER`. There are no
  [vouches](#renewing-keys), as nobody can make them without the old key: the others see
  another key than the pinned one, and each has to accept it. The wraps, grants and requests
  of the old key go; new requests are made as far as the policy asks for them.
- **`keys/mine`** replaces the own wrap by one from the own membership key to itself, for
  the current org key.
- **A stale org key gets nothing new.** Until it is renewed or replaced, a new vault or team
  has no wrap for the org, `vault_org` and `team_org` wait without being listed or counted, and
  fulfilling one is `R-ORD`. Only `org_key` goes on: it gives the key itself to a manager.
- **The policy** `adminsSeeAll` begins as `true` with the org key. While it is on, every
  vault gets a grant for the org, and every team key a wrap for it. Switching it off deletes
  these and the requests for them; it is `T-LK` if nobody else holds the key of a team, also of
  an empty one, and `O-LM` if a vault has no other manager. So it is while somebody has the
  org key but [cannot open it](#keys-of-an-organisation) for now: who accepts the loss replaces
  the org key first. Only if nobody has it at all, both are left out. The team keys and vaults
  are [`stale`](#vaults-of-an-organisation) then.
  A [provisioner](#the-provisioner) needs this policy and is removed with it.
- **The policy** `recovery` begins as `false` and needs `adminsSeeAll`: what would leave it on
  without that is `RC-D36`, so both are switched off in one request. Switching it off deletes
  all recovery wraps and requests. See [Recovery](#recovery).

**Requests.** `org_key` asks for the org key for every manager, and the
[provisioner](#the-provisioner), who has a membership key but not the org key: when the org key is made, when a manager makes a membership key and when a
member becomes a manager. Whoever holds the org key fulfils them. `vault_org` asks for a
grant for the org for every vault without one: when the org key is made or renewed, when the
policy is switched on, and when a vault is made without a grant for the org. Whoever has
`manage` for that vault fulfils them, with or without the org key; for others with access it is
`A-NATR`, without access `NF`.

A client seals nothing to an org key which its user has not compared. So a vault made by such a
person comes without a grant for the org, also with `adminsSeeAll`, and the request waits until
somebody who manages the vault has compared the key. Until then owners and admins do not see the
vault, and nothing tells them of it but `vault.create` in the log.

`team_key` asks for the key of a team for everyone in it who has a membership key but no wrap
of the current team key: when they come into the team, when they make a membership key and when
the team gets a key. Whoever has the team key fulfils them: with a wrap for themselves, or with
the one for the org if they hold the org key. The server cannot see whether that wrap
is any good. If it is not, the member has no access and the request is gone: the next
renewal of their membership key asks again, and so does taking them out of the team and adding them
again. `team_org` asks for a wrap for the org for every
team key without one: at the same moments, for a team that gets a key. Only who has
a wrap of the team key for themselves fulfils them. For all others both are `A-NATR`.

1. Get the list after a sync, while unlocked. It has at most 50, in a fixed order; `after` is
   the `id` of the last one of the page before. So a client that skips some still reaches
   those behind them. Fewer than 50 are the last page. New requests can come in anywhere:
   begin at the start again with the next sync.
2. Compare `publicKey` with the pin of `memberId`, or of the org. If it is another one, wrap
   nothing and warn. For `org_key`, `vault_org` and `team_org` the pin has to be
   [confirmed](format.md#organisations-and-teams) by the person as well: until then the request
   stays, and the others go on. `team_key` needs no confirmation.
3. `org_key`: wrap the org key `orgKeyId` for `memberId` to `publicKey`, and send
   `{ keyId, from, wrap }`. `vault_org`: wrap the vault key `keyVersion` to `publicKey`, and
   send `{ keyId, keyVersion, from, wrap }`. `team_key` and `team_org`: wrap the team key
   `teamKeyId` to `publicKey`, for `memberId` or the org, and send
   `{ keyId, teamKeyId, from, wrap }`. `keyId`, `keyVersion` and `teamKeyId` are those of the
   request.
4. `NF`: somebody else was faster, or it is not needed any more. `O-VER`, `M-VER`, `V-VER`,
   `T-VER`: a key was replaced meanwhile. Get the list again. `A-NATR`: the caller does not hold
   the org key or that of the team, or does not manage the vault. `R-ORD`: the org key is stale.

**Who goes.**

- A manager who becomes `member` loses the org key and an open request, but keeps the
  membership key. Who leaves or is removed loses all of them.
- If they held the org key it is stale from then on, also if nobody else holds it: it should
  be renewed, or replaced, because they could have kept it. So are the keys of teams that they
  could open with it, and the vaults of these teams, also those without a grant for the org.
  And so is the membership key of everybody else that has ever had a
  [recovery wrap](#recovery), also if that policy is off by now, until it is renewed.
- When a membership key is gone, by a reset, an exit or a [renewal](#renewing-keys), whatever
  still names it as `from` in a wrap for somebody else is stale: the org key, team keys and
  vaults (not exposed), also if the person had no access any more. Who comes later could not
  check that sender. A wrap that its owner has replaced with `mine` does not count.
- The only one who holds the org key can neither go nor become `member` while others stay:
  `O-LK`. Give it to another manager first. A resting membership counts as a holder.
- **Who cannot open the own membership key holds no key.** That is so after a
  [recovery](#recovery) in another organisation, as long as this membership key is still sealed
  to the old user key (`userKeyId` in the sync). The wraps of the org key and of team keys stay,
  but do not count: not for `O-LK`, `T-LK` and `O-LM`, for which a grant of the person themselves
  does not count either. The recovery elsewhere is never refused for that, nor does this
  organisation hear of it. So it can be left with an org key, a team key or a vault that nobody
  can open for now. Then either the person comes back, by a recovery here or with the old
  password, and everything is as before. Or a manager replaces the key with `PUT …/keys`.
  **That loses for good what only the old key opened**, such as vaults with a grant for the org
  or that team alone, and the person loses the wraps as in a reset: a client must ask before.
  The server cannot know whether the wrap of a recovery (with `key.from` in the sync) opens.
  Somebody whose wrap does not open counts as a holder until they ask again and that is
  approved, or give the key up.
- The recovery wraps of all members are sealed to the org key. When the last one who has it goes
  without being able to open it, or another key replaces it with `PUT …/keys`, they are lost:
  nobody can approve a request until the members have stored new ones.
- A reset of the account takes the membership key, the org key and the requests in all
  organisations, and the vouches that wait for the person; the memberships stay. All
  other account records and requests for [recovery](#recovery) go too. This is never
  refused, so an org key can be left that nobody holds. Until another one replaces it nothing
  is wrapped for it: what the org would receive is `R-ORD`.

### The provisioner

A small service that gives new members of a team its key while no owner or admin is online. It
holds the org key, so it could open every vault of the organisation, and runs where the
organisation trusts the machine. What it is given and how it proves its key is in
[format.md](format.md#the-access-of-a-provisioner), how to run it in
[provisioner.md](provisioner.md). An organisation has at most one, in both modes.

| Route                             | For               | Body and answer                                                                                    |
| --------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------- |
| `GET /orgs/<id>/provisioner`      | managers          | 200 `Provisioner`, or `null` without one                                                           |
| `POST /orgs/<id>/provisioner` ¹   | managers          | `{ memberId }`, made by the client; 201 `{ token }`, `O-NK`, `PV-D36`, `PV-EX`                     |
| `DELETE /orgs/<id>/provisioner` ¹ | managers          | 204, `NF` without one; also takes an unused access                                                 |
| `POST /service/setup`             | who has the token | no session; `{ token, newToken, key: { publicKey, wrap }, tag }`; 204, `PV-IV`                     |
| `POST /service/session`           | who has the token | no session; `{ token }`, the `newToken` of the setup; 201 `{ token }` for `authorization`, `PV-IV` |

¹ With a session younger than 10 minutes, else `A-RA`.

```ts
interface Provisioner {
	memberId: Id;
	expiresAt: number | null; // of the access, in ms; null: it is set up
	tag: string | null; // from the setup
	seenAt: number | null; // when its last session began
	hasKey: boolean; // somebody has given it the org key
}
```

- **The access** works once and for 24 hours. A new one replaces one that is not used yet. It names
  the current org key, so a renewal of that takes an unused one too. So does an owner or admin who
  goes, rests or becomes a `member`: they may have kept the token. The server stores only the
  SHA-256 of a token, and answers the same for one that is unknown, used or too old.
- **The setup** makes an account without an address or a password, and a membership with `role`
  `member` and `service`. Its one key pair is user key and membership key, both with `keyId` 1;
  `wrap` is the private key sealed to itself. If the answer is lost, `POST /service/session` with
  `newToken` tells whether it worked.
- **The org key** comes with an `org_key` request like that of a new admin. Whoever fulfils it
  compares the key first: with the `tag`, where the secret of the access is, else by its
  fingerprint.
- **A session** lasts 10 minutes, and a new one ends the one before. The token alone opens nothing:
  each session needs a [proof](#proof-of-possession) of the key, also for `sync`, and a new one
  once that is 10 minutes old. So a copied token of a session works for as long as that session,
  10 minutes at most, if the provisioner has proved its key in it, and only for what follows.
- **It reaches only** `POST /keys/me/proof/challenge`, `POST /keys/me/proof`, `POST /sync`, `PUT
/orgs/<id>/keys/mine`, `GET /orgs/<id>/key-requests`, `POST /key-requests/<id>/fulfill`, `GET
/orgs/<id>/vouches` and `DELETE /orgs/<id>/vouches/<id>`. Everything else is `PV-SVC`. `sync`
  gives it its organisation with the keys and teams, but no `keys`, vaults or entries.
- **It gives team keys only.** Other requests are neither listed nor counted for it, and
  `PV-SVC` if it tries.
- **It counts for nothing**: not as a holder of a key (`O-LK`, `T-LK`, `O-LM`), a member of the
  plan or the limit, or somebody who could approve a recovery. It cannot get a role, a team or a
  grant (`NF`), nor be removed like a member. WireCloud knows nothing of it: the events leave it
  alone, except for `org.deleted`.
- **Removing it**, and switching `adminsSeeAll` off, ends its sessions at once and deletes its
  account. The org key, the team keys and the vaults it could open are stale then, but not exposed.

**Accepted:** which people are in a team is what the server says. If it invents one and puts them
into a team, they get the key of that team, from a provisioner also at night. A provisioner wraps
only for keys that match its own pins, so nobody's key can be replaced by another.

It also pins the public key of each team before it gives anything out, and refuses another one with
the same or a lower `keyId`. But it has no list of who is owner or admin, so it cannot tell who has
sealed a key of a team to the organisation. **For a new team, or as a renewed key with a higher
`keyId`, a server can make a key itself**, and the provisioner passes it on. Whoever controls the
server can then read what is sealed to that key later, but nothing from before. The devices of
people take a key of a team only from somebody whose key they have pinned.

A client gives a member with `service` nothing but the org key. It leaves them out of its lists of
people only if they are a `member` in no team; otherwise it shows them like a person, as the mark
is the word of the server, too. The list of members does not know the grants of vaults, so somebody
with the mark who has nothing but a grant is missing there. The dialog for sharing that vault shows
them.

### Renewing keys

Whoever is gone may have kept every key they had. So what is `stale` gets a new key, in **one
request that is stored as a whole or not at all**. All routes need keys of the account and a
[proof](#proof-of-possession), like the [keys of an organisation](#keys-of-an-organisation).

| Route                                  | For                           | Body and answer                                                                              |
| -------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------- |
| `POST /orgs/<id>/membership-key/renew` | members, their own            | `RenewedMembershipKey`; 204, `M-NF`, `S-CF`, `R-…`, `RL`                                     |
| `POST /orgs/<id>/keys/renew`           | managers with the org key     | `RenewedOrgKey`; 204, `R-…`                                                                  |
| `POST /teams/<id>/keys/renew`          | managers who can open the key | `RenewedTeamKey`; 204, `R-…`                                                                 |
| `POST /vaults/<id>/renew`              | `manage`                      | `RenewedVault`; 204, `S-EP`, `S-CF`, `R-…`, `RL`                                             |
| `GET` at each of the above             | the same                      | 200, what the renewal takes now; `M-NF`, `R-ORD`                                             |
| `DELETE /vaults/<id>/exposure`         | `manage`                      | `{ exposedAt }`, as the person has seen it; 204, `S-CF` if it is another one by now, or none |
| `GET /orgs/<id>/vouches`               | members, their own            | 200 `Vouch[]`                                                                                |
| `DELETE /orgs/<id>/vouches/<id>`       | the recipient                 | 204, `NF`                                                                                    |

```ts
interface Sent {
	from: string; // the public membership key of the caller
	wrap: string;
}
// `keyId` and `keyVersion` name the current key of who or what it is
type ForMember = Sent & { memberId: Id; keyId: number };
type OfTeam = Sent & { teamId: string; keyId: number };
type OfVault = Sent & { vaultId: Id; keyVersion: number };
// `wrap` null: the old one does not open
type OrNull<T extends Sent> = Omit<T, 'wrap'> & { wrap: string | null };
type ForGrantee = Sent & {
	granteeType: 'member' | 'team' | 'org';
	granteeId: string;
	keyId: number;
};
type NewVouch = { memberId: Id; keyId: number; wrap: string };

interface RenewedMembershipKey {
	keyId: number;
	publicKey: string;
	wrap: string; // the new key, to the user key
	pinsRevision: number; // the known one
	pins: string; // sealed anew
	org?: OrNull<Sent> & { keyId: number }; // the own wrap of the org key, exactly if the person has one
	teams: OrNull<OfTeam>[]; // the own wraps of team keys
	vaults: (OrNull<OfVault> & { proof?: string })[]; // the own grants; no `proof` exactly with null
	vouches: NewVouch[];
}
interface RenewedOrgKey {
	keyId: number;
	publicKey: string;
	grants: ForMember[]; // all owners and admins with a membership key, and
	// the provisioner if it has the current one
	teams: OrNull<OfTeam>[]; // the team keys that have a wrap for the org
	vaults: OrNull<OfVault>[]; // the vaults that have a grant for the org, without closed ones
	vouches: NewVouch[];
	// the recovery wraps, sealed to the new key; `wrap` null: the old one did not open, and it
	// goes, with a request for it. Missing: none
	recoveries?: { memberId: Id; keyId: number; wrap: string | null }[];
}
interface RenewedTeamKey {
	keyId: number;
	publicKey: string;
	// everybody in the team with a membership key, and the org if there is an org key and
	// `adminsSeeAll` is on
	grants: ForGrantee[]; // never 'team'
	vaults: OrNull<OfVault>[]; // the vaults that are shared with the team, without closed ones
}
interface RenewedVault {
	epoch: Id;
	seq: number; // of a finished sync
	version: number; // of the new key
	name: string; // sealed anew
	lineage: string; // under the new key: the hashes of the ones before
	grants: (ForGrantee & { proof?: string })[]; // everybody with a grant; no `proof` for the org
	items: { id: Id; k: string }[]; // every entry that is no tombstone, also in the trash
}
// What `GET` answers. `from` and `wrap` are the current wraps, which the caller opens to
// seal what is in them anew; `publicKey` is the one to seal to, or that of the key in the wrap.
type Recipient = { memberId: Id; keyId: number; publicKey: string };
type Grantee = {
	granteeType: string;
	granteeId: string;
	keyId: number;
	publicKey: string;
};
type OldTeam = OfTeam & { publicKey: string };
type OldVault = OfVault & { right: string; lineage?: string }; // as in `Shared`

interface MembershipKeySet {
	keyId: number; // of the new key, as in the next two
	org: (Sent & { keyId: number; publicKey: string }) | null; // null: send no `org`
	teams: OldTeam[];
	vaults: OldVault[];
	vouches: Recipient[];
}
interface OrgKeySet {
	keyId: number;
	grants: Recipient[];
	teams: OldTeam[];
	vaults: OldVault[];
	vouches: Recipient[];
	recoveries: (Recipient & { wrap: string })[]; // `publicKey`: of the key in the wrap
}
interface TeamKeySet {
	keyId: number;
	grants: Grantee[];
	vaults: (OldVault & { proof?: string })[]; // that of the grant for the team
}
interface VaultSet {
	version: number; // of the new key
	// not the entries: sync has them. `proof`: under the old key
	grants: (Grantee & { right: string; proof?: string })[];
}
interface Vouch {
	id: string;
	subject: string; // whose key is new: a `memberId`, or `org`
	keyId: number; // the new one
	from: string; // the old key of the subject, which sealed it
	wrap: string;
}
```

**The order** is: own membership key, org key, team keys, vaults. Nothing new is wrapped for a
stale org or team key, also when [sharing](#vaults-of-an-organisation) or fulfilling a request.
In a renewal `R-ORD` says that the own membership key is stale, or the org key or the key of a
team that would receive something. If nobody holds that key any more, `PUT …/keys` replaces it.
Stale membership keys of others do not count, or somebody who is offline would block everybody.

**The org key is renewed only while it is stale**, else `GET` and `POST` are `R-NS`: the recovery
wraps of all members come along with it.

**`GET` first**: sync does not tell a device exactly who receives something. The server
computes the answer like the check of the `POST`, so it is what would be accepted now. Compare
each `publicKey` with the pins, or a server could name one of its own.

**It could also name somebody who has no grant.** Before anything is sealed to a team key or a
vault key gets a successor, open the `proof` of each grant for a member or a team with the old
vault key: [format.md](format.md#proofs-of-grants) says what has to be in it and what if not. In
a renewal of a team key this goes for each of `vaults`, or a server could get the key of another
vault sealed to the team. If the proof for a team is missing or does not open, send nothing:
somebody with `manage` has to withdraw the grant, or withdraw it and share the vault again.

**It could also name another vault key**, in sync or in what a renewal takes. Before a device uses
one, it compares it with the last one that it has accepted:
[format.md](format.md#lineage-of-a-vault-key). Whoever renews a vault sends a `lineage`, at most
5120 characters. The server only checks the form, and gives it out with the vault.

- **Based on the current key.** `keyId` or `version` is the number after it, else `R-VER`. A
  `publicKey` that equals the current one is `V-IP`, also in `PUT …/keys`.
- **Exactly the current recipients**, each once and by the current number of their key, else
  `R-SET`: nobody is forgotten, and nobody gets something who should not. Members count while
  their membership rests, too, unless it is [about to end](#before-a-membership-ends). Who has a
  grant or a place in a team but no membership key, as before the first one or after a reset,
  is no recipient. The same goes for the lists of teams, vaults, vouches and entries. After
  `R-…` or `S-CF`: sync, and begin again.
- **`from`** is the current membership key of the caller, else `V-IP`; in
  `membership-key/renew` it is the new one. All rights stay as they are, and no request can name
  another one.
- **`wrap: null`** says that the old wrap does not open, so that a useless one, whoever made it,
  cannot stop the renewal of a key. It is an answer like the others: the entry belongs to the
  exact set. A client sends it only while it holds the current key that the wrap is for, in the
  case of the org key also [confirmed](format.md#organisations-and-teams), and that key does not
  open the wrap. It never does so because it lacks a key, has an old one, or has not settled a
  warning about it: then the renewal waits. A wrap that opens to something unexpected is no null
  either. Nor is one that opens but comes from a sender without a pin, who has perhaps left: what is
  in it may be honest. The client asks the person, and the renewal waits for the answer, as the sets
  are exact. A yes counts for this one wrap, byte for byte, and with it for its vault or team,
  version, key and sender. It is kept on the device only and pins nobody. The other way is to delete
  the vault or the team. The own wrap of the org key needs no such question: once the person has
  compared the org key, it counts from any sender, and until then the client asks for that
  comparison. The server cannot check a `null`, but whoever may renew the key could also withdraw
  the access or seal garbage.
    - **The own wrap of the org key** goes, and a request `org_key` takes its place. If
      nobody else holds the key, any manager can replace it as [above](#keys-of-an-organisation).
    - **A wrap of a team key** goes, and a request takes its place: `team_key` for a member,
      `team_org` for the org. The team key is stale then. If nobody holds it any more, `PUT …/keys`
      replaces it.
    - **A grant** goes if somebody else can manage the vault. For the org the request `vault_org`
      takes its place. A person or a team has to be given access anew.
    - **A closed vault** is what is left if nobody else can: the grant stays with its right, but
      without a wrap, also when the vault is renewed without the org. Sync gives its vault out with `key: ''`. It counts neither as a manager nor
      in later renewals. The others with a grant keep theirs. Who has `manage` by it can delete the
      vault, but not fulfil `vault_org`. The vault opens again as soon as somebody who
      can open and manage it gives the org a new wrap, by the request or by renewing the vault.
- What was wrapped for the old key goes, and so do the requests for it. Whoever only waited for
  the key has it afterwards. Vaults that have other wraps get a higher `revision` and `seq`.
- **A new membership key** can be made at any time, at most 10 times an hour in each
  organisation. Everything that the old
  one could open is stale afterwards, and so is what still names it as `from` for somebody else:
  the org key, team keys and vaults (`stale`, not exposed), see
  [Who goes](#keys-of-an-organisation). Nobody loses access until those are renewed. The
  recovery wrap of the old one goes, and a request for it: store a new one.
- **Team keys** can only be renewed by an owner or admin who can open the old one: with an own
  wrap, or with that for the org and the org key. Team keys have no vouches.
- **A vault** keeps the contents, `revision`, `t` and `editedAt` of its entries. Each gets
  another `k`, the new `kv` and a new `seq`, so every device gets all of them again, in several
  pages if there are many. Until the last page a device has entries of the old version: it must
  keep the old key until `more` is `false`. `stale` is `false` afterwards; `exposedAt` stays
  until somebody clears it. Meanwhile, who writes into this vault, or changes members, grants or
  keys of the organisation, waits. Reading and writing into other vaults goes on, but only until
  such a change waits: whoever writes into any vault of the organisation after it waits behind
  it, until the renewal is through.
- **The body of a vault renewal** has to be there within 2 minutes, else the connection is
  closed without an answer, and nothing has happened. The renewal itself may take longer.
- **`seq` has to be the current one.** A device that leaves out an entry of the answer, because it has
  another one with the same `id` elsewhere, keeps a lower `seq` for this vault. Its renewals are
  `S-CF` until that is solved. Another device can renew the vault meanwhile.
- After a lost answer the same request is `R-VER`, `R-NS`, `S-CF` or `R-ORD`: sync tells whether it was
  done.

**Vouches** tell others the new public key of a member or of the org, so that it does not look
like a swapped one: see [format.md](format.md#organisations-and-teams). A renewal of the
membership key or the org key carries one for every other member with a key.

- They are sealed from the **old** key of the `subject`, which the others have pinned: the old
  membership key, or the old org key, whoever renews it. The server stores it as `from`. Nothing
  else counts, also not the membership key of an owner or admin.
- They wait until the recipient deletes them, resets the account or leaves. Several can wait for
  one `subject`. They come in the order in which they were made: each is sealed by the
  pinned key of its `subject`, or by the one that a vouch before it has told. Read them in
  this order, whatever their `subject`, store the pins, then delete them.
- Read them before renewing the own membership key, for whose old version they are sealed: until
  then it is `R-ORD`.

### Teams

A team has a name, members of the organisation and a key pair of its own. A vault shared with
the team is wrapped once, for the team key. What it takes to reach such a vault:

1. the person is in the team,
2. they have an own wrap of the current team key,
3. the vault has a [grant](#vaults-of-an-organisation) for the team.

While managers see all vaults, the team key is also wrapped for the org. **That gives nobody a
vault.** With it, whoever holds the org key can give the team key to members of the team.

```ts
interface TeamDto {
	id: string; // 22 characters, or a UUID for a team from WireCloud
	name: string;
	members: Id[]; // memberships, resting ones too
	key: { keyId: number; publicKey: string; stale: boolean } | null; // null: none yet
	own: { from: string; wrap: string } | null; // the wrap for the person
	org: { from: string; wrap: string } | null; // for the org; null too without the org key
}

interface NewTeamKey {
	publicKey: string;
	// at most one of each
	grants: {
		granteeType: 'member' | 'org';
		granteeId: string; // the own membership, or the organisation
		keyId: number; // the membership key or org key it was made for
		from: string;
		wrap: string;
	}[];
}
```

| Route                                   | For                       | Body and answer                                                                      |
| --------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------ |
| `GET /orgs/<id>/teams`                  | members                   | 200 `TeamDto[]`, by ID, as in [sync](#sync)                                          |
| `POST /orgs/<id>/teams` ¹               | managers                  | `{ id, name, key: NewTeamKey }`; 204, `T-FL`, `EX`, `M-NF`, `M-VER`, `O-VER`, `T-LK` |
| `PATCH /teams/<id>`                     | managers                  | `{ name }`; 204                                                                      |
| `DELETE /teams/<id>`                    | managers                  | 204, `T-VG`                                                                          |
| `POST /teams/<id>/members/<memberId>`   | managers                  | no body; 204, also if they are in it already, `NF` for no member                     |
| `DELETE /teams/<id>/members/<memberId>` | managers, or oneself      | 204, `T-LK`, `O-LM`, `NF` if they are not in it                                      |
| `PUT /teams/<id>/keys` ¹                | managers                  | `{ keyId, ...NewTeamKey }`; 204, `T-KE`, `T-VER`, `M-NF`, `M-VER`, `O-VER`, `T-LK`   |
| `PUT /teams/<id>/keys/mine` ¹           | team members with the key | `{ keyId, from, wrap }`; 204, `T-VER`, `M-NF`, `NF` without a wrap to replace        |

¹ Needs keys of the account and a [proof](#proof-of-possession) like the
[keys of an organisation](#keys-of-an-organisation).

- **Creating.** The client makes the `id`, because the wraps are bound to it. Whoever sends a
  wrap for themselves is in the team, whoever sends none is not. The wrap for the org is only
  taken while there is an org key that is not stale and `adminsSeeAll` is on, else `O-VER`.
  Without it a request takes its place, as with a vault. The first key has `keyId` 1. Everybody
  else is added by the route for members.
- **Somebody always holds the key**: a member of the team with a wrap of the current key, also a
  resting one, or the org by its wrap, while somebody holds the org key. A new key that nobody
  would hold is `T-LK`. So is what would take the last holder while others stay in the team:
  leaving it or being taken out, leaving the organisation or being removed, and switching the
  policy off. Give the key to somebody first. Who has no key may always go, and so may the last
  one of all.
- `T-LK` is checked before `O-LM`: if both apply, the answer is `T-LK`. Losing the org key by
  another role is `O-LK` instead, except for the last one who has the org key but
  [cannot open it](#keys-of-an-organisation): another role or the exit is `T-LK` if only the org
  has the key of a team, also of an empty one.
- **Who leaves a team** loses their wraps and requests, and the vaults they reached only through
  it. Whenever somebody who had the team key loses it, it is `stale`: it should be renewed. That
  goes too for somebody who could open the wrap for the org, and for the policy, and also if
  nobody else holds it. Who comes back needs a new wrap. A stale key is still given to members of
  the team, but no vault is shared with it: `R-ORD`.
- **A reset** of the account takes the wraps and requests, not the place in the team, and is
  never refused. So a team key can be left that nobody holds.
- **`PUT …/keys`** makes the first key of a team from WireCloud, or another one when nobody holds
  the current one any more; before that it is `T-KE`. `keyId` is the next number, 1 for the first
  one, else `T-VER`. A wrap for the caller is only possible if they are in the team, else `V-IP`.
  The old wraps, requests and all grants of the team go: share the vaults with it again.
- **Deleting** is `T-VG` with the `vaultIds` while a vault is shared with the team, also if
  nobody holds its key. Members, key and requests go along.
- **In the mode `wirecloud`** teams, names and members come from WireCloud: creating, renaming,
  deleting, adding and removing are 403 `WC-MG`. Keys, wraps and grants work like elsewhere.
  What WireCloud changes is never refused, see [its events](#post-wcv1events).

### Vaults of an organisation

A vault belongs to a person or to an organisation, for good. The key of the second kind is
wrapped for each grantee. A **grant** is that wrap with a right:

| Right    | May                                                                                             |
| -------- | ----------------------------------------------------------------------------------------------- |
| `read`   | read the vault, and see with whom it is shared                                                  |
| `write`  | also create and change entries, put them into the trash and restore them                        |
| `manage` | also delete entries for good, rename and delete the vault, share it, change and withdraw grants |

A person reaches a vault by an own grant, by one for a [team](#teams) whose key they have, or,
as a manager with an own wrap of the current org key, by the grant for the org, which is always
`manage`. The highest right counts. Without any of them, while the membership rests, and in the
mode `wirecloud` while the company is suspended, the vault is answered like one that does not
exist.

All these routes begin with `/api/v1`, need a session and, except for the list, keys of the
account (`K-NF`) and a [proof of possession](#proof-of-possession) of the same session that is
at most 10 minutes old (`K-PR`). They work in the mode `wirecloud` too.

| Route                                       | Right                      | Body and answer                                                                                                     |
| ------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `POST /orgs/<id>/vaults`                    | every member               | `{ id, name, grants }`; 201 `{ revision, epoch }`, `M-NF`, `M-VER`, `O-VER`, `EX`, `S-FL`, `O-LIM`                  |
| `GET /vaults/<id>/grants`                   | `read`                     | 200 `{ granteeType, granteeId, right }[]`                                                                           |
| `POST /vaults/<id>/grants`                  | `manage`                   | a `MemberGrant` or `TeamGrant`; 204, `G-EX`, `M-NF`, `M-VER`, `T-VER`, `V-VER`, `R-ORD`, `NF` for no member or team |
| `PUT /vaults/<id>/grants/mine`              | own grant                  | `{ keyVersion, from, wrap, proof }`; 204, `M-NF`, `V-VER`, `NF` without an own grant                                |
| `PATCH /vaults/<id>/grants/<memberId>`      | `manage`                   | `{ right }`; 204, `O-LM`, `NF` without a grant                                                                      |
| `DELETE /vaults/<id>/grants/<memberId>`     | `manage`, or the own grant | 204, `O-LM`, `NF` without a grant                                                                                   |
| `PATCH /vaults/<id>/grants/teams/<teamId>`  | `manage`                   | `{ right }`; 204, `O-LM`, `NF` without a grant                                                                      |
| `DELETE /vaults/<id>/grants/teams/<teamId>` | `manage`                   | 204, `O-LM`, `NF` without a grant                                                                                   |

```ts
interface MemberGrant {
	granteeType: 'member';
	granteeId: Id; // the membership, which can rest
	right: 'read' | 'write' | 'manage';
	keyId: number; // the membership key it was made for
	keyVersion: number; // the vault key it holds
	from: string;
	wrap: string;
	proof: string; // under the vault key, see below
}
// The same with
interface TeamGrant {
	granteeType: 'team';
	granteeId: string; // the team
	keyId: number; // the team key it was made for
	// …
}
// The server gives it the right `manage`
interface OrgGrant {
	granteeType: 'org';
	granteeId: string; // the organisation
	keyId: number; // the org key it was made for
	keyVersion: number;
	from: string;
	wrap: string; // and no `proof`
}
```

- **`from`** is the current membership key of the caller, else `V-IP`, also in `mine`.
- **`proof`** says under the vault key that somebody who has it gave this grant:
  [format.md](format.md#proofs-of-grants). It is there exactly for members and teams, else `V-IP`.
  The server cannot check it, and gives it only to who [renews](#renewing-keys) a key.
- **Creating.** `grants` is `[own]` or `[own, org]`: first the `MemberGrant` of the caller, with
  `manage`, then the `OrgGrant`. The second one is only taken while there is an org key that is
  not stale and `adminsSeeAll` is on, else `O-VER`: sync and try again. Without it a request
  takes its place while `adminsSeeAll` is on: a device leaves it out as long as its user has not
  confirmed the org key. `keyVersion` is 1. After a lost answer the vault can be there: `EX`, and
  the next sync has it.
- **The plan of a company** (mode `wirecloud`) can have the limit `vaults`, a number from 0 on:
  a new vault above it is `O-LIM`. Deleted vaults do not count. Without a plan, without the key
  or with another value there is no such limit. If it gets smaller, the vaults that are there go
  on working; only new ones are refused until enough are deleted. `S-FL` counts in any case.
- **Sharing** makes one grant for each member or team; a second one is `G-EX`. `M-VER` also if
  the member has no membership key yet, `T-VER` also if the team has no key yet. `R-ORD`: the key
  of the team is stale. The list of grants names the teams too.
- **`mine`** replaces the own wrap by one from the own membership key to itself. The right
  stays.
- **Somebody can always manage a vault.** What would take the last one is `O-LM` with the
  `vaultIds`: withdrawing or lowering a grant, removing a member, leaving, also a team, making
  a manager a `member`, switching the policy off. A member with `manage` counts, also a resting
  one, a team with `manage` while a member of it has its key, and the grant for the org while
  somebody holds the org key. The wrap of a team key for the org does not count. Only a reset
  of the account (`DELETE /api/v1/keys/me`) is never refused.
- **Who loses access** may have kept the key. Every vault they could read before and not after
  is `stale` from then on: it should get a [new key](#renewing-keys). `exposedAt` says when a
  vault was last exposed to somebody who has to stay out. They may have read what was in it:
  compare it with `editedAt` of the entries ([how](format.md#after-an-exit), and what a server
  that lies can hide), change what matters, and clear it by
  `DELETE /vaults/<id>/exposure` with that time. If somebody else has gone since, it is `S-CF`
  and stays. This counts too for a vault that a manager reached in no way but could have opened:
  by the org key and the wrap of a team key. If a team loses a vault whose key the org has, and
  there is no grant for the org, the vault is `stale` too, because managers could open it.
    - `stale` and exposed: a member is removed or leaves, also a team, a grant is
      withdrawn, a manager is made a `member` and loses the org key with that.
    - `stale` only: a reset of the account, because the person stays a member; the policy is
      switched off, for every vault with a grant for the org or for a team whose key the org had,
      because those who had it are still managers; a wrap for somebody else names a membership
      key that is gone.
    - Neither: a lower right, or another way to the same vault.
- Every grant that is new, changed or gone raises `revision` and `seq` of the vault when it
  changes something for somebody, so that all devices get the vault again.
- Private vaults are created, renamed and deleted by [changes](#post-apiv1changes); vaults of
  organisations are renamed and deleted there too, but created only here.

## Keys

The account record with the wrapped user key. All routes need a session.

```ts
interface KeysDto {
	accountId: Id;
	record: AccountRecord;
	revision: number;
	// the records from before a recovery that a private vault or a membership key is still
	// sealed to; missing: none
	sealed?: { keyId: number; record: AccountRecord }[];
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
  or nothing at all. A vault ID which is taken is `V-IP`. The `keyId` of the record is 1 or,
  if a device brings an account back after a recovery, a higher one. `change` keeps it.
- `change` is `{ password }`, `{ recovery, pending? }` or both together, in the
  form of the account record. `recovery` without `pending` removes a stored
  `pending`. Only the named parts change: a new master password does not send the
  recovery key along, unless the server has [older keys](#sync). It needs a session
  younger than 10 minutes and a proof.
- `PUT …/pending` removes the recovery key which the user has confirmed.
- `DELETE` removes keys, also those that wait for a [recovery](#recovery) or are from before
  one, private vaults and their entries, not the login, and the
  [keys](#keys-of-an-organisation), also those of [teams](#teams), and
  [grants](#vaults-of-an-organisation) in organisations, not the memberships. `K-NF` after a lost
  answer means that it was done. With a body, it removes only what the client
  has seen: the `revision` of the keys and, in `vaults`, `{ seq, epoch }` of every
  private vault by its ID, as the last [sync](#sync) left them. If anything has changed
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

1. `POST /api/v1/keys/me/proof/challenge`, no body, or `{ keyId }` for the key of a `sealed`
   record, `NF` for any other: 201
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
too: prove again then. A reset of the account ends the proofs of all its sessions, and so does
a recovery. Only the proof of the active key counts, except where the text asks for that of an
old one.
`packages/core/src/proof.ts` implements
the client's side; a test vector is `proof` in
`packages/core/test/vectors/vectors.json`.

### Recovery

Somebody who has lost the master password and the recovery key gets their membership key back
from the holders of the org key, and with it the vaults of the organisation. Private vaults stay
closed until the old master password or recovery key is there again. What this lets the holders
of the org key do is in
[format.md](format.md#what-recovery-gives-the-holders-of-an-org-key).

| Route                                    | For                                  | Body and answer                                                                                                                  |
| ---------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `PUT …/membership-key/recovery` ¹        | members                              | `{ keyId, orgKeyId, wrap }`; 204, `RC-OFF`, `M-NF`, `M-SL`, `M-VER`, `O-VER`, `R-ORD`                                            |
| `PUT /keys/me/next`                      | oneself                              | `{ accountId, record }`; 204, `K-VER`, `V-IP` for the current public key, `A-RA`, `K-NF`, `RL`                                   |
| `DELETE /keys/me/next` ¹                 | oneself                              | 204, `NF`                                                                                                                        |
| `POST /orgs/<id>/recovery-requests`      | members                              | no body; 201 `{ id }`, `RC-OFF`, `M-NF`, `RC-NW`, `RC-NK`, `RC-NH`, `K-NF`, `RL`                                                 |
| `GET /orgs/<id>/recovery-requests` ¹     | who has the org key                  | 200 `RecoveryRequest[]`, those of others; `A-NATR`, `M-SL`                                                                       |
| `POST /recovery-requests/<id>/approve` ¹ | who has the org key                  | `{ userKeyId, publicKey, membershipKeyId, orgKeyId, wrap }`; 204, `RC-SELF`, `A-NATR`, `M-SL`, `RC-GONE`, `NF`                   |
| `DELETE /recovery-requests/<id>`         | the member, or ¹ who has the org key | 204: withdrawn, also while the membership rests, or denied; `NF`, `A-NATR`, `M-SL`                                               |
| `PUT …/membership-key/mine` ¹            | members                              | `{ keyId, publicKey, wrap }`; 204, `M-NF`, `M-SL`, `M-VER`                                                                       |
| `DELETE …/membership-key` ¹              | members                              | 204, `M-NF`, `M-KE` if the person has sealed it to the active user key themselves                                                |
| `POST /keys/me/restore` ¹                | oneself                              | `{ keyId, vaults: { id, key }[], memberships: { orgId, keyId, wrap }[] }`; 200 `{ revision }` of the keys, `K-PR`, `NF`, `R-SET` |

¹ Needs a [proof](#proof-of-possession) of the active user key; `restore` also one of the old one.
Without it they are `K-PR`, and `K-NF` without keys. `…` is `/orgs/<id>`; who is no member there, or
whose membership rests, gets `NF`.

```ts
interface RecoveryRequest {
	id: string;
	memberId: Id;
	userKeyId: number; // of the user key to seal to, and its public key
	publicKey: string;
	membershipKeyId: number; // of the key in the wrap, and its public key
	membershipPublicKey: string;
	orgKeyId: number; // the org key that opens the wrap
	wrap: string;
	since: number; // in ms
}
```

1. **Before.** While the policy is on, `recoverable` in [sync](#post-apiv1sync) is `false` until
   the member has stored the own membership key, sealed to the current org key: compare that key
   with the pin of the org first, which the person has to have confirmed. The server gives it only to holders of the org key: that of one
   member while they have an open request, and those of all members while the org key is stale, to
   renew it. Any holder can make it stale by renewing the own membership key. What a holder can
   do beyond that, with a copy of the database or with the login of a member, is in
   [format.md](format.md#what-recovery-gives-the-holders-of-an-org-key).
2. **The new record.** The member signs in and chooses a new master password. The device makes a
   record for the same `accountId` with the next `keyId`, else `K-VER`, and stores it with
   `PUT /keys/me/next`. It waits there and changes nothing yet. Another one replaces it and ends
   the requests for it.
3. **The request** can go to several organisations. Sent again, it gives the `id` of the open
   one. Somebody else has to be able to approve it, else `RC-NH`: an owner or admin who holds the
   org key, does not rest and can open the own membership key. With mail, the member and those
   who can approve are told, for at most two requests of a member in an organisation within 24
   hours. More requests work without a mail. The server knows no language of the recipients: the
   mails have that of `Accept-Language` of the request.
4. **Every device** of the account shows `recovery` from the sync: somebody else could be behind
   it. Whoever has the old master password cancels it with `DELETE /keys/me/next`, which ends the
   requests too. Without it, the member can withdraw a request or store another record.
5. **The approval.** The admin compares the fingerprint of `publicKey` with the person, opens
   `wrap`, checks it against `membershipPublicKey` and the pin, and seals the membership key from
   the org key to `publicKey`. The body names what the admin has seen. If any of it is another
   one by now, it is `RC-GONE` and nothing happens: get the list again. `NF`: somebody else was
   faster, or the request ended.
6. **Afterwards** the new record is the active one and the old one is in `sealed`. All sessions
   of the member end except the one that stored the new record, and all proofs. The member
   is told by mail. The membership key comes with `from`, the org key that sealed it. Compare
   that with the pin, open it, seal it to the own user key and send that with
   `membership-key/mine`. If it does not open, ask again: until `mine` the member can have
   another request there, for the active key, or give the membership key up.

A request ends when it is approved, withdrawn or denied, after 7 days, when the policy is
switched off, when the membership or its key is gone or renewed, and with the new record. A
renewal of the org key carries it over, with the new `orgKeyId`.

**What the old user key still seals** is there but closed:

- **Private vaults** come with `sealed`, the `keyId` of their key. A device drops
  none of them, and opens them only to read, with the old key. They count for the limits. Any [change](#post-apiv1changes) in them is `S-SL`,
  only deleting the vault is possible.
- **Membership keys in other organisations** come with `userKeyId`. There the person can ask for
  recovery too, now for the active key, and nothing but this membership key changes then. Or
  they give it up with `DELETE …/membership-key`, which does in this organisation what a
  [reset](#keys) does in all of them.
- **The old password or recovery key** opens the record in `sealed`. Prove its key too, with its
  `keyId`, and send with `restore` everything that is sealed to it, sealed to the active one:
  exactly all private vaults, and the membership keys in all organisations where the membership
  does not rest, else `R-SET`. The requests in these organisations end.
- **The old record goes** when nothing is sealed to it any more: after `restore`, the last
  recovery, giving up the last membership key or deleting the last sealed vault. While a sealed
  vault or a membership key, also of a resting membership, needs it, it stays: call `restore`
  for that one when it is back. The `revision` of the keys tells of it, except after deleting a
  vault: then a device drops the record itself. If somebody else has removed the last
  membership, the record goes within a day.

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
	pins?: Record<string, number>; // the known `pinsRevision`, by organisation
	teams?: Record<string, string>; // the known `teamsRevision`, by organisation
}

interface SyncAnswer {
	reset?: true;
	// missing: `keys` and `accountId` of the request are current; null: none stored
	keys?: KeysDto | null;
	vaults: {
		id: Id;
		key: string; // '': an org vault that is closed for the person, see "Renewing keys"
		name: string;
		revision: number;
		seq: number; // reached with this answer
		epoch: Id;
		items: ItemDto[];
		full: boolean;
		shared?: Shared; // missing: a private vault
		sealed?: number; // the `keyId` of the old user key that `key` is sealed to
	}[]; // only those with something newer
	deletedVaults: Id[]; // named by the client, deleted on purpose
	unknownVaults: Id[]; // named by the client, unknown to the server
	lostVaults?: Id[]; // named by the client, of an organisation, no access; missing: none
	orgs: OrgDto[]; // every organisation of the person, `[]` without any
	// a recovery that waits, with every answer; missing: none
	recovery?: {
		next: { keyId: number; publicKey: string; since: number } | null; // the new record
		requests: { id: string; org: string; since: number }[]; // in ms
	};
	more: boolean; // ask again with the new seq and epoch; there are entries then
}

interface ItemDto {
	id: Id;
	v: Id; // vault
	k: string | null; // null: a tombstone, deleted for good
	d: string | null;
	t: number | null; // in the trash since, by the clock of the device
	revision: number;
	kv?: number; // the version of the vault key that sealed `k`; missing: a private vault
	editedAt?: number; // when `d` last changed, in ms by the clock of the server; like `kv`
}

// `key` of the vault is the wrap of the grant it comes by
interface Shared {
	org: string;
	right: 'read' | 'write' | 'manage';
	// for the own membership key, the key of a team or the org key
	via: 'member' | 'team' | 'org';
	team?: string; // only with `via: 'team'`: which one
	from: string; // who made the wrap
	version: number; // of the vault key in it
	// under that key: format.md, "Lineage of a vault key"; missing with version 1
	lineage?: string;
	stale: boolean; // it should get a new key
	exposedAt?: number; // in ms: somebody who had access lost it then; missing: nothing to do
}

interface OrgDto {
	id: string;
	name: string;
	role: Role;
	memberId: Id;
	resting: boolean; // true: no access for now, and nothing below is there
	// the own membership key
	key?: {
		keyId: number;
		publicKey: string;
		wrap: string;
		stale: boolean;
		from?: string; // the org key that sealed it, after a recovery; missing: the user key
		userKeyId?: number; // it is sealed to this old user key; missing: to the active one
	} | null;
	nextKeyId?: number; // what the next membership key has to have
	pinsRevision?: number; // 0 without pins
	pins?: string; // only if the request did not name this revision
	orgKey?: {
		keyId: number;
		publicKey: string;
		stale: boolean;
		own: { from: string; wrap: string } | null; // null: the person does not hold it
	} | null; // null: none yet
	adminsSeeAll?: boolean;
	recovery?: true; // the policy is on; missing: off
	recoverable?: boolean; // the own key has a wrap for the current org key; with `recovery`
	recoveryRequests?: number; // how many the person can approve; missing: none
	teamsRevision?: string; // missing: the organisation has no teams
	teams?: TeamDto[]; // all of them, only if the request did not name this revision
	requests?: number; // how many key requests the person can fulfil
	vouches?: number; // how many vouches wait for the person; missing: none
	// how many vaults the plan of the company allows, and how many there are; only for managers,
	// missing without such a limit
	vaultPlan?: { used: number; limit: number };
}
```

- `full`: the client named no `epoch` or another one, so the vault comes from the
  beginning. Only its first page has `full: true`, the following ones do not.
- If a client names a higher `seq` than the server has, with the `epoch` of the
  server, the server has an older backup. It gives the vault a new `epoch`, and
  every device gets it in full. In a vault of an organisation that takes the right
  `write`. Who may only read gets the vault in full, with `full: true` and the same
  `epoch`, and nothing changes for others; take the `seq` of the answer, though it is
  lower.

- `orgs` comes with every answer, about 1 KB for each organisation. Pins can have 256 KB:
  name the revision the device has, so that they come only when they are others. The same goes
  for the [teams](#teams). `teamsRevision` is no number but a hash: it is another one whenever
  something in `teams` is, for this person. A suspended
  company looks like a resting membership.
- A vault in `lostVaults` still exists, or did as long as the organisation is there, but the
  person has no access any more, or never had. If the access comes back, name the vault no
  longer, and it comes as a whole. Whoever had access when a vault was deleted finds it in
  `deletedVaults`. The vaults of an organisation that was deleted are in `unknownVaults`.
- A vault comes again without a change of its own when the way to it is another one: `right`,
  `via`, `team`, `stale` or `exposedAt`.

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
	// `key` only for a private vault, where it has to be there, with the `keyId` of the user key
	// that it is sealed to; missing: 1
	| {
			kind: 'vault';
			id: Id;
			revision: number;
			key?: string;
			keyId?: number;
			name: string;
	  }
	| {
			kind: 'item';
			id: Id;
			revision: number;
			v: Id;
			k: string;
			d: string;
			t: number | null;
			kv?: number; // of the vault key that sealed `k`, only for a vault of an organisation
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

| Code     | Meaning                                                                                        |
| -------- | ---------------------------------------------------------------------------------------------- |
| `S-EP`   | the `epoch` of the vault is missing in `epochs` or another one: sync first                     |
| `S-KV`   | `kv` is missing or not the version of the vault key: sync, and seal `k` with the new key       |
| `S-SL`   | the vault is sealed to a user key from before a [recovery](#recovery), or `keyId` is           |
| `S-CF`   | the stored `revision` is another one; entries come with the stored state in `current`          |
| `S-FL`   | the account is full, or the organisation of the vault                                          |
| `A-NATR` | the [right](#vaults-of-an-organisation) to the vault is too weak                               |
| `NF`     | the entry or its vault is unknown to the server or deleted, or the person has no access        |
| `EX`     | the ID of something new is taken: by someone else or, for a vault, by one the user has deleted |
| `V-IP`   | malformed, `d` too long, or `key`, `v` or `kv` not possible for this kind of vault             |

- An `item` for a vault of an organisation is checked in this order: access and right, `epoch`,
  `kv`, then the entry itself. So it can be `S-KV` where a repeated one would else be `ok`.
- **A lost answer.** An `item` or `vault` with the content that is stored is `ok`,
  with the stored revision, whatever `revision` it names. Nothing is written then.
  So the same change can be sent again, as long as nothing else has changed the
  entry since.
- **Changing beats deleting.** An `item` with the revision of a tombstone brings
  the entry back. It counts for `S-FL` then.
- `deleteItem` leaves a tombstone. Deleting what is deleted is `ok`.
- Moving an entry is an `item` with another `v`. The `epoch` of both vaults is
  checked. **Only between private vaults:** into, out of or between vaults of
  organisations it is `V-IP`, because members without access to the other vault would
  never hear of it. Create it with a new ID there, then delete the old one.
- One request can have changes for private vaults and those of several organisations.
  For the latter, `vault` only renames and never has a `key`. What is about an entry or
  a vault without access is answered like something unknown, or `EX` for a new ID.
- `deleteVault` removes the vault with its entries. `seq` is the state the user
  has seen; with another one it is `S-CF`, because something was added since.
  Entries which were ever moved leave their tombstone in another private vault of the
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
- `NF` for `deleteItem` means done, but not in a vault of an organisation: there the access
  can be gone for a moment. Sync, and send it again. `NF` for a changed entry: sync, and send it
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

**Vaults of organisations**

- A vault with `shared` is never sent as a private one, also if it comes in
  `unknownVaults` because its organisation is gone: that is lost access. If the
  device has a private vault and the answer gives one of an organisation the same ID, the
  whole answer is invalid: private entries never go to other people. An answer without `orgs` says
  nothing about them: what the device knows stays. Only `[]` empties the list.
- An entry stays in its vault. IDs are free again once their vault is deleted, and anybody
  can use one they know. So if the answer names an entry in another vault than any version
  on the device (the entry, `base`, what was sent, what waits for a merge), and either of
  the two is a vault of an organisation, it is another entry. Leave it out as if it had not
  been named, and never compare or merge the two: what waits on the device would go to other
  people. Keep the `seq` that the device had for the vault it was named in, or 0 after a new
  `epoch` and if the answer gave the vault in `full`, so that it comes again. Do not
  send a deletion of that vault which waits: undo it and say so, as the user has not seen all
  that is in it. If the one on the device is new and was never confirmed, do
  not send it: treat it as after `EX`, with another ID. The same after `V-IP` for a new entry
  whose content is in the right form: the server does not name an entry again which the device
  already knew of. As `current` of an `S-CF`, leave it out as well, and send the change again
  only with the next sync.
- A vault that comes with another `org` than the one on the device, or as a private one, is
  another vault: the organisation was deleted, and its IDs are free again. The old one is
  lost access. Do not take the new one before that was told and nothing of the old one waits
  any more. Never seal or send what waits for it.
- After losing the access, drop the vault, its key and every entry without unsent
  changes. Unsent changes stay sealed on the device, with the grant that opens them,
  and are not shown or sent. Tell the user once which vault went and how many
  changes wait. If the access comes back, they are compared and sent like any others.
- Within one `epoch`, a vault that comes back counts as known, although it comes
  `full`.
- A right that is too weak makes nothing vanish: keep the change, say so, and send it
  again only when the right is another one. A refused deletion brings the entry
  back. Where one may only read, the server always counts.
- A renewal changes `k`, `kv` and the wrap, but no `d`. With the same `d` it is the
  same version of the entry and no change by a person. The name is sealed anew too, so
  only an unlocked device can tell whether it is another one.
- An edit sealed with a replaced key waits, with the old grant, until an unlocked
  device has sealed its item key anew. Never send it with the new `kv` before that:
  the server cannot tell, and nobody could open the entry any more. After `S-KV`, sync
  first.
- With a new `epoch`, a `version` can stand for another key than before. Do not
  compare versions across epochs. This includes a vault that comes back after it was
  deleted: only a restored backup does that.
- An unlocked page can have a vault open since before its key was replaced. Before the
  device stores what the page has sealed, it compares the wrap that the page has opened
  with the one it has now, or with that of the old grant for this `kv`. The same number is
  not enough. If neither is the same, store nothing and let the page open the vault again.
- Nobody seals the key of a deleted vault anew. As long as unsent changes wait in one, keep
  the grant as it was, with the membership, team or org key it hangs on. Seal what is
  stored there only with a kept grant, never with the wrap in the record of the vault. Take
  that grant only from the sync that first names the vault as deleted.
- A move into or out of such a vault makes a new entry with a new ID. Delete the old one
  only after the new one is confirmed, and only if nobody has changed it meanwhile. An entry
  of somebody else under the new ID is no confirmation.
  Without the right to delete there, do not start. The new ID follows from the old one and
  the target vault (`movedId` in `packages/core/src/bytes.ts`), so that moving again finds
  the first copy. It must differ by vault: the same ID in two vaults would be an entry that
  changes its vault, see above.
