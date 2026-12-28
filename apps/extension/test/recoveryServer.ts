// The part of the server for a recovery, by the rules of docs/protocol.md
import type { AccountRecord } from '@wirelock/core';
import type { KeysDto, SyncAnswer } from '@wirelock/client';
import type { OrgServer } from './orgServer';
import type { TestServer } from './server';

type Call = Parameters<TestServer['intercept']>[0];
interface Next {
	record: AccountRecord;
	since: number;
	token: string;
}
interface Request {
	id: string;
	person: string;
	userKeyId: number;
	membershipKeyId: number;
	since: number;
}
type Body = Record<string, never> & {
	accountId: string;
	record: AccountRecord;
	keyId: number;
	userKeyId: number;
	publicKey: string;
	membershipKeyId: number;
	orgKeyId: number;
	wrap: string;
	vaults: { id: string; key: string }[];
	memberships: { orgId: string; keyId: number; wrap: string }[];
};

const say = (status: number, data?: unknown) =>
	new Response(data === undefined ? null : JSON.stringify(data), { status });
const no = (code: string, status = 409) => say(status, { code });

// A challenge for the key of an old record
const OLD = 'old ';

export class RecoveryDesk {
	readonly servers = new Map<string, TestServer>();
	readonly nexts = new Map<string, Next>();
	requests: Request[] = [];
	// `keyId` of old records, by token
	private readonly proven = new Map<string, Set<number>>();
	private count = 0;

	constructor(private readonly org: OrgServer) {}

	private keysOf = (person: string): KeysDto | null =>
		this.servers.get(person)!.data.data.keys;

	// As the server tells it to every device of the person
	of(person: string): SyncAnswer['recovery'] {
		const next = this.nexts.get(person);
		const keyId = next?.record.keyId ?? this.keysOf(person)?.record.keyId;
		const requests = this.requests
			.filter((one) => one.person === person && one.userKeyId === keyId)
			.map(({ id, since }) => ({ id, org: this.org.id, since }));
		if (!next && requests.length === 0) return undefined;
		return {
			next: next
				? {
						...{ keyId: next.record.keyId, since: next.since },
						publicKey: next.record.publicKey,
					}
				: null,
			requests,
		};
	}

	private targetOf(person: string) {
		const next = this.nexts.get(person);
		if (next) return next.record;
		const { key } = this.org.members.get(person)!;
		return key!.userKeyId === undefined && !key!.from
			? null
			: this.keysOf(person)!.record;
	}

	private isHolder(person: string): boolean {
		const { key, role, resting } = this.org.members.get(person)!;
		return (
			!!this.org.orgKey?.wraps.has(person) &&
			key?.userKeyId === undefined &&
			role !== 'member' &&
			!resting
		);
	}

	list(person: string) {
		const { org } = this;
		if (!org.recovery || !this.isHolder(person)) return [];
		return this.requests.flatMap((request) => {
			const { id, person: name, userKeyId, since } = request;
			const target = this.targetOf(name);
			const { id: memberId, key, recovery } = org.members.get(name)!;
			if (name === person || target?.keyId !== userKeyId || !recovery)
				return [];
			return [
				{
					...{ id, memberId, userKeyId, since },
					publicKey: target.publicKey,
					membershipKeyId: key!.keyId,
					membershipPublicKey: key!.publicKey,
					orgKeyId: org.orgKey!.keyId,
					wrap: recovery.wrap,
				},
			];
		});
	}

	// The seven days are over
	expire(person: string): void {
		this.nexts.delete(person);
		this.requests = this.requests.filter((one) => one.person !== person);
	}

	// The pending record becomes the active one. Of the other sessions none is left.
	activate(person: string): void {
		const next = this.nexts.get(person);
		if (!next) return;
		const server = this.servers.get(person)!;
		const { data } = server.data;
		const { record, sealed = [], ...rest } = data.keys!;
		const { keyId } = record;
		data.keys = {
			...{ ...rest, record: next.record, revision: rest.revision + 1 },
			sealed: [...sealed, { keyId, record }],
		};
		for (const vault of data.vaults.values()) {
			if (vault.key === null || vault.sealed) continue;
			vault.sealed = keyId;
			vault.seq++;
		}
		const { key } = this.org.members.get(person)!;
		if (key) key.userKeyId ??= keyId;
		this.nexts.delete(person);
		server.endAllBut(next.token);
	}

