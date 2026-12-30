# Sharing vaults in an organisation

For owners and admins of an organisation, and for everybody who shares a vault. It needs a WireLock
server. If you run that yourself, read [self-hosting.md](self-hosting.md) too. If your server signs
people in through WireCloud, companies, members and teams come from there:
[wirecloud.md](wirecloud.md) says what is different.

An organisation has members, teams and vaults of its own. **Private vaults stay private**: nobody in
the organisation can open them, whatever their role is.

## Who may do what

| Role   | May                                                                                       |
| ------ | ----------------------------------------------------------------------------------------- |
| Member | create vaults, use what is shared with them, share the vaults they manage                 |
| Admin  | also invite and remove people, manage teams and settings, read the log and restore access |
| Owner  | also make somebody an owner, change or remove owners, and delete the organisation         |

In each vault, a person or a team has one of three rights:

| Right  | May                                                                                        |
| ------ | ------------------------------------------------------------------------------------------ |
| Read   | look at it                                                                                 |
| Edit   | also create and change entries, move them to the trash and restore them                    |
| Manage | also delete for good, rename and delete the vault, share it and take the access away again |

**Owners and admins see all vaults of the organisation** and manage them. This is how a new
organisation starts. You can switch it off under **Organisation → Settings**. Then they keep only what
is shared with themselves or their teams, at once. What they have read before stays known to them.
Access can then no longer be restored, and there is no provisioner any more. It cannot be switched
off while a vault would have nobody left who manages it: WireLock names those vaults.

## Set it up

1. **Create the organisation** in the settings of WireLock. The admin of the server can do that, or
   everybody if the server is open for sign-ups. You are the owner.
2. **Invite people** under **Members**. You get a code for one e-mail address. It works once and for
   14 days, and WireLock shows it only then. Send it together with the address of the server. The
   person enters it at the first start, or later in the settings.
