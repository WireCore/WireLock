import { ApiError, INVALID, Unreachable } from '@wirelock/client';
import { describe, expect, it } from 'vitest';
import { failureOf } from './serverErrors';
import { CloudError } from './wirecloud';

describe('failureOf', () => {
	it.each([
		[1, 'server.waitSeconds', 1],
		[0, 'server.waitSeconds', 1],
		[90, 'server.waitSeconds', 90],
		[91, 'server.waitMinutes', 2],
		[900, 'server.waitMinutes', 15],
	])('says how long to wait: %i s', (seconds, text, n) => {
		expect(failureOf(new ApiError('RL', 429, seconds))).toEqual({
			text,
			n,
		});
	});

	it('takes a broken server for one which does not answer', () => {
		const { title } = failureOf(new Unreachable());
		expect(title).toBe('server.unreachable');
		expect(failureOf(new ApiError('IE', 500)).title).toBe(title);
	});

	it.each([
		['no_grant', 'cloud.noGrant'],
		['app_not_available', 'cloud.noGrant'],
		['subscription_required', 'cloud.noPlan'],
		['account_suspended', 'cloud.suspended'],
		['mfa_required', 'cloud.secondFactor'],
		['email_conflict', 'cloud.emailTaken'],
		['unknown_audience', 'cloud.notServed'],
		['access_denied', 'cloud.denied'],
		['failed', 'cloud.failed'],
	] as const)('says why WireCloud refuses: %s', (reason, title) => {
		expect(failureOf(new CloudError(reason))).toMatchObject({
			title,
			text: `${title}Text`,
		});
	});

	it('has a text for what nobody expects', () => {
		for (const error of [new Error('x'), new ApiError(INVALID, 200), null])
			expect(failureOf(error)).toEqual({ text: 'server.failed' });
	});
});
