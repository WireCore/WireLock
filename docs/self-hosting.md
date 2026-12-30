# Running your own server

The WireLock server keeps encrypted vaults for several devices and accounts. It gets
no master password, no recovery key and no readable entry. What it does see, and what
somebody who takes it over could do, is in [security-notes.md](security-notes.md).

This page describes a server with accounts of its own. A server can also sign people
in through WireCloud: read [wirecloud.md](wirecloud.md) as well, before the first
start.

If new members of a team should get its key while no admin is online, there is a small service for
that: [provisioner.md](provisioner.md).

`docker-compose.prod.yml` starts two containers: `wirelock`, the server, and
`mariadb`, its database. The server listens on `127.0.0.1:8100` only. A reverse
proxy on the same machine adds TLS. The image of the server is `wirecore/wirelock` on
Docker Hub. The same one is `ghcr.io/wirecore/wirelock`: change the name in the file if
you prefer that.

## What you need

- Linux with Docker Engine 28 or newer and its Compose plugin. Older versions let
  machines in the same network segment reach a port published on `127.0.0.1`.
- About 2 GB of disk space, internet access and a 64-bit processor (Intel, AMD or ARM).
- Memory: about 1 GB for the database and 500 MB for the server. In our tests with 6 CPUs the
  database grew to 700 MB after many large changes, was still growing slowly when we stopped,
  and kept that until its next start; the
  server used up to 350 MB while two vaults of the largest size got new keys at once.
- A domain which points to the machine, and a reverse proxy with TLS. The
  extension accepts only `https` addresses, except `http://localhost` and
  `http://127.0.0.1`.
- `openssl` and `curl` for the commands below.
- The right time. The server counts the 30 days of the trash, invitations and
  sessions by its own clock; one that is far ahead empties the trash too early.
  Leave the time synchronisation of the system switched on, on every machine if
  several servers share a database.

## First start

