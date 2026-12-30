# Running a provisioner

New members of a team need the key of the team before they can open its vaults. Normally the
device of another member or of an admin gives it to them, as soon as WireLock is open there. A
provisioner is a small service that does this at any time, also when nobody is online.

It gives **keys of teams, and nothing else**. The key of the organisation, recovered access, new
vaults and new keys after somebody has left still need a person. An organisation has one
provisioner at most. It works on servers with accounts of their own and on those with
[WireCloud](wirecloud.md).

## What you trust it with

- **It can open every vault of the organisation.** It holds the key of the organisation, as every
  owner and admin does. Run it only on a machine you trust as much as their devices, better not on
  the one with the WireLock server: whoever controls both can read everything in the organisation.
- It never reaches private vaults. It asks the server for no vault, entry, e-mail address or log,
  and the server refuses them all to it.
- **Who is in a team is what the server says.** If somebody who controls the server invents a
  member and puts them into a team, the provisioner gives them the key of the team, also at night.
  They can read its vaults then. The devices of the members do the same, but only while they are
  open.
- **The key of a new team, or a new key of a team, can come from the server itself.** The provisioner
  cannot check who has made it. If somebody who controls the server replaces a key in this way, they
  can read what is saved with it from then on, but nothing from before.
- It remembers the public key of every member and every team it has seen. It gives nothing to a
  member whose key is another one by then, and passes on no other key for a team than before, unless
  the team has got a new one since. That needs an owner or admin.

## Set it up

You need an owner or admin who has compared the key of the organisation, and the rule "Admins see
all vaults of the organisation" has to be on.

1. In WireLock, open **Organisation → Settings → Hand out keys without an admin** and choose **Set
   up**. Copy the access. It is shown once, works once and is valid for 24 hours. Whoever gets hold
   of it before you use it can take the place of the provisioner: do not send it over chat or
   e-mail. Unused, it also ends when an owner or admin removes it, switches off "Admins see all vaults
   of the organisation", leaves, rests or becomes a member, and when the key of the organisation is
   renewed. Then make a new one.
2. On the machine for the provisioner, use the access. The command asks for it and does not show
   what you paste.
3. Note the fingerprint it prints. Other owners and admins are asked to compare it.
4. Start the service.
5. Open WireLock on the device from step 1. It recognises the provisioner by the access and gives
   it the key of the organisation.

**If `init` says that the access does not work** and you have not used it yourself, somebody else may
have used it. Remove the provisioner in WireLock at once, if there is one, before it gets the key of the
organisation. Then **Organisation → Log**, with the event **Keys**, tells what has happened since you made
the access:

- "Used the access and was set up": somebody has used it. Find out who had the access.
- "Removed the provisioner or its access", other than by you just now, or "Key of the organisation
  renewed": it ended unused, as described in step 1: it was removed by hand or with the rule "Admins
  see all vaults of the organisation", an owner or admin has gone, or the key was renewed.
- Another "Created an access for a provisioner": it was replaced by a newer one.
- None of these: it is older than 24 hours, or `--server` names another server.

The log comes from the server and proves nothing against whoever controls that.

**If `init` says that it is not known whether the setup has worked,** it keeps the key file. Start the
service with it. If that ends with code 3, the setup has not worked: remove the provisioner in
WireLock, delete the key file and the list beside it, and begin again.

The settings show whether the provisioner waits for its start or for the key, and when it was last
seen.

### With Docker

The image is `wirecore/wirelock-cli` on Docker Hub, and the same one is
`ghcr.io/wirecore/wirelock-cli`.

Better not on the machine of the WireLock server: whoever controls both can read everything in the
organisation. The commands for another machine come after these. On the machine of the server, set up as in
[self-hosting.md](self-hosting.md), the Compose file has the service already, switched off by a
profile. It runs in the version of the server:

```bash
docker compose run --rm provisioner \
  provision init --server https://lock.example.com --key-file /data/provisioner.json
docker compose --profile provisioner up -d provisioner
docker compose logs provisioner
```

On another machine, with the version of the server in place of `X.Y.Z`:

```bash
version=X.Y.Z
docker volume create wirelock-provisioner
docker run --rm -it -v wirelock-provisioner:/data "wirecore/wirelock-cli:$version" \
  provision init --server https://lock.example.com --key-file /data/provisioner.json
docker run -d --name wirelock-provisioner --restart unless-stopped \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  -v wirelock-provisioner:/data "wirecore/wirelock-cli:$version"
```

The container runs as the user `node`, writes only to `/data` and opens no port. It has to reach
the server under its public `https` address. `http` works for `localhost` only.

