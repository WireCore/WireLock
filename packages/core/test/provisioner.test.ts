import { expect, it } from 'vitest';
import { createKeyPair } from '../src/account.ts';
import {
	createAccess,
	hashOrgKey,
	openAccess,
	provisionerTag,
	randomId,
	readAccess,
	sealAccess,
} from '../src/index.ts';

const ids = { orgId: '0b8e6f0e-1f0b-4c53-9a51-3f1f0f3e2a11', memberId: 'm-1' };
const token = 'A'.repeat(43);

it('says in one text what a provisioner needs, with a new secret each time', async () => {
	const { publicKey } = await createKeyPair();
	const made = await createAccess(
		{ ...ids, memberId: randomId(), token },
		publicKey
	);
	const read = await readAccess(`  ${made.text}\n`);
	expect(read).toMatchObject({ orgId: ids.orgId, token });
	expect(read.secret).toBe(made.secret);
	expect(read.orgKeyHash).toBe(await hashOrgKey(ids.orgId, publicKey));
	expect(read.orgKeyHash).not.toBe(await hashOrgKey('other', publicKey));
	const again = await createAccess({ ...ids, token }, publicKey);
	expect(again.secret).not.toBe(made.secret);
});

it('refuses an access which was changed, cut off, or is of a later version', async () => {
	const { publicKey } = await createKeyPair();
	const { text } = await createAccess({ ...ids, token }, publicKey);
	for (const wrong of [
		'',
		text.slice(0, -1),
		text.replace('m-1', 'm-2'),
		text.replace('wlp1.', 'wlp2.'),
		`${text}.`,
	])
		await expect(readAccess(wrong)).rejects.toMatchObject({
			code: 'format',
		});
	// The server names the token: it must not bring another field along
	await expect(
		createAccess({ ...ids, token: `${token}.x` }, publicKey)
	).rejects.toMatchObject({ code: 'format' });
});

it('ties the tag to the secret, the organisation, the member and the key', async () => {
	const [key, other] = await Promise.all([createKeyPair(), createKeyPair()]);
	const { secret } = await createAccess({ ...ids, token }, key.publicKey);
	const { secret: wrong } = await createAccess(
		{ ...ids, token },
		key.publicKey
	);
	const tag = await provisionerTag(secret, 'org', 'm-1', key.publicKey);
	const others = await Promise.all([
		provisionerTag(wrong, 'org', 'm-1', key.publicKey),
		provisionerTag(secret, 'org2', 'm-1', key.publicKey),
		provisionerTag(secret, 'org', 'm-2', key.publicKey),
		provisionerTag(secret, 'org', 'm-1', other.publicKey),
	]);
	expect(new Set([tag, ...others]).size).toBe(5);
});

it('keeps the secret for the own user key only', async () => {
	const [own, other] = await Promise.all([createKeyPair(), createKeyPair()]);
	const { secret } = await createAccess({ ...ids, token }, own.publicKey);
	const sealed = await sealAccess('org', 'm-1', secret, own);
	expect(await openAccess('org', 'm-1', sealed, own)).toBe(secret);
	for (const [orgId, memberId, key] of [
		['org2', 'm-1', own],
		['org', 'm-2', own],
		['org', 'm-1', other],
	] as const)
		await expect(
			openAccess(orgId, memberId, sealed, key)
		).rejects.toMatchObject({ code: 'decrypt' });
});
