import { computed, ref, watch, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type {
	Bookmark,
	Folder,
	Kind,
	Note,
	ReadableItem,
	Tag,
	Unreadable,
	Vault,
} from '../types/items';
import {
	byOrder,
	folderPath,
	folderUrls,
	labelsOf,
	placeIn,
	vaultLabel,
} from '../utils/items';
import { may } from '../utils/rights';
import { useRowLimit } from './useRowLimit';
import { useSearch } from './useSearch';

export type Entry = Bookmark | Note;

// app.html#settings, app.html#trash and so on show instead of the list
const SECTIONS = [
	'settings',
	'trash',
	'tags',
	'transfer',
	'duplicates',
	'links',
	'invites',
	'conflicts',
	'org',
	'keys',
	'exposed',
] as const;
export type Section = (typeof SECTIONS)[number] | null;
export const hashSection = (): Section =>
	SECTIONS.find((name) => location.hash === `#${name}`) ?? null;

// What the full page shows: a section, or the list of a kind, vault or folder
// or of what is searched for
export function usePageView(
	items: Ref<ReadableItem[]>,
	unreadable: Ref<Unreadable[]>,
	tags: Ref<Tag[]>,
	vaults: Ref<Vault[]>
) {
	const { t } = useI18n();

	const section = ref(hashSection());
	const kind = ref<Kind>('all');
	const vaultId = ref<string | null>(null);
	// The open folder with its parents, root first: a folder which is gone is
	// skipped, so the nearest one above it shows.
	const trail = ref<string[]>([]);
	const folder = computed(() =>
		[...trail.value]
			.reverse()
			.map((id) => items.value.find((i) => i.id === id))
			.find((i): i is Folder => i?.type === 'folder')
	);
	// One which is gone leads to "all"
	const vault = computed(() =>
		folder.value
			? undefined
			: vaults.value.find((v) => v.id === vaultId.value)
	);
	const { query, tagKeys, choices, searching, results, clear } = useSearch(
		items,
		tags
	);
	const { limit, more, reach } = useRowLimit([
		query,
		tagKeys,
		kind,
		vaultId,
		() => folder.value?.id,
	]);
	// Every vault and folder is searched: the chosen place gives way
	watch(searching, (on) => {
		if (!on) return;
		vaultId.value = null;
		trail.value = [];
		if (section.value) setView(null);
	});

	// What does not open has no kind and no folder: it shows in "all" and its
	// vault
	const list = computed((): (Entry | Unreadable)[] => {
		if (searching.value)
			return (results.value as Entry[]).filter(
				(i) => kind.value === 'all' || i.type === kind.value
			);
		return placed.value;
	});
	const placed = computed((): (Entry | Unreadable)[] => [
		...items.value
			.filter(
				(i): i is Entry =>
					i.type !== 'folder' &&
					(folder.value
						? i.parentId === folder.value.id
						: vault.value
							? i.vaultId === vault.value.id
							: kind.value === 'all' || i.type === kind.value)
			)
			.sort(byOrder),
		...(!folder.value && kind.value === 'all'
			? unreadable.value.filter(
					(i) => !vault.value || i.vaultId === vault.value.id
				)
			: []),
	]);
	const heading = computed(
		() =>
			// Until the entries are read
			(section.value === 'trash' ? t('trash.title') : undefined) ??
			(section.value === 'tags' ? t('tags.title') : undefined) ??
			(section.value === 'transfer' ? t('transfer.title') : undefined) ??
			(section.value === 'duplicates'
				? t('duplicates.heading')
				: undefined) ??
			(section.value === 'links' ? t('links.title') : undefined) ??
			(section.value === 'invites' ? t('invites.title') : undefined) ??
			(section.value === 'conflicts'
				? t('conflict.heading')
				: undefined) ??
			(section.value === 'org' ? t('org.title') : undefined) ??
			(section.value === 'keys' ? t('keys.title') : undefined) ??
			(section.value === 'exposed' ? t('exit.title') : undefined) ??
			(query.value.trim() ? t('search.heading') : undefined) ??
			folder.value?.name ??
			vault.value?.name ??
			t(
				{
					all: 'page.all',
					bookmark: 'page.bookmarks',
					note: 'page.notes',
				}[kind.value]
			)
	);
	const links = computed(() =>
		folder.value ? folderUrls(items.value, folder.value.id) : []
	);
	// Once per change: per row it would walk all entries again for each one
	const folderLabels = computed(() => labelsOf(items.value));
	const folderName = (id: string | null) =>
		folderLabels.value.get(id ?? '') || t('entry.noFolder');
	const vaultName = (id: string) => vaultLabel(vaults.value, id);
	const placeName = (item: Entry | Unreadable) =>
		[
			vaultName(item.vaultId),
			item.type !== 'unreadable' && folderName(item.parentId),
		]
			.filter(Boolean)
			.join(' / ');
	// Where a new entry or folder goes
	const newPlace = computed(() =>
		placeIn(
			vaults.value.filter((v) => may(v)),
			folder.value,
			vault.value
		)
	);

	const current = computed(() => {
		if (section.value === 'settings' || section.value === 'invites')
			return null;
		// It is reached from there
		if (section.value === 'duplicates') return 'transfer';
		if (section.value === 'keys' || section.value === 'exposed')
			return 'org';
		if (section.value) return section.value;
		return folder.value?.id ?? vault.value?.id ?? kind.value;
	});

	function setView(value: Section, push = true) {
		section.value = value;
		if (hashSection() === value) return;
		const url = value ? `#${value}` : location.pathname;
		if (push) history.pushState(null, '', url);
		else history.replaceState(null, '', url);
	}

	// A moved folder has other parents
	watch(items, () => {
		if (folder.value)
			trail.value = folderPath(items.value, folder.value.id).map(
				(f) => f.id
			);
	});

	return {
		section,
		kind,
		vaultId,
		trail,
		folder,
		vault,
		query,
		tagKeys,
		choices,
		searching,
		clear,
		limit,
		more,
		reach,
		list,
		heading,
		links,
		folderName,
		vaultName,
		placeName,
		newPlace,
		current,
		setView,
	};
}
