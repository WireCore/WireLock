import { expect, it } from 'vitest';
import config from './wxt.config';

const manifestOf = (browser: string) =>
	(
		config.manifest as (env: { browser: string }) => {
			permissions: string[];
		}
	)({ browser });

it.each([
	['chrome', ['favicon']],
	['firefox', []],
])('asks for no other permissions: %s', (browser, own) => {
	const manifest = manifestOf(browser);
	expect(manifest.permissions).toEqual([
		'storage',
		'tabs',
		'alarms',
		'contextMenus',
		'unlimitedStorage',
		'identity',
		...own,
	]);
	expect(manifest).toMatchObject({
		optional_permissions: ['bookmarks'],
		optional_host_permissions: [
			'https://*/*',
			'http://localhost/*',
			'http://127.0.0.1/*',
		],
	});
	expect(manifest).not.toHaveProperty('host_permissions');
	expect(manifest).not.toHaveProperty('key');
});
