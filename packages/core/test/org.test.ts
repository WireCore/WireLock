import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
	createAccount,
	createMembershipKey,
	createOrgKey,
	createSharedVault,
	createTeamKey,
	exportUserKey,
	fingerprint,
	openAccount,
	openItem,
	openMembershipKey,
	openOrgKey,
	openPending,
	openPins,
	openProof,
	openRecovery,
	openReleased,
	openTeamKey,
	openVaultKey,
	openVaultName,
	openVouch,
	proveGrant,
	releaseMembershipKey,
	rewrapItemKey,
	sealItem,
	sealPins,
	sealVaultName,
	vouch,
	withNewRecoveryKey,
	withPassword,
	wrapMembershipKey,
	wrapOrgKey,
	wrapRecovery,
	wrapTeamKey,
	wrapVaultKey,
	type ItemContent,
	type KeyPair,
} from '../src/index.ts';
import { aad } from '../src/aad.ts';
import { fromBase64Url, utf8 } from '../src/bytes.ts';
import { seal, sealTo } from '../src/envelope.ts';

// Argon2id is not what is tested here
vi.mock('hash-wasm', async () => {
	const { createHash } = await import('node:crypto');
	return {
		argon2id: ({ password, salt }: Record<string, string | Uint8Array>) =>
			Promise.resolve(
				new Uint8Array(
					createHash('sha256')
						.update(password!)
						.update(salt!)
						.digest()
				)
			),
	};
});

const ORG = 'org-1';
const USER = 'user-1';
const MEMBER = 'member-1';
const TEAM = 'team-1';
const VAULT = 'vault-1';
const content: ItemContent = {
	type: 'folder',
	parentId: null,
	createdAt: 1,
	name: 'Server',
};
const core = (code: string) => ({ name: 'CoreError', code });
const decrypt = core('decrypt');

// `me` receives, `admin` sends, `other` is neither
let me: KeyPair;
let admin: KeyPair;
let other: KeyPair;
let org: KeyPair;
let secret: KeyPair;

beforeAll(async () => {
	[me, admin, other, org, secret] = (await Promise.all(
		Array.from({ length: 5 }, createOrgKey)
	)) as [KeyPair, KeyPair, KeyPair, KeyPair, KeyPair];
});

const BAD_IDS = [undefined, null, 1];
// u32 makes 1 of 2^32+1, and '\0\0\0\x01' has the bytes of 1
const BAD_VERSIONS = [
	undefined,
	null,
	0,
	1.5,
	-1,
	NaN,
	2 ** 32 + 1,
	'1',
	'\0\0\0\x01',
];

interface Case {
	name: string;
	// The good arguments, the wrap among them
	args: () => Promise<unknown[]>;
	open: (...args: never[]) => Promise<unknown>;
	wrap: number;
	// Places of what the wrap is bound to and of its sender
	bound: number[];
	recipient: number;
	sender: number;
	publicKey?: number;
}

const cases: Case[] = [
	{
		name: 'org key',
		args: async () => [
			ORG,
			1,
			MEMBER,
			await wrapOrgKey(ORG, 1, MEMBER, secret, admin, me.publicKey),
			me,
			admin.publicKey,
			secret.publicKey,
		],
		open: openOrgKey,
		bound: [0, 1, 2],
		wrap: 3,
		recipient: 4,
		sender: 5,
		publicKey: 6,
	},
	{
		name: 'recovery',
		args: async () => [
			ORG,
			3,
			MEMBER,
			1,
			await wrapRecovery(ORG, 3, MEMBER, 1, secret, org.publicKey),
			org,
			secret.publicKey,
		],
		open: openRecovery,
		bound: [0, 1, 2, 3],
		wrap: 4,
		recipient: 5,
		sender: 6,
	},
	{
		name: 'released membership key',
		args: async () => [
			USER,
			ORG,
			1,
			await releaseMembershipKey(USER, ORG, 1, secret, org, me.publicKey),
			me,
			org.publicKey,
			secret.publicKey,
		],
		open: openReleased,
		bound: [0, 1, 2],
		wrap: 3,
		recipient: 4,
		sender: 5,
		publicKey: 6,
	},
];

