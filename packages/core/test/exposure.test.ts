import { describe, expect, it } from 'vitest';
import { aad } from '../src/aad.ts';
import { utf8 } from '../src/bytes.ts';
import { sealTo } from '../src/envelope.ts';
import { openTicked, sealTicked, type Ticked } from '../src/exposure.ts';
import { createOrgKey } from '../src/org.ts';

const me = await createOrgKey();
const ticked: Ticked = { vault: { at: 5, ids: ['a', 'b'] } };

describe('what was ticked off after an exit', () => {
	it('opens for the same account and key only', async () => {
		const sealed = await sealTicked('account', ticked, me);
		expect(await openTicked('account', sealed, me)).toEqual(ticked);
		for (const call of [
			() => openTicked('other', sealed, me),
			async () => openTicked('account', sealed, await createOrgKey()),
		])
			await expect(call()).rejects.toMatchObject({ code: 'decrypt' });
	});

	it('is refused in another form', async () => {
		for (const value of [
			...[null, [], { vault: null }, { vault: { at: 5 } }],
			...[
				{ vault: { at: '5', ids: [] } },
				{ vault: { at: 5, ids: [1] } },
			],
		]) {
			const sealed = await sealTo(
				...([me, me.publicKey, utf8(JSON.stringify(value))] as const),
				aad('wirelock/exposure-ticked/v1', 'account')
			);
			await expect(
				openTicked('account', sealed, me)
			).rejects.toMatchObject({ code: 'format' });
		}
	});
});
