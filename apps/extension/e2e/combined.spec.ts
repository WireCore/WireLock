// What no feature owns alone: a removal while offline, a backup of the server with devices
// that are ahead, and two devices that begin different things with one account
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PASSWORD, launchExtension, openApp, readRecoveryKey } from './helpers';
import { createApi } from '@wirelock/client';
import { LOGIN_PASSWORD, ServerAccount, ServerOrg, sql } from './server';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

// Several browsers each
test.describe.configure({ mode: 'default' });

type Device = { context: { close(): Promise<void> }; userDataDir: string };
let devices: Device[];
let people: ServerAccount[];
test.beforeEach(() => {
	devices = [];
	people = [];
});
test.afterEach(async () => {
	for (const { context, userDataDir } of devices) {
		await context.close();
		await rm(userDataDir, { recursive: true, force: true });
	}
	for (const { line } of people) line.close();
});

async function newPerson(): Promise<ServerAccount> {
	const person = await ServerAccount.create();
	people.push(person);
	return person;
}
async function open(person: ServerAccount): Promise<Page> {
	const userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	const { context, extensionId } = await launchExtension(
		...([userDataDir, 'de-DE', true] as const)
	);
	devices.push({ context, userDataDir });
	const page = await openApp(context, extensionId);
	await page.setViewportSize({ width: 1440, height: 900 });
	await person.connect(page);
	return page;
}

const button = (at: Page | Locator, name: string | RegExp) =>
	at.getByRole('button', { name, exact: typeof name === 'string' });
const field = (at: Page | Locator, name: string) =>
	at.getByLabel(name, { exact: true });
const dialogOf = (page: Page) =>
	page.getByRole('dialog').or(page.getByRole('alertdialog'));
const menu = (page: Page, name: string | RegExp) =>
	page.getByRole('navigation').getByRole('button', { name }).first();
const row = (page: Page, title: string) =>
	page
		.getByRole('region', { name: 'Liste' })
		.locator('li button[data-row]')
		.filter({ has: page.getByText(title, { exact: true }) });
const askForSync = (page: Page) =>
	page.evaluate(() =>
		chrome.runtime
			.sendMessage({ type: 'startSync', force: true })
			.catch(() => {})
	);
const synced = (page: Page, check: () => Promise<void>) =>
	expect(async () => {
		await askForSync(page);
		await check();
	}).toPass({ timeout: 30_000 });
const isHere = (page: Page, title: string) =>
	synced(page, () =>
		expect(row(page, title)).toBeVisible({ timeout: 1_000 })
	);
// `vault`: if there is a choice
async function write(page: Page, title: string, vault?: string) {
	await page.locator('[data-new]').click();
	const form = dialogOf(page);
	await form
		.getByLabel('Art des Eintrags')
		.getByText('Notiz', { exact: true })
		.click();
	if (vault) await field(form, 'Tresor').selectOption({ label: vault });
	await field(form, 'Titel').fill(title);
	await button(form, 'Speichern').click();
	await expect(row(page, title)).toBeVisible();
}
// How many entries the server has in these vaults of the person
async function onServer(person: ServerAccount): Promise<Map<string, number>> {
	const { accountId } = person;
	const token = await person.signIn();
	const api = createApi(person.line.origin, async () => token);
	const { vaults } = await api.sync({ accountId, keys: 0, vaults: {} });
	return new Map(vaults.map(({ id, items }) => [id, items.length]));
}
async function acceptOrgKey(page: Page) {
	await page.evaluate(() => (location.hash = 'keys'));
	const accept = button(page, /^Verglichen, annehmen: /);
	await synced(page, () => expect(accept).toBeVisible({ timeout: 1_000 }));
	await accept.click();
	await expect(accept).toHaveCount(0);
}
// Of the key which the server has for a shared vault
async function versionFor(person: ServerAccount, vault: string) {
	const known = { accountId: person.accountId, keys: 0, vaults: {} };
	const { vaults } = await person.api().sync(known);
	return vaults.find(({ id }) => id === vault)!.shared!.version;
}
// Ann has an organisation with Bob in it, and both have their keys
async function pair() {
	const [ann, bob] = [await newPerson(), await newPerson()];
	const org = await ServerOrg.create(ann);
	await org.add(bob);
	const [annPage, bobPage] = [await open(ann), await open(bob)];
	const hasKeys = async () =>
		(await org.members()).filter(({ key }) => key).length === 2 &&
		!!(await ann.org(org.id)).orgKey?.own;
	await expect.poll(hasKeys, { timeout: 15_000 }).toBe(true);
	return { ann, bob, org, annPage, bobPage };
}

