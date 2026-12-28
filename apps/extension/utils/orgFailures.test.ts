import { ApiError, Unreachable } from '@wirelock/client';
import { expect, it } from 'vitest';
import de from '../locales/de.json';
import en from '../locales/en.json';
import { orgFailureOf, type Form } from './orgFailures';
import { LossError } from '../composables/useServer';
import { StorageError } from './records';
import type { LoginField } from './serverErrors';

const textAt = (texts: object, key: string) =>
	key
		.split('.')
		.reduce<unknown>(
			(at, name) => Reflect.get(at as object, name),
			texts
		) as string | undefined;

// By route, those of docs/protocol.md which the views of an organisation use. `form`:
// where a code means something else than elsewhere; `fields`: those which the form has
const ROUTES: {
	route: string;
	codes: string[];
	form?: Form;
	fields?: LoginField[];
}[] = [
	{
		...{ route: 'POST /orgs', form: 'create' },
		codes: ['A-NATR', 'O-MO', 'V-IP', 'WC-MG'],
	},
	{ route: 'GET /orgs/<id>/members', codes: ['NF'] },
	{
		route: 'PATCH /orgs/<id>/members/<id>',
		codes: ['A-NATR', 'NF', 'O-LO', 'O-LK', 'O-LM'],
	},
	{
		route: 'DELETE /orgs/<id>/members/<id>',
		codes: ['O-LO', 'O-LK', 'T-LK', 'O-LM', 'NF'],
	},
	{
		...{ route: 'POST /orgs/<id>/invites', fields: ['email'] },
		codes: ['O-MB', 'O-MI', 'NF', 'V-IP', 'A-NATR'],
	},
	{
		route: 'GET, DELETE /orgs/<id>/invites',
		codes: ['NF', 'A-NATR', 'WC-MG'],
	},
	{
		...{ route: '/org-invites/<code>', form: 'join', fields: ['invite'] },
		codes: ['I-IV', 'O-MB', 'O-FL', 'RL'],
	},
	{
		...{ route: 'PATCH /orgs/<id>', form: 'create' },
		codes: ['NF', 'V-IP', 'A-NATR', 'WC-MG'],
	},
	{ route: 'DELETE /orgs/<id>', codes: ['NF', 'O-VE', 'A-NATR'] },
	{
		route: 'PATCH /orgs/<id>/policy',
		codes: ['NF', 'O-NK', 'RC-D36', 'T-LK', 'O-LM', 'A-NATR'],
	},
	{
		route: 'PUT /orgs/<id>/keys',
		codes: ['O-KE', 'O-VER', 'M-NF', 'R-ORD', 'A-NATR', 'K-PR'],
	},
	{
		route: 'PUT /teams/<id>/keys',
		codes: ['T-KE', 'T-VER', 'M-NF', 'M-VER', 'O-VER', 'T-LK', 'NF'],
	},
	{
		...{ route: 'POST /orgs/<id>/teams', form: 'newTeam' },
		codes: [
			...['T-FL', 'EX', 'M-NF', 'M-VER', 'O-VER', 'T-LK', 'V-IP'],
			...['A-NATR', 'NF', 'K-NF', 'K-PR', 'WC-MG'],
		],
	},
	{
		...{ route: 'PATCH /teams/<id>, POST …/members/<id>', form: 'team' },
		codes: ['V-IP', 'A-NATR', 'NF', 'WC-MG'],
	},
	{
		route: 'DELETE /teams/<id>, …/members/<id>',
		codes: ['T-VG', 'T-LK', 'O-LM', 'A-NATR', 'NF', 'WC-MG'],
	},
	{
		route: 'DELETE /vaults/<id>/exposure',
		codes: ['S-CF', 'A-NATR', 'NF', 'K-NF', 'K-PR'],
	},
	{
		...{ route: 'POST /orgs/<id>/vaults', form: 'create' },
		codes: [
			...['S-FL', 'O-LIM', 'M-NF', 'M-VER', 'O-VER', 'R-ORD'],
			...['V-IP', 'K-NF', 'K-PR', 'NF'],
		],
	},
	{
		...{ route: 'POST /vaults/<id>/grants', form: 'share' },
		codes: [
			...['A-NATR', 'NF', 'M-NF', 'M-VER', 'T-VER', 'V-VER'],
			...['G-EX', 'R-ORD', 'K-PR', 'K-NF'],
		],
	},
	{
		route: 'PATCH, DELETE /vaults/<id>/grants/<id>',
		codes: ['A-NATR', 'NF', 'O-LM', 'K-PR'],
	},
	{
		route: '…/recovery-requests',
		codes: [
			...['RC-OFF', 'M-NF', 'RC-NW', 'RC-NK', 'RC-NH', 'K-NF', 'NF'],
			...['RL', 'A-NATR', 'M-SL', 'K-PR'],
		],
	},
	{
		...{ route: 'POST /recovery-requests/<id>/approve', form: 'release' },
		codes: ['RC-GONE', 'RC-SELF', 'NF', 'A-NATR', 'M-SL', 'K-PR'],
	},
	{ route: 'PUT, DELETE /keys/me/next', codes: ['K-VER', 'NF', 'K-PR'] },
	{ route: 'POST /keys/me/restore', codes: ['R-SET', 'NF', 'K-PR'] },
	{ route: 'DELETE /orgs/<id>/membership-key', codes: ['M-KE', 'M-NF'] },
	{ route: 'GET /vaults/<id>/grants', codes: ['K-NF', 'K-PR', 'NF'] },
	{ route: 'all', codes: ['A-UA'] },
];

