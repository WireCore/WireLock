import prisma from '../../src/database.js';
import { cloud, ISSUER } from './cloudEnv.js';
import { contract, person } from './cloudSignIn.js';
import type { AdminTokenChanges } from './fakeWireCloud.js';
import { inject } from './http.js';

export const URL_PATH = '/wc/v1/events';

let sequence = 0;
/// Before each test: the first event is `e1` again.
export const resetEvents = () => void (sequence = 0);

export const event = (type: string, fields: object = {}) => {
	sequence++;
	return { id: `e${sequence}`, type, sequence, at: 'now', ...fields };
};
export const snapshot = (
	rows: [string, string, string?][],
	fields: object = {}
) =>
	event('membership.snapshot', {
		memberships: rows.map(([company, account, role = 'member']) => ({
			company,
			account,
			role,
		})),
		...fields,
	});

export const deliver = async (
	events: unknown,
	changes?: AdminTokenChanges,
	scope = 'events:write'
) => {
	const token = await cloud.adminToken(scope, changes);
	return inject({
		method: 'POST',
		url: URL_PATH,
		headers: { authorization: `Bearer ${token}` },
		payload: { events },
	});
};

/// Someone with these companies, of WireCloud's id `sub`.
export const who = (sub: string, companies: object[], over: object = {}) =>
	person({
		sub,
		email: `${sub}@example.com`,
		wc: contract({
			memberships: companies,
			private_access: false,
			...over,
		}),
	});

export const localId = async (kind: string, externalId: string) =>
	(
		await prisma.externalRef.findUniqueOrThrow({
			where: {
				issuer_kind_externalId: { issuer: ISSUER, kind, externalId },
			},
		})
	).localId;
