import { afterEach, beforeEach, expect, it } from 'vitest';
import packageJson from '../package.json' with { type: 'json' };
import prisma from '../src/database.js';
import { env } from '../src/lib/env.js';
import { resetDb } from './helpers/db.js';
import { inject } from './helpers/http.js';

const original = { ...env };
beforeEach(resetDb);
afterEach(() => Object.assign(env, original));

const instance = async () =>
	(await inject({ url: '/api/v1/instance' })).json<unknown>();
const addUser = () =>
	prisma.user.create({
		data: { id: 'u', name: 'u', email: 'u@example.com' },
	});

it('asks for the setup while there is no account', async () => {
	expect(await instance()).toEqual({
		wirelock: 'server',
		version: packageJson.version,
		authMode: 'local',
		registration: 'setup',
		mail: false,
	});
});

it('needs an invitation by default once there is an account', async () => {
	await addUser();
	expect(await instance()).toMatchObject({ registration: 'invite' });
});

it('reports an open registration and mail', async () => {
	await addUser();
	Object.assign(env, { REGISTRATION: 'open', SMTP_HOST: 'mail.example.com' });
	expect(await instance()).toMatchObject({
		registration: 'open',
		mail: true,
	});
});
