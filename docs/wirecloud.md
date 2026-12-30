# A server with WireCloud

A WireLock server usually has accounts of its own: an e-mail address and a login
password each, see [self-hosting.md](self-hosting.md). It can instead sign people
in through **WireCloud**, the account service of WireCore. Then

- everyone uses their WireCloud account. There are no login passwords, invitations
  and mails on your server, and there is no admin of the server,
- your company decides in WireCloud who may use the server, and takes that back
  there,
- the vaults stay as they are: encrypted on the device with the master password,
  which neither your server nor WireCloud ever gets. What each of them learns is in
  [security-notes.md](security-notes.md#a-server-with-wirecloud).

A server has either accounts of its own or those of WireCloud, never both.

## Before you switch a server that is in use

**No account is taken over.** Someone who has an account on the server and signs in
through WireCloud does not get to their vaults, even with the same e-mail address:
the sign-in is refused, because WireLock never connects accounts by their address.
So start with an empty database:

1. Everyone moves their vaults off the server, on a device that is in sync: in the
   extension under **Settings**, **Move**, to _Only in this browser_. An
   [encrypted backup](../README.md#features) does as well, but takes
   [more steps](#with-an-encrypted-backup-instead-of-the-move).
2. Make a [backup](self-hosting.md#backup) of the server.
3. Delete its database, **with everything in it**: `docker compose down -v`.
4. Set the server up as described below.
5. Everyone moves their vaults back to the server and signs in with WireCloud.

If you go back to accounts of its own later, do the same. A server that is switched
back without that ends the sessions of all WireCloud people each time it starts, and
nobody becomes its admin, because it already has accounts.

### With an encrypted backup instead of the move

Whoever did not move their vaults is still connected to the old accounts after the
switch, and what they added last may only be on their devices. An older backup does not
have it either, so do it in this order, **one device after the other**:

1. While the old server still runs, let every device sync once more. Do not change any
   entries from then on until all devices are through.
2. Once the server runs with WireCloud, make a **new encrypted backup on this device**
   under **Import and export**, right before the next step, even if there is an older one.
   All vaults have to be unlocked: a backup leaves out vaults that are locked and entries
   that cannot be read, and says how many of these entries there are.
3. Sign out of the server under **Settings**. This removes the copy and the passkeys on this device.
   WireLock warns that it cannot check whether the server has everything, and names changes
   that were never sent. That is expected here: the new server has nothing yet, and the
   backup has these changes. Choose **Sign out anyway**, but only with the backup at hand.
4. Connect to this server again and sign in with WireCloud. **Only on the first device**
   you create a new vault, with a new recovery key. On every other device you unlock this
   vault with its master password.
5. Restore the backup of this device under **Import and export**, and wait until it is in
   sync before you go on with the next device.

Restore the backup of every device, even if they seem to be the same: each may have
entries that were never sent. What is there already is not added twice. If the same entry
was changed on two devices, the version of the first device stays. To get the other one
too, choose **Keep both** when restoring. That adds every entry of this backup once more;
**Import and export** then shows the duplicates and merges them.

## Setting it up

The server has to run at its final address with TLS, with a database that has no
accounts yet. WireCloud has to reach it at this address, and the server has to reach
WireCloud. `PUBLIC_URL` must be `https`. The server itself also starts with `http` on
`localhost` and `127.0.0.1`, but a normal WireCloud refuses to lead back to such an
address: that is only for development, with a WireCloud set up for it.

### 1. Switch the server on

WireCloud asks the server what it is, so the server has to run in the new mode
first, still without a valid client. In `.env`:

```bash
AUTH_MODE=wirecloud
WIRECLOUD_ISSUER=https://wirecloud.example.com/api/auth
WIRECLOUD_TOOL_ISSUER=https://wirecloud.example.com
WIRECLOUD_APP_URL=https://account.wirecloud.example.com
WIRECLOUD_CLIENT_ID=later
WIRECLOUD_CLIENT_SECRET=later
```

Put in the addresses of the WireCloud you use; its operator can tell you them.

```bash
docker compose up -d --wait
curl https://lock.example.com/.well-known/wirecloud-tool.json
```

The answer begins with `{"contract_version":1,"tool":"wirelock"` and has your
`PUBLIC_URL` as `audience`.

### 2. Make it known to WireCloud

There are two ways. Which one applies depends on who looks after WireCloud.

**You use WireCloud as a customer.** An account or a company can add **one** server of
its own for WireLock, if this WireCloud allows own servers for the app. WireCloud must
reach it at a public address: one in your own network only is refused. Sign in to
WireCloud, for a company as its owner or admin:

1. Under **Apps**, open **WireLock** and choose that you run it yourself. Enter the
   address of the server, the same as `PUBLIC_URL`, and add it.
2. Below it, create the client for the sign-in. The redirect address is

    ```
    https://lock.example.com/api/v1/auth/wirecloud/callback
    ```

3. WireCloud shows issuer, client ID and client secret. **The secret is shown only
   once.**

Whoever added the server may use it at once. For a company, give the others access in
WireCloud, see [below](#who-may-use-the-server).

**You administer WireCloud.** There you create

1. the tool, once, with the key `wirelock`,
2. an instance of it for this server: `audience` and address are its `PUBLIC_URL`,
   without a slash at the end, and the role keys are `owner`, `admin` and `member`, in
   this order,
3. an OIDC client with the redirect address above. Note the secret, it is shown only
   once,
4. the link from the instance to the client. Without it, WireCloud does not say what
   a person may do here, and every sign-in fails,
5. a booking of the instance for each company that may use it,
6. access for people. The booking alone gives none: an owner or admin of the company
   gives it to everyone, to teams or to single people, and you can give single accounts
   private access, see [below](#who-may-use-the-server).

### 3. Finish the settings

Put `WIRECLOUD_CLIENT_ID` and `WIRECLOUD_CLIENT_SECRET` into `.env`, compare
`WIRECLOUD_ISSUER` with the issuer that WireCloud shows, and start the server again
with `docker compose up -d --wait`. Then connect the extension to the server and
choose **Sign in with WireCloud**.

## Settings

| Setting                   | Meaning                                                                                                                                |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_MODE`               | `local` (default): accounts of its own. `wirecloud`: everything below counts. In `local` it is ignored.                                |
| `WIRECLOUD_ISSUER`        | Required. Who signs people in, exactly as WireCloud states it, usually with `/api/auth` at the end. See the warning below.             |
| `WIRECLOUD_CLIENT_ID`     | Required. From WireCloud.                                                                                                              |
| `WIRECLOUD_CLIENT_SECRET` | Required. From WireCloud. Keep it private.                                                                                             |
| `WIRECLOUD_TOOL_ISSUER`   | Required. Who reports changes, exactly as WireCloud states it, usually the issuer without `/api/auth`.                                 |
| `WIRECLOUD_JWKS_URL`      | The keys for these reports, if they are not at `/.well-known/jwks.json` of `WIRECLOUD_TOOL_ISSUER`.                                    |
| `WIRECLOUD_APP_URL`       | The start page of WireCloud for people. The extension links to it, for example for setting up the second factor. Without it, no links. |
| `EXTENSION_REDIRECT_URIS` | Further addresses of the extension, separated by commas. Usually not needed, see [below](#other-builds-of-the-extension).              |

All addresses have to be `https`, except on `localhost` and `127.0.0.1`. `REGISTRATION`
and the settings for e-mail have no effect in this mode.

**Do not change `WIRECLOUD_ISSUER` once people have signed in**, not even by a slash at
the end. For the server, the same people are then strangers whose address is taken, and
their sign-in is refused. With the old value they can sign in again.

`WIRECLOUD_APP_URL` should be the address people open to manage their WireCloud account,
without a path. Its start page leads to the account, the companies and the apps, and
asks for a sign-in first if needed.

Two more things matter:

- **The right time.** What WireCloud signs is valid for a few minutes, and the server
  accepts a clock that is one minute off, no more. Leave the time synchronisation
  switched on, on every machine if several servers share one database.
- **Large requests.** WireCloud sends its reports to `/wc/v1/events`, up to 64 MiB in
  one request, because they can contain the pictures of companies. Your proxy has to let
  that through. Caddy does without a setting; nginx needs `client_max_body_size 64m;`.
  Otherwise WireCloud repeats the same report for ever, and later ones wait behind it.

### Other builds of the extension

After the sign-in, WireCloud and your server lead back to an address that belongs to the
extension. The server knows those of the extension in the Chrome Web Store and of the one
for Firefox. For other builds, the address has to be in `EXTENSION_REDIRECT_URIS`,
character by character and with the slash at the end:

```bash
EXTENSION_REDIRECT_URIS=https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/
```

- **Chrome, Edge and others based on Chromium:** `https://<id>.chromiumapp.org/`. The ID
  is on `chrome://extensions` (`edge://extensions`), with developer mode switched on. An
  extension from another store has an ID of its own. One that you built yourself gets it
  from the folder it is loaded from: it changes with the folder.
- **Firefox:** the address follows from the ID of the add-on. As long as you do not change
  that, it is the one the server knows already.

If in doubt, open the console of the extension's service worker (Chromium) or its
inspector in `about:debugging` (Firefox) and enter `browser.identity.getRedirectURL()`, in
Chromium with `chrome` instead of `browser`.

This address is only for your server. WireCloud needs just the one redirect address from
[above](#2-make-it-known-to-wirecloud).

## Who may use the server

WireCloud decides that at each sign-in. A person needs access through a company that uses
this server, or for themselves (_private access_). The company gives access to everyone,
to teams or to single people, with the role `owner`, `admin` or `member`.

A session lasts 12 hours and is not extended. After that,

- **Chrome** renews it without a question while the browser is signed in at WireCloud with
  one account. It tries this once. If that fails, for example because the server cannot be
  reached at that moment, one click is needed as in Firefox. With several accounts, the
  person chooses one after the click.
- **Firefox** needs a click: **Sign in**, then **Sign in with WireCloud**. While the browser
  is signed in at WireCloud, nothing has to be typed.

Until then the copy on the device stays usable, but is not synced.

**Second factor.** A company can demand it in WireCloud. Someone who signs in without one
gets no access through this company. If it was the only one, the sign-in is refused. If
there is another, it works, but the membership in the company that demands the second factor
**rests** until they sign in with one.

**A membership that rests** gives no access to the vaults of the company, but keeps
everything: role, teams, keys and shares are there again after the next sign-in with
access. Only an access for a [provisioner](provisioner.md) that is not used yet is withdrawn if the person is
an owner or admin. That goes for every company that WireCloud leaves out at a sign-in, and for all
companies of somebody whose account is suspended. For the others nothing changes
meanwhile. One thing can wait for the person: if nobody else holds the key of the
organisation, no other owner or admin can replace it. So give it to at least two people.
Who will not come back has to lose the access in WireCloud, which ends the membership for
good, 48 hours later.

### What a change in WireCloud does

WireCloud reports changes to the server within seconds. They take access, **never data**:
vaults and entries stay on the server, and private vaults are there again once the person
may sign in again. A device learns it at the next sync. Its copy stays too, and it opens
with the master password.

| In WireCloud                                         | On the server                                                                                                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Access through a company is taken, or it is left     | The person has no access from then on; without other access, all their sessions end. 48 hours later they leave the company and its teams, and lose the keys. |
| The role in WireLock changes                         | The new role counts. Who becomes `member` loses the key of the organisation, a new owner or admin asks for it.                                               |
| Someone joins a team or leaves it, a team is deleted | The same here, with the key of the team. Sessions stay.                                                                                                      |
| A company no longer uses the server                  | The company is suspended: nobody reaches its vaults, but all keys stay. Once it uses the server again, its people sign in and have all back.                 |
| A company is deleted                                 | Everyone leaves it. Without other access, their sessions end.                                                                                                |
| Private access is taken                              | Without a company, all sessions of the person end.                                                                                                           |
| An account is suspended                              | All sessions of the person end at once, and the memberships rest. Later, they sign in again and have all back.                                               |
| An account is deleted                                | All sessions of the person end at once, and they leave all companies.                                                                                        |
| New access, or a higher role through another grant   | Counts from the next sign-in. The higher role also comes with the comparison below.                                                                          |
| Once a day, or by the `resync` of an administrator   | Everything is compared for the companies that use the server: who is no longer listed loses the access as above, and roles are set.                          |

**The 48 hours.** When a company stops using the server, WireCloud first takes the access of
each person and then reports the company. Therefore nobody loses keys at once. If somebody
gets the access back within 48 hours, they sign in and have everything as before; if a key
was renewed meanwhile, others have to give them the new one. Until then they get no new keys,
and the log shows that they left only when the 48 hours are over. If the report about the
company gets lost, the daily comparison no longer names it, and the keys stay too. Two cases
remain in which they can be lost at the end of a booking:

- The report gets lost and **no company uses the server any more**: then WireCloud sends no
  comparison either.
- **The connection between the two servers is broken for longer** than the 48 hours, after
  the access of the people was taken and before the report about the company arrived.

**Keys and shared vaults.** Who has lost the access may have kept the keys they had. So the
server marks those keys and the vaults they opened when the 48 hours are over, until owners,
admins and those who manage the vaults have renewed them. Who gets access again after that is a
new member: others have to give them the keys and vaults again. WireLock cannot refuse a change
in WireCloud. If it takes the last one who holds the key of the organisation or of a team,
another owner or admin makes a new key, but **what only the old one opened is lost**. So give
the key to a second person first. The same goes for a vault that only one person can open. The
changes are in the log of the organisation, without a name for who made them.

**A new team has no key yet.** WireLock makes it as soon as an owner or admin opens it who is in
the team. While admins see all vaults, it is enough that they have compared the key of the
organisation. Only then can vaults be shared with the team.

**While somebody is only suspended, no key is marked or renewed**, because the person may come
back. The daily comparison goes on naming them, so it does not end the memberships either. If
you want the keys to be renewed, remove the person from the company in WireCloud.

If the server cannot be reached, WireCloud repeats the reports, in the same order, until
they have arrived; after an outage that can take up to about five minutes. If no report
gets through at all, access that was taken ends with the session, after 12 hours at the
latest.

### Limits of a plan

If WireCloud has plans for WireLock, whoever administers it can limit the shared vaults of a
company. In the limits of the plan for WireLock, set the key `vaults` to a number:

```json
{ "vaults": 20 }
```

- It counts the vaults of the company, not the private ones. `0` allows none.
- Without the key there is no limit by the plan, nor with anything but a number from 0 on. The
  server itself stops at 200 vaults for each company in any case.
- If the number gets smaller, for example with a smaller plan, **all vaults stay and go on
  working**. Only new ones are refused, until enough are deleted.
- WireLock ignores all other keys. How many people a company can have is limited by WireCloud.
- A new number arrives with the next sign-in of somebody in the company, or once a day.
- **WireLock does not say if the number has a typing error:** `"20"` in quotes, or `vault` for
  `vaults`, means no limit. Owners and admins see the limit that counts under
  **Organisation → Vaults**.

**Very large companies.** When a company is deleted, the server ends all its memberships in one
step, which may take 60 seconds at most. For 500 people with keys that took 5 seconds in a test on a
development machine. A company with several thousand could fail there, and the reports behind it would
wait.

## If something does not work

### What people see

| In the extension                                            | What to do                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Your account has no access to WireLock                      | Give access in WireCloud. If the person has it, look for `WC-UR` in the log.                                                                                                                                                                                                                                                                                                                  |
| There is no active subscription for WireLock                | The WireCloud instance demands a subscription. An owner of the company takes one out there.                                                                                                                                                                                                                                                                                                   |
| Your access is suspended                                    | The account is suspended at WireCloud. Usually WireCloud's own page refuses the sign-in already, without saying why.                                                                                                                                                                                                                                                                          |
| Your company requires two-factor sign-in                    | The person sets it up in WireCloud and signs in again.                                                                                                                                                                                                                                                                                                                                        |
| There is already an account for this e-mail here            | The address belongs to an account from before the [switch](#before-you-switch-a-server-that-is-in-use), or `WIRECLOUD_ISSUER` was changed.                                                                                                                                                                                                                                                    |
| WireCloud does not know this server right now               | The instance is switched off in WireCloud. Switch it on again.                                                                                                                                                                                                                                                                                                                                |
| WireCloud refused the sign-in                               | Cancelled there. Try again.                                                                                                                                                                                                                                                                                                                                                                   |
| That did not work                                           | Look for `sign-in through WireCloud failed` in the log, see below.                                                                                                                                                                                                                                                                                                                            |
| `{"code":"V-IP"}` in the window                             | The address of this build of the extension is [not known](#other-builds-of-the-extension), or the window was open for more than 10 minutes.                                                                                                                                                                                                                                                   |
| `{"code":"RL"}` in the window                               | More than 20 attempts within a minute from one address. Firefox makes two for each sign-in, so there ten sign-ins are enough. Wait a minute and try again. If it happens to several people, look at [`TRUST_PROXY`](self-hosting.md#trust_proxy): with a wrong value everybody shares one address.                                                                                            |
| An error page in WireCloud's window, "Something went wrong" | WireCloud does not accept the request, and the log of WireLock says nothing. The page names the reason. `invalid_client`: `WIRECLOUD_CLIENT_ID` is wrong, perhaps still `later`. `client_disabled`: the client is switched off in WireCloud. `invalid_redirect`: the client does not have the [redirect address](#2-make-it-known-to-wirecloud) of this server. The person closes the window. |
| "The sign-in has expired" on WireCloud's page               | WireCloud gives about a minute for typing password and code. Choose **Open the window again** in WireLock.                                                                                                                                                                                                                                                                                    |

### What the log says

`docker compose logs wirelock` shows it. The log names neither people nor tokens.

| In the log                                                  | Meaning and what to do                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `missing or invalid: …`, the server does not start          | Correct the named setting.                                                                                                                                                                                                                                                                                                                                                                            |
| `sign-in through WireCloud failed`                          | `code` has the reason. `ENOTFOUND`, `ECONNREFUSED`, `TimeoutError`: the server does not reach WireCloud. `HTTP 401`: `WIRECLOUD_CLIENT_SECRET` is wrong. `HTTP 404`: the path in `WIRECLOUD_ISSUER` is wrong, often `/api/auth` is missing. `ZodError`: `WIRECLOUD_ISSUER` is not exactly the issuer, or no instance in WireCloud is linked to the client. `ERR_JWT_…`: mostly a clock that is wrong. |
| `keys of WireCloud not loaded`                              | The server cannot check reports. It goes on with the keys it has. Look at `WIRECLOUD_TOOL_ISSUER` or `WIRECLOUD_JWKS_URL`, and whether the server reaches them.                                                                                                                                                                                                                                       |
| 401 for `POST /wc/v1/events`                                | The report was not accepted: `WIRECLOUD_TOOL_ISSUER` is wrong, `audience` in WireCloud is not `PUBLIC_URL`, or a clock is wrong. People can sign in all the same, but access that was taken ends only with the session.                                                                                                                                                                               |
| 413 for `POST /wc/v1/events`, only in the log of your proxy | It does not let [64 MiB](#settings) through.                                                                                                                                                                                                                                                                                                                                                          |
| `WC-EV` `event not understood`                              | WireCloud reports something this server does not know. The report is left out, the others count. [Update](self-hosting.md#updates) the server.                                                                                                                                                                                                                                                        |
| `WC-UR` `unknown role of WireCloud`                         | A role other than `owner`, `admin` and `member`. At a sign-in this company is left out, a report is left out as a whole. Correct the role keys of the instance and the access in WireCloud.                                                                                                                                                                                                           |
| `WC-SQ` `event out of date`                                 | An older report came after a newer one, and only the newer one counts. Single ones are harmless. If they do not stop, WireCloud has probably been restored from a backup and counts from an earlier number: then withdrawals take effect with the next sign-in only, after 12 hours at the latest. Please open an issue in that case.                                                                 |

A key that WireCloud has withdrawn is refused as soon as the server has loaded the keys
anew, at most 10 minutes later. **While the address of the keys cannot be reached, the
server goes on with the last ones, a withdrawn one included.** That keeps reports working
during an outage. If a key of WireCloud was stolen and its address is down, restart the
server: it then has no keys until it can load them.

## Backup and restore

As in [self-hosting.md](self-hosting.md#backup). After a restore everyone signs in again,
and with that each person gets the access they have in WireCloud at that moment. The keys of a
company and the access to its vaults are those of the backup:
[what to do then](self-hosting.md#organisations-after-a-restore).
