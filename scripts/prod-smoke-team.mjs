// The people of the organisation in prod-smoke.sh, with the real keys. Run in the image of
// the provisioner, which has them, and in the network of the server. STEP: `start` makes
// an organisation with an admin, a team and a vault of the team, `hand over` gives its
// provisioner the org key, `join` is a new member of the team. Each prints what the
// next one needs.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApi, createCall } from '@wirelock/client';
import {
	createAccess,
	createAccount,
	createMembershipKey,
	createOrgKey,
	createSharedVault,
	createTeamKey,
	createVault,
	exportUserKey,
	importUserKey,
	openMembershipKey,
	openOrgKey,
	openTeamKey,
	openVaultKey,
	openVaultName,
	proofTag,
	proveGrant,
	provisionerTag,
	randomId,
	wrapOrgKey,
	wrapTeamKey,
	wrapVaultKey,
} from '@wirelock/core';

const ORIGIN = 'http://127.0.0.1:8100';
const NAME = 'Vault of the team';
const state = JSON.parse(process.env.STATE);
const any = () => true;

const as = (token) => {
	const call = createCall(ORIGIN, async () => token);
	const { sync } = createApi(ORIGIN, async () => token);
	const ask = (method, path, body) =>
		call(method, `/api/v1/${path}`, body, any);
	return {
		ask,
		sync: (accountId) => sync({ accountId, keys: 0, vaults: {} }),
	};
};

// A new account with keys, which has proved them and is in the organisation
async function signUp(email, inviteCode) {
	const answer = await fetch(`${ORIGIN}/api/auth/sign-up/email`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ email, password: randomId(), inviteCode }),
	});
	assert.equal(answer.status, 200, 'sign-up');
	const token = answer.headers.get('set-auth-token');
	const { ask, sync } = as(token);
	const { id: accountId, record, userKey } = await createAccount('a master');
	delete record.pending;
	const vault = await createVault(accountId, userKey, 'Private');
	const { key, name } = vault.record;
	const vaults = [{ id: vault.id, key, name }];
	await ask('POST', 'keys/me', { accountId, record, vaults });
	await ask('POST', `org-invites/${inviteCode}/accept`).catch((error) => {
		// The code of the sign-up may have done it
		if (error.code !== 'I-IV' && error.code !== 'O-MB') throw error;
	});
	await prove(ask, userKey);
	const [org] = (await sync(accountId)).orgs;
	const members = await ask('GET', `orgs/${org.id}/members`);
	const { userId } = members.find(({ id }) => id === org.memberId);
	const me = await createMembershipKey(userId, org.id, userKey);
	await ask('PUT', `orgs/${org.id}/membership-key`, me.record);
	const login = { token, accountId, userId, email };
	return { ask, sync, login, userKey, org, me: me.key };
}

async function prove(ask, userKey) {
	const path = 'keys/me/proof';
	const { id, serverPublicKey, nonce } = await ask(
		'POST',
		`${path}/challenge`
	);
	const tag = await proofTag(userKey, serverPublicKey, nonce);
	await ask('POST', path, { id, tag });
}

