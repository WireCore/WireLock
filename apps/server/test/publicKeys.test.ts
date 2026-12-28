import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import vectors from '../../../packages/core/test/vectors/vectors.json' with { type: 'json' };
import { publicKey as schema } from '../src/lib/format.js';
import { resetDb } from './helpers/db.js';
import {
	base64,
	call,
	newMember,
	newOrg,
	result,
	wrap,
	type Member,
} from './helpers/orgs.js';
import { id } from './helpers/sync.js';

const { lowOrder } = vectors;
const { record } = vectors.account;

let olga: Member;
beforeEach(async () => {
	await resetDb();
	olga = await newMember('olga', await newOrg(), 'owner');
});

type Route = [method: 'POST' | 'PUT', path: string, body: object];
// Every route which takes a public key to store it or to compare it with a stored one, by
// the model which holds it. The renewal of the membership key comes last: it changes the sender.
const routes = (publicKey: string): Record<string, Route[]> => {
	const org = `orgs/${olga.org}`;
	const team = `teams/${id('t')}`;
	const key = { keyId: 2, publicKey, wrap: wrap() };
	const lists = { teams: [], vaults: [], vouches: [] };
	const account = { accountId: vectors.account.id };
	const { id: vaultId, record: vault } = vectors.vault;
	const vaults = [{ id: vaultId, key: vault.key, name: vault.name }];
	return {
		UserKeys: [
			[
				...(['POST', 'keys/me'] as const),
				{ ...account, record: { ...record, publicKey }, vaults },
			],
			[
				...(['POST', 'service/setup'] as const),
				{
					...{ token: base64(32), newToken: base64(32) },
					...{ key: { publicKey, wrap: wrap() }, tag: base64(32) },
				},
			],
		],
		InactiveKeys: [
			[
				...(['PUT', 'keys/me/next'] as const),
				{ ...account, record: { ...record, keyId: 2, publicKey } },
			],
		],
		OrgKey: [
			[
				...(['PUT', `${org}/keys`] as const),
				{ publicKey, from: olga.key, wrap: wrap() },
			],
			[
				...(['POST', `${org}/keys/renew`] as const),
				{ ...lists, keyId: 2, publicKey, grants: [] },
			],
		],
		TeamKey: [
			[
				...(['POST', `${org}/teams`] as const),
				{ id: id('t'), name: 't', key: { publicKey, grants: [] } },
			],
			['PUT', `${team}/keys`, { keyId: 2, publicKey, grants: [] }],
			[
				...(['POST', `${team}/keys/renew`] as const),
				{ keyId: 2, publicKey, grants: [], vaults: [] },
			],
		],
		MembershipKey: [
			['PUT', `${org}/membership-key`, key],
			['PUT', `${org}/membership-key/mine`, key],
			[
				...(['POST', `${org}/membership-key/renew`] as const),
				{ ...key, ...lists, pinsRevision: 0, pins: wrap() },
			],
			[
				...(['POST', `recovery-requests/${id('r')}/approve`] as const),
				{
					...{ userKeyId: 1, publicKey, membershipKeyId: 1 },
					...{ orgKeyId: 1, wrap: wrap() },
				},
			],
		],
	};
};

describe('a public key to which nothing can be sealed', () => {
	it('is known in every spelling, and no other is taken for one', () => {
		for (const key of lowOrder)
			expect([key, schema.safeParse(key).success]).toEqual([key, false]);
		for (let n = 0; n < 50; n++)
			expect(schema.safeParse(base64(32)).success).toBe(true);
	});

	it('is refused by every route which takes one', async () => {
		const all = (key: string) => Object.values(routes(key)).flat();
		const answers = async (key: string) => {
			const found: [string, unknown][] = [];
			for (const [method, path, body] of all(key))
				found.push([
					`${method} ${path}`,
					await result(call(method, path, olga.headers, body)),
				]);
			return found;
		};
		for (const key of lowOrder.slice(0, 3))
			for (const [route, answer] of await answers(key))
				expect([route, answer]).toEqual([route, '400 V-IP']);
		// It is the key: with another one each of them says something else
		const good = await answers(base64(32));
		expect(good.filter(([, answer]) => answer === '400 V-IP')).toEqual([]);
	});

	// A model which gets such a column has to be added above
	it('has nowhere else to go', () => {
		const text = readFileSync(
			new URL('../prisma/schema.prisma', import.meta.url),
			'utf8'
		);
		const models = [...text.matchAll(/^model (\w+) \{([^}]*)\}/gm)]
			.filter(([, , fields]) =>
				/^\s*(publicKey\s|record\s+Json)/m.test(fields!)
			)
			.map(([, name]) => name);
		expect(models.sort()).toEqual(Object.keys(routes('')).sort());
	});
});
