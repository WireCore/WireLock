<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button, EmptyState } from '@wirecore/wirelayer-vue';
	import ActiveTags from '@@/components/ActiveTags.vue';
	import EntryRow from '@@/components/EntryRow.vue';
	import NothingFound from '@@/components/NothingFound.vue';
	import ReadOnlyHint from '@@/components/page/ReadOnlyHint.vue';
	import RenewalHint from '@@/components/page/RenewalHint.vue';
	import ExposedHint from '@@/components/page/org/ExposedHint.vue';
	import FolderActions from '@@/components/page/FolderActions.vue';
	import VaultActions from '@@/components/page/VaultActions.vue';
	import type { useDragMove } from '@@/composables/useDragMove';
	import type { Entry, usePageView } from '@@/composables/usePageView';
	import { previewOf, shortUrl } from '@@/utils/items';
	import { useItems } from '@@/composables/useItems';
	import type { ReadableItem, Unreadable } from '@@/types/items';

	const props = defineProps<{
		view: ReturnType<typeof usePageView>;
		items: ReadableItem[];
		drag: ReturnType<typeof useDragMove>;
		// Of the row which shows as chosen
		selectedId?: string;
		loaded: boolean;
		failed: boolean;
		// Nothing is stored at all
		empty: boolean;
		busy: boolean;
	}>();
	const emit = defineEmits<{
		pick: [item: Entry | Unreadable];
		more: [];
		new: [];
		import: [];
		retry: [];
		folderAction: [action: string];
		vaultAction: [action: string];
		clearSearch: [];
		focusSearch: [];
		focusHeading: [];
	}>();

	const { t } = useI18n();
	const {
		kind,
		folder,
		vault,
		tagKeys,
		choices,
		searching,
		limit,
		list,
		heading,
		links,
		placeName,
	} = props.view;
	const { mayIn, vaults } = useItems();
	const shownVault = computed(() => folder.value?.vaultId ?? vault.value?.id);
	const isWaiting = computed(
		() => vaults.value.find(({ id }) => id === shownVault.value)?.sealed
	);
	const isReadOnly = computed(
		() =>
			!!shownVault.value &&
			!mayIn(shownVault.value) &&
			!vaults.value.find(({ id }) => id === shownVault.value)?.gone
	);
</script>

<template>
	<section :aria-label="t('page.list')">
		<div class="flex items-center gap-2.5 px-6 pt-5 pb-3">
			<h1
				tabindex="-1"
				class="min-w-0 truncate text-[26px] leading-tight font-semibold tracking-tight focus:outline-none"
			>
				{{ heading }}
			</h1>
			<span class="text-muted font-mono text-[13px]">
				{{ list.length }}
			</span>
			<span class="flex-1" />
			<FolderActions
				v-if="folder && (!isReadOnly || links.length > 0)"
				:key="folder.id"
				class="shrink-0"
				:folder="folder"
				:links="links.length"
				@select="emit('folderAction', $event)"
			/>
			<VaultActions
				v-else-if="vault && !vault.sealed"
				:key="vault.id"
				class="shrink-0"
				:vault="vault"
				@select="emit('vaultAction', $event)"
			/>
		</div>

		<p
			v-if="isWaiting"
			class="text-muted px-6 pb-3 text-[13px] text-pretty"
		>
			{{ t('access.readOnly') }}
		</p>
		<ReadOnlyHint
			v-else-if="isReadOnly && shownVault"
			:vault="shownVault"
		/>

		<RenewalHint
			v-if="vault"
			:key="vault.id"
			:vault="vault"
			@left="emit('focusHeading')"
			@share="emit('vaultAction', 'share')"
		/>
		<ExposedHint v-if="vault?.shared" :vault="vault.id" class="mx-6 mb-3" />

		<ActiveTags
			v-model="tagKeys"
			:choices="choices"
			:disabled="busy"
			class="px-6 pb-3"
			@cleared="emit('focusSearch')"
			@emptied="emit('focusHeading')"
		/>

		<Alert v-if="failed" status="danger" class="mx-6">
			{{ t('start.error') }}
			<Button variant="link" @click="emit('retry')">
				{{ t('start.retry') }}
			</Button>
		</Alert>
		<EmptyState
			v-else-if="loaded && empty"
			:title="t('popup.emptyTitle')"
			:description="t('page.emptyText')"
			:heading-level="2"
			class="py-24"
		>
			<template #actions>
				<Button @click="emit('import')">
					{{ t('page.fromBrowser') }}
				</Button>
				<Button variant="outline" @click="emit('new')">
					{{ t('page.createEntry') }}
				</Button>
			</template>
		</EmptyState>
		<NothingFound
			v-else-if="loaded && searching && list.length === 0"
			:kind="kind"
			@clear="emit('clearSearch')"
		/>
		<p
			v-else-if="loaded && list.length === 0"
			class="text-muted px-6 py-12 text-center"
		>
			{{ t('page.emptyList') }}
		</p>
		<ul v-else class="flex flex-col gap-0.5 px-3 pb-4">
			<EntryRow
				v-for="item in list.slice(0, limit)"
				:key="item.id"
				:item="item"
				:items="items"
				:drag="drag"
				:selected="selectedId === item.id"
				:sub="
					item.type === 'bookmark'
						? shortUrl(item.url)
						: item.type === 'note'
							? previewOf(item)
							: undefined
				"
				@pick="emit('pick', item)"
			>
				<template v-if="placeName(item)" #end>
					<span
						class="text-muted mr-2 max-w-[40%] truncate text-xs font-normal"
						:class="!searching && 'max-[760px]:hidden'"
					>
						{{ placeName(item) }}
					</span>
				</template>
			</EntryRow>
		</ul>
		<div v-if="list.length > limit" class="px-6 pb-4">
			<Button variant="soft" size="sm" @click="emit('more')">
				{{ t('search.more', { n: list.length - limit }) }}
			</Button>
		</div>
	</section>
</template>
