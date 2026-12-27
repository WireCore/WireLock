import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { bookmark, folder, openPage, openVault } from '../test/pages';

// A page with the vaults "Private", "Third" and "Work", and a form for `x`
async function form() {
	const page = await openVault();
	const { store } = page;
	const { id: work } = await store.createVault('Work');
	const { id: third } = await store.createVault('Third');
	await page.add(folder('f'));
	const [{ id: own }] = store.vaults.value;
	await page.add(bookmark('x'));
	const { usePlace } = await import('./usePlace');
	const fields = usePlace();
	fields.begin('x', { vaultId: own, parentId: null });
	return { ...fields, store, own, third, work };
}

const refusal = (attempt: Promise<unknown>) =>
	attempt.then(
		() => expect.unreachable(),
		(error: unknown) => error
	);

describe('usePlace', () => {
	beforeEach(() => fakeBrowser.reset());
	afterEach(() => vi.unstubAllGlobals());

	it('takes a chosen folder which is in another vault now for none', async () => {
		const { place, chosen, store, own, work } = await form();
		place.value = { vaultId: own, parentId: 'f' };
		expect(chosen()).toEqual({ vaultId: own, parentId: 'f' });

		const other = await openPage();
		await other.store.moveItem('f', { vaultId: work, parentId: null });
		await vi.waitFor(() =>
			expect(store.items.value).toContainEqual(
				expect.objectContaining({ id: 'f', vaultId: work })
			)
		);

		expect(chosen()).toEqual({ vaultId: own, parentId: null });
		await store.moveItem('x', chosen());
	});

	it('goes on to the first vault once the chosen one is refused as gone', async () => {
		const { place, chosen, refused, vaultName, store, own, work } =
			await form();
		place.value = { vaultId: work, parentId: null };
		await (await openPage()).store.deleteVault(work);

		const error = await refusal(store.moveItem('x', chosen()));
		expect(error).toMatchObject({ code: 'noVault' });
		// Not before it was refused
		expect(chosen().vaultId).toBe(work);
		await refused(error);

		expect(chosen()).toEqual({ vaultId: own, parentId: null });
		expect(vaultName.value).toBe('Private');
		// One which arrives now and comes first does not take its place
		await store.createVault('A');
		await store.load();
		expect(chosen().vaultId).toBe(own);
	});

	it('takes the first vault once the vaults arrive, and keeps it', async () => {
		await openVault();
		const { store } = await openPage();
		const { usePlace } = await import('./usePlace');
		const { place, changed, begin } = usePlace();
		begin('new', { vaultId: '', parentId: null });

		await store.load();
		const [{ id: own }] = store.vaults.value;
		expect(place.value).toEqual({ vaultId: own, parentId: null });
		expect(changed.value).toBe(false);

		// One which comes first does not take its place
		await store.createVault('A');
		await store.load();
		expect(place.value.vaultId).toBe(own);
	});

	it('never goes on to a shared vault, and names the lost access', async () => {
		const { place, chosen, refused, store, own, third, work } =
			await form();
		const { StorageError } = await import('../utils/records');
		store.vaults.value = store.vaults.value.map((v) =>
			v.id === own ? v : { ...v, shared: true, right: 'write' }
		);
		place.value = { vaultId: work, parentId: null };
		await store.deleteVault(work);
		expect(await refused(new StorageError('noVault'))).toMatchObject({
			code: 'noAccess',
		});
		expect(chosen()).toEqual({ vaultId: own, parentId: null });
		// The right is another one: the user decides where it goes instead
		place.value = { vaultId: third, parentId: null };
		const error = new StorageError('right');
		expect(await refused(error)).toBe(error);
		expect(chosen().vaultId).toBe(third);
	});

	it('keeps the chosen vault when saving fails for another reason', async () => {
		const { place, chosen, refused, store, third } = await form();
		place.value = { vaultId: third, parentId: null };
		await store.deleteVault(third);
		await store.load();

		await refused(new Error('BROKEN'));

		expect(chosen().vaultId).toBe(third);
	});
});
