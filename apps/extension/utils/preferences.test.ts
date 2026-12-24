import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyColorMode, resolveLanguage } from './preferences';

describe('resolveLanguage', () => {
	it('follows the browser language for system, English if unsupported', () => {
		expect(resolveLanguage('system', 'de-AT')).toBe('de');
		expect(resolveLanguage('system', 'fr')).toBe('en');
	});

	it('keeps an explicit choice', () => {
		expect(resolveLanguage('en', 'de')).toBe('en');
	});
});

describe('applyColorMode', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('sets data-mode and removes it again for system', () => {
		const dataset: Record<string, string> = {};
		vi.stubGlobal('document', { documentElement: { dataset } });

		applyColorMode('dark');
		expect(dataset.mode).toBe('dark');

		applyColorMode('system');
		expect(dataset).not.toHaveProperty('mode');
	});
});