test('takes all access from somebody who is removed while offline, and nothing private', async () => {
	const { ann, bob, org, bobPage } = await pair();
	const shared = await org.share('Gemeinsam', 'Erste', bob, 'manage');
	await isHere(bobPage, 'Erste');

	const cdp = await bobPage.context().newCDPSession(bobPage);
	await cdp.send('WebAuthn.enable');
	await cdp.send('WebAuthn.addVirtualAuthenticator', {
		options: {
			...{ protocol: 'ctap2', ctap2Version: 'ctap2_1' },
			...{ transport: 'internal', hasPrf: true },
			...{ hasResidentKey: true, hasUserVerification: true },
			isUserVerified: true,
		},
	});
	await button(bobPage, 'Einstellungen').click();
	await button(bobPage, 'Passkey einrichten').click();
	await field(dialogOf(bobPage), 'Name').fill('Laptop');
	await field(dialogOf(bobPage), 'Master-Passwort').fill(PASSWORD);
	await button(dialogOf(bobPage), 'Passkey anlegen').click();
	await expect(dialogOf(bobPage)).toHaveCount(0);
	await menu(bobPage, /^Alle Einträge/).click();

	// His device has begun to renew the key, which does not arrive
	const RENEW = /\/vaults\/[^/]+\/renew$/;
	ann.line.refuses = RENEW;
	bob.line.cutsAt = { path: RENEW, count: 2 };
	await org.markVault(shared);
	await acceptOrgKey(bobPage);
	await expect(async () => {
		await askForSync(bobPage);
		expect(bob.line.cutsAt!.count).toBeLessThanOrEqual(0);
	}).toPass({ timeout: 20_000 });
	await menu(bobPage, /^Alle Einträge/).click();
	await write(bobPage, 'Geteilt offline', 'Gemeinsam');
	await write(bobPage, 'Privat offline', 'Privat');
	await org.remove(bob);

	bob.line.mend();
	bob.line.cutsAt = undefined;
	await synced(bobPage, () =>
		expect(menu(bobPage, /^Gemeinsam/)).toBeHidden({ timeout: 1_000 })
	);
	await expect(bobPage.locator('[data-notice]')).toContainText(
		/Du hast keinen Zugriff mehr auf einen geteilten Tresor.*1 Änderung von dir war noch nicht auf dem Server/s
	);
	await expect(row(bobPage, 'Privat offline')).toBeVisible();
	await expect(row(bobPage, 'Erste')).toHaveCount(0);
	expect(await onServer(bob)).toEqual(new Map([[bob.vaultId, 1]]));
	expect((await onServer(ann)).get(shared)).toBe(1);
	expect(await versionFor(ann, shared)).toBe(1);

	await button(bobPage, 'Sperren').click();
	await button(bobPage, 'Mit Passkey entsperren').click();
	await expect(row(bobPage, 'Privat offline')).toBeVisible();
	await expect(row(bobPage, 'Erste')).toHaveCount(0);
	await expect(row(bobPage, 'Geteilt offline')).toHaveCount(0);
});

// All rows of an organisation and of these people as they are now. The result brings them
// back, as a restored backup with `after-restore.js` does.
async function backUp(
	org: ServerOrg,
	...persons: ServerAccount[]
): Promise<() => Promise<void>> {
	const users = `(SELECT id FROM User WHERE email IN (${persons
		.map(({ email }) => `'${email}'`)
		.join()}))`;
	const ofOrg = `organizationId = '${org.id}'`;
	const members = `memberId IN (SELECT id FROM Member WHERE ${ofOrg})`;
	const ofVaults = `(${ofOrg} OR userId IN ${users})`;
	const inVaults = `vaultId IN (SELECT id FROM Vault WHERE ${ofVaults})`;
	const tables = Object.entries({
		...{ Item: inVaults, VaultGrant: inVaults, Vault: ofVaults },
		...{ KeyRequest: ofOrg, KeyVouch: ofOrg, OrgKey: ofOrg },
		...{ OrgKeyGrant: members, MembershipKey: members, Member: ofOrg },
	});
	const copyOf = (table: string) => `Backup_${table}_${org.id.slice(0, 8)}`;
	await sql(
		...tables.map(
			([table, where]) =>
				`CREATE TABLE ${copyOf(table)} AS SELECT * FROM ${table} WHERE ${where}`
		)
	);
	return () =>
		sql(
			'SET FOREIGN_KEY_CHECKS = 0',
			...tables.map(
				([table, where]) => `DELETE FROM ${table} WHERE ${where}`
			),
			...tables.map(
				([table]) =>
					`INSERT INTO ${table} SELECT * FROM ${copyOf(table)}`
			),
			`UPDATE Vault SET epoch = LEFT(REPLACE(UUID(), '-', ''), 22) WHERE ${ofVaults}`,
			`DELETE FROM Session WHERE userId IN ${users}`,
			'SET FOREIGN_KEY_CHECKS = 1',
			...tables.map(([table]) => `DROP TABLE ${copyOf(table)}`)
		);
}

