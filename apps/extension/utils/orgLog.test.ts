import { describe, expect, it } from 'vitest';
import { createI18n } from 'vue-i18n';
import service from '../../server/src/services/AuditService.ts?raw';
import de from '../locales/de.json';
import en from '../locales/en.json';
import { LOGGED, wordsOf, type Words } from './orgLog';

const words: Words = {
	member: (id) => `M(${id})`,
	team: (id) => `T(${id})`,
	vault: (id) => `V(${id})`,
	role: (role) => `role ${role}`,
	right: (right) => `right ${right}`,
	admins: 'admins',
	switched: (rule, isOn) => `${rule} ${isOn}`,
};
const list = /ACTIONS = \[([^\]]*)\]/.exec(service)?.[1] ?? '';
const actions = [...list.matchAll(/'([\w.]+)'/g)].map((match) => match[1]);

// What the server writes, for the sentences with names
const ids = { vaultId: 'v', granteeType: 'member', granteeId: 'm' };
const DATA: Record<string, object> = {
	'invite.create': { inviteId: 'i', role: 'admin' },
	'member.join': { memberId: 'm', role: 'member' },
	'member.role': { memberId: 'm', userId: 'u', from: 'member', to: 'admin' },
	'member.leave': { memberId: 'm', role: 'member' },
	'member.remove': { memberId: 'm', userId: 'u', role: 'member' },
	'policy.change': { adminsSeeAll: false, recovery: false },
	'team.create': { teamId: 't' },
	'team.add': { teamId: 't', memberId: 'm' },
	'team.remove': { teamId: 't', memberId: 'm' },
	'teamkey.give': { teamId: 't', ...ids, keyId: 1 },
	'teamkey.lose': { teamId: 't', memberId: 'm', keyId: 1 },
	'grant.give': { ...ids, right: 'read' },
	'grant.change': { ...ids, from: 'read', to: 'write' },
	'grant.withdraw': ids,
};

describe.each(Object.entries({ de, en }))('the log in %s', (locale, texts) => {
	const i18n = createI18n({
		legacy: false,
		locale,
		messages: { [locale]: texts },
	}).global;

	it('has words for every action of the server', () => {
		expect(actions.length).toBeGreaterThan(40);
		expect([...LOGGED.keys()].sort()).toEqual([...actions].sort());
		for (const action of actions) {
			expect(i18n.te(`log.${action}`), action).toBe(true);
			const data = DATA[action] ?? { teamId: 't', memberId: 'm', ...ids };
			const text = i18n.t(
				`log.${action}`,
				wordsOf({ action, data }, words)
			);
			expect(text, action).not.toMatch(/[{}|]|\(\)|(role|right) (\s|$)/);
		}
	});
});

describe('names in the log', () => {
	it('takes what is missing or of another type as unknown', () => {
		const data = JSON.parse(
			'{"vaultId": 7, "memberId": {"a": 1}, "__proto__": {"teamId": "t"}}'
		) as object;
		expect(wordsOf({ action: 'grant.give', data }, words)).toMatchObject({
			...{ who: 'M()', team: 'T()', vault: 'V()', right: 'right ' },
			what: '',
		});
	});

	it('names teams and the organisation as those who get access', () => {
		const who = (granteeType: string) =>
			wordsOf(
				{ action: 'grant.give', data: { granteeType, granteeId: 'x' } },
				words
			).who;
		expect(who('team')).toBe('T(x)');
		expect(who('org')).toBe('admins');
		expect(who('member')).toBe('M(x)');
	});
});
