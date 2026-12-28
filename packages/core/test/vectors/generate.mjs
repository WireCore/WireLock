// Writes vectors.json with node:crypto only, independently of src/.
// Every key, nonce and salt is fixed, so that each run writes the same file.
import { Buffer } from 'node:buffer';
import {
	argon2Sync,
	createCipheriv,
	createHash,
	createPrivateKey,
	createPublicKey,
	diffieHellman,
	hkdfSync,
} from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { URL } from 'node:url';

const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
const fixed = (label, length) =>
	createHash('sha256').update(label).digest().subarray(0, length);
const id = (label) => b64u(fixed(label, 16));

function u32(value) {
	const out = Buffer.alloc(4);
	out.writeUInt32BE(value);
	return out;
}

function aad(domain, ...fields) {
	const parts = [Buffer.from(domain), Buffer.alloc(1)];
	for (const field of fields) {
		const bytes =
			typeof field === 'number' ? u32(field) : Buffer.from(field);
		parts.push(u32(bytes.length), bytes);
	}
	return Buffer.concat(parts);
}

function gcm(key, nonce, plaintext, data) {
	const cipher = createCipheriv('aes-256-gcm', key, nonce);
	cipher.setAAD(data);
	return Buffer.concat([
		cipher.update(plaintext),
		cipher.final(),
		cipher.getAuthTag(),
	]);
}

function seal(label, key, plaintext, data) {
	const nonce = fixed(`${label} nonce`, 12);
	return `wl1.a256gcm.${b64u(nonce)}.${b64u(gcm(key, nonce, plaintext, data))}`;
}

function x25519(label) {
	const privateKey = createPrivateKey({
		key: Buffer.concat([
			Buffer.from('302e020100300506032b656e04220420', 'hex'),
			fixed(label, 32),
		]),
		format: 'der',
		type: 'pkcs8',
	});
	const publicKey = createPublicKey(privateKey);
	return {
		privateKey,
		publicKey,
		raw: Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url'),
		pkcs8: privateKey.export({ format: 'der', type: 'pkcs8' }),
	};
}

function sealTo(label, sender, recipient, plaintext, data) {
	const eph = x25519(`${label} ephemeral`);
	const shared = Buffer.concat(
		[eph, sender].map(({ privateKey }) =>
			diffieHellman({ privateKey, publicKey: recipient.publicKey })
		)
	);
	const info = Buffer.concat([
		Buffer.from('wirelock/wrap/v1'),
		eph.raw,
		sender.raw,
		recipient.raw,
	]);
	const key = Buffer.from(
		hkdfSync('sha256', shared, Buffer.alloc(0), info, 32)
	);
	const nonce = fixed(`${label} nonce`, 12);
	return `wl1.x25519a-hkdf-a256gcm.${b64u(eph.raw)}.${b64u(nonce)}.${b64u(gcm(key, nonce, plaintext, data))}`;
}

const params = { m: 65536, t: 3, p: 1 };
const argon = (secret, salt) =>
	argon2Sync('argon2id', {
		message: Buffer.from(secret),
		nonce: salt,
		memory: params.m,
		passes: params.t,
		parallelism: params.p,
		tagLength: 32,
	});

const kdfSalt = fixed('kdf salt', 16);
const symmetricKey = fixed('symmetric key', 32);
const sender = x25519('sender');
const recipient = x25519('recipient');

const password = 'Grüße, WireLock'.normalize('NFD');
const recoveryKey = '0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ';
const accountId = id('account');
const user = x25519('user');

// `label` tells the salts and nonces of two accounts apart
function accountRecord(label, keyId, pair) {
	const secretWrap = (kind, secret) => {
		const salt = fixed(`${label}${kind} salt`, 16);
		return {
			kdf: params,
			salt: b64u(salt),
			data: seal(
				`${label}${kind}`,
				argon(secret, salt),
				pair.pkcs8,
				aad('wirelock/user-key/v1', accountId, keyId, kind)
			),
		};
	};
	const recovery = secretWrap('recovery', recoveryKey.replaceAll('-', ''));
	return {
		keyId,
		publicKey: b64u(pair.raw),
		password: secretWrap('password', password.normalize('NFC')),
		recovery,
		pending: sealTo(
			`${label}pending`,
			pair,
			pair,
			Buffer.from(recoveryKey),
			aad('wirelock/recovery-pending/v1', accountId, keyId, recovery.salt)
		),
	};
}

