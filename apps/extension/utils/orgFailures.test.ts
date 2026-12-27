import { ApiError, Unreachable } from '@wirelock/client';
import { expect, it } from 'vitest';
import de from '../locales/de.json';
import en from '../locales/en.json';
import { orgFailureOf, type Form } from './orgFailures';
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
	expect(orgFailureOf(new StorageError('changed')).text).toBe('keys.changed');
	expect(orgFailureOf(new Unreachable()).text).toBe('server.unreachableText');
	expect(orgFailureOf(new ApiError('XX', 409)).text).toBe('server.failed');
});
