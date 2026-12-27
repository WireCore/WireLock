import { ApiError, Unreachable } from '@wirelock/client';
import { expect, it } from 'vitest';
import de from '../locales/de.json';
import en from '../locales/en.json';
import { orgFailureOf } from './orgFailures';
import { StorageError } from './records';

const textAt = (texts: object, key: string) =>
	key
		.split('.')
		.reduce<unknown>(
			(at, name) => Reflect.get(at as object, name),
			texts
		) as string | undefined;

// By route, those of docs/protocol.md which the views of an organisation use
const CODES = {
	'POST /orgs': ['A-NATR', 'O-MO', 'V-IP', 'WC-MG'],
	'GET /orgs/<id>/members': ['NF'],
	'PATCH /orgs/<id>/members/<id>': ['A-NATR', 'NF', 'O-LO', 'O-LK', 'O-LM'],
	'DELETE /orgs/<id>/members/<id>': ['O-LO', 'O-LK', 'T-LK', 'O-LM', 'NF'],
	'POST /orgs/<id>/invites': ['O-MB', 'O-MI', 'NF', 'V-IP', 'A-NATR'],
	'GET, DELETE /orgs/<id>/invites': ['NF', 'A-NATR', 'WC-MG'],
	'/org-invites/<code>': ['I-IV', 'O-MB', 'O-FL', 'RL'],
	'GET /vaults/<id>/grants': ['K-NF', 'K-PR', 'NF'],
	all: ['A-UA'],
};

it.each(Object.entries(CODES))(
	'%s: each error says something of its own in both languages',
	(_, codes) => {
		for (const code of codes) {
			const { title, text } = orgFailureOf(new ApiError(code, 409));
			expect(text, code).not.toBe('server.failed');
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
