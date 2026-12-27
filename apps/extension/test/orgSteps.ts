// What people do with an organisation in the tests, each on a device of their own
import {
	createSharedVault,
	createTeamKey,
	openMembershipKey,
	proveGrant,
	sealItem,
	wrapTeamKey,
	wrapVaultKey,
	type ItemContent,
	type KeyPair,
} from '@wirelock/core';
import type { Right } from '@wirelock/client';
import { openItems, openVaults } from '../utils/open';
import { acceptPin, orgReportItem, syncOrgKeys } from '../utils/orgKeys';
import { readRecords } from '../utils/records';
import { serverArea } from '../utils/serverArea';
import { runSync } from '../utils/syncRunner';
import { Person, idOf, OrgServer } from './orgServer';
import { PASSWORD, closePages, openPage, state, type Page } from './pages';
import { expect } from 'vitest';

// Ann owns the organisation, and Ben may write in its vault, which has one entry
export async function team() {
	const org = new OrgServer();
	const ann = await Person.create('ann', org, PASSWORD);
	const ben = await Person.create('ben', org, PASSWORD);
	org.join('ann', 'owner');
	org.join('ben');
	await work(ann);
	await work(ben);
	await work(ann);
	const id = await share('Team', ann, {
		'member:ann': 'manage',
		'member:ben': 'write',
	});
	await work(ann);
	await confirm(ann);
	await work(ben);
	expect(await shown(ben)).toEqual([['Team', 'In Team']]);
	return { org, ann, ben, id };
}

// `undefined`: no access any more
export function setRight(
	org: OrgServer,
	vault: string,
	who: string,
	right?: Right
) {
	const { grants } = org.vaults.get(vault)!;
	const grant = grants.get(`member:${who}`)!;
	if (right) grants.set(`member:${who}`, { ...grant, right });
	else grants.delete(`member:${who}`);
	org.touch();
}

// An unlocked page on the device of `person`
export const onPage = <T>(person: Person, task: (page: Page) => Promise<T>) =>
	person.on(async () => {
		const page = await openPage();
		expect(await page.auth.unlock(PASSWORD)).toBe(true);
		await state(page, 'open');
		await page.store.load();
		try {
			return await task(page);
		} finally {
			await page.auth.lock();
			closePages();
		}
	});

// As an open page does: until a pass changes nothing
export async function work(person: Person): Promise<void> {
	await person.on(async () => {
		await runSync();
		for (let n = 0; n < 12; n++)
			if (!(await syncOrgKeys(person.opened, () => true))) return;
		throw new Error('It does not end');
	});
}

// One pass, without those which follow
export const pass = (person: Person) =>
	person.on(async () => {
		await runSync();
		await syncOrgKeys(person.opened, () => true);
	});

export const report = (person: Person) =>
	person.on(() => orgReportItem.getValue());
export const warnings = async (person: Person) =>
	(await report(person))?.warnings ?? [];
// The user lets everything pass which waits for a click
export async function confirm(person: Person): Promise<void> {
	for (const warning of await warnings(person))
		if (warning.reason === 'confirm')
			await person.on(() =>
				acceptPin(person.opened, warning, warning.key!)
			);
	await work(person);
}
export const keyOf = ({ name, org, opened }: Person): Promise<KeyPair> =>
	openMembershipKey(
		...([`user-${name}`, org.id] as const),
		...([org.members.get(name)!.key!, opened.userKey] as const)
	);

// What the device shows of the shared vaults
export const shown = (person: Person) =>
	person.on(async () => {
		const records = await readRecords(serverArea);
		const vaults = await openVaults(records, person.opened);
		const { items } = await openItems(records, vaults, person.opened);
		return [...vaults]
			.filter(([id]) => records.vaults.get(id)?.org)
			.map(([id, { name }]) => [
				name,
				...items
					.filter((i) => i.vaultId === id)
					.map((i) => (i.type === 'note' ? i.title : i.type))
					.sort(),
			]);
	});

