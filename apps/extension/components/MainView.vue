<script lang="ts" setup>
	import { ref, computed, onMounted } from 'vue';
	import { useItems } from '@@/composables/useItems';
	import AddMenu, { type AddType } from '@@/components/AddMenu.vue';
	import SettingsView from '@@/components/SettingsView.vue';
	import FaviconImg from '@@/components/FaviconImg.vue';
	import type { SavingMethod, Folder, Item } from '@@/types/items';
	import {
		UserCircleIcon,
		FolderIcon,
		DocumentTextIcon,
		XMarkIcon,
		PencilSquareIcon,
		LockClosedIcon,
	} from '@heroicons/vue/24/outline';

	const inputClass =
		'w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm outline-none placeholder:text-gray-400 focus:border-black focus:ring-2 focus:ring-black/10 dark:border-neutral-700 dark:bg-neutral-800 dark:text-gray-100 dark:placeholder:text-neutral-400 dark:focus:border-white dark:focus:ring-white/10';

	const props = defineProps<{ savingMethod: SavingMethod }>();
	const emit = defineEmits<{
		methodChanged: [method: SavingMethod];
		lock: [];
	}>();
	const { items, load, save, remove } = useItems(props.savingMethod);

	const showSettings = ref(false);

	// Ordner-Navigation
	const stack = ref<{ id: string; name: string }[]>([]);
	const currentFolderId = computed(() => stack.value.at(-1)?.id ?? null);
	const currentItems = computed(() =>
		items.value
			.filter((i) => i.parentId === currentFolderId.value)
			.sort((a, b) => {
				const order = { folder: 0, bookmark: 1, note: 2 };
				if (a.type !== b.type) return order[a.type] - order[b.type];
				return a.createdAt - b.createdAt;
			})
	);

	// Formular
	const addType = ref<AddType | null>(null);
	const urlInput = ref('');
	const titleInput = ref('');
	const folderName = ref('');
	const noteContent = ref('');

	// Expandierte Notiz
	const expandedNoteId = ref<string | null>(null);

	// Bearbeitung
	const editingItemId = ref<string | null>(null);
	const editTitle = ref('');
	const editUrl = ref('');
	const editName = ref('');
	const editContent = ref('');

	function startEdit(item: Item) {
		editingItemId.value = item.id;
		expandedNoteId.value = null;
		if (item.type === 'bookmark') {
			editTitle.value = item.title;
			editUrl.value = item.url;
		} else if (item.type === 'folder') {
			editName.value = item.name;
		} else {
			editContent.value = item.content;
		}
	}

	function cancelEdit() {
		editingItemId.value = null;
	}

	async function submitEdit() {
		const item = items.value.find((i) => i.id === editingItemId.value);
		if (!item) return;
		if (item.type === 'bookmark') {
			if (!editUrl.value.trim()) return;
			await save({
				...item,
				title: editTitle.value.trim() || editUrl.value.trim(),
				url: editUrl.value.trim(),
			});
		} else if (item.type === 'folder') {
			if (!editName.value.trim()) return;
			const stackIdx = stack.value.findIndex((s) => s.id === item.id);
			if (stackIdx >= 0)
				stack.value[stackIdx].name = editName.value.trim();
			await save({ ...item, name: editName.value.trim() });
		} else {
			if (!editContent.value.trim()) return;
			await save({ ...item, content: editContent.value.trim() });
		}
		cancelEdit();
	}

	// Kontextmenü
	const contextMenu = ref<{
		style: { top?: string; bottom?: string; left: string };
		urls: string[];
	} | null>(null);

	function collectFolderUrls(folderId: string): string[] {
		return items.value
			.filter((i) => i.parentId === folderId)
			.flatMap((i) =>
				i.type === 'bookmark'
					? [i.url]
					: i.type === 'folder'
						? collectFolderUrls(i.id)
						: []
			);
	}

	function showContextMenu(event: MouseEvent, urls: string[]) {
		event.preventDefault();
		if (urls.length === 0) return;
		const MENU_HEIGHT = 124; // 3 items × ~36px + py-1 + border
		const x = Math.min(event.clientX, 400 - 180);
		const y = event.clientY;
		const openUp = y + MENU_HEIGHT > window.innerHeight;
		contextMenu.value = {
			style: openUp
				? { bottom: `${window.innerHeight - y}px`, left: `${x}px` }
				: { top: `${y}px`, left: `${x}px` },
			urls,
		};
	}

	function closeContextMenu() {
		contextMenu.value = null;
	}

	async function openInTab(urls: string[]) {
		for (const url of urls) await browser.tabs.create({ url });
		closeContextMenu();
	}

	async function openInWindow(urls: string[]) {
		const [first, ...rest] = urls;
		const win = await browser.windows.create({ url: first });
		if (win?.id !== undefined) {
			for (const url of rest)
				await browser.tabs.create({ windowId: win.id, url });
		}
		closeContextMenu();
	}

	async function openInIncognito(urls: string[]) {
		const [first, ...rest] = urls;
		const win = await browser.windows.create({
			url: first,
			incognito: true,
		});
		if (win?.id !== undefined) {
			for (const url of rest)
				await browser.tabs.create({ windowId: win.id, url });
		}
		closeContextMenu();
	}

	onMounted(() => load());

	async function saveCurrentUrl() {
		const [tab] = await browser.tabs.query({
			active: true,
			currentWindow: true,
		});
		if (!tab?.url) return;
		await save({
			id: crypto.randomUUID(),
			type: 'bookmark',
			title: tab.title ?? tab.url,
			url: tab.url,
			parentId: currentFolderId.value,
			createdAt: Date.now(),
		});
	}

	async function submitAdd() {
		if (addType.value === 'url') {
			if (!urlInput.value.trim()) return;
			await save({
				id: crypto.randomUUID(),
				type: 'bookmark',
				title: titleInput.value.trim() || urlInput.value.trim(),
				url: urlInput.value.trim(),
				parentId: currentFolderId.value,
				createdAt: Date.now(),
			});
		} else if (addType.value === 'folder') {
			if (!folderName.value.trim()) return;
			await save({
				id: crypto.randomUUID(),
				type: 'folder',
				name: folderName.value.trim(),
				parentId: currentFolderId.value,
				createdAt: Date.now(),
			});
		} else if (addType.value === 'note') {
			if (!noteContent.value.trim()) return;
			await save({
				id: crypto.randomUUID(),
				type: 'note',
				content: noteContent.value.trim(),
				parentId: currentFolderId.value,
				createdAt: Date.now(),
			});
		}
		cancelAdd();
	}

	function cancelAdd() {
		addType.value = null;
		urlInput.value = '';
		titleInput.value = '';
		folderName.value = '';
		noteContent.value = '';
	}

	function enterFolder(folder: Folder) {
		stack.value.push({ id: folder.id, name: folder.name });
	}

	function navigateTo(index: number) {
		stack.value = stack.value.slice(0, index + 1);
	}

	function openBookmark(url: string) {
		browser.tabs.create({ url });
	}

	function toggleNote(id: string) {
		expandedNoteId.value = expandedNoteId.value === id ? null : id;
	}

	// Drag & Drop
	const draggingId = ref<string | null>(null);
	const dragOverId = ref<string | null>(null);
	const DRAG_ROOT = '__root__';

	function wouldCreateCycle(draggedId: string, targetId: string): boolean {
		let current: string | null = targetId;
		while (current !== null) {
			if (current === draggedId) return true;
			const found = items.value.find((i) => i.id === current);
			current = found?.parentId ?? null;
		}
		return false;
	}

	function dragValid(
		sourceId: string,
		targetFolderId: string | null
	): boolean {
		if (targetFolderId === null) return true;
		if (sourceId === targetFolderId) return false;
		return !wouldCreateCycle(sourceId, targetFolderId);
	}

	function onDragStart(e: DragEvent, id: string) {
		draggingId.value = id;
		if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
	}

	function onDragEnd() {
		draggingId.value = null;
		dragOverId.value = null;
	}

	function onDragOver(e: DragEvent, targetFolderId: string | null) {
		if (!draggingId.value || !dragValid(draggingId.value, targetFolderId))
			return;
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
		dragOverId.value = targetFolderId ?? DRAG_ROOT;
	}

	function onDragLeave(targetFolderId: string | null) {
		const key = targetFolderId ?? DRAG_ROOT;
		if (dragOverId.value === key) dragOverId.value = null;
	}

	async function onDrop(e: DragEvent, targetFolderId: string | null) {
		e.preventDefault();
		const sourceId = draggingId.value;
		draggingId.value = null;
		dragOverId.value = null;
		if (!sourceId || !dragValid(sourceId, targetFolderId)) return;
		const item = items.value.find((i) => i.id === sourceId);
		if (!item || item.parentId === targetFolderId) return;
		await save({ ...item, parentId: targetFolderId });
	}

	function onItemDragOver(e: DragEvent, item: Item) {
		if (item.type !== 'folder') return;
		onDragOver(e, item.id);
	}

	function onItemDragLeave(item: Item) {
		if (item.type !== 'folder') return;
		onDragLeave(item.id);
	}

	async function onItemDrop(e: DragEvent, item: Item) {
		if (item.type !== 'folder') return;
		await onDrop(e, item.id);
	}