describe.each(cases)('$name', (c) => {
	const open = (args: unknown[]) => c.open(...(args as never[]));
	const change = async (index: number, value: unknown) =>
		(await c.args()).with(index, value);

	it('opens with the right parties', async () => {
		expect(await open(await c.args())).toMatchObject({
			publicKey: secret.publicKey,
		});
	});

	it('is bound to every id and key id', async () => {
		for (const index of c.bound) {
			const value = (await c.args())[index];
			const changed = typeof value === 'number' ? value + 1 : 'other';
			await expect(
				open(await change(index, changed))
			).rejects.toMatchObject(decrypt);
		}
	});

	it('opens for no other recipient and from no other sender', async () => {
		await expect(
			open(await change(c.recipient, other))
		).rejects.toMatchObject(decrypt);
		await expect(
			open(await change(c.sender, other.publicKey))
		).rejects.toMatchObject(decrypt);
	});

	// A recovery wrap names no key but its sender, see below
	if (c.publicKey) {
		it('rejects a key which does not belong to the public one', async () => {
			await expect(
				open(await change(c.publicKey!, other.publicKey))
			).rejects.toMatchObject(core('key'));
		});
	}

	it('rejects malformed values', async () => {
		for (const bad of [undefined, null, 5, '', 'x', 'wl1.a256gcm.AA.AA']) {
			await expect(open(await change(c.wrap, bad))).rejects.toMatchObject(
				core('format')
			);
		}
		const args = await c.args();
		for (const index of c.bound) {
			const isId = typeof args[index] === 'string';
			for (const bad of isId ? BAD_IDS : BAD_VERSIONS) {
				await expect(open(args.with(index, bad))).rejects.toMatchObject(
					core('format')
				);
			}
		}
		for (const bad of [undefined, null, 5, 'AAAA', '!']) {
			await expect(
				open(await change(c.sender, bad))
			).rejects.toMatchObject({ name: 'CoreError' });
		}
	});
});

it('rejects a recovery wrap with another key than the one of its sender', async () => {
	const wrap = await sealTo(
		secret,
		org.publicKey,
		fromBase64Url(await exportUserKey(other)),
		aad('wirelock/membership-recovery/v1', ORG, 3, MEMBER, 1)
	);
	await expect(
		openRecovery(ORG, 3, MEMBER, 1, wrap, org, secret.publicKey)
	).rejects.toMatchObject(core('key'));
});

describe('membership key', () => {
	it('is made with the first key id and opens again', async () => {
		const { record, key } = await createMembershipKey(USER, ORG, me);
		expect(record).toMatchObject({ keyId: 1, publicKey: key.publicKey });
		const opened = await openMembershipKey(USER, ORG, record, me);
		expect(opened.publicKey).toBe(key.publicKey);
		const next = await createMembershipKey(USER, ORG, me, 2);
		expect(next.record.keyId).toBe(2);
		expect(next.key.publicKey).not.toBe(key.publicKey);
	});

	it('gets a new wrap for a new user key', async () => {
		const record = await wrapMembershipKey(USER, ORG, 2, secret, other);
		const opened = await openMembershipKey(USER, ORG, record, other);
		expect(opened.publicKey).toBe(secret.publicKey);
		await expect(
			openMembershipKey(USER, ORG, record, me)
		).rejects.toMatchObject(decrypt);
	});

	it('is bound to user, organisation, key id and its public key', async () => {
		const record = await wrapMembershipKey(USER, ORG, 1, secret, me);
		await expect(
			openMembershipKey('other', ORG, record, me)
		).rejects.toMatchObject(decrypt);
		await expect(
			openMembershipKey(USER, 'other', record, me)
		).rejects.toMatchObject(decrypt);
		await expect(
			openMembershipKey(USER, ORG, { ...record, keyId: 2 }, me)
		).rejects.toMatchObject(decrypt);
		await expect(
			openMembershipKey(
				USER,
				ORG,
				{ ...record, publicKey: other.publicKey },
				me
			)
		).rejects.toMatchObject(core('key'));
	});

	it('does not open from another sender', async () => {
		// Whoever knows the public key of the user can address them
		const wrap = await sealTo(
			other,
			me.publicKey,
			new Uint8Array(48),
			aad('wirelock/membership-key/v1', USER, ORG, 1)
		);
		await expect(
			openMembershipKey(
				USER,
				ORG,
				{ keyId: 1, publicKey: secret.publicKey, wrap },
				me
			)
		).rejects.toMatchObject(decrypt);
	});

	it('rejects a malformed record', async () => {
		const good = await wrapMembershipKey(USER, ORG, 1, secret, me);
		for (const bad of [
			null,
			undefined,
			'record',
			{ ...good, keyId: 0 },
			{ ...good, keyId: '1' },
			{ ...good, keyId: 2 ** 32 + 1 },
			{ ...good, publicKey: 5 },
			{ ...good, wrap: undefined },
		]) {
			await expect(
				openMembershipKey(USER, ORG, bad as never, me)
			).rejects.toMatchObject(core('format'));
		}
	});
});

