import { describe, expect, it } from 'vitest';
import {
	fingerprint,
	hashOrgKey,
	hashVaultKey,
	importUserKey,
	isUsable,
	openAccess,
	openAccount,
	openBackup,
	openItem,
	openLineage,
	openMembershipKey,
	openOrgKey,
	openPending,
	openPins,
	openProof,
	openRecovery,
	openReleased,
	openTeamKey,
	openVault,
	openVaultKey,
	openVaultName,
	openVouch,
	parseBackup,
	proofTag,
	provisionerTag,
	readAccess,
} from '../src/index.ts';
import { fromBase64Url, fromUtf8, toBase64Url } from '../src/bytes.ts';
import {
	importAesKey,
	open,
	openWith,
	sealTo,
	x25519,
} from '../src/envelope.ts';
import { argon2 } from '../src/kdf.ts';
import vectors from './vectors/vectors.json' with { type: 'json' };

const { account, vault, items, backup, kdf, symmetric, asymmetric, proof } =
	vectors;
const { org, provisioner, recovered, shared } = vectors;
const pair = (key: { privateKey: string; publicKey: string }) =>
	importUserKey(key.privateKey, key.publicKey);
const userKey = () =>
	importUserKey(account.privateKey, account.record.publicKey);

describe('vectors', () => {
	it('derives the Argon2id key', async () => {
		const key = await argon2(
			kdf.password,
			fromBase64Url(kdf.salt),
			kdf.params
		);
		expect(toBase64Url(key)).toBe(kdf.key);
	});

	it('opens the symmetric envelope', async () => {
		const key = await importAesKey(fromBase64Url(symmetric.key));
		const plaintext = await open(
			key,
			symmetric.envelope,
			fromBase64Url(symmetric.aad)
		);
		expect(fromUtf8(plaintext)).toBe(symmetric.plaintext);
	});

	it('opens the envelope from another sender', async () => {
		const plaintext = await openWith(
			await importUserKey(asymmetric.privateKey, asymmetric.publicKey),
			asymmetric.senderPublicKey,
			asymmetric.envelope,
			fromBase64Url(asymmetric.aad)
		);
		expect(fromUtf8(plaintext)).toBe(asymmetric.plaintext);
	});

	it.each(['password', 'recovery'] as const)(
		'opens the account with the %s',
		async (kind) => {
			const secret =
				kind === 'password' ? account.password : account.recoveryKey;
			const opened = await openAccount(
				account.id,
				account.record,
				kind,
				secret
			);
			expect(opened?.publicKey).toBe(account.record.publicKey);
		}
	);

	it('opens the pending recovery key, the vault and every item', async () => {
		const user = await userKey();
		expect(await openPending(account.id, account.record, user)).toBe(
			account.recoveryKey
		);
		const { name, key } = await openVault(vault.id, vault.record, user);
		expect(name).toBe(vault.name);
		expect(items.map((i) => i.content.type)).toEqual([
			'folder',
			'bookmark',
			'note',
			'tag',
		]);
		for (const item of items) {
			expect(await openItem(item.id, item.record, key)).toEqual(
				item.content
			);
		}
	});

	it('opens the backup', async () => {
		const file = parseBackup(JSON.stringify(backup.file));
		expect(file).toEqual(backup.file);
		expect(await openBackup(file, backup.password)).toEqual(backup.content);
	});

	it('answers the proof of possession', async () => {
		const tag = await proofTag(
			await userKey(),
			proof.serverPublicKey,
			proof.nonce
		);
		expect(tag).toBe(proof.tag);
	});

	it('opens the account after a recovery', async () => {
		const record = recovered.record;
		for (const [kind, secret] of [
			['password', account.password],
			['recovery', account.recoveryKey],
		] as const) {
			const opened = await openAccount(
				account.id,
				record,
				kind,
				secret,
				2
			);
			expect(opened?.publicKey).toBe(record.publicKey);
		}
		const user = await pair({ ...recovered, publicKey: record.publicKey });
		expect(await openPending(account.id, record, user, 2)).toBe(
			account.recoveryKey
		);
	});

	it('opens every key of an organisation', async () => {
		const { orgId, userId, memberId, teamId } = org;
		const [membership, orgKey, newUser] = await Promise.all(
			[org.membership, org.org, org.newUser].map(pair)
		);
		const sender = org.admin.publicKey;
		const team = org.team.publicKey;
		const { keyId, member, org: toOrg } = org.teamKey;
		const opened = await Promise.all([
			openMembershipKey(
				userId,
				orgId,
				org.membershipRecord,
				await userKey()
			),
			openOrgKey(
				orgId,
				org.orgKey.keyId,
				memberId,
				org.orgKey.wrap,
				membership!,
				sender,
				org.org.publicKey
			),
			openTeamKey(
				teamId,
				keyId,
				{ type: 'member', id: memberId },
				member,
				membership!,
				sender,
				team
			),
			openTeamKey(
				teamId,
				keyId,
				{ type: 'org', id: orgId },
				toOrg,
				orgKey!,
				sender,
				team
			),
			openRecovery(
				orgId,
				3,
				memberId,
				2,
				org.recovery,
				orgKey!,
				org.membership.publicKey
			),
			openReleased(
				userId,
				orgId,
				2,
				org.release,
				newUser!,
				org.org.publicKey,
				org.membership.publicKey
			),
		]);
		// Each one has checked that its private key belongs to it
		expect(opened.map((key) => key.publicKey)).toEqual([
			org.membership.publicKey,
			org.org.publicKey,
			team,
			team,
			org.membership.publicKey,
			org.membership.publicKey,
		]);
	});

	it('opens the vouch, the pins and the fingerprint', async () => {
		const { orgId, userId, memberId, adminId } = org;
		expect(
			await openVouch(
				orgId,
				memberId,
				3,
				org.vouch,
				org.membership.publicKey,
				{ memberId: adminId, key: await pair(org.admin) }
			)
		).toBe(org.newMembership.publicKey);
		expect(
			await openPins(
				userId,
				orgId,
				org.sealedPins,
				await pair(org.membership)
			)
		).toEqual(org.pins);
		expect(await fingerprint(org.membership.publicKey)).toBe(
			org.fingerprint
		);
	});

	it('reads the access of a provisioner and makes its tag', async () => {
		const { access, text, tag, sealedSecret } = provisioner;
		expect(await readAccess(text)).toEqual(access);
		const { orgId, memberId, secret } = access;
		expect(await hashOrgKey(orgId, org.org.publicKey)).toBe(
			access.orgKeyHash
		);
		const { publicKey } = org.membership;
		expect(await provisionerTag(secret, orgId, memberId, publicKey)).toBe(
			tag
		);
		expect(
			await openAccess(orgId, memberId, sealedSecret, await userKey())
		).toBe(secret);
	});

	it('opens a shared vault with a later key', async () => {
		const { id, version, item } = shared;
		const { key, raw } = await openVaultKey(
			id,
			{ from: org.admin.publicKey, key: shared.key, version },
			await pair(org.membership)
		);
		expect(toBase64Url(raw)).toBe(shared.raw);
		expect(await openVaultName(id, version, key, shared.sealedName)).toBe(
			shared.name
		);
		expect(await openItem(item.id, item.record, key, version)).toEqual(
			item.content
		);
		const { memberId, teamId } = org;
		const { member, team } = shared.proofs;
		const toMember = { type: 'member', id: memberId } as const;
		expect(await openProof(id, version, key, toMember, member)).toBe(
			org.membership.publicKey
		);
		const toTeam = { type: 'team', id: teamId } as const;
		expect(await openProof(id, version, key, toTeam, team)).toBe('');
	});

	it('follows the lineage of a shared vault', async () => {
		const { id, version, lineage } = shared;
		const before = fromBase64Url(shared.before);
		expect(await hashVaultKey(id, 1, before)).toBe(lineage[1]);
		const raw = fromBase64Url(shared.raw);
		expect(await hashVaultKey(id, version, raw)).toBe(shared.hash);
		const key = await importAesKey(raw);
		expect(
			await openLineage(id, version, key, shared.sealedLineage)
		).toEqual(lineage);
	});

	it('knows every public key to which nothing can be sealed', async () => {
		const { lowOrder } = vectors;
		expect(lowOrder).toHaveLength(14);
		expect(new Set(lowOrder).size).toBe(14);
		const own = await userKey();
		const data = new Uint8Array(1);
		for (const publicKey of lowOrder) {
			expect(isUsable(publicKey)).toBe(false);
			const raw = fromBase64Url(publicKey);
			await expect(x25519(own.privateKey, raw)).rejects.toThrow('key');
			await expect(sealTo(own, publicKey, data, data)).rejects.toThrow(
				'key'
			);
		}
		// Those beside them, and the other spellings of small numbers
		for (const [first, rest, last] of [
			[2, 0, 0],
			[0xeb, 0xff, 0x7f],
			[0xef, 0xff, 0x7f],
			[0xff, 0xff, 0xff],
		] as const) {
			const raw = new Uint8Array(32).fill(rest);
			raw[0] = first;
			raw[31] = last;
			expect(isUsable(toBase64Url(raw))).toBe(true);
			await x25519(own.privateKey, raw);
		}
		expect(isUsable(own.publicKey)).toBe(true);
	});
});
