// What the check of the links offers in a shared vault, rendered without a browser
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { createSSRApp, type Component } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { createI18n } from 'vue-i18n';
import en from '../locales/en.json';
import { onPage, setRight, team, work } from '../test/orgSteps';
import { bookmark, closePages } from '../test/pages';
import { keepNull } from '../test/storage';

// As the server wants one
const ID = 'a'.repeat(22);

beforeEach(() => {
	fakeBrowser.reset();
	keepNull();
	vi.spyOn(fakeBrowser.runtime, 'getManifest').mockReturnValue({} as never);
	Object.assign(fakeBrowser.permissions, {
		contains: async () => true,
		onAdded: { addListener: () => {} },
		onRemoved: { addListener: () => {} },
	});
});
afterEach(() => {
	closePages();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function render() {
	const { useLinkCheck } = await import('../composables/useLinkCheck');
	const { linksItem } = await import('../utils/linkCheck');
	await linksItem.setValue({ [ID]: { state: 'gone', status: 404, at: 1 } });
	await useLinkCheck().start();
	const view = (await import('./page/LinksView.vue')).default as Component;
	const i18n = createI18n({
		legacy: false,
		locale: 'en',
		messages: { en },
	});
	return renderToString(createSSRApp(view).use(i18n));
}

it(
	'offers changing and deleting only where the right allows it',
	{ timeout: 20_000 },
	async () => {
		const { org, ben, id } = await team();
		await onPage(ben, async ({ store }) => {
			await store.save({ ...bookmark(ID), vaultId: id });
			const shown = await render();
			expect(shown).toContain('404 not found');
			expect(shown).toContain(en.links.edit);
			expect(shown).toContain(en.entry.delete);
		});
		await work(ben);
		setRight(org, id, 'ben', 'read');
		await work(ben);
		await onPage(ben, async () => {
			const shown = await render();
			expect(shown).toContain('404 not found');
			expect(shown).not.toContain(en.links.edit);
			expect(shown).not.toContain(en.entry.delete);
		});
	}
);