test('loses nothing and takes no old key after a backup of the server from last week', async () => {
	const { ann, bob, org, annPage, bobPage } = await pair();
	const cara = await newPerson();
	await org.add(cara);
	await open(cara);
	await expect
		.poll(async () => (await org.members()).filter(({ key }) => key).length)
		.toBe(3);
	const shared = await org.share('Gemeinsam', 'Erste', bob, 'write');
	await org.grant(shared, cara);
	await isHere(annPage, 'Erste');
	await isHere(bobPage, 'Erste');
	const restore = await backUp(org, ann, bob, cara);

	// A week goes by: Cara leaves, and the vault gets another key
	await org.remove(cara);
	await synced(annPage, async () =>
		expect(await versionFor(ann, shared)).toBe(2)
	);
	await write(annPage, 'Geteilt danach', 'Gemeinsam');
	await isHere(bobPage, 'Geteilt danach');
	await write(bobPage, 'Privat danach', 'Privat');
	await synced(bobPage, async () =>
		expect((await onServer(bob)).get(bob.vaultId)).toBe(1)
	);

	for (const { line } of [ann, bob]) line.cut();
	await restore();
	for (const { line } of [ann, bob]) line.mend();
	expect((await onServer(bob)).get(bob.vaultId)).toBe(0);
	const token = await bob.signIn();
	await ann.useToken(annPage, await ann.signIn());
	await bob.useToken(bobPage, token);

	// The private one comes back by itself, the shared one asks
	await synced(bobPage, async () =>
		expect((await onServer(bob)).get(bob.vaultId)).toBe(1)
	);
	for (const page of [annPage, bobPage]) {
		await page.evaluate(() => (location.hash = 'keys'));
		await synced(page, () =>
			expect(page.locator('[data-warning]')).toHaveCount(1, {
				timeout: 2_000,
			})
		);
		await expect(page.locator('[data-warning]')).toContainText(
			'Ein Tresor hat wieder einen älteren Schlüssel'
		);
	}
	expect((await onServer(ann)).get(shared)).toBe(1);
	for (const page of [annPage, bobPage]) {
		await button(page, /annehmen: /).click();
		await menu(page, /^Alle Einträge/).click();
		await isHere(page, 'Geteilt danach');
	}
	await expect.poll(async () => (await onServer(ann)).get(shared)).toBe(2);
});

// Bob asks the admins on a device where he is locked out, and has another one
async function askingPair() {
	const all = await pair();
	const { bob, org, annPage, bobPage } = all;
	await org.allowRecovery();
	await acceptOrgKey(bobPage);
	await expect
		.poll(async () => (await bob.org(org.id)).recoverable)
		.toBe(true);

	const asking = await open(bob);
	await button(asking, 'Sperren').click();
	await button(asking, 'Recovery-Key verwenden').click();
	await button(asking, 'Ich habe auch den Recovery-Key nicht mehr').click();
	await field(asking, 'Neues Master-Passwort').fill('battery staple 2');
	await field(asking, 'Wiederholen').fill('battery staple 2');
	await field(asking, 'Login-Passwort').fill(LOGIN_PASSWORD);
	await button(asking, 'Weiter').click();
	await readRecoveryKey(asking);
	await asking
		.getByText('Ich habe den Key an einem sicheren Ort abgelegt.')
		.click();
	await button(asking, 'Anfrage senden').click();
	await expect(asking.locator('[data-asked]')).toContainText('Wartet auf');

	await menu(annPage, 'Organisation').click();
	const list = annPage.locator('[data-recoveries]');
	await synced(annPage, () => expect(list).toBeVisible({ timeout: 1_000 }));
	await button(list, /^Prüfen: /).click();
	await dialogOf(annPage).getByText('Wir haben am Telefon').click();
	return { ...all, asking };
}
async function reset(page: Page) {
	await button(page, 'Einstellungen').click();
	await button(page, 'Zurücksetzen').click();
	await field(page, 'Tippe zur Bestätigung: zurücksetzen').fill(
		'zurücksetzen'
	);
	await field(page, 'Login-Passwort').fill(LOGIN_PASSWORD);
	return button(dialogOf(page), 'Endgültig zurücksetzen');
}
async function moveAway(page: Page) {
	await button(page, 'Einstellungen').click();
	await button(page, 'Umziehen').click();
	await field(page, 'Ziel').selectOption('Nur in diesem Browser');
	await field(page, 'Login-Passwort').fill(LOGIN_PASSWORD);
	return button(dialogOf(page), 'Umziehen');
}