const account = accountRecord('', 1, user);
// The same account after a recovery, with a new user key
const newUser = x25519('new user');

const vaultId = id('vault');
const vaultKey = fixed('vault key', 32);
const vaultName = 'Privat – 秘密';
const vault = {
	account: accountId,
	key: sealTo(
		'vault key',
		user,
		user,
		vaultKey,
		aad('wirelock/vault-key/v1', vaultId, 1)
	),
	name: seal(
		'vault name',
		vaultKey,
		vaultName,
		aad('wirelock/vault-name/v1', vaultId, 1)
	),
};

const folderId = id('folder');
const createdAt = 1700000000000;
const contents = [
	[folderId, { type: 'folder', parentId: null, createdAt, name: 'Server' }],
	[
		id('bookmark'),
		{
			type: 'bookmark',
			parentId: folderId,
			createdAt,
			title: 'Example',
			url: 'https://example.com/',
			note: 'Zeile 1\nZeile 2',
			tags: [id('tag')],
		},
	],
	[
		id('note'),
		{
			type: 'note',
			parentId: null,
			createdAt,
			content: 'Grüße 👋',
			title: 'Hallo',
			tags: [],
		},
	],
	[
		id('tag'),
		{
			type: 'tag',
			parentId: null,
			createdAt,
			name: 'Doku',
			color: '#3366ff',
		},
	],
];

const items = contents.map(([itemId, content]) => {
	const itemKey = fixed(`item key ${itemId}`, 32);
	return {
		id: itemId,
		content,
		record: {
			v: vaultId,
			k: seal(
				`item key ${itemId}`,
				vaultKey,
				itemKey,
				aad('wirelock/item-key/v1', vaultId, 1, itemId)
			),
			d: seal(
				`item ${itemId}`,
				itemKey,
				JSON.stringify(content),
				aad('wirelock/item/v1', itemId, 1, 1)
			),
		},
	};
});

const backupSalt = fixed('backup salt', 16);
const backupContent = {
	vaults: [
		{
			id: vaultId,
			name: vaultName,
			items: contents.map(([itemId, content]) => ({
				id: itemId,
				content,
				...(content.type === 'note' && { t: createdAt + 1 }),
			})),
		},
		{ id: id('empty vault'), name: 'Leer', items: [] },
	],
};
const backup = {
	password,
	content: backupContent,
	file: {
		wirelock: 'backup',
		version: 1,
		createdAt,
		kdf: params,
		salt: b64u(backupSalt),
		data: seal(
			'backup',
			argon(password.normalize('NFC'), backupSalt),
			JSON.stringify(backupContent),
			aad('wirelock/backup/v1', 1, String(createdAt))
		),
	},
};

// The server's side is only the challenge; the tag is the user's answer.
const proofServer = x25519('proof server');
const proofNonce = fixed('proof nonce', 32);
const proof = {
	serverPrivateKey: b64u(proofServer.pkcs8),
	serverPublicKey: b64u(proofServer.raw),
	nonce: b64u(proofNonce),
	tag: b64u(
		hkdfSync(
			'sha256',
			diffieHellman({
				privateKey: user.privateKey,
				publicKey: proofServer.publicKey,
			}),
			proofNonce,
			Buffer.concat([
				Buffer.from('wirelock/proof/v1'),
				proofServer.raw,
				user.raw,
			]),
			32
		)
	),
};

// An organisation: the user is a member, the admin another one
const orgId = 'org-1';
const userId = 'user-1';
const memberId = 'member-1';
const adminId = 'member-2';
const teamId = 'team-1';
const membership = x25519('membership');
const newMembership = x25519('new membership');
const admin = x25519('admin membership');
const orgPair = x25519('org');
const teamPair = x25519('team');
const pair = ({ pkcs8, raw }) => ({
	privateKey: b64u(pkcs8),
	publicKey: b64u(raw),
});
const pins = {
	org: { keyId: 3, publicKey: b64u(orgPair.raw) },
	[adminId]: { keyId: 1, publicKey: b64u(admin.raw) },
};

const sharedVaultKey = fixed('shared vault key', 32);
const sharedItemKey = fixed('shared item key', 32);
const [sharedItemId, sharedContent] = contents[1];
const sharedVersion = 2;
const hashOfKey = (version, raw) =>
	b64u(
		createHash('sha256')
			.update(
				aad(
					'wirelock/vault-key-hash/v1',
					id('shared vault'),
					version,
					raw
				)
			)
			.digest()
	);
