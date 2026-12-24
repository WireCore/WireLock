<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Bookmark,
		FileText,
		Folder as FolderIcon,
		FolderPlus,
		Layers,
		SlidersHorizontal,
	} from '@lucide/vue';
	import OpenMenu from '@@/components/OpenMenu.vue';
	import type { useDragMove } from '@@/composables/useDragMove';
	import { folderLabel, folderTree, folderUrls } from '@@/utils/items';
	import type { ReadableItem, Kind } from '@@/types/items';

	// A component name needs two words
	defineOptions({ name: 'PageSidebar' });

	const props = defineProps<{
		items: ReadableItem[];
		// How many entries do not open: "all" counts them too
		unreadable: number;
		// The kind or the folder id shown; null in the settings
		current: string | null;
		drag: ReturnType<typeof useDragMove>;
	}>();
	const emit = defineEmits<{
		kind: [kind: Kind];
		folder: [id: string];
		createFolder: [];
		settings: [];
	}>();

	const { t } = useI18n();

	const count = (test: (i: ReadableItem) => boolean) =>
		props.items.filter(test).length;
	const kinds = computed(() =>
		(
			[
				['all', 'page.all', Layers],
				['bookmark', 'page.bookmarks', Bookmark],
				['note', 'page.notes', FileText],
			] as const
		).map(([kind, label, icon]) => ({
			kind,
			label: t(label),
			icon,
			count:
				kind === 'all'
					? count((i) => i.type !== 'folder') + props.unreadable
					: count((i) => i.type === kind),
		}))
	);
	const folders = computed(() =>
		folderTree(props.items).map(({ folder, depth }) => ({
			folder,
			// The indent says it only to the eye
			parents: folderLabel(props.items, folder.parentId),
			// Deeper ones stay readable
			indent: `${10 + Math.min(depth, 6) * 16}px`,
			count: count(
				(i) => i.type !== 'folder' && i.parentId === folder.id
			),
		}))
	);

	const entry =
		'focus-visible:outline-fg hover:bg-line flex min-h-[34px] w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left focus-visible:outline-2';
	const chosen = (id: string) =>
		props.current === id && 'bg-line font-semibold';
</script>

<template>
	<nav
		:aria-label="t('page.nav')"
		class="flex h-full flex-col gap-0.5 overflow-y-auto p-3"
	>
		<span
			class="mb-2 flex h-9 items-center gap-2.5 px-2 text-base font-bold"
		>
			<img src="/icon/128.png" alt="" class="size-8" />
			{{ t('appName') }}
		</span>
		<button
			v-for="item in kinds"
			:key="item.kind"
			type="button"
			:class="[
				entry,
				chosen(item.kind),
				// Dropped here, it leaves its folder
				item.kind === 'all' && drag.isOver(null) && 'bg-line',
			]"
			:aria-current="current === item.kind || undefined"
			v-bind="item.kind === 'all' ? drag.target(null) : {}"
			@click="emit('kind', item.kind)"
		>
			<component :is="item.icon" class="size-4" aria-hidden="true" />
			<span class="min-w-0 flex-1">{{ item.label }}</span>
			<span class="text-muted font-mono text-[11px] font-normal">
				{{ item.count }}
			</span>
		</button>

		<h2 class="text-muted mt-3 px-2.5 py-1 text-xs font-semibold">
			{{ t('page.folders') }}
		</h2>
		<ul class="flex flex-col gap-0.5">
			<li
				v-for="{ folder, parents, indent, count: size } in folders"
				:key="folder.id"
			>
				<OpenMenu :urls="folderUrls(items, folder.id)">
					<button
						type="button"
						:data-folder="folder.id"
						:class="[
							entry,
							chosen(folder.id),
							drag.isOver(folder.id) && 'bg-line',
							drag.dragging.value === folder.id && 'opacity-40',
						]"
						:style="{ paddingLeft: indent }"
						:aria-current="current === folder.id || undefined"
						v-bind="{
							...drag.source(folder.id),
							...drag.target(folder.id),
						}"
						@click="emit('folder', folder.id)"
					>
						<FolderIcon
							class="size-4 shrink-0"
							aria-hidden="true"
						/>
						<span v-if="parents" class="sr-only">
							{{ parents }} /
						</span>
						<span class="min-w-0 flex-1 truncate">
							{{ folder.name }}
						</span>
						<span
							class="text-muted font-mono text-[11px] font-normal"
						>
							{{ size }}
						</span>
					</button>
				</OpenMenu>
			</li>
		</ul>
		<button type="button" :class="entry" @click="emit('createFolder')">
			<FolderPlus class="size-4" aria-hidden="true" />
			{{ t('folder.create') }}
		</button>

		<button
			type="button"
			:class="[
				entry,
				'mt-auto',
				current === null && 'bg-line font-semibold',
			]"
			:aria-current="current === null || undefined"
			@click="emit('settings')"
		>
			<SlidersHorizontal class="size-4" aria-hidden="true" />
			{{ t('popup.settings') }}
		</button>
	</nav>
</template>