To build the image yourself, get the source as in
[self-hosting.md](self-hosting.md#building-it-yourself) and run this in its top folder.
It needs the buildx plugin of Docker. The version is `source` then, in `.env` as well as in the
commands above:

```bash
docker build --pull -t wirecore/wirelock-cli:source -f apps/cli/Dockerfile .
```

### With a certificate of your own CA

If the certificate of the server comes from a CA of your own, as with `tls internal` in
[self-hosting.md](self-hosting.md#reverse-proxy-with-tls), give the provisioner the certificate of that CA. Put a
copy of it as `root.crt` into the folder you run the commands in, and let every user read it: the
container does not run as root.

```bash
chmod 644 root.crt
```

With the Compose file, write this into `provisioner-ca.yml` beside it:

```yaml
services:
    provisioner:
        environment:
            NODE_EXTRA_CA_CERTS: /ca.crt
        volumes:
            - ./root.crt:/ca.crt:ro
```

and name both files in `.env`, before you run the commands above. Without the certificate, `init` only
says that it is not known whether the setup has worked:

```bash
COMPOSE_FILE=docker-compose.prod.yml:provisioner-ca.yml
```

With `docker run`, add this to both commands, before the name of the image:

```bash
-v "$PWD/root.crt:/ca.crt:ro" -e NODE_EXTRA_CA_CERTS=/ca.crt
```

Without Docker, set `NODE_EXTRA_CA_CERTS` to the path of the file. The container has to find the name
of the server too, and may not see the hosts file of its machine. Then add `extra_hosts` to the
service, or `--add-host` to `docker run`.

### Without Docker

With Node 26 and the source of this repository:

```bash
npm ci --omit=dev --ignore-scripts -w @wirelock/cli
node apps/cli/src/main.ts provision init --server https://lock.example.com --key-file provisioner.json
node apps/cli/src/main.ts provision --key-file provisioner.json
```

`--interval <seconds>` says how often it asks the server, 10 by default. After an error it waits
longer each time, up to five minutes.

## The key file

`provisioner.json` holds the private key of the provisioner and its token for the server.
`provisioner.json.pins` beside it is the list of public keys it has seen. Both can be read by their
owner only, and the service does not start if others can read them.

**Do not back them up.** A copy is as good as the original, and a provisioner is quickly set up
again. If the files are lost or damaged, remove the provisioner in WireLock and set up a new one.

**If somebody else may have had the key file,** remove the provisioner in WireLock at once. Until then
they can open what it can open. Removing it ends its sessions, and the key of the organisation and
those of its teams and vaults are renewed as soon as an owner or admin has WireLock open. What was
read before stays known: change what matters.

## Update

[Update the server](self-hosting.md#updates) first. The key file stays. On the machine of the server:

```bash
docker compose --profile provisioner pull provisioner
docker compose --profile provisioner up -d provisioner
```

On another machine, remove the container with `docker rm -f wirelock-provisioner` and run the last
command of the [setup](#with-docker) again, with the new version. If you build the image yourself, build it
again instead of the `pull`.

## Remove

Choose **Remove** in the same settings. Switching off "Admins see all vaults of the organisation"
removes it too. The service then ends by itself with code 3. Afterwards stop its container, as Docker
would keep starting it again, and delete its files:

```bash
docker compose --profile provisioner rm -sf provisioner
docker volume rm wirelock-server_provisioner-data
```

On another machine, set up with `docker run`:

```bash
docker rm -f wirelock-provisioner
docker volume rm wirelock-provisioner
```

Without Docker, delete the key file and the list beside it:

```bash
rm provisioner.json provisioner.json.pins
```

## What it says

It writes one line per event, with ids but without keys, names or addresses.

| Line                                                          | What to do                                                                                                     |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `Waiting for the key of the organisation`                     | Open WireLock on the device which has made the access.                                                         |
| `Ready`                                                       | Nothing.                                                                                                       |
| `Gave member … the key of team …`                             | Nothing. If you do not expect it, ask who has been added to the team.                                          |
| `Refused: member … has another key than before`               | An owner or admin compares the key in WireLock.                                                                |
| `Refused: the server names another key for team …`            | Ask who runs the server, and see [below](#it-refuses-the-key-of-a-team).                                       |
| `Not given: …`                                                | The server does not take a key. It is tried again. If new members keep waiting, look at the log of the server. |
| `The key of the organisation is not stored again`             | It works on with the one it has. It is tried again.                                                            |
| `Not read: who vouches for the new keys of others`            | It is tried again. Until then, a member with a renewed key gets nothing.                                       |
| `Waiting: the organisation is suspended`                      | Nothing here. It goes on when WireCloud no longer suspends the organisation.                                   |
| `Refused: the key of team … does not open`                    | New members of this team get nothing from it, the other teams go on. Ask who runs the server.                  |
| `Refused: the key of the organisation does not open`          | Ask who runs the server. Remove the provisioner and set up a new one once this is settled.                     |
| `Not cleared up`                                              | Nobody waits for it. It is tried again.                                                                        |
| `Refused: the server names a key of the organisation which …` | Ask who runs the server. Remove the provisioner and set up a new one once this is settled.                     |
| `Next try in … seconds`                                       | The server does not answer or refuses for now. If it stays so, look at the log of the server.                  |

| Exit code | Meaning                                                     |
| --------- | ----------------------------------------------------------- |
| 0         | It was stopped.                                             |
| 1         | A wrong command or access, or an unexpected error.          |
| 2         | The key file is missing, damaged, or can be read by others. |
| 3         | The organisation has removed the provisioner.               |

### It refuses the key of a team

The provisioner remembers the key of each team with its number. If the server names another key with
the same or a lower number, new members of this team get nothing from the provisioner until the
server names the remembered key again, or one with a higher number. The other teams go on.

This happens when somebody at the server exchanges a key, and also after an **old backup of the
server** was restored. Find out which one it was. Then remove the provisioner in WireLock, delete
its key file and the list beside it, and set up a new one: it begins with the keys of today. Until
then the devices of the members and admins give the key to new members, as without a provisioner.
