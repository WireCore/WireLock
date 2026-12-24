import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { faviconUrl } from './favicon';

describe('faviconUrl', () => {
	const permissions = (list: string[]) =>
		vi.spyOn(fakeBrowser.runtime, 'getManifest').mockReturnValue({
			permissions: list,
		} as never);

	beforeEach(() => {
		fakeBrowser.reset();
		vi.spyOn(fakeBrowser.runtime, 'getURL').mockImplementation(
			(path: string) => `chrome-extension://id${path}`
		);
		permissions(['storage', 'favicon']);
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('asks the favicon cache of Chrome', () => {
		expect(faviconUrl('https://example.com/a?b=1&c=2')).toBe(
			'chrome-extension://id/_favicon/?pageUrl=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1%26c%3D2&size=32'
		);
	});

	it('has none in Firefox', () => {
		// Its manifest has no `favicon` permission
		permissions(['storage']);
		expect(faviconUrl('https://example.com')).toBeNull();
	});

	it.each(['file:///etc/hosts', 'chrome://settings', 'not an address', ''])(
		'has none for %j',
		(url) => {
			expect(faviconUrl(url)).toBeNull();
		}
	);
});
