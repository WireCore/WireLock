<script lang="ts" setup>
	import {
		computed,
		nextTick,
		onBeforeUnmount,
		ref,
		shallowRef,
		useTemplateRef,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		RadioCard,
		RadioGroup,
	} from '@wirecore/wirelayer-vue';
	import StorageAlert from '@@/components/StorageAlert.vue';
	import { useItems } from '@@/composables/useItems';
	import { useRowLimit } from '@@/composables/useRowLimit';
	import {
		labelsOf,
		longDate,
		readable,
		shortUrl,
		tagsOf,
		vaultLabel,
	} from '@@/utils/items';
	import { StorageError } from '@@/utils/records';
	import { notify } from '@@/utils/toast';
	import { duplicateGroups, urlKey } from '@@/utils/url';
	import type { Bookmark } from '@@/types/items';

	// Leaving the view waits while this is true
	const busy = defineModel<boolean>('busy', { required: true });
	onBeforeUnmount(() => (busy.value = false));

	const { t, locale } = useI18n();
	const {
		writableItems,
		tags,
		vaults,
		load,
		mergeDuplicates,
		keepDuplicates,
	} = useItems();

	const all = computed(() =>
		duplicateGroups(
			readable(writableItems.value),
			vaults.value.filter((v) => v.shared).map(({ id }) => id)
		)
	);
	const folderLabels = computed(() =>
		labelsOf(readable(writableItems.value))
	);
	const { limit, more } = useRowLimit([]);

	// The chosen entry of a group, by address; the oldest one until then
	const chosen = ref(new Map<string, string>());
	const choiceOf = (key: string, entries: Bookmark[]) =>
		(entries.find((i) => i.id === chosen.value.get(key)) ?? entries[0]).id;

	// What differs has to be seen here: only the chosen one's stays
	const describe = (item: Bookmark, entries: Bookmark[]) => {
		const url = shortUrl(item.url);
		const n = tagsOf(item, tags.value).length;
		return [
			entries.some((i) => i.title !== item.title) && item.title,
			entries.some((i) => shortUrl(i.url) !== url) && url,
			longDate(item.createdAt, locale.value),
			n > 0 && t('duplicates.tags', { n }, n),
			item.note?.trim() && t('entry.note'),
		]
			.filter(Boolean)
			.join(', ');
	};
	const groups = computed(() =>
		all.value.slice(0, limit.value).map((entries) => {
			const key = urlKey(entries[0].url);
			return {
				key,
				entries,
				title: entries[0].title,
				url: shortUrl(entries[0].url),
				choice: choiceOf(key, entries),
				keep: t(
					entries.length > 2 ? 'duplicates.all' : 'duplicates.both'
				),
				options: entries.map((item) => ({
					id: item.id,
					place: [
						vaultLabel(vaults.value, item.vaultId),
						folderLabels.value.get(item.parentId ?? '') ||
							t('entry.noFolder'),
					]
						.filter(Boolean)
						.join(' / '),
					text: describe(item, entries),
				})),
			};
		})
	);
	type Group = (typeof groups.value)[number];

	const root = useTemplateRef<HTMLElement>('root');
	// The group at `index`, else the last one, else the heading, which then says
	// that there is none
	async function focusGroup(index: number) {
		await nextTick();
		const titles = [
			...(root.value?.querySelectorAll<HTMLElement>('h2') ?? []),
		];
		(
			titles.at(index) ??
			titles.at(-1) ??
			root.value?.querySelector('h1')
		)?.focus();
	}
	function showMore() {
		const first = limit.value;
		more();
		void focusGroup(first);
	}

	const writing = ref<{ key: string; merge: boolean }>();
	const isWriting = ({ key }: Group, merge: boolean) =>
		writing.value?.key === key && writing.value.merge === merge;
	const failed = shallowRef<{
		key: string;
		merge: boolean;
		error: unknown;
	}>();
	const tooLarge = computed(
		() =>
			failed.value?.merge &&
			failed.value.error instanceof StorageError &&
			failed.value.error.code === 'itemTooLarge'
	);
	async function decide({ key, entries, choice }: Group, merge: boolean) {
		if (busy.value) return;
		const index = groups.value.findIndex((group) => group.key === key);
		const others = entries.map((i) => i.id).filter((id) => id !== choice);
		const n = others.length;
		failed.value = undefined;
		writing.value = { key, merge };
		busy.value = true;
		let changed = false;
		try {
			await (merge
				? mergeDuplicates(choice, others)
				: keepDuplicates([choice, ...others]));
		} catch (error) {
			changed = error instanceof StorageError && error.code === 'changed';
			if (!changed) {
				failed.value = { key, merge, error };
				return;
			}
		} finally {
			// The list keeps its last state
			if (!failed.value) await load().catch(() => {});
			writing.value = undefined;
			busy.value = false;
		}
		// Locked meanwhile: no message may follow
		if (!root.value) return;
		if (changed)
			notify({
				title: t('duplicates.changed'),
				description: t('duplicates.changedText'),
				type: 'info',
			});
		else if (merge)
			notify({
				title: t('duplicates.merged'),
				description: t('duplicates.trashed', n),
				type: 'success',
			});
		else notify({ title: t('duplicates.kept', n), type: 'success' });
		await focusGroup(index);
	}