You need two files of this repository, not its source. Take the newest version from the
[list of releases](https://github.com/WireCore/WireLock/releases) and put it in place of
`X.Y.Z`:

```bash
mkdir wirelock && cd wirelock
version=X.Y.Z
curl -fsSLO "https://raw.githubusercontent.com/WireCore/WireLock/$version/docker-compose.prod.yml"
curl -fsSL -o .env "https://raw.githubusercontent.com/WireCore/WireLock/$version/.env.example"
chmod 600 .env
```

Run every other command on this page in this folder. If you would rather build the server from its
source, begin with [Building it yourself](#building-it-yourself) and come back here.

```bash
openssl rand -hex 32
openssl rand -hex 32
```

Open `.env` and fill in:

- `WIRELOCK_VERSION`: the version from above. Not `latest`: an update changes the database and
  should come when you want it, after a [backup](#updates).
- `PUBLIC_URL`: the address of your server, for example
  `https://lock.example.com`, without a path.
- `BETTER_AUTH_SECRET`: the first of the two values.
- `DB_PASSWORD`: the second one. It counts only when the database is started for
  the first time, so do not change it later.

There are no defaults for these: as long as one is missing, nothing starts. Then:

```bash
docker compose up -d --wait
curl http://127.0.0.1:8100/api/v1/instance
```

The first command fetches the images, starts the database, brings its tables up to
date and starts the server. It returns once both are healthy. The second one
answers with `"registration":"setup"`: there is no account yet.

If it fails, look at the log:

```bash
docker compose ps
docker compose logs --tail 50 wirelock
```

- `manifest unknown` or `not found`: there is no such version, look at `WIRELOCK_VERSION`.
- `missing or invalid: PUBLIC_URL` names the setting in `.env` to correct.
- `migration failed, the server does not start`: the lines above it say why.
  Docker keeps trying, `docker compose ps` shows `Restarting`.

## The first account

**The first account becomes the admin of the server**, and until there is one,
anyone who reaches the server can create it. (With WireCloud there is none, skip this
section.) So create it now, before you set up
the proxy. The login password is for the server only. Never use your master
password for it.

Write a file `account.json` with your address and a login password of 8 to 128
characters:

```json
{ "email": "you@example.com", "password": "a long login password" }
```

```bash
chmod 600 account.json
curl http://127.0.0.1:8100/api/auth/sign-up/email -H 'content-type: application/json' -d @account.json
```

The answer contains `"role":"admin"`. Delete `account.json`. Everything else
happens in the extension, once the proxy is set up: choose **WireLock server**
as the place for your vaults, enter the address of the server and sign in. If
e-mail is on already, the extension then asks for the code from the mail.

## Reverse proxy with TLS

With [Caddy](https://caddyserver.com) on the same machine, this is the whole
`Caddyfile`. Caddy gets the certificate by itself and tells the server the
address of the client:

```caddyfile
lock.example.com {
	reverse_proxy 127.0.0.1:8100
}
```

Check it from another machine:

```bash
curl https://lock.example.com/api/v1/instance
```

**Without a public domain,** for example only in your own network, put `tls internal` into the block.
Its address has to be a name which every device finds, through the DNS of your network or an entry in
its hosts file.
Caddy then makes the certificate with a CA of its own. Its certificate is
`pki/authorities/local/root.crt` in the data folder of Caddy, and every device has to trust it in the
settings of its browser or system: the extension accepts no certificate the browser refuses. `curl`
needs it with `--cacert`, and for a provisioner see
[its guide](provisioner.md#with-a-certificate-of-your-own-ca).

With another proxy, make sure that it sets `X-Forwarded-For` and lets requests of
16 MiB through, with [WireCloud](wirecloud.md) of 64 MiB to `/wc/v1/events`.

### TRUST_PROXY

The server limits how often one address may try to sign in: 20 requests per
minute for each sign-in route. It has to know how many proxies are in front to
see the address of the client.

| `TRUST_PROXY` | Meaning                                                                    |
| ------------- | -------------------------------------------------------------------------- |
| `1` (default) | one proxy, as above                                                        |
| `2`, `3`, …   | so many proxies in a row, if each one adds its client to `X-Forwarded-For` |
| `0`           | no proxy                                                                   |

Instead of a number, it can be the addresses of the proxies as the server sees
them, separated by commas. For a proxy on the same machine that is the gateway of
the Docker network, so the number is easier.

- Too low, and all users behind the proxy count as one and share one limit.
- Too high, and a client can choose the address it is counted by. That is why
  `true` is refused.

`docker compose logs wirelock` shows the address the server sees as
`remoteAddress`. It should be yours, not that of the proxy.

## Settings

All settings are in `.env`. After a change, run `docker compose up -d --wait`.

| Setting              | Meaning                                                                        |
| -------------------- | ------------------------------------------------------------------------------ |
| `WIRELOCK_VERSION`   | Required. The version which runs, see [Updates](#updates).                     |
| `PUBLIC_URL`         | Required. The address of the server.                                           |
| `BETTER_AUTH_SECRET` | Required, at least 32 characters. Signs sessions, encrypts two-factor secrets. |
| `DB_PASSWORD`        | Required, only hex. The password of the database.                              |
| `REGISTRATION`       | `invite` (default) or `open`.                                                  |
| `TRUST_PROXY`        | See above.                                                                     |
| `WIRELOCK_PORT`      | The port on `127.0.0.1`, default `8100`.                                       |
| `SMTP_…`             | See [E-mail](#e-mail).                                                         |
| `AUTH_MODE`          | `local` (default) or `wirecloud`, see [wirecloud.md](wirecloud.md#settings).   |

Keep `BETTER_AUTH_SECRET`. With another one, everyone has to sign in again, and
accounts with two-factor sign-in cannot, until you run
[`reset-2fa`](#scripts) for them.

### The database

The server talks to the database without encryption, inside a Docker network which
nothing else reaches. **TLS to the database is not supported.** If you run the
server with a MariaDB elsewhere (`DATABASE_URL` in `docker-compose.prod.yml`,
`mysql://user:password@host:3306/database`), keep it in a private network.
Options in the address, such as `?ssl=true`, are refused.

## Who can register

With `REGISTRATION=invite`, a new account needs an invitation code. A code works
once and for 14 days, and only for one address if you name it. Only the admin can
create codes: in the extension under **Settings**, **Invitation codes**, where they
can also be withdrawn. Invited people choose **Create an account with an invitation
code** when they set up WireLock.

With `REGISTRATION=open`, anyone can create an account. **Do not use it without
e-mail:** signing up then reveals which addresses have an account, and nobody
checks that an address belongs to the one who uses it. **Watch the disk space, too:** each account
can store 50,000 entries of up to 1 MB, so a few strangers can fill the disk.

## E-mail

E-mail is optional. With it, users confirm their address and can reset a
forgotten login password by themselves. In organisations that offer recovery, the
member, the owners and the admins are told when somebody asks for it.

| Setting                      | Meaning                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| `SMTP_HOST`                  | The mail server. Empty: no e-mail.                                                         |
| `SMTP_PORT`                  | `465` uses TLS from the start, others STARTTLS if offered. Default `587`.                  |
| `SMTP_USER`, `SMTP_PASSWORD` | If the mail server asks for them. Put a password with special characters in single quotes. |
| `SMTP_FROM`                  | Required with `SMTP_HOST`, for example `"WireLock <noreply@lock.example.com>"`.            |

If you switch it on later, accounts which exist already have to confirm their
address the next time they sign in. The code for that comes by mail.

A mail which could not be sent is in the log as `mail not sent`.

## Locked out

A forgotten **login password**. The user connects to the server in the extension
(when setting up WireLock choose **WireLock server** and enter the address; on a
device which was signed out, **Sign in**) and chooses **Forgot login password**.

- **With e-mail**, the user enters the address and chooses **Request code**. The
  code comes by mail and is entered with the new password.
- **Without e-mail**, or if the mail does not arrive, print a code and give it to
  the user:

    ```bash
    docker compose exec wirelock node dist/scripts/reset-password.js friend@example.com
    ```

    It prints, for example, `123456 (valid for 10 minutes)`. The user enters the
    e-mail address, these six digits and the new password twice, and chooses **Save
    and sign in**. If the server sends e-mail, the fields for that are behind **I
    already have a code**.

A code is good for three tries, and there is one per account. Anyone can use up
the tries, and with e-mail on, a request for a new code replaces yours. If a code
does not work, just make a new one.

A stranger can do this again and again, and use up the limits for an address (5
tries per minute, 5 mails per hour). As long as that goes on, the owner can
neither confirm the address nor reset the login password. Signing in with a confirmed address still works.
Look for the sender in the log and block it in your proxy.

A lost **authenticator app** without backup codes: switch two-factor sign-in off.
This also ends all sessions of the account.

```bash
docker compose exec wirelock node dist/scripts/reset-2fa.js friend@example.com
```

Make sure that it is really the owner of the account who asks.

Nobody, you included, can reset a **master password** or a recovery key.

## Backup

A backup is a dump of the database and a copy of `.env`. The dump can be made
while the server runs:

```bash
mkdir -p ~/wirelock-backup && chmod 700 ~/wirelock-backup
dump=~/wirelock-backup/wirelock-$(date +%F-%H%M%S).sql
docker compose exec -T mariadb sh -c 'mariadb-dump --single-transaction -uwirelock -p"$MARIADB_PASSWORD" wirelock' > "$dump"
cp .env ~/wirelock-backup/env
tail -n 1 "$dump"
```

The last line has to be `-- Dump completed on …`, else the dump is not complete.
Keep both on another machine, and private: the dump holds the e-mail addresses
and everything in [security-notes.md](security-notes.md), `.env` the secrets.

## Restore

On a new machine, make a folder with `docker-compose.prod.yml` as for the first start, in the
version which the saved `.env` names, and copy that `.env` into it. If it names `source`, get the source
in the version you had and [build it](#building-it-yourself) first instead. Its commands make a new `.env`,
so copy the saved one into the folder afterwards. To go back to an older
version of the server, first follow [Going back](#going-back).

**If there are organisations on the server, have an owner of each one ready before you run this.** The
last command starts the server, and from then on everybody who was removed since the backup has their
access again: [what the owners do then](#organisations-after-a-restore).

Then, on a new or the same machine:

```bash
dump=~/wirelock-backup/wirelock-2027-01-31-030000.sql
docker compose stop wirelock
docker compose up -d --wait mariadb
tail -n 1 "$dump" | grep 'Dump completed' &&
  docker compose exec -T mariadb sh -c 'mariadb -uwirelock -p"$MARIADB_PASSWORD" -e "DROP DATABASE wirelock; CREATE DATABASE wirelock"' &&
  docker compose exec -T mariadb sh -c 'mariadb -uwirelock -p"$MARIADB_PASSWORD" wirelock' < "$dump" &&
  docker compose run --rm wirelock node dist/scripts/after-restore.js &&
  docker compose up -d --wait
```

The last command is one chain: if the dump is not complete, nothing is deleted,
and if a step fails, the server does not start. Otherwise it deletes everything
the server has at that moment.

**Never leave out `after-restore`, and run it before the server starts.**
Otherwise a device can take the older data for what it knows already, and
devices keep different versions without anyone noticing. The script makes every
device compare everything with the server once, and ends all sessions, because
some of them may have been ended on purpose since. If it is interrupted, run it
again.

A restored server is as old as the backup:

- **Everyone has to sign in once more.** The devices ask for it and keep their
  vaults and what they have not sent yet.
- Accounts, login passwords and invitation codes are those of that day. Ask users who
  changed their login password since then to change it again. Withdraw codes once more
  that you have withdrawn since.
- **Two-factor sign-in is that of that day too.** Whoever switched it on since has it off
  again, and whoever has a new app or new backup codes needs the old ones.
- **What was deleted since then is back:** accounts, vaults and entries. Users
  have to delete it again.
- If someone has changed their **master password** or created a new **recovery
  key** since the backup, the server has the old one again. They should change the
  master password once more, on a device which knows the new one. That also brings
  back the newer recovery key, so the one they noted down stays valid. Before
  changing either, they should lock WireLock and unlock it once with the current
  master password.
- **Organisations are those of that day as well**, see below.

### Organisations after a restore

Everything that was taken away since the backup is back **in the moment the server starts**: people who
were removed, with their role and access; a [provisioner](provisioner.md) that was removed, and with
it a key file that may have leaked; access to vaults; withdrawn invitations; and
[recovery](organisations.md#when-somebody-has-lost-master-password-and-recovery-key), if it was
switched off, with its open requests. The keys are the older ones, which these people may still know.

So agree with an owner of each organisation on a time, and start the server only when they are ready.
Tell the owner by phone or in person that you have restored a backup and from which day: WireLock asks
about it, and the server itself could claim anything. The owner uses the device on which they
worked with the organisation last, because it remembers what was changed since. The order counts.

**The owner, at once.** Sign in again. Steps 1 to 3 work although vaults are still closed.

1. **Remove the provisioner** under **Organisation → Settings**. Do it also if it was never used, or if
   you want to keep it: it refuses the older keys, and step 9 sets up a new one. _Done when_
   "not set up" stands there. Its service then ends with [exit code 3](provisioner.md#what-it-says).
2. **Withdraw invitations, then remove people** under **Members**. Put roles and teams
   right as well. _Done when_ the list has only people who belong there, and "Open invitations" only
   those you want.
3. **Switch recovery off** in the settings, if it was off before. The same goes for "Admins see all vaults
   of the organisation". If recovery stays on, decline open requests which nobody can explain: one
   that was declined or withdrawn since the backup is open again. _Done when_ the settings are as
   before the restore, and no request is open that you do not know.
4. **Accept your own key, that of the organisation and those of the vaults** under **Check keys**.
   Leave other people for step 6. Nobody shows the older keys any more, so there is nothing to
   compare them with: accept them only because you know about the backup. Step 7 replaces them.
   _Done when_ the vaults open again.
5. **Take access to single vaults away again**, under **Vaults → Sharing**. It works only now, because a
   closed vault has no menu. _Done when_ the list under "Sharing" is right for each vault.

**Then the others**, one after the other, best by phone. Other owners and admins first.

6. The member signs in, opens **Check keys** and accepts **only their own key**, if WireLock asks about
   it. Then they read out their fingerprint under **Organisation**. The owner compares it with "The
   server names now" for this person, and accepts it if it matches. _Done when_ the owner's
   **Check keys** asks nothing about anybody. Whoever cannot be reached holds up step 7 for the vaults
   and teams they are in. If that takes too long, remove them for now and invite them again later.
7. **The keys are renewed** by themselves. The owner leaves WireLock open. _Done when_ every vault under
   **Vaults** is "current" and not "being renewed". Only now do the older keys open nothing new any more.
8. The member reloads WireLock, so that it knows the renewed keys, and compares what **Check keys** still
   asks, such as the keys of the owner and the organisation: the owner reads both out from
   **Organisation**. For a vault, the owner confirms that it was restored. A point
   without a button goes away once the others are settled. _Done when_ nothing is asked any more and
   the shared vaults open.
9. **People who joined or got access since the backup** need a new invitation, or the vault shared again.
   Set up a new provisioner if you want one, with a new key file.

What somebody read, or a leaked key file fetched, between the start of the server and steps 1 to 5 stays
known. Whoever does not accept a key keeps the vaults closed, and loses nothing.

If a device says that its entries do not match the vault on the server, the access of this person was
restored by an admin since the backup. They make an encrypted backup on this device, as signing out deletes
the entries there. Then they sign out, sign in again, and ask for the access once more.

With WireCloud, members, roles and teams follow at the next sign-in or the daily comparison, so change them
there. The provisioner, the settings, access to single vaults and the keys do not: all other steps
count there too.

## If the server is gone for good

Every device still has its copy, and it opens without the server. In WireLock,
[make an encrypted backup](../README.md#features) under _Import and export_, sign
out of the server in the settings, set up a new vault and restore the backup.
Do this on one device after the other: each may have changes which were never
sent.

## Updates

Make a [backup](#backup) first and read what has changed in the
[list of releases](https://github.com/WireCore/WireLock/releases). Then, with the new version in
place of `X.Y.Z`:

```bash
version=X.Y.Z
curl -fsSLO "https://raw.githubusercontent.com/WireCore/WireLock/$version/docker-compose.prod.yml"
sed -i "s/^WIRELOCK_VERSION=.*/WIRELOCK_VERSION=$version/" .env
docker compose pull
docker compose up -d --wait
```

If you have changed `docker-compose.prod.yml`, the second command overwrites that: change the new
file in the same way. Run the last two commands from time to time even if there is no new
version: they also fetch security fixes of MariaDB. Those of Node and Debian come with a new
version of WireLock.

The server brings the database up to date when it starts, and does not start if
that fails. A [provisioner](provisioner.md#update) is updated after the server.

### Going back

An older version is not made for a database which a newer one has changed. The only way
back is the backup made before the update. Run the commands above with the older version, but
**without the last one**, which would start the server. Go on only if they have ended without an
error, and `.env` names the older version. Then [restore](#restore) the backup. Otherwise Docker
would start the newer server again, which changes the restored database at once.

## Building it yourself

Instead of using the images of WireCore, you can build the server from the source. This needs `git`,
the buildx plugin of Docker (`docker buildx version` shows it) and about 1 GB more disk space:

```bash
git clone https://github.com/WireCore/WireLock.git && cd WireLock
git checkout X.Y.Z
docker build --pull -t wirecore/wirelock:source -f .docker/prod/Dockerfile .
cp .env.example .env && chmod 600 .env
```

Set `WIRELOCK_VERSION=source` in `.env`. No release has this tag, so Docker never takes your image for
one of ours, or ours for yours. Everything else is as described under [First start](#first-start), and
the top folder of the clone is the one for all commands on this page.

To update, make a [backup](#backup), then:

```bash
git fetch && git checkout X.Y.Z
docker build --pull -t wirecore/wirelock:source -f .docker/prod/Dockerfile .
docker compose pull mariadb
docker compose up -d --wait
```

To go back, run the first two of these commands with the older version, and go on only if the build has
ended without an error. Then [restore](#restore) the backup.

## Scripts

They run in the container of the server:

| Command                                                                     | What it does                                                          |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `docker compose exec wirelock node dist/scripts/reset-password.js <e-mail>` | Prints a code which resets the login password.                        |
| `docker compose exec wirelock node dist/scripts/reset-2fa.js <e-mail>`      | Switches two-factor sign-in off and ends all sessions of the account. |
| `docker compose run --rm wirelock node dist/scripts/after-restore.js`       | Mandatory after every [restore](#restore), before the server starts.  |

There is no command yet which lists or deletes accounts.

Deleted entries and vaults leave a small row without content, for the devices which
do not know of it yet. These rows stay and count towards no limit, so somebody
who creates and deletes a lot makes the database grow beyond the 50,000 entries
of an account.

## Is it running?

`GET /health` answers 200 `{"status":"ok"}` while the server reaches its
database, else 503. If the database accepts a connection but does not answer, so
does `/health`: give your monitoring a timeout of 5 seconds. The container checks
itself like this every 30 seconds, and `docker compose ps` shows the result.
Docker does not restart a container because it is unhealthy.

One server process is enough for a small server. Several on one database work:
the database decides who writes first, and only one of them migrates at a time.
But every process counts for itself:

- the limits of requests per address and per account, so with two processes twice
  as many get through,
- how many writing requests wait (30 per account) and run at once (5),
- its connections to the database, up to 10.
