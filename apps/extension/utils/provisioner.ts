// The provisioner of an organisation: docs/protocol.md. The device which makes its access
// keeps the secret of it, so that it recognises the key of the provisioner by itself. All
// others compare the fingerprint: `orgKeys.ts`.
import {
	ApiError,
	isProvisioner,
	type MemberDto,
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

const DAY = 24 * 60 * 60_000;

// `refused`: the server has named another key. Then it does not get old, or the user
// would be asked to compare that one.
interface Note {
	memberId: string;
	sealed: string;
	at: number;
	refused?: true;
}
const noteKey = (org: string) => `srv:access:${org}`;
export const forgetAccess = (org: string) =>
	browser.storage.local.remove(noteKey(org));

async function readNote(org: string): Promise<Note | undefined> {
	const key = noteKey(org);
	const stored: unknown = Reflect.get(
		await browser.storage.local.get(key),
		key
	);
	const note = stored as Note | undefined;
	if (!note || note.refused || Date.now() - note.at < DAY) return note;
	await forgetAccess(org);
	return undefined;
}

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
	const note: Note = { memberId, sealed, at: Date.now() };
	await writeBeside(opened, async () => ({ [noteKey(id)]: note }));
	return text;
}

export async function removeProvisioner(ask: Ask, id: string): Promise<void> {
	await ask('DELETE', path(id)).catch(unlessGone);
	await forgetAccess(id);
}

// `proven`: the member has got the access which this device has made. `forged`: the server
// says so, but it has not. `unknown`: until the next pass, as `read` got no answer.
// Undefined: this device cannot tell.
export async function checkProvisioner(
	opened: Opened,
	id: string,
	members: MemberDto[],
	read: () => Promise<ProvisionerDto | null | undefined>
): Promise<
	| { id: string; key: PublicKey; result: 'proven' | 'forged' | 'unknown' }
	| undefined
> {
	const note = await readNote(id);
	const member = members.find((one) => one.id === note?.memberId);
	if (!note || !member?.key) return undefined;
	const { memberId, sealed } = note;
	// Not after a recovery
	const secret = await openAccess(
		...([id, memberId, sealed, opened.userKey] as const)
	).catch(() => null);
	if (!secret) return undefined;
	const { key } = member;
	const about = { id: memberId, key };
	const found = await read();
	if (found === undefined) return { ...about, result: 'unknown' };
	const tag = await provisionerTag(
		...([secret, id, memberId, key.publicKey] as const)
	);
	if (found?.memberId === memberId && found.tag === tag)
		return { ...about, result: 'proven' };
	const refused: Note = { ...note, refused: true };
	await writeBeside(opened, async () => ({ [noteKey(id)]: refused }));
	return { ...about, result: 'forged' };
}