3. **Make a second person an admin and compare their key**, see [below](#compare-fingerprints).
   Otherwise you alone have the key of the organisation. If you lose your access then, everything
   goes that only you could open.
4. **Create teams**, if you share with groups. Whoever joins a team sees all entries in its vaults,
   also the older ones.
5. **Create vaults and share them** with people or teams.

### When does a new person see something?

Keys are passed on by the devices of people, not by the server. So somebody has to have WireLock open:

| What for                    | Who has to open WireLock                                               | Compare first? |
| --------------------------- | ---------------------------------------------------------------------- | -------------- |
| the vaults of a team        | somebody of the team or an admin, or the [provisioner](provisioner.md) | no, see below  |
| a vault shared with them    | nobody: whoever shares it gives the key at once                        | no             |
| the key of the organisation | an owner or admin who has it                                           | yes            |

**Nobody is asked before a new member of a team gets its key, and the server says who is in the
team.** So a server in the wrong hands can [invent a member](security-notes.md#keys-of-teams) and read
the vaults of that team. Share what must not depend on that with single people whose fingerprint
you have compared.

If somebody in a team still does not see its vaults although others have opened WireLock, the key they
got may be of no use. Take them out of the team and add them again: then they get it anew.

You can share with a person only once they have opened WireLock after joining. In our
test, one open device gave the key of a team to 169 people in 13 seconds.

## Compare fingerprints

WireLock gets the public keys of the others from the server. A server in the wrong hands could name a
key of its own. A **fingerprint** shows that: the same 32 characters on both sides mean the same key.

- Your own fingerprint is under **Organisation** and under **Check keys**.
- Have the other one read out to you **by phone or in person**, never through the server or a message
  that came with the request.
- Compare it when WireLock asks: before somebody gets the key of the organisation, before something is
  encrypted for the organisation, and when a key is suddenly another one.
- Compare it before you share something important, even though WireLock does not insist.

Only who compares is protected. What a server could do otherwise is in
[security-notes.md](security-notes.md#keys-of-other-people).

**Check keys** in WireLock lists what it cannot decide by itself. If you do not know what to answer,
leave it: nothing is lost, only the vault or person in question waits.

## When somebody leaves

Remove the person under **Members**, or take away the access to one vault under **Sharing**. In a
server with WireCloud, do it [there](wirecloud.md#what-a-change-in-wirecloud-does).

1. **At once** the person reaches nothing any more on the server, and their device drops the vaults
   at its next sync. A device that does not sync any more keeps its copy. With WireCloud that is the
   usual case, as the sign-in ends too.
2. **All open invitations are withdrawn** if it was an owner or admin, who may have seen the codes. Invite
   those people again. An access for the [provisioner](provisioner.md) that nobody has used yet ends too.
3. **The keys are renewed** by themselves, as soon as somebody who may do that has WireLock open: owners
   and admins for the organisation and the teams, whoever manages a vault for the vault. Until then, a
   person who has kept an old key could read new entries too, if they also get at the stored data.
4. **Set up the provisioner again** if there is one and the person could get at its machine or its
   [key file](provisioner.md#the-key-file): remove it and set up a new one. Otherwise it gets the new
   keys too, and so does whoever has a copy of the file.
5. **Change what the person could know.** What somebody has read stays known. WireLock lists the
   entries of these vaults that have not changed since: change the passwords and secret links in them
   at the service itself, then in WireLock. Mark what is done. **Done for everyone** ends the list for
   all who manage the vault.

About that list:

- The marks stay on your device. Another device of yours, and other people, do not see them.
- It is as exact as the times of the server. What was deleted for good or changed since is missing.
- It stays away if the person has given up their keys before leaving, for example by a reset. Then
  go through the vaults without it.
- If WireLock says that the server names somebody again from whom you have taken a vault away, take the
  access away once more. **Only the device on which you took it away can notice that.**

**One bad key does not stop the others.** Somebody can have left something that WireLock cannot use, by
mistake or on purpose:

- **A vault is closed.** It was encrypted for the organisation or a team with a key that does not open
  it, and nobody else manages it. All other keys are renewed. Owners and admins see it as closed under
  **Organisation → Vaults**, and WireLock says so under **Check keys**. Nobody in the organisation who
  manages it can open it, and WireLock cannot bring its contents back. If somebody still has access of their
  own, WireLock names them before you delete the vault: ask them first what they need from it. The
  button to delete it only appears after the key of the organisation has been renewed the next time.
- **A vault or the key of a team comes from somebody WireLock does not know**, because they joined and
  left before your device had seen them. Then WireLock asks under **Check keys**, and **until you answer,
  the keys that depend on it are not renewed**, not even that of the organisation. Ask who made it. If you accept
  it, it opens and gets a new key. If you do not want the vault, delete it in the list of vaults.
- **A vault has a key that does not fit.** WireLock says so in the list of vaults, and whoever manages it can
  delete it there. Ask the others first: perhaps it opens for them.
- **A person has a key to which nothing can be encrypted.** WireLock names them, and nobody can share with
  them or renew keys that they should receive. Either they renew their key, or you remove them.
- **Nobody holds the key of a team any more.** An owner or admin chooses **Replace** in the list of teams.

**Before you go yourself**, give somebody else the right **Manage** for the vaults that only you
manage, and see that another admin has the key of the organisation. WireLock names the vaults and
refuses to leave some of them without anybody. But it cannot refuse a **reset**: if you
delete all your data as the only one who manages a vault, nobody can manage it any more, and if only you
could open it, it is lost.

## When somebody has lost master password and recovery key

Under **Organisation → Settings**, owners and admins can allow that **admins can restore access**. It is
off at first. Each member has to compare the key of the organisation once for it, and it only helps those
who did so before they lost their access.

If WireLock is still unlocked somewhere or a passkey opens it, nobody has to help: see
[Locked out](../README.md#locked-out) first.

1. On the lock screen, the person chooses **Use recovery key**, then **I no longer have the recovery key
   either**, a new master password, and whom to ask.
2. An owner or admin finds the request under **Members**, calls the person on a known number, compares the
   fingerprint and releases the access. A request is valid for 7 days.
3. The person has the vaults of the organisation again. **Private vaults stay locked** until they find the
   old master password or recovery key.

Think before you switch it on:

- Everybody who has the key of the organisation can then read what is shared with any member, and pass on
  keys in their name.
- **An admin together with somebody who knows the login of a member can take over their whole account and
  delete their private vaults.** Nobody can read private vaults.

[format.md](format.md#what-recovery-gives-the-holders-of-an-org-key) has the details.

If nobody can help, remove the person and invite them again. What is shared with a team or with the
organisation then opens again, the rest has to be shared anew.

## Good to know

- **Leaving a vault:** you can give up your own access only if you manage it. Otherwise ask somebody
  who does.
- **Moving entries out** of a shared vault needs **Manage**. From a vault you may only read, WireLock
  offers no way to copy them.
- **An encrypted backup has your private vaults only.** Shared vaults stay on the server, and its
  operator makes the [backup](self-hosting.md#backup) of them.
- **The default folder for quick save** can be in a shared vault. Then everybody there sees what you
  save. Without the right to edit it any more, WireLock asks for another place.
- **Offline changes** wait on your device. If you lose the access meanwhile, they are not sent. WireLock
  tells you, and they are sent if the access comes back.
- **The log** under **Organisation** says for 90 days who did what: members, roles, teams, keys, vaults and
  entries, with their ids. Only owners and admins can read it. It does not say who has read something.

## How large it can be

| What                                  | Limit  |
| ------------------------------------- | ------ |
| Members                               | 500    |
| Teams                                 | 200    |
| Vaults                                | 200    |
| Entries in all vaults, trash included | 50,000 |
| Open invitations                      | 500    |

These are limits of the server; a plan of WireCloud can allow [fewer vaults](wirecloud.md#limits-of-a-plan).

Two things get slow before that. We measured them on a computer with 6 CPUs, with the server on the same
machine:

- **Many entries in one vault.** With 5,000 entries, new keys for a vault took 1.4 seconds. With 50,000 they
  took 13 seconds, and the device went on working for about 26 seconds afterwards. All that time, WireLock
  stood still for up to 0.4 seconds at a time. Opening it afterwards took 16 seconds. Measured on 2026-12-29
  in Chromium on an Intel Core i5-8600T. Our advice, not measured: several vaults with up to 10,000 entries
  each.
- **A slow upload.** New keys for a vault are sent in one piece, which may take 2 minutes. For 50,000
  entries that needs about 0.45 Mbit/s. Below that, somebody with a better connection has to have WireLock
  open.

Many vaults cost little: with 200 vaults and 5,000 entries, a new device was ready after 4 seconds, and a sync
without changes took less than 0.1 seconds.