describe('team key', () => {
	const grantee = { type: 'member', id: MEMBER } as const;
	const wrapped = () =>
		wrapTeamKey(TEAM, 1, grantee, secret, admin, me.publicKey);

	it('opens for a member and for the organisation', async () => {
		const team = await createTeamKey();
		for (const [to, key] of [
			[grantee, me],
			[{ type: 'org', id: ORG }, org],
		] as const) {
			const wrap = await wrapTeamKey(
				TEAM,
				1,
				to,
				team,
				admin,
				key.publicKey
			);
			const opened = await openTeamKey(
				TEAM,
				1,
				to,
				wrap,
				key,
				admin.publicKey,
				team.publicKey
			);
			expect(opened.publicKey).toBe(team.publicKey);
		}
	});

	it('is bound to team, key id, grantee, sender and recipient', async () => {
		const wrap = await wrapped();
		const from = admin.publicKey;
		const own = secret.publicKey;
		for (const call of [
			() => openTeamKey('other', 1, grantee, wrap, me, from, own),
			() => openTeamKey(TEAM, 2, grantee, wrap, me, from, own),
			() =>
				openTeamKey(
					TEAM,
					1,
					{ type: 'org', id: MEMBER },
					wrap,
					me,
					from,
					own
				),
			() =>
				openTeamKey(
					TEAM,
					1,
					{ type: 'member', id: 'other' },
					wrap,
					me,
					from,
					own
				),
			() => openTeamKey(TEAM, 1, grantee, wrap, other, from, own),
			() => openTeamKey(TEAM, 1, grantee, wrap, me, other.publicKey, own),
		]) {
			await expect(call()).rejects.toMatchObject(decrypt);
		}
		await expect(
			openTeamKey(TEAM, 1, grantee, wrap, me, from, other.publicKey)
		).rejects.toMatchObject(core('key'));
	});

	it('rejects malformed values', async () => {
		const wrap = await wrapped();
		const open = (keyId: number, to: unknown, sealed: string) =>
			openTeamKey(
				TEAM,
				keyId,
				to as typeof grantee,
				sealed,
				me,
				admin.publicKey,
				secret.publicKey
			);
		for (const call of [
			() => open(0, grantee, wrap),
			() => open(1, null, wrap),
			() => open(1, { type: 'member' }, wrap),
			() => open(1, { type: 'member', id: 1 }, wrap),
			() => open(1, { type: 'team', id: MEMBER }, wrap),
			() =>
				wrapTeamKey(
					TEAM,
					1,
					{ type: 'team', id: MEMBER } as never,
					secret,
					admin,
					me.publicKey
				),
			() => open(1, grantee, 'x'),
		]) {
			await expect(call()).rejects.toMatchObject(core('format'));
		}
	});
});

