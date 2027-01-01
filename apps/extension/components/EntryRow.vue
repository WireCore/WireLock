<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { GitMerge } from '@lucide/vue';
	import EntryTile from '@@/components/EntryTile.vue';
	import OpenMenu from '@@/components/OpenMenu.vue';
	import type { useDragMove } from '@@/composables/useDragMove';
	import { useSyncNotice } from '@@/composables/useSyncNotice';
	import { titleOf } from '@@/utils/items';
	import { ITEM } from '@@/utils/records';
	import type { Item } from '@@/types/items';

	const props = defineProps<{
		item: Item;
		// Of a folder, by its id. Needed wherever folders are shown: without it, one seems
		// to have no links.
		urlsOf?: (folder: string) => string[];
		sub?: string;
		drag: ReturnType<typeof useDragMove>;
		selected?: boolean;
	}>();
	const emit = defineEmits<{ pick: [] }>();

	const { t } = useI18n();
	const { conflicts } = useSyncNotice();
	const title = computed(() =>
		props.item.type === 'unreadable'
			? t('unreadable.title')
			: titleOf(props.item)
	);

	const urls = computed(() => {
		if (props.item.type === 'folder')
			return props.urlsOf?.(props.item.id) ?? [];
		return props.item.type === 'bookmark' ? [props.item.url] : [];
	});
</script>

<template>
	<li
		class="rounded-[10px]"
		:class="{
			'opacity-40': drag.dragging.value === item.id,
			'bg-line':
				selected || (item.type === 'folder' && drag.isOver(item.id)),
			'hover:bg-line/50': !selected,
		}"
		v-bind="{
			...(item.type === 'unreadable' ? {} : drag.source(item)),
			...(item.type === 'folder' ? drag.target(item.id) : {}),
		}"
	>
		<OpenMenu :urls="urls">
			<div class="flex min-h-[52px] items-center gap-1 pr-0.5 pl-1.5">
				<button
					type="button"
					:data-row="item.id"
					:aria-current="selected || undefined"
					class="focus-visible:outline-fg flex h-[52px] min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-[10px] text-left focus-visible:outline-2"
					@click="emit('pick')"
				>
					<EntryTile :item="item" />
					<span class="flex min-w-0 flex-1 flex-col">
						<span class="truncate font-semibold">
							{{ title }}
						</span>
						<span
							v-if="
								item.type === 'bookmark' || item.type === 'note'
							"
							class="text-muted truncate text-xs"
						>
							{{ sub }}
						</span>
					</span>
					<span
						v-if="conflicts.has(ITEM + item.id)"
						class="text-warn flex shrink-0 items-center"
						:title="t('conflict.heading')"
					>
						<GitMerge class="size-4" aria-hidden="true" />
						<span class="sr-only">
							{{ t('conflict.heading') }}
						</span>
					</span>
					<slot name="end" />
				</button>
				<slot name="actions" />
			</div>
		</OpenMenu>
	</li>
</template>
