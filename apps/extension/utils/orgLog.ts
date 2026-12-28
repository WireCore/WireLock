// What the log of an organisation says, from what the server has written. It proves
// nothing: the server can leave out, invent and change events.
import type { LogEvent } from './orgs';

export const GROUPS = [
	...(['org', 'invite', 'member', 'key'] as const),
	...(['team', 'vault', 'grant', 'entry'] as const),
];
export type Group = (typeof GROUPS)[number];

const of = (group: Group, prefix: string, names: string) =>
	names.split(' ').map((name) => [`${prefix}.${name}`, group] as const);
// Every action of the server which has words here, by group
export const LOGGED: ReadonlyMap<string, Group> = new Map([
	...of('org', 'org', 'create rename delete suspend resume'),
	...of('org', 'policy', 'change'),
	...of('invite', 'invite', 'create delete'),
	...of('member', 'member', 'join role leave remove'),
	...of('key', 'member', 'key renew'),
	...of('key', 'orgkey', 'create renew give lose'),
	...of('key', 'recovery', 'request withdraw deny approve'),
	...of('team', 'team', 'create rename delete add remove'),
	...of('key', 'teamkey', 'create renew give lose unopened'),
	...of('key', 'provisioner', 'create setup remove'),
	...of('vault', 'vault', 'create rename renew cleared delete'),
	...of('grant', 'grant', 'give change withdraw unopened'),
	...of('entry', 'entry', 'create change trash restore delete'),
]);

export interface Words {
	member: (id: string) => string;
	team: (id: string) => string;
	vault: (id: string) => string;
	role: (role: string) => string;
	right: (right: string) => string;
	admins: string;
	// What was switched: on or off
	switched: (rule: 'adminsSeeAll' | 'recovery', isOn: boolean) => string;
}

// The names in the sentence of an event. Anything may be missing or of another type.
export function wordsOf(
	{ action, data }: Pick<LogEvent, 'action' | 'data'>,
	words: Words
): Record<string, string> {
	const read = (name: string): string => {
		const value: unknown = new Map<string, unknown>(
			Object.entries(data)
		).get(name);
		return typeof value === 'string' ? value : '';
	};
	const type = read('granteeType');
	const change = action === 'member.role' ? words.role : words.right;
	return {
		who:
			type === 'org'
				? words.admins
				: type === 'team'
					? words.team(read('granteeId'))
					: words.member(read('memberId') || read('granteeId')),
		team: words.team(read('teamId')),
		vault: words.vault(read('vaultId')),
		role: words.role(read('role')),
		right: words.right(read('right')),
		from: change(read('from')),
		to: change(read('to')),
		what: (['adminsSeeAll', 'recovery'] as const)
			.flatMap((rule) => {
				const isOn: unknown = Reflect.get(data, rule);
				return typeof isOn === 'boolean'
					? [words.switched(rule, isOn)]
					: [];
			})
			.join(', '),
	};
}
