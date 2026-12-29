<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Bookmark,
		Building2,
		FileText,
		Folder as FolderIcon,
		FolderPlus,
		Import,
		Layers,
		Link2,
		LockKeyhole,
		Plus,
		SlidersHorizontal,
		Trash2,
	} from '@lucide/vue';
	import { Badge, Button, IconButton } from '@wirecore/wirelayer-vue';
	import OpenMenu from '@@/components/OpenMenu.vue';
	import TagToggles from '@@/components/TagToggles.vue';
	import type { useDragMove } from '@@/composables/useDragMove';
	import { folderTree, labelsOf, urlsOfFolders } from '@@/utils/items';
	import type { ReadableItem, Kind, Unreadable, Vault } from '@@/types/items';

	// A component name needs two words
	defineOptions({ name: 'PageSidebar' });

	const props = defineProps<{
		items: ReadableItem[];
		// What does not open: "all" and its vault count it too
		unreadable: Unreadable[];
		vaults: Vault[];
		// How much lies in the trash, a folder with its content as one
		trashed: number;
		tags: { key: string; name: string; color: string }[];
		// The kind, `trash`, `tags`, `transfer`, `links`, `org`, the vault id or the folder id shown;
		// null in the settings
		current: string | null;
		drag: ReturnType<typeof useDragMove>;
		// Without one there is no way to them. `toCheck`: warnings about keys
		hasOrg: boolean;
		toCheck: number;
		// Private ones from before a recovery, and members who ask for access
		locked: number;
		asking: number;
		// The filter would leave a view which must stay
		busy: boolean;
	}>();
	const emit = defineEmits<{
		kind: [kind: Kind];
		folder: [id: string];
		vault: [id: string];
		createFolder: [];
		createVault: [];
		settings: [];
		trash: [];
		tags: [];
		transfer: [];
		links: [];
		org: [];
		keys: [];
	}>();

	// Of the tags the filter is set to
	const filter = defineModel<string[]>('filter', { required: true });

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
					? count((i) => i.type !== 'folder') +
						props.unreadable.length
					: count((i) => i.type === kind),
		}))
	);
	const tree = computed(() => {
		// Once per change: per folder it would walk all entries again for each one
		const labels = labelsOf(props.items);
		const urlsIn = urlsOfFolders(props.items);
		const inside = Map.groupBy(
			props.items.filter((i) => i.type !== 'folder'),
			(i) => i.parentId
		);
		const foldersOf = (vaultId: string) =>
			folderTree(props.items.filter((i) => i.vaultId === vaultId)).map(
				({ folder, depth }) => ({
					folder,
					// The indent says it only to the eye
					parents: labels.get(folder.parentId ?? ''),
					// Deeper ones stay readable
					indent: `${26 + Math.min(depth, 5) * 16}px`,
					count: inside.get(folder.id)?.length ?? 0,
					urls: urlsIn(folder.id),
				})
			);
		return props.vaults.map((vault) => ({
			vault,
			folders: foldersOf(vault.id),
			count:
				count((i) => i.type !== 'folder' && i.vaultId === vault.id) +
				props.unreadable.filter((i) => i.vaultId === vault.id).length,
		}));
	});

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

		<button
			type="button"
			:class="[entry, chosen('trash')]"
			:aria-current="current === 'trash' || undefined"
			@click="emit('trash')"
		>
			<Trash2 class="size-4" aria-hidden="true" />
			<span class="min-w-0 flex-1">{{ t('trash.title') }}</span>
			<span class="text-muted font-mono text-[11px] font-normal">
				{{ trashed }}
			</span>
		</button>
		<div class="text-muted mt-3 flex items-center pl-2.5">
			<h2 class="flex-1 text-xs font-semibold">{{ t('page.vaults') }}</h2>
			<IconButton
				:icon="Plus"
				:label="t('vault.new')"
				variant="text"
				size="sm"
				@click="emit('createVault')"
			/>
		</div>
		<ul class="flex flex-col gap-0.5">
			<li
				v-for="{ vault, folders, count: total } in tree"
				:key="vault.id"
				class="flex flex-col gap-0.5"
			>
				<button
					type="button"
					:data-vault="vault.id"
					:class="[
						entry,
						chosen(vault.id),
						drag.isOver(null, vault.id) && 'bg-line',
					]"
					:aria-current="current === vault.id || undefined"
					v-bind="drag.target(null, vault.id)"
					@click="emit('vault', vault.id)"
				>
					<LockKeyhole class="size-4 shrink-0" aria-hidden="true" />
					<span class="min-w-0 flex-1 truncate">
						{{ vault.name }}
					</span>
					<span class="text-muted font-mono text-[11px] font-normal">
						{{ total }}
					</span>
				</button>
				<ul v-if="folders.length > 0" class="flex flex-col gap-0.5">
					<li
						v-for="{
							folder,
							parents,
							indent,
							count: size,
							urls,
						} in folders"
						:key="folder.id"
					>
						<OpenMenu :urls="urls">
							<button
								type="button"
								:data-folder="folder.id"
								:class="[
									entry,
									chosen(folder.id),
									drag.isOver(folder.id) && 'bg-line',
									drag.dragging.value === folder.id &&
										'opacity-40',
								]"
								:style="{ paddingLeft: indent }"
								:aria-current="
									current === folder.id || undefined
								"
								v-bind="{
									...drag.source(folder),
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
			</li>
		</ul>
		<button
			v-if="locked > 0"
			type="button"
			:class="entry"
			@click="emit('keys')"
		>
			<LockKeyhole class="text-warn size-4 shrink-0" aria-hidden="true" />
			<span class="min-w-0 flex-1">
				{{ t('access.locked', { n: locked }) }}
			</span>
		</button>
		<button type="button" :class="entry" @click="emit('createFolder')">
			<FolderPlus class="size-4" aria-hidden="true" />
			{{ t('folder.create') }}
		</button>

		<div class="text-muted mt-3 flex items-center pl-2.5">
			<h2 class="flex-1 text-xs font-semibold">{{ t('tags.title') }}</h2>
			<Button
				variant="text"
				size="sm"
				:class="
					current === 'tags' && 'bg-line underline underline-offset-4'
				"
				:aria-current="current === 'tags' || undefined"
				@click="emit('tags')"
			>
				{{ t('search.manage') }}
			</Button>
		</div>
		<TagToggles
			v-if="tags.length > 0"
			v-model="filter"
			:disabled="busy"
			:choices="tags"
			class="shrink-0 px-2.5 py-1"
		/>

		<button
			type="button"
			class="mt-auto"
			:class="[entry, chosen('transfer')]"
			:aria-current="current === 'transfer' || undefined"
			@click="emit('transfer')"
		>
			<Import class="size-4" aria-hidden="true" />
			{{ t('transfer.title') }}
		</button>
		<button
			type="button"
			:class="[entry, chosen('links')]"
			:aria-current="current === 'links' || undefined"
			@click="emit('links')"
		>
			<Link2 class="size-4" aria-hidden="true" />
			{{ t('links.title') }}
		</button>
		<button
			v-if="hasOrg"
			type="button"
			:class="[entry, chosen('org')]"
			:aria-current="current === 'org' || undefined"
			@click="emit('org')"
		>
			<Building2 class="size-4" aria-hidden="true" />
			<span class="min-w-0 flex-1">{{ t('org.title') }}</span>
			<Badge v-if="asking > 0" variant="warn">
				{{ asking }}
				<span class="sr-only">
					{{ t('recovery.count', { n: asking }, asking) }}
				</span>
			</Badge>
			<Badge v-if="toCheck > 0" variant="warn">
				{{ toCheck }}
				<span class="sr-only">{{ t('keys.title') }}</span>
			</Badge>
		</button>
		<button
			type="button"
			:class="[entry, current === null && 'bg-line font-semibold']"
			:aria-current="current === null || undefined"
			@click="emit('settings')"
		>
			<SlidersHorizontal class="size-4" aria-hidden="true" />
			{{ t('popup.settings') }}
		</button>
	</nav>
</template>
