// Only possible while the server is empty, so before all other tests. Without it
// there is no admin who invites.
import { expect, test } from '@playwright/test';
import { ADMIN, Line, signIn } from './server';

test('makes the first account of the server', async () => {
	const line = await Line.open();
	const registration = async () => {
		const answer = await fetch(`${line.origin}/api/v1/instance`);
		return ((await answer.json()) as { registration: string }).registration;
	};
	expect(await registration()).toBe('setup');
	await signIn(line.origin, 'sign-up', ADMIN);
	expect(await registration()).toBe('open');
	line.close();
});
