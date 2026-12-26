import { beforeEach, expect, it, vi } from 'vitest';
import type * as Mailer from '../src/lib/mailer.js';

const sendMail = vi.hoisted(() => vi.fn<typeof Mailer.sendMail>());
vi.mock('../src/lib/mailer.js', () => ({ sendMail }));

import { createOrgKey } from '@wirelock/core';
import vectors from '../../../packages/core/test/vectors/vectors.json' with { type: 'json' };
import prisma from '../src/database.js';
import { env } from '../src/lib/env.js';
import { buildApp } from '../src/server.js';
import { resetDb } from './helpers/db.js';
import {
	addOrgKey,
	call,
	newMember,
	newOrg,
	result,
	wrap,
	type Member,
} from './helpers/orgs.js';

let org: string;
let olga: Member;
let mia: Member;
let publicKey: string;
beforeEach(async () => {
	await resetDb();
	sendMail.mockReset().mockResolvedValue();
	// Only now: `src/lib/auth.ts` has read it, so nobody has to confirm the address.
	Object.assign(env, { SMTP_HOST: 'mail.example.com' });
	org = await newOrg('Acme\nInc');
	olga = await newMember('olga', org, 'owner');
	await newMember('adam', org, 'admin');
	const gone = await newMember('rob', org, 'admin');
	await prisma.member.update({
		where: { id: gone.id },
		data: { restingAt: new Date() },
	});
	await newMember('max', org);
	mia = await newMember('mia', org);
	await addOrgKey(olga);
	const { headers } = mia;
	const policy = { recovery: true };
	await call('PATCH', `orgs/${org}/policy`, olga.headers, policy);
	const body = { keyId: 1, orgKeyId: 1, wrap: wrap() };
	await call('PUT', `orgs/${org}/membership-key/recovery`, headers, body);
	({ publicKey } = await createOrgKey());
	const record = { ...vectors.account.record, keyId: 2, publicKey };
	const next = { accountId: mia.accountId, record };
	expect(await result(call('PUT', 'keys/me/next', headers, next))).toBe(204);
});

const ask = (language = 'de') =>
	call('POST', `orgs/${org}/recovery-requests`, {
		...mia.headers,
		'accept-language': language,
	});
const approve = async (id: string) =>
	result(
		call('POST', `recovery-requests/${id}/approve`, olga.headers, {
			userKeyId: 2,
			publicKey,
			membershipKeyId: 1,
			orgKeyId: 1,
			wrap: wrap(),
		})
	);
/// Waits for this many mails: nobody waits for them in the server.
const mailed = async (count: number) => {
	await vi.waitFor(() => expect(sendMail).toHaveBeenCalledTimes(count));
	const mails = [...sendMail.mock.calls];
	sendMail.mockClear();
	return mails;
};

it('tells the member and who can help, and of the approval', async () => {
	for (const [language, subjects, name] of [
		[
			'de',
			[
				'WireLock: Wiederherstellung angefragt',
				'WireLock: ein Mitglied braucht deine Hilfe',
			],
			'„Acme Inc“',
		],
		[
			'en',
			[
				'WireLock: recovery requested',
				'WireLock: a member needs your help',
			],
			'"Acme Inc"',
		],
	] as const) {
		const { id } = (await ask(language)).json<{ id: string }>();
		const mails = await mailed(2);
		expect(mails.map(([to, subject]) => [to, subject])).toEqual([
			['mia@example.com', subjects[0]],
			// `adam` has no org key, so he could not help
			['olga@example.com', subjects[1]],
		]);
		for (const [, , text] of mails) {
			expect(text).toContain('mia@example.com');
			expect(text).toContain(name);
			expect(text).toContain('http://localhost:8100');
			expect(text).not.toContain('{{');
		}
		// The same request again tells nobody
		await ask(language);
		await call('DELETE', `recovery-requests/${id}`, mia.headers);
	}
	// The third one on a day works, without a mail
	const { id } = (await ask()).json<{ id: string }>();
	expect(await approve(id)).toBe(204);
	const [mail, ...others] = await mailed(1);
	expect(others).toEqual([]);
	expect(mail!.slice(0, 2)).toEqual([
		'mia@example.com',
		'WireLock: access recovered',
	]);
	expect(mail![2]).toContain('"Acme Inc"');
});

it('neither fails nor waits when the mail does', async () => {
	const lines: string[] = [];
	const app = await buildApp({ log: { write: (l) => lines.push(l) } });
	const error = new Error('rejected: <mia@example.com>');
	sendMail.mockRejectedValue(Object.assign(error, { code: 'EENVELOPE' }));
	const res = await app.inject({
		method: 'POST',
		url: `/api/v1/orgs/${org}/recovery-requests`,
		headers: mia.headers,
	});
	expect(res.statusCode).toBe(201);
	// The first one that fails does not keep the others from theirs
	await mailed(2);
	await vi.waitFor(() =>
		expect(lines.join('').match(/mail not sent/g)).toHaveLength(2)
	);
	expect(lines.join('')).not.toContain('example.com');
	sendMail.mockReturnValue(new Promise(() => {}));
	expect(await approve(res.json<{ id: string }>().id)).toBe(204);
});

it('sends nothing without a mail server', async () => {
	Object.assign(env, { SMTP_HOST: undefined });
	const { id } = (await ask()).json<{ id: string }>();
	expect(await approve(id)).toBe(204);
	await new Promise((resolve) => setTimeout(resolve, 200));
	expect(sendMail).not.toHaveBeenCalled();
});
