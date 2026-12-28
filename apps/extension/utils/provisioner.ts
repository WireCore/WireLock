// The provisioner of an organisation: docs/protocol.md. The device which makes its access
// keeps the secret of it, so that it recognises the key of the provisioner by itself. All
// others compare the fingerprint: `orgKeys.ts`.
import {
	ApiError,
	isProvisioner,
	type MemberDto,
	type OrgDto,
	type ProvisionerDto,
} from '@wirelock/client';
import {
	createAccess,
	openAccess,
	provisionerTag,
	randomId,
	sealAccess,
} from '@wirelock/core';
import type { Opened } from '../composables/useAuth';
import { unlessGone } from './orgs';
import { openOrg, orgToSeal } from './orgVaults';
import { StorageError } from './records';
import { writeBeside, type Ask, type PublicKey } from './sharedKeys';

// Of the newest access which this device has made. `sealed`: its secret, until the
// provisioner is proven, however long that takes. `key`: that of the proven one, which
// never changes, so another one is not its own.
interface Note {
	memberId: string;
	sealed?: string;
	key?: PublicKey;
}
const noteKey = (org: string) => `srv:access:${org}`;
const forgetAccess = (org: string) =>
	browser.storage.local.remove(noteKey(org));
export async function readNote(org: string): Promise<Note | undefined> {
	const key = noteKey(org);
	const stored: unknown = await browser.storage.local.get(key);
	return Reflect.get(stored as object, key) as Note | undefined;
}
const writeNote = (opened: Opened, org: string, note: Note) =>
	writeBeside(opened, async () => ({ [noteKey(org)]: note }));

// The provisioner is a member with nothing but the key of the organisation, and no
// person. Whoever the server marks as one and who reaches more is shown like all others:
// the mark must hide nobody.
export const isOnlyService = (
	org: Pick<OrgDto, 'teams'> | undefined,
	member: Pick<MemberDto, 'id' | 'role' | 'service'>
): boolean =>
	!!member.service &&
	member.role === 'member' &&
	!org?.teams?.some(({ members }) => members.includes(member.id));

const path = (org: string) => `orgs/${encodeURIComponent(org)}/provisioner`;
const isToken = (value: unknown): value is { token: string } =>
	typeof (value as { token?: unknown } | null)?.token === 'string';

export const readProvisioner = (ask: Ask, org: string) =>
	ask('GET', path(org), undefined, isProvisioner);

// The access, to be shown once. It ends the one before.
export async function startProvisioner(
	opened: Opened,
	ask: Ask,
	id: string
): Promise<string> {
	const { org, known } = await openOrg(opened, id);
	if (!org.orgKey) throw new ApiError('O-NK', 409);
	if (!org.adminsSeeAll) throw new ApiError('PV-D36', 409);
	if (org.orgKey.stale) throw new ApiError('R-ORD', 409);
	const orgKey = orgToSeal(org, known.pins);
	if (!orgKey) throw new StorageError('notCompared');
	const memberId = randomId();
	const { token } = await ask('POST', path(id), { memberId }, isToken);
	const { text, secret } = await createAccess(
		{ orgId: id, memberId, token },
		orgKey.publicKey
	);
	const sealed = await sealAccess(id, memberId, secret, opened.userKey);
	await writeNote(opened, id, { memberId, sealed });
	return text;
}

export async function removeProvisioner(ask: Ask, id: string): Promise<void> {
	await ask('DELETE', path(id)).catch(unlessGone);
	await forgetAccess(id);
}

// The provisioner has shown that it has the access of this device
export const noteProven = (
	opened: Opened,
	org: string,
	{ id: memberId, key: { keyId, publicKey } }: { id: string; key: PublicKey }
) => writeNote(opened, org, { memberId, key: { keyId, publicKey } });

const isSame = (a: PublicKey, b: PublicKey) =>
	a.keyId === b.keyId && a.publicKey === b.publicKey;

// Whether another key is named for the provisioner which this device has recognised
export const isForged = (
	note: Note | undefined,
	id: string,
	key: PublicKey
): boolean => !!note?.key && note.memberId === id && !isSame(note.key, key);

// `proven`: the member has got the access which this device has made. `forged`: the server
// says so, but it has not. `unknown`: until the next pass, as `read` got no answer.
// Undefined: there is nothing to tell, or this device cannot.
export async function checkProvisioner(
	opened: Opened,
	id: string,
	note: Note | undefined,
	members: MemberDto[],
	read: () => Promise<ProvisionerDto | null | undefined>
): Promise<
	| { id: string; key: PublicKey; result: 'proven' | 'forged' | 'unknown' }
	| undefined
> {
	if (!note) return undefined;
	const { memberId, sealed } = note;
	const key = members.find((one) => one.id === memberId)?.key;
	if (!sealed)
		return key && isForged(note, memberId, key)
			? { id: memberId, key, result: 'forged' }
			: undefined;
	const secret = await openAccess(
		...([id, memberId, sealed, opened.userKey] as const)
	).catch(() => null);
	const found = secret === null ? null : await read();
	if (found === undefined)
		return key ? { id: memberId, key, result: 'unknown' } : undefined;
	// After a recovery it does not open, and another provisioner is not that of this device
	if (secret === null || found?.memberId !== memberId) {
		await forgetAccess(id);
		return undefined;
	}
	if (!key) return undefined;
	const tag = await provisionerTag(
		...([secret, id, memberId, key.publicKey] as const)
	);
	const result = found.tag === tag ? 'proven' : 'forged';
	return { id: memberId, key, result };
}