describe('shared vault', () => {
	const grantTo = async (raw: Uint8Array<ArrayBuffer>, version = 1) => ({
		from: admin.publicKey,
		key: await wrapVaultKey(VAULT, version, raw, admin, me.publicKey),
		version,
	});

	it('gives its key and name to a recipient', async () => {
		const vault = await createSharedVault('Team – 秘密', VAULT);
		expect(vault.id).toBe(VAULT);
		expect((await createSharedVault('x')).id).toMatch(
			/^[A-Za-z0-9_-]{22}$/
		);
		const opened = await openVaultKey(VAULT, await grantTo(vault.raw), me);
		expect(opened.raw).toEqual(vault.raw);
		expect(await openVaultName(VAULT, 1, opened.key, vault.name)).toBe(
			'Team – 秘密'
		);
	});

	it('binds the grant to vault, version, sender and recipient', async () => {
		const { raw } = await createSharedVault('x', VAULT);
		const grant = await grantTo(raw);
		for (const call of [
			() => openVaultKey('other', grant, me),
			() => openVaultKey(VAULT, { ...grant, version: 2 }, me),
			() => openVaultKey(VAULT, { ...grant, from: other.publicKey }, me),
			() => openVaultKey(VAULT, grant, other),
		]) {
			await expect(call()).rejects.toMatchObject(decrypt);
		}
		for (const bad of [
			null,
			undefined,
			{ ...grant, from: undefined },
			{ ...grant, key: 5 },
			{ ...grant, version: 0 },
			{ ...grant, version: '1' },
			{ ...grant, version: 2 ** 32 + 1 },
		]) {
			await expect(
				openVaultKey(VAULT, bad as never, me)
			).rejects.toMatchObject(core('format'));
		}
	});

	it('neither wraps nor opens a key of another length', async () => {
		for (const length of [0, 16, 31, 33]) {
			const raw = new Uint8Array(length);
			await expect(grantTo(raw)).rejects.toMatchObject(core('format'));
			const key = await sealTo(
				admin,
				me.publicKey,
				raw,
				aad('wirelock/vault-key/v1', VAULT, 1)
			);
			await expect(
				openVaultKey(
					VAULT,
					{ from: admin.publicKey, key, version: 1 },
					me
				)
			).rejects.toMatchObject(core('format'));
		}
	});

	it('binds the name to vault and version', async () => {
		const { key } = await createSharedVault('x', VAULT);
		const sealed = await sealVaultName(VAULT, 2, key, 'Work');
		expect(await openVaultName(VAULT, 2, key, sealed)).toBe('Work');
		await expect(
			openVaultName(VAULT, 1, key, sealed)
		).rejects.toMatchObject(decrypt);
		await expect(
			openVaultName('other', 2, key, sealed)
		).rejects.toMatchObject(decrypt);
	});

	it('binds an entry to the version of the vault key', async () => {
		const { key } = await createSharedVault('x', VAULT);
		const item = await sealItem(VAULT, key, 'i', content, 2);
		expect(await openItem('i', item, key, 2)).toEqual(content);
		await expect(openItem('i', item, key)).rejects.toMatchObject(decrypt);
	});

	it('moves an item key to a new vault key without its content', async () => {
		const from = { vault: VAULT, version: 1, key: await aesKey() };
		const to = { vault: VAULT, version: 2, key: await aesKey() };
		const item = await sealItem(VAULT, from.key, 'i', content);
		const k = await rewrapItemKey('i', item.k, from, to);
		expect(await openItem('i', { ...item, k }, to.key, 2)).toEqual(content);
		await expect(
			openItem('i', { ...item, k }, from.key)
		).rejects.toMatchObject(decrypt);
		for (const call of [
			() => rewrapItemKey('other', item.k, from, to),
			() => rewrapItemKey('i', item.k, { ...from, vault: 'v' }, to),
			() => rewrapItemKey('i', item.k, { ...from, version: 2 }, to),
			() => rewrapItemKey('i', item.k, { ...from, key: to.key }, to),
		]) {
			await expect(call()).rejects.toMatchObject(decrypt);
		}
		await expect(
			rewrapItemKey('i', 5 as never, from, to)
		).rejects.toMatchObject(core('format'));
	});

	const aesKey = async () => (await createSharedVault('x')).key;
});