	private dropSealed(person: string): void {
		const { data } = this.servers.get(person)!.data;
		const { key } = this.org.members.get(person)!;
		const isNeeded = (keyId: number) =>
			key?.userKeyId === keyId ||
			[...data.vaults.values()].some(
				(vault) => vault.key !== null && vault.sealed === keyId
			);
		const { sealed = [], ...rest } = data.keys!;
		const left = sealed.filter(({ keyId }) => isNeeded(keyId));
		data.keys = { ...rest, ...(left.length > 0 && { sealed: left }) };
	}

	private restore(person: string, token: string, sent: Body): Response {
		const { keyId, vaults, memberships } = sent;
		const { data } = this.servers.get(person)!.data;
		if (!this.proven.get(token)?.has(keyId)) return no('K-PR', 403);
		if (!data.keys!.sealed?.some((old) => old.keyId === keyId))
			return no('NF', 404);
		const own = [...data.vaults.values()].filter(
			(vault) => vault.key !== null && vault.sealed === keyId
		);
		const member = this.org.members.get(person)!;
		const isWanted = member.key?.userKeyId === keyId && !member.resting;
		const names = [
			vaults.map(({ id }) => id),
			memberships.map((one) => `${one.orgId} ${one.keyId}`),
		];
		const wanted = [
			own.map(({ id }) => id),
			isWanted ? [`${this.org.id} ${member.key!.keyId}`] : [],
		];
		const text = (lists: string[][]) =>
			JSON.stringify(lists.map((list) => list.sort()));
		if (text(names) !== text(wanted)) return no('R-SET');
		for (const { id, key } of vaults) {
			const vault = data.vaults.get(id)!;
			Object.assign(vault, { key, revision: vault.revision + 1 });
			vault.seq++;
			delete vault.sealed;
		}
		for (const { wrap } of memberships) {
			if (typeof wrap !== 'string') return no('V-IP', 400);
			member.key = { ...member.key!, wrap };
			delete member.key.userKeyId;
			delete member.key.from;
		}
		this.dropSealed(person);
		data.keys!.revision++;
		return say(200, { revision: data.keys!.revision });
	}

	// The routes of this part; undefined: another one
	answer(person: string, call: Call): Response | undefined {
		const { method, path, headers } = call;
		const body = call.body as Body;
		const server = this.servers.get(person);
		if (!server) return undefined;
		const token = headers.get('authorization')?.slice(7) ?? '';
		const session = server.session(token);
		const route = `${method} ${path.slice('/api/v1/'.length)}`;
		if (route === 'POST keys/me/proof/challenge') {
			if (body?.keyId === undefined) return undefined;
			const { sealed = [] } = this.keysOf(person) ?? {};
			return sealed.some(({ keyId }) => keyId === body.keyId)
				? say(201, {
						id: `${OLD}${body.keyId}`,
						serverPublicKey: `CQ${'A'.repeat(41)}`,
						nonce: 'A'.repeat(43),
					})
				: no('NF', 404);
		}
		if (route === 'POST keys/me/proof') {
			const { id } = call.body as { id: string };
			const keyId = id.startsWith(OLD) ? +id.slice(OLD.length) : 0;
			const all = this.proven.get(token) ?? new Set();
			this.proven.set(token, all.add(keyId));
			return undefined;
		}
		const isMine =
			/^(PUT|DELETE) keys\/me\/next$|^POST keys\/me\/restore$/.test(
				route
			);
		const isRequest = /recovery-requests/.test(route);
		if (!isMine && !isRequest) return undefined;
		if (!session) return no('A-UA', 401);
		const hasProof = this.proven.get(token)?.has(0);
		const keys = this.keysOf(person);
		if (route === 'PUT keys/me/next') {
			if (!session.fresh) return no('A-RA', 403);
			if (!keys) return no('K-NF', 404);
			const { accountId, record } = body;
			if (
				accountId !== keys.accountId ||
				record.keyId !== keys.record.keyId + 1
			)
				return no('K-VER');
			if (record.publicKey === keys.record.publicKey)
				return no('V-IP', 400);
			this.expire(person);
			this.nexts.set(person, { record, since: Date.now(), token });
			return say(204);
		}
		if (route === 'DELETE keys/me/next') {
			if (!hasProof) return no('K-PR', 403);
			if (!this.nexts.has(person)) return no('NF', 404);
			this.expire(person);
			return say(204);
		}
		if (route === 'POST keys/me/restore')
			return hasProof
				? this.restore(person, token, body)
				: no('K-PR', 403);
		return this.request(person, route, body, !!hasProof);
	}