async function start() {
	const first = as(state.token);
	const { id: orgId } = await first.ask('POST', 'orgs', { name: 'Smoke' });
	const invite = (by, email, role, teamId) =>
		by.ask('POST', `orgs/${orgId}/invites`, { email, role, teamId });
	const { code } = await invite(first, 'admin@example.com', 'admin');
	const admin = await signUp('admin@example.com', code);
	const { ask, me, org } = admin;
	const from = me.publicKey;

	const orgKey = await createOrgKey();
	await ask('PUT', `orgs/${orgId}/keys`, {
		...{ publicKey: orgKey.publicKey, from },
		wrap: await wrapOrgKey(orgId, 1, org.memberId, orgKey, me, from),
	});

	const teamKey = await createTeamKey();
	const teamId = randomId();
	const teamGrant = async (granteeType, granteeId, publicKey) => ({
		...{ granteeType, granteeId, keyId: 1, from },
		wrap: await wrapTeamKey(
			...[teamId, 1, { type: granteeType, id: granteeId }],
			...[teamKey, me, publicKey]
		),
	});
	await ask('POST', `orgs/${orgId}/teams`, {
		...{ id: teamId, name: 'Team' },
		key: {
			publicKey: teamKey.publicKey,
			grants: [
				await teamGrant('member', org.memberId, from),
				await teamGrant('org', orgId, orgKey.publicKey),
			],
		},
	});

	const vault = await createSharedVault(NAME);
	const grant = async (granteeType, granteeId, publicKey, more) => ({
		...{ granteeType, granteeId, keyId: 1, keyVersion: 1, from },
		wrap: await wrapVaultKey(vault.id, 1, vault.raw, me, publicKey),
		...more,
	});
	const proved = async (type, id, publicKey, right) =>
		grant(type, id, publicKey, {
			right,
			proof: await proveGrant(vault.id, 1, vault.key, {
				...{ type, id, publicKey },
			}),
		});
	await ask('POST', `orgs/${orgId}/vaults`, {
		...{ id: vault.id, name: vault.name },
		grants: [
			await proved('member', org.memberId, from, 'manage'),
			await grant('org', orgId, orgKey.publicKey),
		],
	});
	await ask(
		'POST',
		`vaults/${vault.id}/grants`,
		await proved('team', teamId, teamKey.publicKey, 'read')
	);

	const memberId = randomId();
	const { token } = await ask('POST', `orgs/${orgId}/provisioner`, {
		memberId,
	});
	const access = await createAccess(
		{ orgId, memberId, token },
		orgKey.publicKey
	);
	const member = await invite(admin, 'new@example.com', 'member', teamId);
	return {
		...{ orgId, teamId, memberId, vaultId: vault.id },
		...{ access: access.text, secret: access.secret, code: member.code },
		login: admin.login,
		key: await exportUserKey(admin.userKey),
		publicKey: admin.userKey.publicKey,
	};
}

// What the device of the admin does by itself when it is open
async function handOver() {
	const { orgId, memberId, secret, login } = state;
	const { ask, sync } = as(login.token);
	const seen = await ask('GET', `orgs/${orgId}/provisioner`);
	const members = await ask('GET', `orgs/${orgId}/members`);
	const { keyId, publicKey } = members.find(({ id }) => id === memberId).key;
	assert.equal(
		seen.tag,
		await provisionerTag(secret, orgId, memberId, publicKey)
	);
	const userKey = await importUserKey(state.key, state.publicKey);
	const [org] = (await sync(login.accountId)).orgs;
	const me = await openMembershipKey(login.userId, orgId, org.key, userKey);
	const { own, ...orgKey } = org.orgKey;
	const pair = await openOrgKey(
		...[orgId, orgKey.keyId, org.memberId, own.wrap, me],
		...[own.from, orgKey.publicKey]
	);
	const requests = await ask('GET', `orgs/${orgId}/key-requests`);
	const { id } = requests.find((one) => one.memberId === memberId);
	await ask('POST', `key-requests/${id}/fulfill`, {
		...{ keyId, from: me.publicKey },
		wrap: await wrapOrgKey(
			...[orgId, orgKey.keyId, memberId, pair, me, publicKey]
		),
	});
	return state;
}

// Only the provisioner can give this person the key: nobody else is there
async function join() {
	const { sync, login, me, org } = await signUp(
		'new@example.com',
		state.code
	);
	for (let tries = 0; tries < 30; tries++) {
		const { orgs, vaults } = await sync(login.accountId);
		const { key, own } = orgs[0].teams.find(
			({ id }) => id === state.teamId
		);
		if (!own) {
			await sleep(1000);
			continue;
		}
		const team = await openTeamKey(
			...[state.teamId, key.keyId],
			...[{ type: 'member', id: org.memberId }, own.wrap, me],
			...[own.from, key.publicKey]
		);
		const vault = vaults.find(({ id }) => id === state.vaultId);
		const { from, version } = vault.shared;
		const opened = await openVaultKey(
			vault.id,
			{ from, key: vault.key, version },
			team
		);
		const name = await openVaultName(
			...[vault.id, version, opened.key, vault.name]
		);
		assert.equal(name, NAME);
		return 'the vault of the team is open';
	}
	throw new Error('No key of the team');
}

const steps = { start, 'hand over': handOver, join };
console.log(JSON.stringify(await steps[process.env.STEP]()));