const isErased = async (person: ServerAccount) => {
	const authorization = `Bearer ${await person.signIn()}`;
	const path = `${person.line.origin}/api/v1/keys/me`;
	return (await fetch(path, { headers: { authorization } })).status === 404;
};
const DELETED = 'Dein Tresor wurde gelöscht';
const MOVED = 'Deine Tresore sind umgezogen';

for (const [what, start] of [
	['reset', reset],
	['move of the storage place', moveAway],
] as const) {
	test(`ends a waiting recovery with a ${what} on another device`, async () => {
		const { bob, annPage, bobPage, asking } = await askingPair();
		await (await start(bobPage)).click();
		await expect(dialogOf(bobPage)).toHaveCount(0, { timeout: 20_000 });
		// Ann's dialog is still the one from before
		await button(dialogOf(annPage), 'Zugang freigeben').click();
		await expect(dialogOf(annPage)).toContainText(
			'Diese Anfrage gibt es nicht mehr.'
		);
		await button(asking, 'Jetzt nachsehen').click();
		await expect(asking.getByText(DELETED)).toBeVisible();
		expect(await isErased(bob)).toBe(true);
	});

	test(`says what a ${what} does right after a release`, async () => {
		const { bob, annPage, bobPage, asking } = await askingPair();
		await menu(bobPage, /^Alle Einträge/).click();
		await write(bobPage, 'Meins');
		const go = await start(bobPage);
		// It does not hear of the release before
		bob.line.refuses = /./;
		await button(dialogOf(annPage), 'Zugang freigeben').click();
		await expect(dialogOf(annPage)).toHaveCount(0, { timeout: 15_000 });
		bob.line.refuses = undefined;
		await go.click();
		if (what === 'reset') {
			// Only the login password counts for it
			await expect(field(bobPage, 'Wiederholen')).toBeVisible();
			await button(asking, 'Jetzt nachsehen').click();
			await expect(asking.getByText(DELETED)).toBeVisible();
			expect(await isErased(bob)).toBe(true);
			return;
		}
		await expect(dialogOf(bobPage)).toContainText(
			/Auf dem Server gelten andere Schlüssel.*Am bisherigen Ort ist noch alles vorhanden/s
		);
		await button(dialogOf(bobPage), 'Abbrechen').click();
		await menu(bobPage, /^Alle Einträge/).click();
		await expect(row(bobPage, 'Meins')).toBeVisible();
		await button(asking, 'Jetzt nachsehen').click();
		await expect(
			asking.getByText('Dein Zugang ist freigegeben')
		).toBeVisible();
		expect(await isErased(bob)).toBe(false);
	});
}

for (const isReset of [true, false])
	test(`lets one win of a move and a reset, ${isReset ? 'the reset first' : 'both at once'}`, async () => {
		const bob = await newPerson();
		const [mover, other] = [await open(bob), await open(bob)];
		await write(mover, 'Meins');
		await isHere(other, 'Meins');
		const [move, erase] = [await moveAway(mover), await reset(other)];
		if (isReset) {
			await erase.click();
			await expect(dialogOf(other)).toHaveCount(0);
			await move.click();
		} else await Promise.all([move.click(), erase.click()]);
		const deleted = mover.getByText(DELETED);
		const moved = mover.getByText(MOVED);
		await expect(isReset ? deleted : deleted.or(moved)).toBeVisible({
			timeout: 20_000,
		});
		await expect(field(other, 'Wiederholen')).toBeVisible();
		expect(await isErased(bob)).toBe(true);
		if (await moved.isVisible()) {
			await menu(mover, /^Alle Einträge/).click();
			await expect(row(mover, 'Meins')).toBeVisible();
		}
	});
