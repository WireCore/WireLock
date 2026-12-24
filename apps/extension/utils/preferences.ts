import { storage } from 'wxt/utils/storage';

export type Language = 'system' | 'de' | 'en';
export type ColorMode = 'system' | 'light' | 'dark';

export const language = storage.defineItem<Language>('local:language', {
	fallback: 'system',
});
export const colorMode = storage.defineItem<ColorMode>('local:colorMode', {
	fallback: 'system',
});

export function resolveLanguage(
	value: Language,
	browserLanguage: string
): 'de' | 'en' {
	const wanted = value === 'system' ? browserLanguage : value;
	return wanted.startsWith('de') ? 'de' : 'en';
}

// Without `data-mode` WireLayer follows the system
export function applyColorMode(value: ColorMode): void {
	const { dataset } = document.documentElement;
	if (value === 'system') delete dataset.mode;
	else dataset.mode = value;
}