</script>

<template>
	<section
		ref="root"
		:aria-label="t('duplicates.heading')"
		class="mx-auto flex w-full max-w-[864px] flex-col gap-7 px-8 py-10 max-[760px]:px-4"
	>
		<div class="flex flex-col gap-1.5">
			<h1
				tabindex="-1"
				class="text-[26px] leading-tight font-semibold tracking-tight text-balance focus:outline-none"
			>
				{{ t('duplicates.title', { n: all.length }, all.length) }}
			</h1>
			<p
				v-if="all.length > 0"
				class="text-muted max-w-[620px] text-[15px] text-pretty"
			>
				{{ t('duplicates.text') }}
			</p>
		</div>

		<section
			v-for="group in groups"
			:key="group.key"
			:aria-label="group.title"
			class="border-line flex flex-col gap-4 border-t pt-7"
		>
			<div class="flex flex-col gap-0.5">
				<h2
					tabindex="-1"
					class="text-lg font-semibold tracking-tight wrap-anywhere focus:outline-none"
				>
					{{ group.title }}
				</h2>
				<p class="text-muted wrap-anywhere">{{ group.url }}</p>
			</div>
			<RadioGroup
				:model-value="group.choice"
				:aria-label="t('duplicates.place', { title: group.title })"
				:columns="2"
				:disabled="busy"
				required
				@update:model-value="chosen.set(group.key, $event)"
			>
				<RadioCard
					v-for="{ id, place, text } in group.options"
					:key="id"
					:value="id"
					:title="place"
					:description="text"
					class="wrap-anywhere"
				/>
			</RadioGroup>
			<div class="flex flex-wrap gap-2">
				<Button
					variant="soft"
					size="sm"
					:aria-label="`${t('duplicates.merge')}: ${group.title}`"
					:loading="isWriting(group, true)"
					:disabled="busy && !isWriting(group, true)"
					@click="decide(group, true)"
				>
					{{ t('duplicates.merge') }}
				</Button>
				<Button
					variant="text"
					size="sm"
					:aria-label="`${group.keep}: ${group.title}`"
					:loading="isWriting(group, false)"
					:disabled="busy && !isWriting(group, false)"
					@click="decide(group, false)"
				>
					{{ group.keep }}
				</Button>
			</div>
			<template v-if="failed?.key === group.key">
				<Alert v-if="tooLarge" status="danger">
					{{ t('duplicates.tooLarge') }}
				</Alert>
				<StorageAlert v-else :error="failed.error" no-input entry />
			</template>
		</section>

		<Button
			v-if="all.length > limit"
			variant="soft"
			size="sm"
			class="self-start"
			:disabled="busy"
			@click="showMore"
		>
			{{ t('search.more', { n: all.length - limit }) }}
		</Button>
	</section>
</template>
