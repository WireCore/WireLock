import { createApp, h, type Component } from 'vue';
import { createI18n } from 'vue-i18n';
import {
	LocaleProvider,
	RecipesProvider,
	registerLocale,
} from '@wirecore/wirelayer-vue';
import { de as wirelayerDe } from '@wirecore/wirelayer-vue/locales/de';
import de from '../locales/de.json';
import en from '../locales/en.json';
import {
	applyColorMode,
	colorMode,
	language,
	resolveLanguage,
	type Language,
} from './preferences';

export const i18n = createI18n({
	legacy: false,
	locale: 'en',
	fallbackLocale: 'en',
	messages: { de, en },
});

function applyLanguage(value: Language) {
	const locale = resolveLanguage(value, navigator.language);
	i18n.global.locale.value = locale;
	document.documentElement.lang = locale;
}

export async function mountApp(root: Component): Promise<void> {
	const [savedLanguage, savedColorMode] = await Promise.all([
		// Unreadable preferences must not leave the page blank
		language.getValue().catch(() => 'system' as const),
		colorMode.getValue().catch(() => 'system' as const),
	]);
	applyLanguage(savedLanguage);
	applyColorMode(savedColorMode);
	// WireLayer's built-in texts: only English is there without registering
	registerLocale('de', wirelayerDe);

	// The title of a dialog stands in the row of its close button
	const recipes = { dialog: { defaultVariants: { titleInHeader: true } } };
	createApp({
		render: () =>
			h(
				RecipesProvider,
				{ recipes },
				{
					default: () =>
						h(
							LocaleProvider,
							{
								locale:
									i18n.global.locale.value === 'de'
										? 'de-DE'
										: 'en-US',
							},
							{ default: () => h(root) }
						),
				}
			),
	})
		.use(i18n)
		.mount('#app');

	// A change in another page of the extension applies here too
	language.watch(applyLanguage);
	colorMode.watch(applyColorMode);
}
