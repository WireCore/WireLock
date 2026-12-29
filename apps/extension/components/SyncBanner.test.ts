// What the notice says beside the view of the keys, rendered without a browser
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { createSSRApp, type Component } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { createI18n } from 'vue-i18n';
import en from '../locales/en.json';
import { closePages, openVault } from '../test/pages';
import { TestServer, signIn } from '../test/server';
import { keepNull } from '../test/storage';

let isAllowed: boolean;
beforeEach(async () => {
	fakeBrowser.reset();
	keepNull();
	await signIn(new TestServer());
	vi.spyOn(fakeBrowser.runtime, 'sendMessage').mockResolvedValue(undefined);
	Object.assign(fakeBrowser.permissions, { contains: async () => isAllowed });
});
afterEach(() => {
	closePages();
	Object.assign(fakeBrowser.permissions, { contains: async () => true });
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function render(props = {}) {
	const view = (await import('./SyncBanner.vue')).default as Component;
	const i18n = createI18n({
		legacy: false,
		locale: 'en',
		messages: { en },
	});
	return renderToString(createSSRApp(view, props).use(i18n));
}

it(
	'the view of the keys names the missing access, which a warning about a key hides elsewhere',
	{ timeout: 20_000 },
	async () => {
		isAllowed = false;
		await (await openVault('server')).store.load();
		const { orgReportItem } = await import('../utils/orgKeys');
		const { statusItem } = await import('../utils/syncRunner');
		const { useSyncNotice } = await import('../composables/useSyncNotice');
		const { notice } = useSyncNotice();
		const warnings = [{ org: 'o', reason: 'forged' as const }];
		await orgReportItem.setValue({ stale: [], waiting: [], warnings });
		await statusItem.setValue({ offlineSince: Date.now() - 60_000 });
		await vi.waitFor(() => expect(notice.value).toBe('keys'));

		expect(await render()).not.toContain(en.sync.noAccess);
		const shown = await render({ checking: true });
		expect(shown).toContain(en.sync.noAccess);
		expect(shown).toContain(en.links.allowServer);
		expect(shown).not.toContain(en.keys.check);

		// The warning itself stays hidden there
		isAllowed = true;
		await statusItem.setValue({});
		await vi.waitFor(async () =>
			expect(await render({ checking: true })).not.toContain(
				en.sync.noAccess
			)
		);
		expect(notice.value).toBe('keys');
		expect(await render({ checking: true })).not.toContain(en.keys.check);
	}
);