describe('what goes into the AAD', () => {
	// Each call takes its ids, then its versions, from untrusted JSON
	const pub = () => me.publicKey;
	const raw = new Uint8Array(32);
	const key = async () => (await createSharedVault('x')).key;
	const to = (memberId: string) => ({ memberId, publicKey: pub() });
	type Call = (...args: never[]) => Promise<unknown>;
	const calls: [string, number, unknown[], Call][] = [
		[
			'wrapMembershipKey',
			2,
			[USER, ORG, 1],
			(u, o, k) => wrapMembershipKey(u, o, k, secret, me),
		],
		[
			'createMembershipKey',
			2,
			[USER, ORG, 1],
			(u, o, k) => createMembershipKey(u, o, me, k),
		],
		[
			'wrapOrgKey',
			2,
			[ORG, MEMBER, 1],
			(o, m, k) => wrapOrgKey(o, k, m, secret, admin, pub()),
		],
		[
			'wrapTeamKey',
			2,
			[TEAM, MEMBER, 1],
			(t, id, k) =>
				wrapTeamKey(t, k, { type: 'member', id }, secret, admin, pub()),
		],
		[
			'wrapRecovery',
			2,
			[ORG, MEMBER, 1, 1],
			(o, m, k, n) => wrapRecovery(o, k, m, n, secret, pub()),
		],
		[
			'releaseMembershipKey',
			2,
			[USER, ORG, 1],
			(u, o, k) => releaseMembershipKey(u, o, k, secret, org, pub()),
		],
		[
			'vouch',
			3,
			[ORG, 'org', MEMBER, 1],
			(o, s, m, k) => vouch(o, s, k, secret.publicKey, admin, to(m)),
		],
		['sealPins', 2, [USER, ORG], (u, o) => sealPins(u, o, {}, me)],
		[
			'proveGrant',
			2,
			[VAULT, TEAM, 1],
			async (v, id, n) =>
				proveGrant(v, n, await key(), { type: 'team', id }),
		],
		[
			'wrapVaultKey',
			1,
			[VAULT, 1],
			(v, n) => wrapVaultKey(v, n, raw, admin, pub()),
		],
		[
			'sealVaultName',
			1,
			[VAULT, 1],
			async (v, n) => sealVaultName(v, n, await key(), 'x'),
		],
		[
			'sealItem',
			2,
			[VAULT, 'i', 1],
			async (v, i, n) => sealItem(v, await key(), i, content, n),
		],
		[
			'rewrapItemKey',
			2,
			[VAULT, 'i', 1],
			async (vault, i, version) => {
				const from = { vault: VAULT, version: 1, key: await key() };
				const { k } = await sealItem(VAULT, from.key, 'i', content);
				const next = { vault, version, key: from.key };
				return rewrapItemKey(i, k, from, next);
			},
		],
		[
			'createAccount',
			1,
			['a', 1],
			(id, k) => createAccount('password', k, id),
		],
	];

	it.each(calls)('%s checks ids and versions', async (_, ids, good, run) => {
		const call = (args: unknown[]) => run(...(args as never[]));
		await expect(call(good)).resolves.toBeDefined();
		for (const index of good.keys()) {
			// `undefined` stands for a default in some of them
			const bad = (index < ids ? BAD_IDS : BAD_VERSIONS).slice(1);
			for (const value of bad) {
				await expect(
					call(good.with(index, value))
				).rejects.toMatchObject(core('format'));
			}
		}
	});
});

describe('proof of a grant', () => {
	const member = { type: 'member', id: MEMBER } as const;
	const team = { type: 'team', id: TEAM } as const;
	const key = async () => (await createSharedVault('x')).key;

	it('names the key of a member, and nothing for a team', async () => {
		const vault = await key();
		const { publicKey } = me;
		const ofMember = await proveGrant(VAULT, 2, vault, {
			...{ ...member, publicKey },
		});
		expect(await openProof(VAULT, 2, vault, member, ofMember)).toBe(
			publicKey
		);
		const ofTeam = await proveGrant(VAULT, 2, vault, team);
		expect(await openProof(VAULT, 2, vault, team, ofTeam)).toBe('');
	});

	it('opens for no other vault, version, grantee, type or key', async () => {
		const vault = await key();
		const { publicKey } = me;
		for (const [grant, type] of [
			[{ ...member, publicKey }, 'team'],
			[team, 'member'],
		] as const) {
			const proof = await proveGrant(VAULT, 1, vault, grant);
			const { type: own, id } = grant;
			const to = { type: own, id };
			for (const call of [
				() => openProof('other', 1, vault, to, proof),
				() => openProof(VAULT, 2, vault, to, proof),
				() => openProof(VAULT, 1, vault, { type, id }, proof),
				() =>
					openProof(
						VAULT,
						1,
						vault,
						{ type: own, id: 'other' },
						proof
					),
			])
				await expect(call()).rejects.toMatchObject(decrypt);
			await expect(
				openProof(VAULT, 1, await key(), to, proof)
			).rejects.toMatchObject(decrypt);
		}
		// Nor is another envelope under the vault key one
		const name = await sealVaultName(VAULT, 1, vault, '');
		await expect(
			openProof(VAULT, 1, vault, team, name)
		).rejects.toMatchObject(decrypt);
	});

	it('is refused in another form', async () => {
		const vault = await key();
		const org = { type: 'org', id: ORG } as never;
		for (const call of [
			() => proveGrant(VAULT, 1, vault, org),
			() => openProof(VAULT, 1, vault, org, 'x'),
			() => openProof(VAULT, 1, vault, team, 5 as never),
			() => proveGrant(VAULT, 1, vault, { ...member, publicKey: 'AAAA' }),
		])
			await expect(call()).rejects.toMatchObject(core('format'));
		for (const [to, length] of [
			[member, 0],
			[member, 31],
			[team, 32],
		] as const) {
			const proof = await seal(
				vault,
				new Uint8Array(length),
				aad('wirelock/grant-proof/v1', VAULT, 1, to.type, to.id)
			);
			await expect(
				openProof(VAULT, 1, vault, to, proof)
			).rejects.toMatchObject(core('format'));
		}
	});
});

