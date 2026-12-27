import { openContent, openItems, sealContent } from '../utils/open';
import {
	ITEM,
	StorageError,
	isShared,
	writeRecords,
	type Records,
} from '../utils/records';
import { tagFinder, tagKey } from '../utils/tags';
import { isTrashed } from '../utils/trash';
import { urlKey } from '../utils/url';
import { withItemsLock } from '../utils/vault';
import { current, sealTag, type State } from './itemStore';

// Call inside the items lock. Those of `ids` which are bookmarks outside the
// trash, as stored now
async function bookmarksOf({ records, vaults }: State, ids: string[]) {
	const all = await Promise.all(
		ids.map(async (id) => {
			const record = records.items.get(id);
			if (!record || isTrashed(record.t)) return [];
			const content = await openContent(id, record, vaults);
			return content?.type === 'bookmark'
				? [{ id, record, content }]
				: [];
		})
	);
	return all.flat();
}

// Each shared vault is a place of its own: what is merged would else reach other people,
// or be lost for them
const isTorn = ({ vaults }: Records, places: string[]) =>
	new Set(places).size > 1 && places.some((id) => isShared(vaults.get(id)));

// The chosen entry gets the notes and tags of the others, which go to the
// trash. The list follows as after `moveToTrash`.
async function mergeDuplicates(
	keepId: string,
	otherIds: string[]
): Promise<void> {
	await withItemsLock(async () => {
		const state = await current();
		const { method, opened, records, vaults } = state;
		const [chosen] = await bookmarksOf(state, [keepId]);
		const others = (await bookmarksOf(state, otherIds)).filter(
			({ content }) =>
				chosen && urlKey(content.url) === urlKey(chosen.content.url)
		);
		// Another page was faster
		if (others.length === 0) throw new StorageError('changed');
		const { v: vaultId } = chosen.record;
		const all = [chosen, ...others];
		if (
			isTorn(
				records,
				all.map(({ record }) => record.v)
			)
		)
			throw new StorageError('changed');

		const notes = new Set(
			all.map(({ content }) => content.note?.trim()).filter(Boolean)
		);
		const { tags } = others.some(({ content }) => content.tags?.length)
			? await openItems(records, vaults, opened)
			: { tags: [] };
		const finder = tagFinder(tags, vaultId);
		const names = new Map(tags.map((tag) => [tag.id, tagKey(tag.name)]));
		const seen = new Set<string>();
		const ids = all
			.flatMap(({ record, content }) =>
				finder.moved(content.tags ?? [], record.v === vaultId)
			)
			// By name: a vault can have two tags of the same one
			.filter((id) => {
				const name = names.get(id) ?? id;
				return !seen.has(name) && seen.add(name);
			});

		const t = Date.now();
		const sealed = await Promise.all(
			finder.created.map(async (tag) => [
				ITEM + tag.id,
				await sealTag(tag, vaults),
			])
		);
		const written = {
			...(Object.fromEntries(sealed) as Record<string, unknown>),
			...Object.fromEntries(
				others.map(({ id, record }) => [ITEM + id, { ...record, t }])
			),
			[ITEM + keepId]: await sealContent(
				keepId,
				vaultId,
				{
					...chosen.content,
					...(notes.size > 0 && { note: [...notes].join('\n\n') }),
					...(ids.length > 0 && { tags: ids }),
				},
				vaults
			),
		};
		await writeRecords(method, written, [], vaults);
	});
}

// They are no duplicates any more, until another one comes. The list follows as
// after `moveToTrash`.
async function keepDuplicates(ids: string[]): Promise<void> {
	await withItemsLock(async () => {
		const state = await current();
		const { method, records, vaults } = state;
		const found = await bookmarksOf(state, ids);
		const addresses = new Set(found.map((i) => urlKey(i.content.url)));
		const places = found.map(({ record }) => record.v);
		if (found.length < 2 || addresses.size > 1 || isTorn(records, places))
			throw new StorageError('changed');
		const sealed = await Promise.all(
			found
				.filter(({ content }) => !content.keep)
				.map(async ({ id, record: { v }, content }) => [
					ITEM + id,
					await sealContent(
						id,
						v,
						{ ...content, keep: true },
						vaults
					),
				])
		);
		await writeRecords(
			method,
			Object.fromEntries(sealed) as Record<string, unknown>,
			[],
			vaults
		);
	});
}

export const useDuplicates = () => ({ mergeDuplicates, keepDuplicates });