const firstVaultKey = fixed('shared vault key before', 32);
const lineage = { 1: hashOfKey(1, firstVaultKey) };
const shared = {
	before: b64u(firstVaultKey),
	hash: hashOfKey(sharedVersion, sharedVaultKey),
	lineage,
	sealedLineage: seal(
		'shared vault lineage',
		sharedVaultKey,
		JSON.stringify(lineage),
		aad('wirelock/vault-lineage/v1', id('shared vault'), sharedVersion)
	),
	id: id('shared vault'),
	version: sharedVersion,
	name: vaultName,
	sealedName: seal(
		'shared vault name',
		sharedVaultKey,
		vaultName,
		aad('wirelock/vault-name/v1', id('shared vault'), sharedVersion)
	),
	raw: b64u(sharedVaultKey),
	proofs: Object.fromEntries(
		[
			['member', memberId, membership.raw],
			['team', teamId, Buffer.alloc(0)],
		].map(([type, granteeId, plaintext]) => [
			type,
			seal(
				`grant proof ${type}`,
				sharedVaultKey,
				plaintext,
				aad(
					'wirelock/grant-proof/v1',
					id('shared vault'),
					sharedVersion,
					type,
					granteeId
				)
			),
		])
	),
	key: sealTo(
		'shared vault key',
		admin,
		membership,
		sharedVaultKey,
		aad('wirelock/vault-key/v1', id('shared vault'), sharedVersion)
	),
	item: {
		id: sharedItemId,
		content: sharedContent,
		record: {
			v: id('shared vault'),
			k: seal(
				'shared item key',
				sharedVaultKey,
				sharedItemKey,
				aad(
					'wirelock/item-key/v1',
					id('shared vault'),
					sharedVersion,
					sharedItemId
				)
			),
			d: seal(
				'shared item',
				sharedItemKey,
				JSON.stringify(sharedContent),
				aad('wirelock/item/v1', sharedItemId, 1, 1)
			),
		},
	},
};

const org = {
	orgId,
	userId,
	memberId,
	adminId,
	teamId,
	newUser: pair(newUser),
	membership: pair(membership),
	newMembership: pair(newMembership),
	admin: pair(admin),
	org: pair(orgPair),
	team: pair(teamPair),
	membershipRecord: {
		keyId: 2,
		publicKey: b64u(membership.raw),
		wrap: sealTo(
			'membership key',
			user,
			user,
			membership.pkcs8,
			aad('wirelock/membership-key/v1', userId, orgId, 2)
		),
	},
	orgKey: {
		keyId: 3,
		wrap: sealTo(
			'org key',
			admin,
			membership,
			orgPair.pkcs8,
			aad('wirelock/org-key/v1', orgId, 3, memberId)
		),
	},
	teamKey: {
		keyId: 4,
		member: sealTo(
			'team key member',
			admin,
			membership,
			teamPair.pkcs8,
			aad('wirelock/team-key/v1', teamId, 4, 'member', memberId)
		),
		org: sealTo(
			'team key org',
			admin,
			orgPair,
			teamPair.pkcs8,
			aad('wirelock/team-key/v1', teamId, 4, 'org', orgId)
		),
	},
	recovery: sealTo(
		'membership recovery',
		membership,
		orgPair,
		membership.pkcs8,
		aad('wirelock/membership-recovery/v1', orgId, 3, memberId, 2)
	),
	release: sealTo(
		'membership release',
		orgPair,
		newUser,
		membership.pkcs8,
		aad('wirelock/membership-release/v1', userId, orgId, 2)
	),
	vouch: sealTo(
		'key change',
		membership,
		admin,
		newMembership.raw,
		aad('wirelock/key-change/v1', orgId, memberId, 3, adminId)
	),
	pins,
	sealedPins: sealTo(
		'pins',
		membership,
		membership,
		JSON.stringify(pins),
		aad('wirelock/pins/v1', userId, orgId)
	),
	fingerprint: createHash('sha256')
		.update('wirelock/fingerprint/v1\0')
		.update(membership.raw)
		.digest('hex')
		.slice(0, 32)
		.toUpperCase()
		.match(/.{4}/g)
		.join(' '),
};