it.each(ROUTES)(
	'$route: each error says something of its own in both languages, for this form',
	({ codes, form, fields = [] }) => {
		for (const code of codes) {
			const error = new ApiError(code, 409);
			const { title, text, field } = orgFailureOf(error, form);
			expect(text, code).not.toBe('server.failed');
			expect([undefined, ...fields], code).toContain(field);
			for (const key of [text, ...(title ? [title] : [])])
				for (const texts of [de, en])
					expect(textAt(texts, key), `${code} ${key}`).toBeTruthy();
		}
	}
);

it('names what an error is about, and no code of its own for others', () => {
	expect(orgFailureOf(new ApiError('O-LM', 409, undefined, ['v']))).toEqual({
		text: 'orgError.lastManager',
		vaults: ['v'],
	});
	expect(orgFailureOf(new ApiError('T-LK', 409, undefined, ['t']))).toEqual({
		text: 'orgError.lastTeamKey',
		teams: ['t'],
	});
	expect(orgFailureOf(new ApiError('T-VG', 409, undefined, ['v']))).toEqual({
		text: 'orgError.teamHasVaults',
		vaults: ['v'],
	});
	// Of a new team nobody would hold the key; of another one somebody still waits for it
	expect(orgFailureOf(new ApiError('T-LK', 409), 'newTeam').text).toBe(
		'orgError.noTeamHolder'
	);
	expect(orgFailureOf(new StorageError('changed'), 'team').text).toBe(
		'orgError.notAdded'
	);
	expect(orgFailureOf(new StorageError('changed')).text).toBe('keys.changed');
	expect(orgFailureOf(new StorageError('changed'), 'share').text).toBe(
		'orgError.notShared'
	);
	expect(orgFailureOf(new Unreachable()).text).toBe('server.unreachableText');
	expect(orgFailureOf(new ApiError('XX', 409)).text).toBe('server.failed');
});

it('lets somebody go on without what stays unsent', () => {
	const error = new LossError(new Map([['unsent', ['wl1:a', 'wl1:b']]]));
	expect(orgFailureOf(error, 'team')).toEqual({
		...{ text: 'orgError.unsent', n: 2, unsent: ['wl1:a', 'wl1:b'] },
	});
});