describe('vouch', () => {
	const to = () => ({ memberId: MEMBER, key: me });
	const make = (subject = 'org') =>
		vouch(ORG, subject, 2, secret.publicKey, admin, {
			memberId: MEMBER,
			publicKey: me.publicKey,
		});

	it('gives the new public key from the expected sender only', async () => {
		const wrap = await make();
		const from = admin.publicKey;
		expect(await openVouch(ORG, 'org', 2, wrap, from, to())).toBe(
			secret.publicKey
		);
		for (const call of [
			() => openVouch('other', 'org', 2, wrap, from, to()),
			() => openVouch(ORG, MEMBER, 2, wrap, from, to()),
			() => openVouch(ORG, 'org', 3, wrap, from, to()),
			() => openVouch(ORG, 'org', 2, wrap, other.publicKey, to()),
			() =>
				openVouch(ORG, 'org', 2, wrap, from, {
					memberId: 'other',
					key: me,
				}),
			() =>
				openVouch(ORG, 'org', 2, wrap, from, {
					memberId: MEMBER,
					key: other,
				}),
		]) {
			await expect(call()).rejects.toMatchObject(decrypt);
		}
	});

	it('neither makes nor takes one for what is no public key', async () => {
		await expect(
			vouch(ORG, 'org', 2, 'AAAA', admin, {
				memberId: MEMBER,
				publicKey: me.publicKey,
			})
		).rejects.toMatchObject(core('format'));
		const wrap = await sealTo(
			admin,
			me.publicKey,
			new Uint8Array(31),
			aad('wirelock/key-change/v1', ORG, 'org', 2, MEMBER)
		);
		await expect(
			openVouch(ORG, 'org', 2, wrap, admin.publicKey, to())
		).rejects.toMatchObject(core('format'));
	});
});

describe('pins', () => {
	const sealText = (text: string) =>
		sealTo(
			me,
			me.publicKey,
			utf8(text),
			aad('wirelock/pins/v1', USER, ORG)
		);

	it('come back as they were, for this membership only', async () => {
		const pins = {
			org: { keyId: 2, publicKey: org.publicKey },
			[MEMBER]: {
				...{ keyId: 1, publicKey: admin.publicKey },
				was: [org.publicKey, other.publicKey],
				confirmed: true as const,
			},
		};
		const sealed = await sealPins(USER, ORG, pins, me);
		expect(await openPins(USER, ORG, sealed, me)).toEqual(pins);
		for (const call of [
			() => openPins('other', ORG, sealed, me),
			() => openPins(USER, 'other', sealed, me),
			() => openPins(USER, ORG, sealed, other),
		]) {
			await expect(call()).rejects.toMatchObject(decrypt);
		}
	});

	it('of 500 members fit what a server takes', async () => {
		const { publicKey } = org;
		const pin = {
			...{ keyId: 0xffffffff, publicKey },
			was: Array.from({ length: 3 }, () => publicKey),
			confirmed: true as const,
		};
		const pins = Object.fromEntries(
			Array.from({ length: 501 }, (_, n) => [`${n}`.padEnd(22, 'A'), pin])
		);
		const sealed = await sealPins(USER, ORG, pins, me);
		expect(sealed.length).toBeLessThan(262_144);
	});

	it('do not open from someone else', async () => {
		const sealed = await sealTo(
			other,
			me.publicKey,
			utf8('{}'),
			aad('wirelock/pins/v1', USER, ORG)
		);
		await expect(openPins(USER, ORG, sealed, me)).rejects.toMatchObject(
			decrypt
		);
	});

	it('know nobody by the names of built-in properties', async () => {
		const pin = JSON.stringify({ keyId: 1, publicKey: org.publicKey });
		const pins = await openPins(
			USER,
			ORG,
			await sealText(`{"__proto__":${pin}}`),
			me
		);
		expect(Object.keys(pins)).toEqual(['__proto__']);
		expect(pins.keyId).toBeUndefined();
		expect(pins.constructor).toBeUndefined();
		expect({}).not.toHaveProperty('publicKey');
	});

	it('are refused in another form, sealing included', async () => {
		const publicKey = org.publicKey;
		for (const bad of [
			null,
			5,
			[],
			[{ keyId: 1, publicKey }],
			{ '': { keyId: 1, publicKey } },
			{ a: null },
			{ a: { publicKey } },
			{ a: { keyId: 0, publicKey } },
			{ a: { keyId: 1.5, publicKey } },
			{ a: { keyId: '1', publicKey } },
			{ a: { keyId: 1 } },
			{ a: { keyId: 1, publicKey: 'AAAA' } },
			{ a: { keyId: 1, publicKey: `${publicKey}=` } },
			{ a: { keyId: 1, publicKey, was: publicKey } },
			{ a: { keyId: 1, publicKey, was: ['AAAA'] } },
			{ a: { keyId: 1, publicKey, confirmed: false } },
			{ a: { keyId: 1, publicKey, confirmed: 'true' } },
			{ a: { keyId: 1, publicKey, was: [5] } },
			{ a: { keyId: 1, publicKey, was: Array(4).fill(publicKey) } },
		]) {
			await expect(
				openPins(USER, ORG, await sealText(JSON.stringify(bad)), me)
			).rejects.toMatchObject(core('format'));
			await expect(
				sealPins(USER, ORG, bad as never, me)
			).rejects.toMatchObject(core('format'));
		}
		await expect(
			openPins(USER, ORG, await sealText('{'), me)
		).rejects.toMatchObject(core('format'));
		await expect(openPins(USER, ORG, 5 as never, me)).rejects.toMatchObject(
			core('format')
		);
	});
});