// A provisioner of the organisation, whose id is a uuid on most servers
const access = {
	orgId,
	memberId,
	token: b64u(fixed('provisioner token', 32)),
	secret: b64u(fixed('provisioner secret', 32)),
	orgKeyHash: b64u(
		createHash('sha256')
			.update(aad('wirelock/provisioner-org-key/v1', orgId, orgPair.raw))
			.digest()
	),
};
const accessText = ['wlp1', ...Object.values(access)].join('.');
const provisioner = {
	access,
	text: `${accessText}.${b64u(fixed(accessText, 6))}`,
	tag: b64u(
		hkdfSync(
			'sha256',
			fixed('provisioner secret', 32),
			Buffer.alloc(0),
			aad('wirelock/provisioner/v1', orgId, memberId, membership.raw),
			32
		)
	),
	sealedSecret: sealTo(
		'provisioner secret',
		user,
		user,
		fixed('provisioner secret', 32),
		aad('wirelock/provisioner-secret/v1', orgId, memberId)
	),
};

// What the authenticator returns for the salt of WireLock is any 32 bytes
const prf = fixed('prf', 32);
const credentialId = b64u(fixed('credential', 32));
const passkey = {
	credentialId,
	salt: b64u(createHash('sha256').update('wirelock/passkey-prf/v1').digest()),
	prf: b64u(prf),
	data: seal(
		'passkey',
		Buffer.from(
			hkdfSync('sha256', prf, Buffer.alloc(0), 'wirelock/passkey/v1', 32)
		),
		user.pkcs8,
		aad('wirelock/user-key/v1', accountId, 1, 'passkey', credentialId)
	),
};

// The points of low order, with every spelling a decoder takes for them: 0, 1 and p - 1,
// two of order 8, then p and p + 1, each also with the highest bit, which X25519 ignores.
// An exchange with one of them is always zero: node:crypto refuses it.
const lowOrder = [
	'00'.repeat(32),
	`01${'00'.repeat(31)}`,
	`ec${'ff'.repeat(30)}7f`,
	'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
	'5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
	`ed${'ff'.repeat(30)}7f`,
	`ee${'ff'.repeat(30)}7f`,
].flatMap((hex) => {
	const raw = Buffer.from(hex, 'hex');
	const high = Buffer.from(raw);
	high[31] |= 128;
	return [raw, high].map((bytes) => {
		const x = b64u(bytes);
		const publicKey = createPublicKey({
			key: { kty: 'OKP', crv: 'X25519', x },
			format: 'jwk',
		});
		let isRefused = false;
		try {
			diffieHellman({ privateKey: sender.privateKey, publicKey });
		} catch {
			isRefused = true;
		}
		if (!isRefused) throw new Error(`Not of low order: ${x}`);
		return x;
	});
});

const plaintext = 'wl1 test vector';
const vectors = {
	kdf: {
		password: password.normalize('NFC'),
		salt: b64u(kdfSalt),
		params,
		key: b64u(argon(password.normalize('NFC'), kdfSalt)),
	},
	symmetric: {
		key: b64u(symmetricKey),
		aad: b64u(aad('wirelock/test', 'text', 7)),
		plaintext,
		envelope: seal(
			'symmetric',
			symmetricKey,
			plaintext,
			aad('wirelock/test', 'text', 7)
		),
	},
	asymmetric: {
		privateKey: b64u(recipient.pkcs8),
		publicKey: b64u(recipient.raw),
		senderPublicKey: b64u(sender.raw),
		aad: b64u(aad('wirelock/test', 'text', 7)),
		plaintext,
		envelope: sealTo(
			'asymmetric',
			sender,
			recipient,
			plaintext,
			aad('wirelock/test', 'text', 7)
		),
	},
	lowOrder,
	account: {
		id: accountId,
		password,
		recoveryKey,
		privateKey: b64u(user.pkcs8),
		record: account,
	},
	vault: { id: vaultId, name: vaultName, record: vault },
	items,
	backup,
	proof,
	recovered: {
		privateKey: b64u(newUser.pkcs8),
		record: accountRecord('recovered ', 2, newUser),
	},
	org,
	shared,
	provisioner,
	passkey,
};

// eslint-disable-next-line security/detect-non-literal-fs-filename -- next to this file
writeFileSync(
	new URL('vectors.json', import.meta.url),
	`${JSON.stringify(vectors, null, '\t')}\n`
);
