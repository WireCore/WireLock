// The client of prod-smoke.sh, run inside the server's container. Without STATE
// it creates an account with one entry and prints what it needs to find it
// again; with that as STATE it reads the entry, with the old and a new session.
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';

const random = (bytes) => randomBytes(bytes).toString('base64url');
/// What the server takes for an envelope: only the form can be checked.
const sealed = (bytes = 40) => `wl1.a256gcm.${random(12)}.${random(bytes)}`;
const toUserKey = () =>
	`wl1.x25519a-hkdf-a256gcm.${random(32)}.${random(12)}.${random(48)}`;
const wrap = () => ({
	kdf: { m: 65536, t: 3, p: 1 },
	salt: random(16),
	data: sealed(64),
});

async function post(path, body, token, status = 200) {
	const res = await fetch(`http://127.0.0.1:8100/api/${path}`, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			...(token && { authorization: `Bearer ${token}` }),
		},
		body: JSON.stringify(body),
	});
	const text = await res.text();
	assert.equal(res.status, status, `${path}: ${res.status} ${text}`);
	return {
		body: text && JSON.parse(text),
		token: res.headers.get('set-auth-token'),
	};
}

async function read({ accountId, vault, item }, token) {
	const { body } = await post(
		'v1/sync',
		{ accountId, keys: 0, vaults: {} },
		token
	);
	assert.equal(body.keys.accountId, accountId);
	assert.deepEqual(
		body.vaults.map(({ id, items }) => [id, items]),
		[[vault, [item]]]
	);
	return body;
}

if (process.env.STATE) {
	const state = JSON.parse(process.env.STATE);
	await read(state, state.token);
	const { token } = await post('auth/sign-in/email', state.login);
	await read(state, token);
	console.log('read again');
} else {
	const login = { email: 'smoke@example.com', password: random(16) };
	const { token } = await post('auth/sign-up/email', login);
	const accountId = random(16);
	const vault = random(16);
	const record = {
		keyId: 1,
		publicKey: random(32),
		password: wrap(),
		recovery: wrap(),
	};
	const vaults = [{ id: vault, key: toUserKey(), name: sealed() }];
	await post('v1/keys/me', { accountId, record, vaults }, token, 201);

	const { body } = await post(
		'v1/sync',
		{ accountId, keys: 0, vaults: {} },
		token
	);
	const item = {
		id: random(16),
		v: vault,
		k: sealed(48),
		d: sealed(200),
		t: null,
	};
	const sent = await post(
		'v1/changes',
		{
			epochs: { [vault]: body.vaults[0].epoch },
			changes: [{ kind: 'item', revision: 0, ...item }],
		},
		token
	);
	// It follows the clock of the server
	const { revision } = sent.body.results[0];
	assert.ok(revision > 0);
	assert.deepEqual(sent.body.results, [{ id: item.id, ok: true, revision }]);
	const state = {
		login,
		token,
		accountId,
		vault,
		item: { ...item, revision },
	};
	await read(state, token);
	console.log(JSON.stringify(state));
}