// By somebody who has the key of the vault. `grantee`: as in the vaults of `OrgServer`
export function proofFor(
	org: OrgServer,
	grantee: string,
	{ id: vault, key, version = 1 }: VaultKey
): Promise<string> {
	const [type, name] = grantee.split(':');
	if (type === 'team')
		return proveGrant(vault, version, key, { type, id: name });
	const { id, key: own } = org.members.get(name)!;
	const { publicKey } = own!;
	const member = { type: 'member' as const, id, publicKey };
	return proveGrant(vault, version, key, member);
}
interface VaultKey {
	id: string;
	key: CryptoKey;
	version?: number;
}

// A vault with an entry, sealed by `by` for each of the grantees
export async function share(
	name: string,
	by: Person,
	grants: Record<string, Right>,
	key?: KeyPair,
	as?: string
): Promise<string> {
	const { org } = by;
	const me = key ?? (await keyOf(by));
	const vault = await createSharedVault(name, as);
	const { id } = vault;
	const publicOf = (grantee: string) => {
		const [kind, to] = grantee.split(':');
		if (kind === 'org') return org.orgKey!.publicKey;
		return kind === 'team'
			? org.teams.get(to)!.key!.publicKey
			: org.members.get(to)!.key!.publicKey;
	};
	const sealed = await Promise.all(
		Object.entries(grants).map(async ([grantee, right]) => {
			const to = publicOf(grantee);
			const wrap = await wrapVaultKey(id, 1, vault.raw, me, to);
			const grant = { right, from: me.publicKey, wrap };
			if (grantee === 'org') return [grantee, grant] as const;
			const proof = await proofFor(org, grantee, vault);
			return [grantee, { ...grant, proof }] as const;
		})
	);
	org.vaults.set(id, {
		...{ id, org: org.id, name: vault.name, revision: 1, seq: 1 },
		...{ epoch: idOf(`epoch-${name}`), version: 1, stale: false },
		grants: new Map(sealed),
	});
	const item = idOf(`item-${name}`);
	const content = {
		...{ type: 'note' as const, title: `In ${name}`, content: '' },
		...{ parentId: null, createdAt: 1 },
	};
	org.items.set(item, {
		...(await sealItem(id, vault.key, item, content)),
		...{ id: item, t: null, revision: 1, kv: 1, editedAt: 1, seq: 1 },
		moved: false,
	});
	return id;
}

export async function addTeam(id: string, by: Person, members: Person[]) {
	const { org } = by;
	const me = await keyOf(by);
	const team = await createTeamKey();
	const to = { type: 'member' as const, id: org.memberId(by.name) };
	const wrap = await wrapTeamKey(id, 1, to, team, me, me.publicKey);
	org.teams.set(id, {
		id,
		members: new Set([by, ...members].map(({ name }) => name)),
		key: { keyId: 1, publicKey: team.publicKey, stale: false },
		wraps: new Map([[by.name, { from: me.publicKey, wrap }]]),
	});
	return team;
}

// `by`, who works with the server, seals an entry under the id `as`. Returns the step
// which puts it into the vault.
export async function plant(
	by: Person,
	vault: string,
	as: string,
	content: ItemContent
): Promise<() => void> {
	const record = await by.on(async () => {
		const vaults = await openVaults(
			await readRecords(serverArea),
			by.opened
		);
		return sealItem(vault, vaults.get(vault)!.key, as, content);
	});
	return () => {
		by.org.items.set(as, {
			...record,
			...{ id: as, t: null, revision: 1, kv: 1, editedAt: 1, seq: 99 },
			moved: false,
		});
		by.org.touch();
	};
}

// The server hands out a key for the vault which `who` cannot open
export function closeVault(org: OrgServer, vault: string, who: string) {
	const { grants } = org.vaults.get(vault)!;
	const [, other] = [...grants].find(([to]) => to !== `member:${who}`)!;
	const grant = grants.get(`member:${who}`)!;
	grants.set(`member:${who}`, { ...grant, wrap: other.wrap });
	org.touch();
}