	private request(
		person: string,
		route: string,
		body: Body,
		hasProof: boolean
	): Response {
		const { org } = this;
		const member = org.members.get(person);
		// Whoever has made a request can withdraw it, wherever they are
		const isOwn = this.requests.some(
			({ id, person: by }) =>
				by === person && route === `DELETE recovery-requests/${id}`
		);
		if (!member || (member.resting && !isOwn)) return no('NF', 404);
		const { key, recovery } = member;
		if (route === `POST orgs/${org.id}/recovery-requests`) {
			if (!org.recovery) return no('RC-OFF');
			if (!key) return no('M-NF');
			if (recovery?.orgKeyId !== org.orgKey!.keyId) return no('RC-NW');
			const target = this.targetOf(person);
			if (!target) return no('RC-NK');
			const others = [...org.members.keys()].filter((p) => p !== person);
			if (!others.some((other) => this.isHolder(other)))
				return no('RC-NH');
			const open = this.requests.find(
				(one) => one.person === person && one.userKeyId === target.keyId
			);
			if (open) return say(201, { id: open.id });
			const id = `recovery-${++this.count}`;
			this.requests.push({
				...{ id, person, userKeyId: target.keyId },
				...{ membershipKeyId: key.keyId, since: Date.now() },
			});
			return say(201, { id });
		}
		const isHolder = !!org.orgKey?.wraps.has(person);
		if (route === `GET orgs/${org.id}/recovery-requests`) {
			if (!hasProof) return no('K-PR', 403);
			if (!isHolder) return no('A-NATR', 403);
			if (key?.userKeyId !== undefined) return no('M-SL');
			const path = `/api/v1/orgs/${org.id}/recovery-requests`;
			return say(200, org.lie(path, this.list(person)));
		}
		const id = route.split('/')[1];
		const found = this.requests.find((one) => one.id === id);
		if (route === `DELETE recovery-requests/${id}`) {
			if (!found) return no('NF', 404);
			if (found.person !== person) {
				if (!hasProof) return no('K-PR', 403);
				if (!isHolder) return no('A-NATR', 403);
			}
			this.requests = this.requests.filter((one) => one !== found);
			return say(204);
		}
		if (route !== `POST recovery-requests/${id}/approve`)
			throw new Error(`No route: ${route}`);
		if (!hasProof) return no('K-PR', 403);
		if (!found) return no('NF', 404);
		if (found.person === person) return no('RC-SELF', 403);
		if (!isHolder) return no('A-NATR', 403);
		const seen = this.list(person).find((one) => one.id === id);
		if (!seen) return no('NF', 404);
		if (
			seen.userKeyId !== body.userKeyId ||
			seen.publicKey !== body.publicKey ||
			seen.membershipKeyId !== body.membershipKeyId ||
			seen.orgKeyId !== body.orgKeyId
		)
			return no('RC-GONE');
		this.activate(found.person);
		const target = org.members.get(found.person)!;
		const from = org.orgKey!.publicKey;
		target.key = { ...target.key!, wrap: body.wrap, from };
		delete target.key.userKeyId;
		this.dropSealed(found.person);
		this.requests = this.requests.filter((one) => one !== found);
		return say(204);
	}
}
