import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { encrypt } from '../utils/crypto';
import type { Item } from '../types/items';

const PASSWORD = 'correct horse';
const NEW_PASSWORD = 'battery staple';

const bookmark: Item = {
	id: 'b1',
	type: 'bookmark',
	title: 'Beispiel',
	url: 'https://example.com',
	parentId: null,
	createdAt: 1,
};

// Simuliert ein frisch geöffnetes Popup: Modul-Singletons werden zurückgesetzt
async function openPopup() {
	vi.resetModules();
	const { useAuth } = await import('./useAuth');
	const { useItems } = await import('./useItems');
	return { auth: useAuth(), useItems };
}

async function storedKeys() {
	return Object.keys(await browser.storage.local.get(null));
}

describe('useAuth', () => {
	const area = () => browser.storage.local;

	beforeEach(() => {
		fakeBrowser.reset();
	});

	it('richtet einen Tresor ein und entsperrt nur mit dem richtigen Passwort', async () => {
		let { auth } = await openPopup();
		expect(await auth.hasVault(area())).toBe(false);
		await auth.setup(PASSWORD, area());
		expect(auth.vaultKey.value).not.toBeNull();
		expect(auth.pendingRecoveryKey.value).toMatch(
			/^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/
		);

		({ auth } = await openPopup());
		expect(await auth.hasVault(area())).toBe(true);
		expect(await auth.unlock('falsch', area())).toBe(false);
		expect(auth.vaultKey.value).toBeNull();
		expect(await auth.unlock(PASSWORD, area())).toBe(true);
		expect(auth.vaultKey.value).not.toBeNull();
	});

	it('zeigt einen unbestätigten Wiederherstellungsschlüssel nach erneutem Öffnen wieder an', async () => {
		let { auth } = await openPopup();
		await auth.setup(PASSWORD, area());
		const recoveryKey = auth.pendingRecoveryKey.value;

		({ auth } = await openPopup());
		await auth.unlock(PASSWORD, area());
		expect(auth.pendingRecoveryKey.value).toBe(recoveryKey);

		await auth.acknowledgeRecoveryKey(area());
		expect(auth.pendingRecoveryKey.value).toBeNull();

		({ auth } = await openPopup());
		await auth.unlock(PASSWORD, area());
		expect(auth.pendingRecoveryKey.value).toBeNull();
	});

	it('stellt mit dem Wiederherstellungsschlüssel ein neues Passwort ohne Datenverlust her', async () => {
		let { auth, useItems } = await openPopup();
		await auth.setup(PASSWORD, area());
		const recoveryKey = auth.pendingRecoveryKey.value!;
		await auth.acknowledgeRecoveryKey(area());
		await useItems('local').save(bookmark);

		({ auth, useItems } = await openPopup());
		expect(await auth.recover('AAAA-BBBB', NEW_PASSWORD, area())).toBe(
			false
		);
		// Kleinschreibung und Leerzeichen werden toleriert
		expect(
			await auth.recover(
				` ${recoveryKey.toLowerCase().replaceAll('-', ' ')} `,
				NEW_PASSWORD,
				area()
			)
		).toBe(true);
		// Benutzter Schlüssel wird ersetzt
		const newRecoveryKey = auth.pendingRecoveryKey.value;
		expect(newRecoveryKey).not.toBeNull();
		expect(newRecoveryKey).not.toBe(recoveryKey);

		({ auth, useItems } = await openPopup());
		expect(await auth.unlock(PASSWORD, area())).toBe(false);
		expect(await auth.unlock(NEW_PASSWORD, area())).toBe(true);
		const items = useItems('local');
		await items.load();
		expect(items.items.value).toEqual([bookmark]);

		({ auth } = await openPopup());
		expect(await auth.recover(recoveryKey, 'egal1234', area())).toBe(false);
	});

	it('ändert das Passwort, Einträge bleiben lesbar', async () => {
		let { auth, useItems } = await openPopup();
		await auth.setup(PASSWORD, area());
		await useItems('local').save(bookmark);

		expect(await auth.changePassword('falsch', NEW_PASSWORD, area())).toBe(
			false
		);
		expect(await auth.changePassword(PASSWORD, NEW_PASSWORD, area())).toBe(
			true
		);

		({ auth, useItems } = await openPopup());
		expect(await auth.unlock(PASSWORD, area())).toBe(false);
		expect(await auth.unlock(NEW_PASSWORD, area())).toBe(true);
		const items = useItems('local');
		await items.load();
		expect(items.items.value).toEqual([bookmark]);
	});

	it('migriert einen Legacy-Tresor (v1) beim ersten Entsperren', async () => {
		await area().set({
			'auth:verification': await encrypt('WireLock-v1', PASSWORD),
			'items:index': [bookmark.id],
			[`item:${bookmark.id}`]: await encrypt(
				JSON.stringify(bookmark),
				PASSWORD
			),
		});

		let { auth, useItems } = await openPopup();
		expect(await auth.hasVault(area())).toBe(true);
		expect(await auth.unlock('falsch', area())).toBe(false);
		expect(await auth.unlock(PASSWORD, area())).toBe(true);
		expect(auth.pendingRecoveryKey.value).not.toBeNull();
		expect(await storedKeys()).not.toContain('auth:verification');

		let items = useItems('local');
		await items.load();
		expect(items.items.value).toEqual([bookmark]);

		({ auth, useItems } = await openPopup());
		expect(await auth.unlock(PASSWORD, area())).toBe(true);
		items = useItems('local');
		await items.load();
		expect(items.items.value).toEqual([bookmark]);
	});

	it('bleibt ohne Sitzungsdauer nach erneutem Öffnen gesperrt', async () => {
		let { auth } = await openPopup();
		await auth.setup(PASSWORD, area());
		await auth.refreshSession();

		({ auth } = await openPopup());
		expect(await auth.restoreSession(area())).toBe(false);
		expect(auth.vaultKey.value).toBeNull();
	});

	it('bleibt für die eingestellte Sitzungsdauer entsperrt', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			let { auth, useItems } = await openPopup();
			await auth.setup(PASSWORD, area());
			await useItems('local').save(bookmark);
			await auth.setSessionTimeout(10);

			vi.advanceTimersByTime(9 * 60_000);
			({ auth, useItems } = await openPopup());
			expect(await auth.restoreSession(area())).toBe(true);
			const items = useItems('local');
			await items.load();
			expect(items.items.value).toEqual([bookmark]);
			// Popup offen: Sitzung wird verlängert
			await auth.refreshSession();

			vi.advanceTimersByTime(9 * 60_000);
			({ auth } = await openPopup());
			expect(await auth.restoreSession(area())).toBe(true);

			vi.advanceTimersByTime(11 * 60_000);
			({ auth } = await openPopup());
			expect(await auth.restoreSession(area())).toBe(false);
			expect(auth.vaultKey.value).toBeNull();
			expect(await browser.storage.session.get(null)).toEqual({});
		} finally {
			vi.useRealTimers();
		}
	});

	it('beendet die Sitzung bei Dauer 0 und beim Zurücksetzen', async () => {
		let { auth } = await openPopup();
		await auth.setup(PASSWORD, area());
		await auth.setSessionTimeout(10);
		await auth.setSessionTimeout(0);
		expect(await browser.storage.session.get(null)).toEqual({});
		expect(await browser.alarms.getAll()).toEqual([]);

		await auth.setSessionTimeout(10);
		await auth.resetVault(area());
		expect(await browser.storage.session.get(null)).toEqual({});
		({ auth } = await openPopup());
		expect(await auth.restoreSession(area())).toBe(false);
	});

	it('sperrt sofort und beendet die Sitzung', async () => {
		let { auth } = await openPopup();
		await auth.setup(PASSWORD, area());
		await auth.setSessionTimeout(10);

		await auth.lock();
		expect(auth.vaultKey.value).toBeNull();
		expect(auth.pendingRecoveryKey.value).toBeNull();
		expect(await browser.storage.session.get(null)).toEqual({});

		({ auth } = await openPopup());
		expect(await auth.restoreSession(area())).toBe(false);
		expect(await auth.unlock(PASSWORD, area())).toBe(true);
	});

	it('setzt den Tresor vollständig zurück', async () => {
		const { auth, useItems } = await openPopup();
		await auth.setup(PASSWORD, area());
		await useItems('local').save(bookmark);
		await area().set({ unrelated: 1 });

		await auth.resetVault(area());
		expect(auth.vaultKey.value).toBeNull();
		expect(auth.pendingRecoveryKey.value).toBeNull();
		expect(await auth.hasVault(area())).toBe(false);
		expect(await storedKeys()).toEqual(['unrelated']);
	});
});
