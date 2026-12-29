import { computed, nextTick, ref, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { isDate } from '@wirelock/core';
import type { Item, SavingMethod, Trashed } from '../types/items';
import { labelsOf, readable, titleOf, vaultLabel } from '../utils/items';
import { daysLeft, trashGroup, trashRoots } from '../utils/trash';
import { useItems } from './useItems';
import { useRowLimit } from './useRowLimit';

type Translate = ReturnType<typeof useI18n>['t'];

// The question before something is deleted for good. `inside`: of a folder
export function finalText(
	t: Translate,
	method: SavingMethod | null,
	item: Item,
	inside: number
): string {
	let what = '';
	if (item.type === 'folder')
		what = inside
			? t('delete.folder', { n: inside }, inside)
			: t('delete.emptyFolder');
	// Only the browser cloud has other devices
	else if (method === 'browsercloud') what = t('delete.entry');
	return `${what} ${t('delete.final')}`.trim();
}

// The trash of the popup and of the full page. A row has a restore button with
// `data-restore`; the page has its heading in `root`.
export function useTrashList(root: Readonly<Ref<HTMLElement | null>>) {
	const { t, locale } = useI18n();
	const { items, trash, vaults, load, restore, mayIn } = useItems();

	const roots = computed(() =>
		trashRoots(trash.value).sort((a, b) => b.deletedAt - a.deletedAt)
	);
	const { limit, more } = useRowLimit([]);
	// How many are not shown yet
	const rest = computed(() => Math.max(0, roots.value.length - limit.value));
	const rows = computed(() => {
		const labels = labelsOf(readable(items.value));
		const date = new Intl.DateTimeFormat(locale.value, {
			day: 'numeric',
			month: 'long',
		});
		return roots.value.slice(0, limit.value).map((item) => {
			const inside = trashGroup(trash.value, item.id).length - 1;
			const folder =
				item.type === 'folder'
					? t('trash.folder', { n: inside }, inside)
					: '';
			const place = [
				vaultLabel(vaults.value, item.vaultId),
				item.type !== 'unreadable' &&
					(labels.get(item.parentId ?? '') ||
						(!folder && t('entry.noFolder'))),
			]
				.filter(Boolean)
				.join(' / ');
			const days = daysLeft(item.deletedAt);
			return {
				item,
				title:
					item.type === 'unreadable'
						? t('unreadable.title')
						: titleOf(item),
				folder,
				place,
				days,
				canRestore: mayIn(item.vaultId),
				canDelete: mayIn(item.vaultId, 'manage'),
				// Nothing clears what has no vault here
				left:
					item.type === 'unreadable' && item.noVault
						? ''
						: t('trash.days', { n: days }, days),
				// Anything may have written the time
				deleted:
					isDate(item.deletedAt) &&
					t('trash.deletedOn', {
						date: date.format(item.deletedAt),
					}),
			};
		});
	});

	// Without a vault here, one by one only, and never what others have to delete
	const emptiable = computed(() =>
		roots.value.some(
			(item) =>
				(item.type !== 'unreadable' || !item.noVault) &&
				mayIn(item.vaultId, 'manage')
		)
	);

	const indexOf = (id: string) =>
		rows.value.findIndex(({ item }) => item.id === id);
	// The row which has moved up, else the heading
	async function focusRow(index: number) {
		await nextTick();
		const buttons =
			root.value?.querySelectorAll<HTMLElement>('[data-restore]');
		(
			Array.from(buttons ?? []).at(index) ??
			root.value?.querySelector('h1')
		)?.focus();
	}
	async function showMore() {
		const first = limit.value;
		more();
		await focusRow(first);
	}

	const message = ref('');
	const failed = ref(false);
	let busy = false;
	async function bringBack(item: Trashed, title: string) {
		if (busy) return;
		busy = true;
		message.value = '';
		failed.value = false;
		const index = indexOf(item.id);
		try {
			const dropped = await restore(item.id);
			await load();
			message.value = t(
				dropped ? 'trash.restoredLoose' : 'trash.restored',
				{ title }
			);
			await focusRow(index);
		} catch {
			failed.value = true;
		} finally {
			busy = false;
		}
	}

	// The question before deleting for good: one row, or without it all of them
	const asking = ref(false);
	const asked = ref<Trashed>();
	let askedAt = Infinity;
	function ask(item?: Trashed) {
		asked.value = item;
		askedAt = item ? indexOf(item.id) : Infinity;
		message.value = '';
		failed.value = false;
		asking.value = true;
	}
	async function done() {
		await load().catch(() => {});
		await focusRow(askedAt);
	}

	return {
		rows,
		rest,
		showMore,
		emptiable,
		message,
		failed,
		bringBack,
		asking,
		asked,
		ask,
		done,
	};
}