describe('fingerprint', () => {
	it('has eight groups and refuses what is no public key', async () => {
		const groups = (await fingerprint(me.publicKey)).split(' ');
		expect(groups).toHaveLength(8);
		for (const group of groups) expect(group).toMatch(/^[0-9A-F]{4}$/);
		expect(await fingerprint(me.publicKey)).not.toBe(
			await fingerprint(other.publicKey)
		);
		for (const bad of [undefined, 'AAAA', '!']) {
			await expect(fingerprint(bad as never)).rejects.toMatchObject(
				core('format')
			);
		}
	});
});

describe('account after a recovery', () => {
	it('keeps its id, and neither record passes for the other', async () => {
		const first = await createAccount('same');
		const { id } = first;
		const next = await createAccount('same', 2, id);
		expect(next.id).toBe(id);
		expect(next.record.keyId).toBe(2);
		expect(next.userKey.publicKey).not.toBe(first.userKey.publicKey);

		for (const [kind, secret] of [
			['password', 'same'],
			['recovery', next.recoveryKey],
		] as const) {
			const opened = await openAccount(id, next.record, kind, secret, 2);
			expect(opened?.publicKey).toBe(next.userKey.publicKey);
		}
		expect(await openPending(id, next.record, next.userKey, 2)).toBe(
			next.recoveryKey
		);

		await expect(
			openAccount(id, next.record, 'password', 'same')
		).rejects.toMatchObject(core('format'));
		await expect(
			openAccount(id, first.record, 'password', 'same', 2)
		).rejects.toMatchObject(core('format'));
		// With a forged key id the wrap itself refuses
		expect(
			await openAccount(
				id,
				{ ...first.record, keyId: 2 },
				'password',
				'same',
				2
			)
		).toBeNull();
		expect(
			await openAccount(
				id,
				{ ...next.record, keyId: 1 },
				'password',
				'same'
			)
		).toBeNull();
		await expect(
			openPending(id, { ...next.record, keyId: 1 }, next.userKey)
		).rejects.toMatchObject(decrypt);
	});

	it('changes its secrets under the raised key id', async () => {
		const { id, record, userKey } = await createAccount('old', 2);
		const changed = await withPassword(id, record, userKey, 'new', 2);
		const renewed = await withNewRecoveryKey(id, changed, userKey, 2);
		for (const [kind, secret] of [
			['password', 'new'],
			['recovery', renewed.recoveryKey],
		] as const) {
			expect(
				await openAccount(id, renewed.record, kind, secret, 2)
			).not.toBeNull();
		}
		await expect(
			withPassword(id, record, userKey, 'new')
		).rejects.toMatchObject(core('format'));
		await expect(createAccount('x', 0)).rejects.toMatchObject(
			core('format')
		);
	});
});
