// A hostile server: the real one, whose answers are changed on their way. Nothing may be
// given out or lost, and the person has to be told.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
	KeyRequest,
	MemberDto,
	SyncAnswer,
	VaultDto,
} from '@wirelock/client';
import {
	createAccount,
	createOrgKey,
	createSharedVault,
	createTeamKey,
	createVault,
	fingerprint,
	randomId,
	releaseMembershipKey,
	sealItem,
	sealPins,
	wrapVaultKey,
	type ItemContent,
} from '@wirelock/core';
import { launchExtension, openApp, readRecoveryKey, wirelock } from './helpers';
import { LOGIN_PASSWORD, Line, ServerAccount, ServerOrg } from './server';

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

async function open(): Promise<Page> {
	const userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	const { context, extensionId } = await launchExtension(
		...([userDataDir, 'de-DE', true] as const)
	);
	devices.push({ context, userDataDir });
	const page = await openApp(context, extensionId);
	await page.setViewportSize({ width: 1440, height: 900 });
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
const printOf = (at: Page | Locator, label: string) =>
	at.locator(`[data-print="${label}"] code`);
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
const ACCEPT = /^(Verglichen|Nachgefragt), annehmen: /;
const note = (title: string): ItemContent => ({
	...{ type: 'note', title, content: '' },
	...{ parentId: null, createdAt: 1 },
});
const marksOf = (page: Page) =>
	page.evaluate(async () =>
		Object.entries(await chrome.storage.local.get(null)).filter(
			([key, mark]) => key.startsWith('srv:mark:') && mark !== null
		)
	);

// The warning, once a sync has brought it
async function warned(page: Page, text: string): Promise<Locator> {
	await page.evaluate(() => (location.hash = 'keys'));
	const warning = page.locator('[data-warning]').filter({ hasText: text });
	await synced(page, () => expect(warning).toBeVisible({ timeout: 2_000 }));
	return warning;
}
const sent = (line: Line, path: RegExp) =>
	line.paths.filter((one) => path.test(one));
// Another sync with the pass over the keys that follows it. The second one only begins
// when all of the first was sent.
async function passedAgain(page: Page, line: Line): Promise<void> {
	for (let n = 0; n < 2; n++) {
		const seen = line.paths.length;
		await askForSync(page);
		await expect
			.poll(() => {
				const later = line.paths.slice(seen);
				const at = later.findIndex((path) => path.endsWith('/sync'));
				return (
					at >= 0 &&
					later
						.slice(at)
						.some((path) => path.endsWith('/key-requests'))
				);
			})
			.toBe(true);
	}
}
const onSync =
	(change: (answer: SyncAnswer) => void) =>
	(path: string, answer: unknown): unknown => {
		if (path.endsWith('/sync')) change(answer as SyncAnswer);
		return answer;
	};
// The server goes on naming a vault it has made up. For the real one it is unknown.
function plant(answer: SyncAnswer, vault: VaultDto) {
	for (const list of [
		...[answer.deletedVaults, answer.unknownVaults],
		answer.lostVaults ?? [],
	])
		if (list.includes(vault.id)) list.splice(list.indexOf(vault.id), 1);
	answer.vaults = answer.vaults.filter(({ id }) => id !== vault.id);
	answer.vaults.push(vault);
}

// Ann has an organisation, and Bob is in it. Both have their keys.
async function pair() {
	const ann = await ServerAccount.create();
	people.push(ann);
	const bob = await ServerAccount.create();
	people.push(bob);
	const org = await ServerOrg.create(ann);
	await org.add(bob);
	const one = await open();
	await ann.connect(one);
	const two = await open();
	await bob.connect(two);
	const hasKeys = async () =>
		(await org.members()).filter(({ key }) => key).length === 2 &&
		!!(await ann.org(org.id)).orgKey?.own;
	await expect.poll(hasKeys, { timeout: 15_000 }).toBe(true);
	await askForSync(one);
	return { ann, bob, org, one, two };
}

test('gives nothing to people the server has made up', async () => {
	const { ann, org, one } = await pair();
	const person = async (name: string, more: Partial<MemberDto>) => {
		const { publicKey } = await createTeamKey();
		const member: MemberDto = {
			...{ id: randomId(), userId: randomId(), name },
			...{ email: `${name}@example.com`, role: 'member' },
			...{ resting: false, ending: false },
			...{ key: { keyId: 1, publicKey }, ...more },
		};
		return member;
	};
	const { orgKey } = await ann.org(org.id);
	const made = [
		await person('chefin', { role: 'admin' }),
		await person('dienst', { service: true }),
	];
	const requests = made.map(({ id, key }): KeyRequest => ({
		...{ id: randomId(), kind: 'org_key', memberId: id, ...key! },
		orgKeyId: orgKey!.keyId,
	}));
	ann.line.rewrites = (path, answer) => {
		if (path.endsWith('/members'))
			return [...(answer as MemberDto[]), ...made];
		if (path.endsWith('/key-requests'))
			return [...(answer as KeyRequest[]), ...requests];
		return onSync(({ orgs = [] }) => {
			for (const one of orgs)
				one.requests = (one.requests ?? 0) + requests.length;
		})(path, answer);
	};
	const admin = await warned(one, 'chefin');
	await expect(admin).toContainText('Vergleiche den Schlüssel');
	await expect(printOf(admin, 'Fingerabdruck')).toHaveText(
		await fingerprint(made[0].key!.publicKey)
	);
	const service = await warned(one, 'Schlüssel des Provisioners');
	await expect(service).toContainText(
		'Hat niemand einen eingerichtet, nimm nichts an.'
	);
	await expect(printOf(service, 'Fingerabdruck')).toHaveText(
		await fingerprint(made[1].key!.publicKey)
	);
	await passedAgain(one, ann.line);
	expect(sent(ann.line, /fulfill/)).toEqual([]);
	const bodies = ann.line.bodies.join();
	for (const { id, key } of made)
		for (const part of [id, key!.publicKey])
			expect(bodies).not.toContain(part);
});

test('gives nothing to a provisioner whose key the server has swapped', async () => {
	const { ann, bob, org, one } = await pair();
	await menu(one, 'Organisation').click();
	await one.getByRole('tab', { name: 'Einstellungen', exact: true }).click();
	const settings = one.locator('[data-provisioner]');
	await button(settings, 'Einrichten: Provisioner').click();
	const dialog = dialogOf(one);
	await button(dialog, 'Zugang erstellen').click();
	const access = await dialog.locator('[data-access]').innerText();
	await button(dialog, 'Fertig').click();
	// Nothing reaches this page between the setup and the swap
	ann.line.cut();
	const line = await Line.open();
	const folder = await mkdtemp(join(tmpdir(), 'wirelock-'));
	const file = ['--key-file', join(folder, 'key.json')];
	const init = wirelock(['init', '--server', line.origin, ...file], access);
	expect(await init.code).toBe(0);
	await rm(folder, { recursive: true });
	line.close();
	const seen = await bob.ask('GET', `orgs/${org.id}/members`);
	const { id } = (seen as MemberDto[]).find(({ service }) => service)!;
	const swapped = await org.swapKey({ id });
	ann.line.mend();

	const warning = await warned(one, 'einen falschen Schlüssel');
	await expect(warning).toContainText('Hier gibt es nichts anzunehmen');
	await expect(warning).toContainText(swapped);
	expect(init.said.text).not.toContain(swapped);
	await expect(button(warning, ACCEPT)).toHaveCount(0);
	await passedAgain(one, ann.line);
	expect(sent(ann.line, /fulfill/)).toEqual([]);
});

test('opens no vault from somebody it does not know', async () => {
	const { bob, org, two } = await pair();
	await org.share('Gemeinsam', 'Erste', bob, 'write');
	await synced(two, () =>
		expect(row(two, 'Erste')).toBeVisible({ timeout: 1_000 })
	);
	// All of it is right, but for who has sealed the key
	const eve = await createTeamKey();
	const made = await createSharedVault('Untergeschoben');
	const { id } = made;
	const { key } = await bob.org(org.id);
	const item = randomId();
	const vault: VaultDto = {
		...{ id, name: made.name, revision: 1, seq: 1 },
		...{ epoch: randomId(), full: true },
		key: await wrapVaultKey(id, 1, made.raw, eve, key!.publicKey),
		items: [
			{
				...{ id: item, v: id, t: null, revision: 1 },
				...{ kv: 1, editedAt: 1 },
				...(await sealItem(id, made.key, item, note('Köder'))),
			},
		],
		shared: {
			...{ org: org.id, right: 'write', via: 'member' },
			...{ from: eve.publicKey, version: 1, stale: false },
		},
	};
	bob.line.rewrites = onSync((answer) => plant(answer, vault));
	const warning = await warned(two, 'den WireLock nicht kennt');
	await expect(warning).toContainText('Hier gibt es nichts anzunehmen');
	await expect(button(warning, ACCEPT)).toHaveCount(0);
	await menu(two, /^Alle Einträge/).click();
	await expect(row(two, 'Erste')).toBeVisible();
	await expect(row(two, 'Köder')).toHaveCount(0);
	await expect(menu(two, 'Untergeschoben')).toHaveCount(0);
	// Nor is it a place for something new
	await two.locator('[data-new]').click();
	await expect(field(dialogOf(two), 'Tresor').getByRole('option')).toHaveText(
		['Privat', 'Gemeinsam']
	);
});

test('loses nothing if the server claims more rights than there are', async () => {
	const { bob, org, two } = await pair();
	const id = await org.share('Gemeinsam', 'Erste', bob, 'read');
	const claim = onSync(({ vaults }) => {
		for (const { shared } of vaults) if (shared) shared.right = 'manage';
	});
	bob.line.rewrites = claim;
	await synced(two, () =>
		expect(row(two, 'Erste')).toBeVisible({ timeout: 1_000 })
	);
	await menu(two, /^Gemeinsam/).click();
	await two.locator('[data-new]').click();
	const form = dialogOf(two);
	await form
		.getByLabel('Art des Eintrags')
		.getByText('Notiz', { exact: true })
		.click();
	await field(form, 'Titel').fill('Darf ich nicht');
	await button(form, 'Speichern').click();
	await expect(row(two, 'Darf ich nicht')).toBeVisible();
	await synced(two, () =>
		expect(two.locator('[data-notice]')).toContainText(
			'1 Änderung darf nicht mehr gespeichert werden',
			{ timeout: 1_000 }
		)
	);
	await expect(row(two, 'Darf ich nicht')).toBeVisible();
	expect(await marksOf(two)).toHaveLength(1);
	// Nobody else has got it
	const { vaults } = await bob
		.api()
		.sync({ accountId: bob.accountId, keys: 0, vaults: {} });
	expect(vaults.find((one) => one.id === id)!.items).toHaveLength(1);
});

test('keeps a vault closed for which the server names the key from before', async () => {
	const { ann, bob, org, one, two } = await pair();
	const id = await org.share('Gemeinsam', 'Erste', bob, 'write');
	let old: VaultDto | undefined;
	bob.line.rewrites = onSync(({ vaults }) => {
		const found = vaults.find((vault) => vault.id === id && vault.full);
		if (found?.shared!.version === 1) old = structuredClone(found);
	});
	await synced(two, () =>
		expect(row(two, 'Erste')).toBeVisible({ timeout: 1_000 })
	);
	await org.markVault(id);
	const version = async (who: ServerAccount) => {
		const known = { accountId: who.accountId, keys: 0, vaults: {} };
		const { vaults } = await who.api().sync(known);
		return vaults.find((vault) => vault.id === id)!.shared!.version;
	};
	await synced(one, async () => expect(await version(ann)).toBe(2));
	await org.write(ann, id, 'Zweite');
	await synced(two, () =>
		expect(row(two, 'Zweite')).toBeVisible({ timeout: 1_000 })
	);

	const again = { ...old!, epoch: randomId(), full: true };
	bob.line.rewrites = onSync((answer) => plant(answer, again));
	const warning = await warned(two, 'wieder einen älteren Schlüssel');
	await expect(warning).toContainText('entfernt wurde');
	await menu(two, /^Alle Einträge/).click();
	await expect(row(two, 'Erste')).toHaveCount(0);
	await two.locator('[data-new]').click();
	// Only one is left, so there is nothing to choose
	await expect(field(dialogOf(two), 'Titel')).toBeVisible();
	await expect(field(dialogOf(two), 'Tresor')).toHaveCount(0);
	await two.keyboard.press('Escape');

	// The server is honest again
	bob.line.rewrites = undefined;
	await synced(two, () =>
		expect(row(two, 'Zweite')).toBeVisible({ timeout: 1_000 })
	);
	await expect(row(two, 'Erste')).toBeVisible();
});

test('lets no entry of a private vault go into a shared one', async () => {
	const { ann, bob, org, one } = await pair();
	await ann.add([note('Geheim')]);
	const id = await org.share('Gemeinsam', 'Erste', bob, 'write');
	const { accountId, vaultId } = ann;
	const { vaults } = await ann.api().sync({ accountId, keys: 0, vaults: {} });
	const [mine] = vaults.find((vault) => vault.id === vaultId)!.items;
	const shared = vaults.find((vault) => vault.id === id)!;
	await synced(one, async () => {
		await expect(row(one, 'Erste')).toBeVisible({ timeout: 1_000 });
		await expect(row(one, 'Geheim')).toBeVisible({ timeout: 1_000 });
	});
	const name = `srv:wl1:item:${mine.id}`;
	const stored = () =>
		one.evaluate(async (key) => {
			const { [key]: record } = await chrome.storage.local.get(key);
			return record;
		}, name);
	const before = await stored();
	expect(before).toMatchObject({ v: vaultId });

	const moved = {
		...{ ...mine, v: id, kv: 1, editedAt: Date.now() },
		revision: mine.revision + 1000,
	};
	const items = [...shared.items, moved];
	const answers: unknown[] = [];
	ann.line.rewrites = onSync((answer) => {
		plant(answer, { ...shared, items, seq: shared.seq + 1, full: false });
		answers.push(answer);
	});
	await synced(one, async () => expect(answers.length).toBeGreaterThan(1));
	expect(await stored()).toEqual(before);
	await menu(one, /^Gemeinsam/).click();
	await expect(row(one, 'Erste')).toBeVisible();
	await expect(row(one, 'Geheim')).toHaveCount(0);
	await menu(one, /^Privat /).click();
	await expect(row(one, 'Geheim')).toBeVisible();

	// What is changed in it still goes where it belongs
	await row(one, 'Geheim').click();
	const detail = one.getByRole('complementary', { name: 'Eintrag' });
	await button(detail, 'Bearbeiten').click();
	await field(detail, 'Notiz').fill('Nur für mich');
	await button(detail, 'Speichern').click();
	await expect(detail.getByText('Nur für mich')).toBeVisible();
	await synced(one, async () => expect(await marksOf(one)).toEqual([]));
	const changes = ann.line.bodies.filter((body) => body.includes(mine.id));
	expect(changes).not.toEqual([]);
	for (const body of changes) expect(body).toContain(`"v":"${vaultId}"`);

	// A vault which it does not name at all: as if there were no answer
	const foreign = { ...moved, v: randomId() };
	ann.line.rewrites = onSync((answer) =>
		plant(answer, { ...shared, items: [foreign], full: false })
	);
	await askForSync(one);
	await expect(one.locator('[data-notice]')).toContainText(
		'Du arbeitest offline',
		{ timeout: 15_000 }
	);
	expect(await stored()).toMatchObject({ v: vaultId });
	await expect(row(one, 'Geheim')).toBeVisible();
});

const NEW_PASSWORD = 'battery staple 2';
// Bob has lost everything, and has asked. Returns his fingerprint.
async function askForHelp(page: Page): Promise<string> {
	await button(page, 'Sperren').click();
	await button(page, 'Recovery-Key verwenden').click();
	await button(page, 'Ich habe auch den Recovery-Key nicht mehr').click();
	await field(page, 'Neues Master-Passwort').fill(NEW_PASSWORD);
	await field(page, 'Wiederholen').fill(NEW_PASSWORD);
	await field(page, 'Login-Passwort').fill(LOGIN_PASSWORD);
	await button(page, 'Weiter').click();
	await readRecoveryKey(page);
	await page
		.getByText('Ich habe den Key an einem sicheren Ort abgelegt.')
		.click();
	await button(page, 'Anfrage senden').click();
	return printOf(page, 'Prüfzeichen dieses Geräts').innerText();
}
async function recoverable() {
	const all = await pair();
	const { bob, org, two } = all;
	await org.allowRecovery();
	await button(
		await warned(two, 'Schlüssel der Organisation'),
		ACCEPT
	).click();
	await expect
		.poll(async () => (await bob.org(org.id)).recoverable, {
			timeout: 15_000,
		})
		.toBe(true);
	return { ...all, told: await askForHelp(two) };
}
async function openRequest(page: Page): Promise<Locator> {
	await menu(page, 'Organisation').click();
	const list = page.locator('[data-recoveries]');
	await synced(page, () => expect(list).toBeVisible({ timeout: 1_000 }));
	await button(list, /^Prüfen: /).click();
	return dialogOf(page);
}

test('shows the key which would get the access, not the one of the person', async () => {
	const { ann, bob, one, two, told } = await recoverable();
	const { publicKey } = await createTeamKey();
	ann.line.rewrites = (path, answer) =>
		path.endsWith('/recovery-requests')
			? (answer as object[]).map((one) => ({ ...one, publicKey }))
			: answer;
	const dialog = await openRequest(one);
	const shown = printOf(dialog, 'Prüfzeichen dieser Anfrage');
	await expect(shown).toHaveText(await fingerprint(publicKey));
	await expect(shown).not.toHaveText(told);
	await expect(dialog).toContainText('Stimmt auch nur ein Zeichen nicht');
	await expect(button(dialog, 'Zugang freigeben')).toBeDisabled();
	// Whoever does not compare is stopped here only as this server is honest
	await dialog.getByText('Wir haben am Telefon verglichen').click();
	await button(dialog, 'Zugang freigeben').click();
	await expect(dialog).toContainText('Es wurde nichts freigegeben.');
	const { recovery } = await bob
		.api()
		.sync({ accountId: bob.accountId, keys: 0, vaults: {} });
	expect(recovery!.requests).toHaveLength(1);
	await expect(two.locator('[data-asked]')).toContainText('Wartet auf');
});

test('takes no old access which the server has made up with the login password', async () => {
	const { bob, one, told } = await recoverable();
	const dialog = await openRequest(one);
	await expect(printOf(dialog, 'Prüfzeichen dieser Anfrage')).toHaveText(
		told
	);
	await dialog.getByText('Wir haben am Telefon verglichen').click();
	await button(dialog, 'Zugang freigeben').click();
	await expect(dialog).toBeHidden({ timeout: 15_000 });

	// The server knows the login password, and seals a vault of its own to it
	const { accountId } = bob;
	const evil = await createAccount(LOGIN_PASSWORD, 1, accountId);
	const made = await createVault(accountId, evil.userKey, 'Privat');
	const vault: VaultDto = {
		...{ id: made.id, key: made.record.key, name: made.record.name },
		...{ revision: 1, seq: 1, epoch: randomId(), items: [] },
		...{ full: true, sealed: 1 },
	};
	bob.line.rewrites = onSync((answer) => {
		plant(answer, vault);
		if (answer.keys)
			answer.keys.sealed = [{ keyId: 1, record: evil.record }];
	});
	const other = await open();
	await bob.useToken(other, await bob.signIn());
	await other.evaluate(() =>
		chrome.storage.local.set({ savingMethod: 'server' })
	);
	await other.reload();
	await field(other, 'Master-Passwort').fill(NEW_PASSWORD);
	await button(other, 'Entsperren').click();
	await expect(button(other, 'Sperren')).toBeVisible();
	await other.evaluate(() => (location.hash = 'keys'));
	const compare = other.locator('[data-compare]');
	await expect(printOf(compare, 'Prüfzeichen des neuen Zugangs')).toHaveText(
		told
	);
	await compare.getByText('Auf dem anderen Gerät stehen dieselben').click();
	await button(compare, 'Weiter').click();
	const secret = field(
		other,
		'Altes Master-Passwort oder alter Recovery-Key'
	);
	await secret.fill(LOGIN_PASSWORD);
	await secret.press('Enter');
	const question = other.locator('[data-old-question]');
	await expect(question).toContainText('Privat: keine Einträge');
	await expect(question).toContainText('Der Name allein beweist nichts');
	await button(question, 'Nein').click();
	await expect(
		other.getByText('Seit deinem Nein wurde nichts übernommen.')
	).toBeVisible();
	await expect(
		other.getByText('nimm dein altes Master-Passwort')
	).toBeVisible();
	expect(sent(bob.line, /restore/)).toEqual([]);
});

test('names both keys of a recovery which the server has made up, one after the other', async () => {
	const { bob, org, two } = await pair();
	const { memberId, key } = await bob.org(org.id);
	const { userId } = (await org.members()).find(({ id }) => id === memberId)!;
	const about = [userId, org.id] as const;
	const { keyId } = key!;
	type Pair = Awaited<ReturnType<typeof createTeamKey>>;
	// The server knows both keys, so that all of it opens
	async function forge(by: Pair, own: Pair) {
		const wrap = await releaseMembershipKey(
			...([...about, keyId, own, by] as const),
			bob.userKey.publicKey
		);
		const pin = { keyId: 1, publicKey: by.publicKey };
		const pins = await sealPins(...about, { org: pin }, own);
		const named = { ...key!, publicKey: own.publicKey, wrap };
		bob.line.rewrites = onSync(({ orgs = [] }) => {
			for (const one of orgs)
				Object.assign(one, {
					key: { ...named, from: by.publicKey },
					...{ pins, pinsRevision: 99 },
				});
		});
	}
	// The own key which counts on this device
	const inUse = () =>
		two.evaluate(async (id) => {
			const { 'srv:orgKeys': all } = await chrome.storage.local.get<{
				'srv:orgKeys': Record<string, { own: { publicKey: string } }>;
			}>('srv:orgKeys');
			return new Map(Object.entries(all)).get(id)!.own.publicKey;
		}, org.id);
	const FROM = 'Ein Admin hat dir deinen Schlüssel zurückgegeben';
	const OWN = 'Der Server nennt einen anderen Schlüssel für dich';
	const all = two.locator('[data-warning]');
	const expectShown = async (warning: Locator, { publicKey }: Pair) => {
		await expect(printOf(warning, 'Jetzt nennt der Server')).toHaveText(
			await fingerprint(publicKey)
		);
		await expect(all).toHaveCount(1);
		expect(await inUse()).toBe(key!.publicKey);
	};
	const expectOutdated = async (warning: Locator) => {
		await synced(two, () =>
			expect(warning).toContainText(
				'Inzwischen nennt der Server etwas anderes. Es wurde nichts angenommen.',
				{ timeout: 2_000 }
			)
		);
		await expect(button(warning, ACCEPT)).toHaveCount(0);
		await button(warning, 'Neuen Stand zeigen').click();
	};

	const [first, second] = [await createOrgKey(), await createOrgKey()];
	const [one, other] = [await createTeamKey(), await createTeamKey()];
	await forge(first, one);
	const from = await warned(two, FROM);
	await expectShown(from, first);
	await forge(second, one);
	await expectOutdated(from);
	await expectShown(from, second);
	await button(from, ACCEPT).click();

	const own = await warned(two, OWN);
	await expectShown(own, one);
	await forge(second, other);
	await expectOutdated(own);
	await expectShown(own, other);
	// The same own key, but from an organisation key which nobody has compared
	await forge(first, other);
	await expectShown(await warned(two, FROM), first);
	await button(from, ACCEPT).click();
	await expectShown(await warned(two, OWN), other);
	await button(own, ACCEPT).click();
	await expect.poll(inUse).toBe(other.publicKey);
	const seen = sent(bob.line, /\/sync$/).length;
	await synced(two, async () =>
		expect(sent(bob.line, /\/sync$/).length).toBeGreaterThan(seen + 1)
	);
	await expect(from).toHaveCount(0);
	await expect(own).toHaveCount(0);
});