</script>

<template>
	<div class="flex flex-col gap-3">
		<!-- Settings-Ansicht -->
		<SettingsView
			v-if="showSettings"
			:saving-method="props.savingMethod"
			@close="showSettings = false"
			@method-changed="(m) => emit('methodChanged', m)"
		/>

		<template v-else>
			<!-- Header: User-Icon + Sperren + Add-Button -->
			<div class="flex items-center justify-between">
				<div class="flex items-center gap-1.5">
					<button
						class="flex h-7 w-7 items-center justify-center rounded-full bg-neutral-100 text-neutral-600 transition-colors hover:bg-neutral-200 dark:bg-neutral-800 dark:text-neutral-300 dark:hover:bg-neutral-700"
						@click="showSettings = true"
					>
						<UserCircleIcon class="h-5 w-5" />
					</button>
					<button
						class="flex h-7 w-7 items-center justify-center rounded-full bg-neutral-100 text-neutral-600 transition-colors hover:bg-neutral-200 dark:bg-neutral-800 dark:text-neutral-300 dark:hover:bg-neutral-700"
						title="Tresor sperren"
						@click="emit('lock')"
					>
						<LockClosedIcon class="h-4 w-4" />
					</button>
				</div>
				<AddMenu
					@save-current-url="saveCurrentUrl"
					@select="(type) => (addType = type)"
				/>
			</div>

			<!-- Breadcrumb -->
			<nav
				class="flex flex-wrap items-center gap-1 text-xs text-gray-400 dark:text-neutral-400"
			>
				<button
					class="rounded px-1 transition-colors hover:text-gray-700 dark:hover:text-neutral-200"
					:class="[
						stack.length === 0
							? 'font-medium text-gray-700 dark:text-neutral-200'
							: '',
						dragOverId === DRAG_ROOT
							? 'bg-neutral-100 text-gray-700 dark:bg-neutral-700 dark:text-neutral-200'
							: '',
					]"
					@click="stack = []"
					@dragover="onDragOver($event, null)"
					@dragleave="onDragLeave(null)"
					@drop="onDrop($event, null)"
				>
					Alle Lesezeichen
				</button>
				<template v-for="(crumb, i) in stack" :key="crumb.id">
					<span>/</span>
					<button
						class="rounded px-1 transition-colors hover:text-gray-700 dark:hover:text-neutral-200"
						:class="[
							i === stack.length - 1
								? 'font-medium text-gray-700 dark:text-neutral-200'
								: '',
							dragOverId === crumb.id
								? 'bg-neutral-100 text-gray-700 dark:bg-neutral-700 dark:text-neutral-200'
								: '',
						]"
						@click="navigateTo(i)"
						@dragover="onDragOver($event, crumb.id)"
						@dragleave="onDragLeave(crumb.id)"
						@drop="onDrop($event, crumb.id)"
					>
						{{ crumb.name }}
					</button>
				</template>
			</nav>

			<!-- Inline-Formular -->
			<form
				v-if="addType"
				class="flex flex-col gap-2 rounded-xl border border-gray-100 bg-gray-50 p-3 dark:border-neutral-800 dark:bg-neutral-800/50"
				@submit.prevent="submitAdd"
			>
				<template v-if="addType === 'url'">
					<input
						v-model="titleInput"
						type="text"
						placeholder="Titel (optional)"
						:class="inputClass"
					/>
					<input
						v-model="urlInput"
						type="url"
						placeholder="https://…"
						required
						:class="inputClass"
					/>
				</template>

				<template v-else-if="addType === 'folder'">
					<input
						v-model="folderName"
						type="text"
						placeholder="Ordnername"
						required
						:class="inputClass"
					/>
				</template>

				<template v-else-if="addType === 'note'">
					<textarea
						v-model="noteContent"
						placeholder="Notiz schreiben…"
						required
						rows="4"
						:class="inputClass + ' resize-none'"
					/>
				</template>

				<div class="flex gap-2">
					<button
						type="submit"
						class="flex-1 rounded-lg bg-black py-2 text-sm font-medium text-white transition-colors hover:bg-neutral-800 dark:bg-white dark:text-black dark:hover:bg-neutral-100"
					>
						Hinzufügen
					</button>
					<button
						type="button"
						class="flex-1 rounded-lg border border-neutral-200 py-2 text-sm text-neutral-700 transition-colors hover:bg-neutral-50 dark:border-neutral-600 dark:text-neutral-300 dark:hover:bg-neutral-800"
						@click="cancelAdd"
					>
						Abbrechen
					</button>
				</div>
			</form>

			<!-- Eintrags-Liste -->
			<div class="max-h-[360px] overflow-y-auto">
				<div
					v-if="currentItems.length === 0"
					class="py-6 text-center text-sm text-gray-400 dark:text-neutral-500"
				>
					Keine Einträge
				</div>

				<div
					v-for="item in currentItems"
					:key="item.id"
					class="border-b border-gray-100 last:border-0 rounded dark:border-neutral-800 transition-colors"
					:class="
						dragOverId === item.id
							? 'bg-neutral-50 ring-1 ring-inset ring-neutral-200 dark:bg-neutral-700/40 dark:ring-neutral-600'
							: ''
					"
					@dragover="onItemDragOver($event, item)"
					@dragleave="onItemDragLeave(item)"
					@drop="onItemDrop($event, item)"
				>
					<!-- Edit-Formular -->
					<form
						v-if="editingItemId === item.id"
						class="flex flex-col gap-2 py-2"
						@submit.prevent="submitEdit"
					>
						<template v-if="item.type === 'bookmark'">
							<input
								v-model="editTitle"
								type="text"
								placeholder="Titel"
								:class="inputClass"
							/>
							<input
								v-model="editUrl"
								type="url"
								placeholder="https://…"
								required
								:class="inputClass"
							/>
						</template>
						<template v-else-if="item.type === 'folder'">
							<input
								v-model="editName"
								type="text"
								placeholder="Ordnername"
								required
								:class="inputClass"
							/>
						</template>
						<template v-else>
							<textarea
								v-model="editContent"
								placeholder="Notiz…"
								required
								rows="4"
								:class="inputClass + ' resize-none'"
							/>
						</template>
						<div class="flex gap-2">
							<button
								type="submit"
								class="flex-1 rounded-lg bg-black py-2 text-sm font-medium text-white transition-colors hover:bg-neutral-800 dark:bg-white dark:text-black dark:hover:bg-neutral-100"
							>
								Speichern
							</button>
							<button
								type="button"
								class="flex-1 rounded-lg border border-neutral-200 py-2 text-sm text-neutral-700 transition-colors hover:bg-neutral-50 dark:border-neutral-600 dark:text-neutral-300 dark:hover:bg-neutral-800"
								@click="cancelEdit"
							>
								Abbrechen
							</button>
						</div>
					</form>

					<!-- Normale Zeile -->
					<div
						v-else
						class="flex items-center gap-2 py-2 transition-opacity"
						:class="draggingId === item.id ? 'opacity-40' : ''"
						draggable="true"
						@dragstart="onDragStart($event, item.id)"
						@dragend="onDragEnd"
					>
						<!-- Ordner -->
						<template v-if="item.type === 'folder'">
							<FolderIcon
								class="h-4 w-4 shrink-0 text-gray-400 dark:text-neutral-400"
							/>
							<button
								class="flex-1 truncate text-left text-sm font-medium hover:text-black dark:hover:text-white"
								@click="enterFolder(item)"
								@contextmenu.prevent="
									showContextMenu(
										$event,
										collectFolderUrls(item.id)
									)
								"
							>
								{{ item.name }}
							</button>
						</template>

						<!-- Bookmark -->
						<template v-else-if="item.type === 'bookmark'">
							<FaviconImg :url="item.url" />
							<button
								class="flex-1 truncate text-left text-sm hover:text-black dark:hover:text-white"
								@click="openBookmark(item.url)"
								@contextmenu.prevent="
									showContextMenu($event, [item.url])
								"
							>
								{{ item.title }}
							</button>
						</template>

						<!-- Notiz -->
						<template v-else>
							<DocumentTextIcon
								class="h-4 w-4 shrink-0 text-gray-400 dark:text-neutral-400"
							/>
							<button
								class="flex-1 truncate text-left text-sm text-gray-600 hover:text-gray-900 dark:text-neutral-300 dark:hover:text-neutral-100"
								@click="toggleNote(item.id)"
							>
								{{ item.content.split('\n')[0].slice(0, 60) }}
							</button>
						</template>

						<button
							class="shrink-0 text-neutral-300 transition-colors hover:text-neutral-700 dark:text-neutral-500 dark:hover:text-neutral-200"
							@click="startEdit(item)"
						>
							<PencilSquareIcon class="h-4 w-4" />
						</button>
						<button
							class="shrink-0 text-neutral-300 transition-colors hover:text-red-500 dark:text-neutral-500 dark:hover:text-red-400"
							@click="remove(item.id)"
						>
							<XMarkIcon class="h-4 w-4" />
						</button>
					</div>

					<!-- Expandierte Notiz -->
					<div
						v-if="
							item.type === 'note' &&
							expandedNoteId === item.id &&
							editingItemId !== item.id
						"
						class="px-7 pb-3 text-xs leading-relaxed whitespace-pre-wrap text-gray-500 dark:text-neutral-300"
					>
						{{ item.content }}
					</div>
				</div>
			</div>
		</template>
	</div>

	<!-- Kontextmenü-Backdrop -->
	<div
		v-if="contextMenu"
		class="fixed inset-0 z-30"
		@click="closeContextMenu"
		@contextmenu.prevent="closeContextMenu"
	/>

	<!-- Kontextmenü -->
	<div
		v-if="contextMenu"
		class="fixed z-40 w-44 rounded-xl border border-gray-200 bg-white py-1 shadow-lg dark:border-neutral-700 dark:bg-neutral-800"
		:style="contextMenu.style"
	>
		<button
			class="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 dark:text-neutral-200 dark:hover:bg-neutral-700"
			@click="openInTab(contextMenu.urls)"
		>
			In Tab öffnen
		</button>
		<button
			class="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 dark:text-neutral-200 dark:hover:bg-neutral-700"
			@click="openInWindow(contextMenu.urls)"
		>
			In Fenster öffnen
		</button>
		<button
			class="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 dark:text-neutral-200 dark:hover:bg-neutral-700"
			@click="openInIncognito(contextMenu.urls)"
		>
			In Inkognito öffnen
		</button>
	</div>
</template>
